// Journey planner: builds a graph of stops + route segments + walking,
// runs Dijkstra-like search from `from` to `to`.
//
// Time-aware: schedules are used to skip routes that aren't running
// at the requested departure time. Walking edges have a max speed the
// user is willing to tolerate; if a connection would require running
// faster than that, the edge is discarded.

import type {
  Journey,
  JourneyPlanRequest,
  JourneyPlanResponse,
  JourneyStep,
  LatLng,
  Route,
  Schedule,
} from './types.ts';
import { listRoutes } from './db.ts';
import {
  distanceToPolyline,
  haversine,
  polylineLength,
} from './geo/distance.ts';

const DEFAULTS = {
  walkRadiusM: 600,
  maxWalkSpeedMs: 1.4, // ~5 km/h, slow stroll
  maxBoardings: 3,
  walkSpeedMs: 1.3, // for "comfortable" walking time in plans
  maxResults: 8,
};

function isActiveAt(schedule: Schedule | undefined, at: Date): boolean {
  if (!schedule) return true;
  const dow = at.getUTCDay();
  const hh = at.getUTCHours();
  const mm = at.getUTCMinutes();
  const tNow = hh * 60 + mm;
  if (!schedule.daysOfWeek.includes(dow)) return false;
  return schedule.intervals.some((iv) => {
    const [sh, sm] = iv.start.split(':').map(Number);
    const [eh, em] = iv.end.split(':').map(Number);
    return tNow >= sh * 60 + sm && tNow <= eh * 60 + em;
  });
}

/** Heuristic: 1.4 m/s is the default; "running" is > 2.5 m/s. */
function categorizeWalkSpeed(speedMs: number): 'stroll' | 'brisk' | 'running' {
  if (speedMs <= 1.5) return 'stroll';
  if (speedMs <= 2.4) return 'brisk';
  return 'running';
}

type GraphNode = {
  /** Unique id for the priority queue: "stop:<routeId>:<stopId>". */
  id: string;
  kind: 'origin' | 'dest' | 'stop';
  /** All equivalent lat/lngs in this node (one per "hop" — walking from one to another is one edge). */
  coords: LatLng;
  /** Free-text label for the UI. */
  label: string;
  /** Time available at this node (cumulative from `departAfterUtc`). */
  arrivalUtc: number;
  /** How many boardings (rides) so far to reach this node. */
  boardings: number;
  /** Path used to reach this node. */
  path: JourneyStep[];
  /** Max walking speed required so far (m/s). */
  maxWalkSpeed: number;
};

type Edge = {
  from: GraphNode;
  to: GraphNode;
  cost: number; // seconds
  walkSpeedMs: number; // 0 for ride edges
  step: JourneyStep;
};

function buildCandidateStops(
  routes: Route[],
  point: LatLng,
  radiusM: number,
): Array<{ route: Route; stopIndex: number; distanceM: number }> {
  const out: Array<{ route: Route; stopIndex: number; distanceM: number }> = [];
  for (const r of routes) {
    for (let i = 0; i < r.stops.length; i++) {
      const s = r.stops[i];
      const dM = haversine(point, { lat: s.lat, lng: s.lng });
      if (dM <= radiusM) {
        out.push({ route: r, stopIndex: i, distanceM: dM });
      }
    }
  }
  return out.sort((a, b) => a.distanceM - b.distanceM);
}

function stopsBetween(
  route: Route,
  fromIdx: number,
  toIdx: number,
): { distanceM: number; stops: number } {
  if (fromIdx >= toIdx) return { distanceM: 0, stops: 0 };
  let distanceM = 0;
  for (let i = fromIdx; i < toIdx; i++) {
    const a = route.polyline[i];
    const b = route.polyline[i + 1];
    if (a && b) {
      distanceM += haversine(
        { lat: a[0], lng: a[1] },
        { lat: b[0], lng: b[1] },
      );
    }
  }
  return { distanceM, stops: toIdx - fromIdx };
}

