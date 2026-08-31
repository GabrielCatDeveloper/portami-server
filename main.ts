// Main HTTP server (Hono on Deno).
//
// Endpoints mirror what the app expects (see mocks/handlers.ts in the
// portami app). Keep them in sync when adding new ones.

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  initStore,
  listRoutes, getRoute, putRoute,
  createTrip, getTrip, updateTrip, listActiveTrips,
  listProposals, getProposal, putProposal, updateProposal,
  addDetour,
  addIncident, listIncidents, resolveIncident,
  addBusReport, listBusReports, updateRouteStopRequest,
} from './db.ts';
import { seedRoutes } from './seed.ts';
import type { Route, RouteEditProposal, GPSSample, JourneyPlanRequest } from './types.ts';
import { planJourney } from './journey.ts';
import { currentStatus, getStartedAt, getManualStatus, beginRequest, endRequest, setManualStatus, resetStartedAt, metricsSnapshot } from './status.ts';
import { broadcastSample, broadcastTripEnded, handleConnection } from './ws.ts';

/**
 * Headers the PWA sends on signed requests. Exposed here so the
 * CORS preflight allows them; `cors()` only allows a fixed set by
 * default.
 */
const CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'X-Portami-Pub',
  'X-Portami-Nonce',
  'X-Portami-Ts',
  'X-Portami-Sig',
];

/**
 * Resolve the allow-list of CORS origins from env + defaults.
 * Called per createApp() so tests can flip CORS_ORIGINS between cases.
 */
function resolveCorsOrigins(): string[] {
  const DEFAULT_CORS_ORIGINS = [
    'https://gabrielcatdeveloper.github.io',
    'http://localhost:5173',
    'http://localhost:4173',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:4173',
  ];
  const fromEnv = (Deno.env.get('CORS_ORIGINS') ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);
  return fromEnv.length > 0 ? fromEnv : DEFAULT_CORS_ORIGINS;
}

export function createApp(): Hono {
  const app = new Hono();
  const corsOrigins = resolveCorsOrigins();

  // CORS must be the very first middleware so it runs before every
  // route, including the OPTIONS preflight that browsers send for
  // non-simple requests (POST/PUT with custom headers or JSON bodies).
  //
  // Allowed origins are configurable per-deploy via CORS_ORIGINS.
  // Defaults include the GitHub Pages deployment
  // (gabrielcatdeveloper.github.io) and common dev hosts. `*` is
  // intentionally NOT used because (a) the app sends signed envelopes
  // with the user's pubkey in headers — we want every request
  // attributable to a known origin — and (b) credentials could be
  // added later without re-architecting.
  app.use('*', cors({
    origin: (origin) => (origin && corsOrigins.includes(origin) ? origin : corsOrigins[0]),
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: CORS_ALLOWED_HEADERS,
    maxAge: 86400,
    credentials: false,
  }));

  app.use('*', async (_c, next) => {
    const t = beginRequest();
    await next();
    endRequest(t);
  });

  // ===== Health =====
  app.get('/health', async (c) => {
    const routes = await listRoutes();
    const trips = await listActiveTrips();
    const proposals = await listProposals();
    const status = currentStatus();
    return c.json({
      status,
      uptimeSec: Math.floor((Date.now() - getStartedAt()) / 1000),
      tripsActive: trips.length,
      routes: routes.length,
      pendingProposals: proposals.filter((p) => p.status === 'pending').length,
      ts: new Date().toISOString(),
      manualOverride: getManualStatus(),
      metrics: metricsSnapshot(),
    });
  });

  // Admin (no auth in this MVP — keep it bound to localhost)
  app.post('/admin/status/:s', (c) => {
    const s = c.req.param('s');
    if (s !== 'normal' && s !== 'saturated' && s !== 'stopped') return c.text('bad', 400);
    setManualStatus(s);
    return c.json({ ok: true, manual: s });
  });

  app.post('/admin/restart-marker', (c) => {
    resetStartedAt();
    return c.json({ ok: true });
  });

  // ===== Routes =====
  app.get('/api/routes', async (c) => {
    const routes = await listRoutes();
    return c.json({ routes });
  });

  app.get('/api/routes/nearby', async (c) => {
    const lat = parseFloat(c.req.query('lat') ?? '');
    const lng = parseFloat(c.req.query('lng') ?? '');
    if (Number.isNaN(lat) || Number.isNaN(lng)) return c.text('bad lat/lng', 400);
    const routes = await listRoutes();
    // Cheap filter: bounding box ~5 km around point
    const out = routes.filter((r) => {
      let minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
      for (const [la, ln] of r.polyline) {
        if (la < minLat) minLat = la;
        if (la > maxLat) maxLat = la;
        if (ln < minLng) minLng = ln;
        if (ln > maxLng) maxLng = ln;
      }
      return Math.abs(lat - (minLat + maxLat) / 2) < 0.05 &&
        Math.abs(lng - (minLng + maxLng) / 2) < 0.07;
    });
    return c.json({ routes: out });
  });

  app.get('/api/routes/:id', async (c) => {
    const id = c.req.param('id');
    const r = await getRoute(id);
    if (!r) return c.text('not found', 404);
    return c.json(r);
  });

  app.post('/api/routes', async (c) => {
    const body = await c.req.json() as Route;
    if (!body.id) body.id = `r-${crypto.randomUUID().slice(0, 8)}`;
    body.version = 1;
    body.createdAt = Date.now();
    await putRoute(body);
    return c.json(body, 201);
  });

  // ===== Proposals =====
  app.get('/api/routes/:id/proposals', async (c) => {
    const routeId = c.req.param('id');
    const list = await listProposals(routeId);
    return c.json({ proposals: list });
  });

  app.post('/api/routes/:id/proposals', async (c) => {
    const routeId = c.req.param('id');
    const body = await c.req.json() as Partial<RouteEditProposal>;
    const id = `p-${crypto.randomUUID().slice(0, 8)}`;
    const p: RouteEditProposal = {
      id,
      routeId,
      routeVersionAtProposal: body.routeVersionAtProposal ?? 1,
      author: body.author ?? '',
      authorAnonId: body.authorAnonId ?? '',
      title: body.title ?? '',
      rationale: body.rationale,
      diff: body.diff ?? [],
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 86400_000,
      approvals: 0,
      rejections: 0,
    };
    await putProposal(p);
    return c.json({ id }, 201);
  });

  app.post('/api/proposals/:id/votes', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json() as { kind: 'approve' | 'reject' };
    const p = await getProposal(id);
    if (!p) return c.text('not found', 404);
    if (body.kind === 'approve') p.approvals++;
    else p.rejections++;
    if (p.approvals >= 5) p.status = 'approved';
    else if (p.rejections >= 5) p.status = 'rejected';
    await updateProposal(id, p);
    return c.json({ approvals: p.approvals, rejections: p.rejections, status: p.status });
  });

  // ===== Trips =====
  app.post('/api/trips/start', async (c) => {
    const body = await c.req.json() as { routeId: string; pub: string; ts: number };
    const id = `t-${crypto.randomUUID().slice(0, 8)}`;
    await createTrip({
      id,
      routeId: body.routeId,
      routeVersionAtStart: (await getRoute(body.routeId))?.version ?? 1,
      startedAt: body.ts,
      anonId: body.pub.slice(0, 8),
    });
    return c.json({ tripId: id });
  });

  app.post('/api/trips/:id/samples', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json() as { samples: GPSSample[] };
    const last = body.samples[body.samples.length - 1];
    if (last) {
      await updateTrip(id, { lastSample: last });
      broadcastSample(id, last);
    }
    return c.body(null, 204);
  });

  app.get('/api/trips/:id', async (c) => {
    const id = c.req.param('id');
    const t = await getTrip(id);
    if (!t) return c.text('not found', 404);
    const route = await getRoute(t.routeId);
    return c.json({ trip: t, route });
  });

  app.post('/api/trips/:id/end', async (c) => {
    const id = c.req.param('id');
    await updateTrip(id, { endedAt: Date.now() });
    broadcastTripEnded(id);
    return c.body(null, 204);
  });

  // Active buses — the heart of live tracking
  app.get('/api/routes/:id/active-buses', async (c) => {
    const routeId = c.req.param('id');
    const all = await listActiveTrips();
    const filtered = all.filter((t) => t.routeId === routeId && t.lastSample);
    const route = await getRoute(routeId);
    return c.json({
      buses: await Promise.all(filtered.map(async (t) => ({
        tripId: t.id,
        anonId: t.anonId,
        startedAt: t.startedAt,
        position: t.lastSample,
        vehicleKind: (route?.vehicleKind) ?? undefined,
      }))),
    });
  });

  app.get('/api/active-buses', async (c) => {
    const all = await listActiveTrips();
    const enriched = await Promise.all(all.filter((t) => t.lastSample).map(async (t) => {
      const route = await getRoute(t.routeId);
      return {
        tripId: t.id,
        routeId: t.routeId,
        anonId: t.anonId,
        startedAt: t.startedAt,
        position: t.lastSample,
        vehicleKind: route?.vehicleKind ?? undefined,
      };
    }));
    return c.json({ buses: enriched });
  });

  // ===== Detours =====
  app.post('/api/detours', async (c) => {
    const body = await c.req.json() as { routeId: string; reason: string; altPolyline: Array<[number, number]>; reporter: string };
    const id = `d-${crypto.randomUUID().slice(0, 6)}`;
    await addDetour({
      id,
      ts: Date.now(),
      routeId: body.routeId,
      reason: body.reason,
      altPolyline: body.altPolyline,
      reporter: body.reporter,
    });
    return c.body(null, 201);
  });

  // ===== Incidents =====
  app.post('/api/incidents', async (c) => {
    const body = await c.req.json() as {
      routeId: string;
      kind: 'cancellation' | 'delay' | 'diversion' | 'other';
      reason: string;
      reportedBy: string;
      endsAt?: number;
    };
    const id = `i-${crypto.randomUUID().slice(0, 6)}`;
    await addIncident({
      id,
      routeId: body.routeId,
      kind: body.kind,
      reason: body.reason,
      reportedBy: body.reportedBy,
      ts: Date.now(),
      endsAt: body.endsAt,
      resolved: false,
    });
    return c.json({ id }, 201);
  });

  app.get('/api/incidents', async (c) => {
    const url = new URL(c.req.url);
    const routeId = url.searchParams.get('routeId') ?? undefined;
    const incidents = await listIncidents(routeId);
    // Filter out auto-expired and resolved
    const now = Date.now();
    const visible = incidents.filter((i) =>
      !i.resolved && (i.endsAt === undefined || i.endsAt > now)
    );
    return c.json({ incidents: visible });
  });

  app.post('/api/incidents/:id/resolve', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { by?: string };
    await resolveIncident(id, body.by ?? 'unknown');
    return c.json({ ok: true });
  });

  // ===== Stop request (collaborative) =====
  // GET /api/routes/:id — stopRequest is already returned as part of the route.
  app.put('/api/routes/:id/stop-request', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json() as Route['stopRequest'];
    const updated = await updateRouteStopRequest(id, body);
    if (!updated) return c.text('not found', 404);
    return c.json({ ok: true, stopRequest: updated.stopRequest });
  });

  // ===== Bus reports (per-route observations) =====
  app.get('/api/routes/:id/bus-reports', async (c) => {
    const id = c.req.param('id');
    const url = new URL(c.req.url);
    const limit = parseInt(url.searchParams.get('limit') ?? '20', 10);
    const list = await listBusReports(id, limit);
    return c.json({ reports: list });
  });

  app.post('/api/routes/:id/bus-reports', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json() as {
      plate: string;
      hasStopButton?: boolean;
      buttonPhotoUrl?: string;
      notes?: string;
      reportedBy: string;
    };
    if (!body.plate?.trim()) return c.text('plate required', 400);
    const rid = `br-${crypto.randomUUID().slice(0, 8)}`;
    await addBusReport({
      id: rid,
      routeId: id,
      plate: body.plate.trim(),
      observedAt: Date.now(),
      hasStopButton: body.hasStopButton,
      buttonPhotoUrl: body.buttonPhotoUrl,
      notes: body.notes,
      reportedBy: body.reportedBy,
    });
    return c.json({ id: rid }, 201);
  });

  // ===== Journey planner =====
  app.post('/api/journey-plan', async (c) => {
    const body = await c.req.json() as JourneyPlanRequest;
    if (!body.from || !body.to) return c.text('from and to required', 400);
    const result = await planJourney(body);
    return c.json(result);
  });

  return app;
}