function nextDepartureAfter(
  route: Route,
  afterUtc: number,
): number | undefined {
  // Route has no schedule → available at any time
  if (!route.schedules || route.schedules.length === 0) return afterUtc;
  // Find the earliest schedule interval that starts at/after afterUtc
  const after = new Date(afterUtc);
  for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
    const probe = new Date(after);
    probe.setUTCDate(probe.getUTCDate() + dayOffset);
    for (const sched of route.schedules) {
      if (!isActiveAt(sched, probe)) continue;
      // For simplicity, assume the next departure aligns with the start of the
      // first interval on/after `probe`. We don't yet model per-stop dwell time.
      const [sh, sm] = (sched.intervals[0]?.start ?? '00:00').split(':').map(
        Number,
      );
      const candidate = new Date(Date.UTC(
        probe.getUTCFullYear(),
        probe.getUTCMonth(),
        probe.getUTCDate() + dayOffset,
        sh,
        sm,
        0,
        0,
      ));
      if (candidate.getTime() >= afterUtc) {
        return candidate.getTime();
      }
    }
  }
  return undefined;
}

export async function planJourney(
  req: JourneyPlanRequest,
): Promise<JourneyPlanResponse> {
  const cfg = { ...DEFAULTS, ...req };
  const allRoutes = await listRoutes();
  const now = new Date();
  const departAfterUtc = cfg.departAfterUtc ?? now.getTime();
  const fromCandidates = buildCandidateStops(
    allRoutes,
    cfg.from,
    cfg.walkRadiusM,
  );
  const toCandidates = buildCandidateStops(allRoutes, cfg.to, cfg.walkRadiusM);

  if (fromCandidates.length === 0 || toCandidates.length === 0) {
    return {
      journeys: [],
      considered: allRoutes.map((r) => ({
        routeId: r.id,
        reason: 'No stop within walk radius',
      })),
    };
  }

  // Filter by vehicle
  const routes = cfg.vehicleKinds?.length
    ? allRoutes.filter((r) =>
      r.vehicleKind && cfg.vehicleKinds!.includes(r.vehicleKind)
    )
    : allRoutes;
  if (cfg.excludeRouteIds?.length) {
    for (const id of cfg.excludeRouteIds) {
      const i = routes.findIndex((r) => r.id === id);
      if (i >= 0) routes.splice(i, 1);
    }
  }

  // Active at depart time
  const atDepart = new Date(departAfterUtc);
  const activeRoutes = routes.filter((r) => {
    if (!r.schedules || r.schedules.length === 0) return true;
    return r.schedules.some((s) => isActiveAt(s, atDepart));
  });

  // Build candidate origin/destination nodes (one per reachable stop).
  // Each node's id is "<routeId>:<stopId>:<boardings>". The routeId in
  // the id is critical: stops are scoped per route, so the same stopId
  // on different routes is treated as different nodes. This prevents
  // the algorithm from teleporting between routes at a shared id.
  type OriginNode = GraphNode;
  type DestNode = GraphNode;
  const origins: OriginNode[] = fromCandidates.slice(0, 8).map((c) => ({
    id: `${c.route.id}:${c.route.stops[c.stopIndex].id}:0`,
    kind: 'origin',
    coords: cfg.from,
    label: 'Origen',
    arrivalUtc: departAfterUtc,
    boardings: 0,
    path: [{
      kind: 'walk',
      from: cfg.from,
      to: {
        lat: c.route.stops[c.stopIndex].lat,
        lng: c.route.stops[c.stopIndex].lng,
      },
      distanceM: c.distanceM,
      durationS: c.distanceM / DEFAULTS.walkSpeedMs,
    }],
    maxWalkSpeed: c.distanceM > 0
      ? c.distanceM / (c.distanceM / DEFAULTS.walkSpeedMs)
      : 0,
  }));
  const destinations: DestNode[] = toCandidates.slice(0, 8).map((c) => ({
    id: `${c.route.id}:${c.route.stops[c.stopIndex].id}:0`,
    kind: 'dest',
    coords: cfg.to,
    label: 'Destino',
    arrivalUtc: Infinity,
    boardings: 0,
    path: [],
    maxWalkSpeed: 0,
  }));

  // Index of "stops we've visited (by routeId:stopIdx)" with the best
  // node for each (Dijkstra). Each stop can be visited multiple times with
  // different arrival times (we keep the best one for each ride count).
  const best = new Map<string, GraphNode>();

  const pushBetter = (node: GraphNode) => {
    const existing = best.get(node.id);
    if (!existing || node.arrivalUtc < existing.arrivalUtc) {
      best.set(node.id, node);
    }
  };
  for (const o of origins) pushBetter(o);

  // Priority queue (binary heap not needed for the small graph sizes here)
  const queue: GraphNode[] = [...origins];

  const considered: Array<{ routeId: string; reason: string }> = [];

  let iterations = 0;
  const MAX_ITER = 50_000;
  while (queue.length > 0 && iterations++ < MAX_ITER) {
    queue.sort((a, b) => a.arrivalUtc - b.arrivalUtc);
    const node = queue.shift()!;
    const bestNode = best.get(node.id);
    if (bestNode && bestNode !== node) continue;
    if (node.arrivalUtc > departAfterUtc + 3 * 60 * 60 * 1000) continue; // > 3h horizon

    // Destination reached (only if we walked to the real destination at the end)
    if (node.kind === 'dest') {
      // skip: handled via the candidate match below
    }

    // Reached a candidate destination stop?
    // The node id is "<routeId>:<stopId>:<boardings>". Match destinations
    // with the same route+stop, regardless of boardings count.
    const [mRouteId, mStopId] = node.id.split(':');
    const matchedDest = destinations.find((d) => {
      const [r, s] = d.id.split(':');
      return r === mRouteId && s === mStopId;
    });
    if (matchedDest) {
      // Walk from this node's stop to the real destination
      const walkDistM = haversine(node.coords, cfg.to);
      const walkDurS = walkDistM / DEFAULTS.walkSpeedMs;
      const walkSpeed = walkDistM / Math.max(walkDurS, 0.001);
      const newMax = Math.max(node.maxWalkSpeed, walkSpeed);
      if (newMax <= cfg.maxWalkSpeedMs) {
        matchedDest.arrivalUtc = node.arrivalUtc + walkDurS * 1000;
        matchedDest.path = [
          ...node.path,
          {
            kind: 'walk',
            from: node.coords,
            to: cfg.to,
            distanceM: walkDistM,
            durationS: walkDurS,
          },
        ];
        // Walking from a stop to the destination doesn't add a boarding.
        matchedDest.boardings = node.boardings;
        matchedDest.maxWalkSpeed = newMax;
      }
    }

    if (node.boardings >= cfg.maxBoardings) continue;

    // Edges: ride any active route from this stop to any later stop.
    // node.id is "<routeId>:<stopId>:<boardings>". We can only continue
    // on the SAME route (otherwise the bus is teleporting between lines).
    // To transfer, we need a walking edge from a destination stop to
    // a nearby origin stop of a different route.
    const [curRouteId, curStopId, boardingsStr] = node.id.split(':');
    const currentBoardings = parseInt(boardingsStr, 10);
    // Only continue on the same route
    const r = activeRoutes.find((x) => x.id === curRouteId);
    if (r) {
      const stopIdx = r.stops.findIndex((s) => s.id === curStopId);
      if (stopIdx >= 0) {
        for (let toIdx = stopIdx + 1; toIdx < r.stops.length; toIdx++) {
          const toStop = r.stops[toIdx];
          const seg = stopsBetween(r, stopIdx, toIdx);
          if (seg.stops === 0) continue;
          const nextDep = nextDepartureAfter(
            r,
            node.arrivalUtc,
          );
          if (nextDep === undefined) continue;
          const arriveNext = nextDep + (seg.distanceM / 11) * 1000; // ~40 km/h
          const newBoardings = currentBoardings + 1;
          const newNode: GraphNode = {
            id: `${r.id}:${toStop.id}:${newBoardings}`,
            kind: 'stop',
            coords: { lat: toStop.lat, lng: toStop.lng },
            label: toStop.name,
            arrivalUtc: arriveNext,
            boardings: newBoardings,
            path: [
              ...node.path,
              {
                kind: 'ride',
                routeId: r.id,
                routeName: r.name,
                vehicleKind: r.vehicleKind,
                fromStopId: r.stops[stopIdx].id,
                fromStopName: r.stops[stopIdx].name,
                toStopId: toStop.id,
                toStopName: toStop.name,
                rideDistanceM: seg.distanceM,
                nextDepartureUtc: nextDep,
              },
            ],
            maxWalkSpeed: node.maxWalkSpeed,
          };
          const existing = best.get(newNode.id);
          if (!existing || newNode.arrivalUtc < existing.arrivalUtc) {
            best.set(newNode.id, newNode);
            queue.push(newNode);
          }
        }
      }
    }

    // Transfer edges: from this stop, walk to nearby origin stops of OTHER
    // active routes. This is the only way to change routes.
    const currentStop = r?.stops.find((s) => s.id === curStopId);
    if (currentStop) {
      for (const otherRoute of activeRoutes) {
        if (otherRoute.id === curRouteId) continue;
        for (let i = 0; i < otherRoute.stops.length; i++) {
          const otherStop = otherRoute.stops[i];
          const walkM = haversine(currentStop, otherStop);
          if (walkM > cfg.walkRadiusM) continue;
          const walkDurS = walkM / DEFAULTS.walkSpeedMs;
          const walkSpeedMs = walkM / Math.max(walkDurS, 0.001);
          const newMax = Math.max(node.maxWalkSpeed, walkSpeedMs);
          if (newMax > cfg.maxWalkSpeedMs) continue;
          const newArrivalUtc = node.arrivalUtc + walkDurS * 1000;
          const newNode: GraphNode = {
            id: `${otherRoute.id}:${otherStop.id}:${currentBoardings}`,
            kind: 'stop',
            coords: { lat: otherStop.lat, lng: otherStop.lng },
            label: otherStop.name,
            arrivalUtc: newArrivalUtc,
            boardings: currentBoardings,
            path: [
              ...node.path,
              {
                kind: 'walk',
                from: { lat: currentStop.lat, lng: currentStop.lng },
                to: { lat: otherStop.lat, lng: otherStop.lng },
                distanceM: walkM,
                durationS: walkDurS,
              },
            ],
            maxWalkSpeed: newMax,
          };
          const existing = best.get(newNode.id);
          if (!existing || newNode.arrivalUtc < existing.arrivalUtc) {
            best.set(newNode.id, newNode);
            queue.push(newNode);
          }
        }
      }
    }
  }

  // Collect final journeys (one per destination candidate that arrived)
  const finalJourneys: Journey[] = [];
  for (const d of destinations) {
    if (!isFinite(d.arrivalUtc) || d.arrivalUtc === Infinity) continue;
    if (d.boardings < 1) continue; // no rides — straight walk; we don't recommend those
    // Sum totals
    let totalWalkM = 0, totalRideM = 0, totalDurS = 0;
    for (const s of d.path) {
      if (s.kind === 'walk') {
        totalWalkM += s.distanceM;
        totalDurS += s.durationS;
      } else {
        totalRideM += s.rideDistanceM;
        // add ride time at ~40 km/h
        totalDurS += (s.rideDistanceM / 11) * 1000;
      }
    }

    finalJourneys.push({
      id: `j-${d.id}-${d.boardings}`,
      from: cfg.from,
      to: cfg.to,
      steps: d.path,
      totalDurationS: totalDurS,
      totalWalkM,
      totalRideM,
      boardings: d.boardings,
      departAfterUtc,
      arriveByUtc: d.arrivalUtc,
      maxRequiredWalkSpeedMs: d.maxWalkSpeed,
    });
  }

  // Sort: minimize boardings first (transfers = boardings - 1), then total time
  finalJourneys.sort((a, b) => {
    if (a.boardings !== b.boardings) return a.boardings - b.boardings;
    return a.arriveByUtc - b.arriveByUtc;
  });

  // Flag considered routes for the UI
  for (const r of activeRoutes) {
    considered.push({ routeId: r.id, reason: 'ok' });
  }
  for (const r of allRoutes) {
    if (!activeRoutes.includes(r)) {
      considered.push({ routeId: r.id, reason: 'No hay servicio a esa hora' });
    }
  }

  return {
    journeys: finalJourneys.slice(0, cfg.maxResults ?? DEFAULTS.maxResults),
    considered,
  };
}

void polylineLength;
void categorizeWalkSpeed;
void isActiveAt;
void distanceToPolyline;