// Entry point — only runs when this file is executed directly
if (import.meta.main) {
  const port = Number(Deno.env.get('PORT') ?? 8000);

  // Initialize the store before serving so any startup-time failure
  // (e.g. no KV attached) becomes a clean log + fallback, not an
  // unhandled rejection that kills the server mid-flight.
  await initStore();

  // Seed DB on first run
  {
    const routes = await listRoutes();
    if (routes.length === 0) {
      for (const r of seedRoutes) await putRoute(r);
      console.log(`Seeded ${seedRoutes.length} routes`);
    }
  }

  const app = createApp();

  const server = Deno.serve({ port, hostname: '0.0.0.0' }, (req) => {
    const url = new URL(req.url);
    if (url.pathname === '/ws' && req.headers.get('upgrade') === 'websocket') {
      const { socket, response } = Deno.upgradeWebSocket(req);
      handleConnection(socket);
      return response;
    }
    return app.fetch(req);
  });

  // Expose server for hot reload / tests
  (globalThis as unknown as { __portamiServer: Deno.HttpServer }).__portamiServer = server;

  console.log(`portami-server listening on http://0.0.0.0:${port}`);
  console.log(`  - REST: /api/*`);
  console.log(`  - Health: /health`);
  console.log(`  - WebSocket: /ws`);
}