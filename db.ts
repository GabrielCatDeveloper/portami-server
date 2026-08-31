// Pluggable persistence layer.
//
// Two backends:
//   - KvStore:    Deno KV (persistent, needs --unstable-kv and a KV
//                 attached on Deno Deploy)
//   - MemoryStore: in-process Map (no persistence across restarts,
//                 but always works — used as fallback)
//
// `initStore()` is called once at startup. It tries to open Deno KV
// and probe it with a no-op get(); if either step fails (e.g. no KV
// attached on Deno Deploy), it logs a warning and falls back to
// MemoryStore. This keeps the server bootable on every environment.
//
// All subsequent calls go through `getStore()`, which is sync once
// `initStore()` has resolved.

import type { Route, RouteEditProposal, Trip, Detour, Incident, BusReport } from './types.ts';

export type Store = {
  listRoutes(): Promise<Route[]>;
  getRoute(id: string): Promise<Route | null>;
  putRoute(route: Route): Promise<void>;
  updateRouteStopRequest(id: string, info: Route['stopRequest']): Promise<Route | null>;

  createTrip(trip: Trip): Promise<void>;
  getTrip(id: string): Promise<Trip | null>;
  updateTrip(id: string, patch: Partial<Trip>): Promise<Trip | null>;
  listActiveTrips(): Promise<Trip[]>;

  listProposals(routeId?: string): Promise<RouteEditProposal[]>;
  getProposal(id: string): Promise<RouteEditProposal | null>;
  putProposal(p: RouteEditProposal): Promise<void>;
  updateProposal(id: string, patch: Partial<RouteEditProposal>): Promise<RouteEditProposal | null>;

  addDetour(d: Detour): Promise<void>;

  addIncident(incident: Incident): Promise<void>;
  listIncidents(routeId?: string): Promise<Incident[]>;
  resolveIncident(id: string, by: string): Promise<void>;

  addBusReport(report: BusReport): Promise<void>;
  listBusReports(routeId: string, limit?: number): Promise<BusReport[]>;
};

// ===== Deno KV backend =====

class KvStore implements Store {
  constructor(private kv: Deno.Kv) {}

  async listRoutes(): Promise<Route[]> {
    const out: Route[] = [];
    for await (const e of this.kv.list<Route>({ prefix: ['route'] })) out.push(e.value);
    return out;
  }
  async getRoute(id: string) {
    return (await this.kv.get<Route>(['route', id])).value ?? null;
  }
  async putRoute(route: Route) {
    await this.kv.set(['route', route.id], route);
  }
  async updateRouteStopRequest(id: string, info: Route['stopRequest']): Promise<Route | null> {
    const cur = await this.kv.get<Route>(['route', id]);
    if (!cur.value) return null;
    const next: Route = { ...cur.value, stopRequest: { ...(info ?? {}), updatedAt: Date.now() } as any };
    await this.kv.set(['route', id], next);
    return next;
  }

  async createTrip(trip: Trip) {
    await this.kv.set(['trip', trip.id], trip);
  }
  async getTrip(id: string) {
    return (await this.kv.get<Trip>(['trip', id])).value ?? null;
  }
  async updateTrip(id: string, patch: Partial<Trip>): Promise<Trip | null> {
    const cur = await this.kv.get<Trip>(['trip', id]);
    if (!cur.value) return null;
    const next = { ...cur.value, ...patch };
    await this.kv.set(['trip', id], next);
    return next;
  }
  async listActiveTrips(): Promise<Trip[]> {
    const out: Trip[] = [];
    for await (const e of this.kv.list<Trip>({ prefix: ['trip'] })) {
      if (!e.value.endedAt) out.push(e.value);
    }
    return out;
  }

  async listProposals(routeId?: string): Promise<RouteEditProposal[]> {
    const out: RouteEditProposal[] = [];
    const prefix = routeId ? ['proposal_by_route', routeId] : ['proposal'];
    for await (const e of this.kv.list<RouteEditProposal>({ prefix })) out.push(e.value);
    return out;
  }
  async getProposal(id: string) {
    return (await this.kv.get<RouteEditProposal>(['proposal', id])).value ?? null;
  }
  async putProposal(p: RouteEditProposal) {
    await this.kv.atomic()
      .set(['proposal', p.id], p)
      .set(['proposal_by_route', p.routeId, p.id], p)
      .commit();
  }
  async updateProposal(id: string, patch: Partial<RouteEditProposal>): Promise<RouteEditProposal | null> {
    const cur = await this.kv.get<RouteEditProposal>(['proposal', id]);
    if (!cur.value) return null;
    const next = { ...cur.value, ...patch };
    await this.kv.atomic()
      .set(['proposal', id], next)
      .set(['proposal_by_route', next.routeId, next.id], next)
      .commit();
    return next;
  }

  async addDetour(d: Detour) {
    await this.kv.set(['detour', d.id], d);
  }

  async addIncident(incident: Incident) {
    await this.kv.atomic()
      .set(['incident', incident.id], incident)
      .set(['incident_by_route', incident.routeId, incident.id], incident)
      .commit();
  }
  async listIncidents(routeId?: string): Promise<Incident[]> {
    const out: Incident[] = [];
    const prefix = routeId ? ['incident_by_route', routeId] : ['incident'];
    for await (const e of this.kv.list<Incident>({ prefix })) out.push(e.value);
    return out;
  }
  async resolveIncident(id: string, by: string) {
    const cur = await this.kv.get<Incident>(['incident', id]);
    if (!cur.value) return;
    const next = { ...cur.value, resolved: true, resolvedBy: by, resolvedAt: Date.now() };
    await this.kv.atomic()
      .set(['incident', id], next)
      .set(['incident_by_route', next.routeId, id], next)
      .commit();
  }

  async addBusReport(report: BusReport) {
    await this.kv.atomic()
      .set(['busReport', report.id], report)
      .set(['busReport_by_route', report.routeId, report.id], report)
      .commit();
  }
  async listBusReports(routeId: string, limit = 20): Promise<BusReport[]> {
    const out: BusReport[] = [];
    for await (const e of this.kv.list<BusReport>({ prefix: ['busReport_by_route', routeId] })) out.push(e.value);
    return out.sort((a, b) => b.observedAt - a.observedAt).slice(0, limit);
  }
}

// ===== In-memory backend =====

class MemoryStore implements Store {
  private routes = new Map<string, Route>();
  private trips = new Map<string, Trip>();
  private proposals = new Map<string, RouteEditProposal>();
  private proposalsByRoute = new Map<string, Set<string>>();
  private detours = new Map<string, Detour>();
  private incidents = new Map<string, Incident>();
  private incidentsByRoute = new Map<string, Set<string>>();
  private busReports = new Map<string, BusReport>();
  private busReportsByRoute = new Map<string, Set<string>>();

  async listRoutes(): Promise<Route[]> {
    return [...this.routes.values()];
  }
  async getRoute(id: string): Promise<Route | null> {
    return this.routes.get(id) ?? null;
  }
  async putRoute(route: Route): Promise<void> {
    this.routes.set(route.id, route);
  }
  async updateRouteStopRequest(id: string, info: Route['stopRequest']): Promise<Route | null> {
    const cur = this.routes.get(id);
    if (!cur) return null;
    const next: Route = {
      ...cur,
      stopRequest: { ...(info ?? {}), updatedAt: Date.now() } as any,
    };
    this.routes.set(id, next);
    return next;
  }

  async createTrip(trip: Trip): Promise<void> {
    this.trips.set(trip.id, trip);
  }
  async getTrip(id: string): Promise<Trip | null> {
    return this.trips.get(id) ?? null;
  }
  async updateTrip(id: string, patch: Partial<Trip>): Promise<Trip | null> {
    const cur = this.trips.get(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.trips.set(id, next);
    return next;
  }
  async listActiveTrips(): Promise<Trip[]> {
    return [...this.trips.values()].filter((t) => !t.endedAt);
  }

  async listProposals(routeId?: string): Promise<RouteEditProposal[]> {
    if (routeId) {
      const ids = this.proposalsByRoute.get(routeId) ?? new Set();
      return [...ids].map((id) => this.proposals.get(id)!).filter(Boolean);
    }
    return [...this.proposals.values()];
  }
  async getProposal(id: string): Promise<RouteEditProposal | null> {
    return this.proposals.get(id) ?? null;
  }
  async putProposal(p: RouteEditProposal): Promise<void> {
    this.proposals.set(p.id, p);
    if (!this.proposalsByRoute.has(p.routeId)) {
      this.proposalsByRoute.set(p.routeId, new Set());
    }
    this.proposalsByRoute.get(p.routeId)!.add(p.id);
  }
  async updateProposal(id: string, patch: Partial<RouteEditProposal>): Promise<RouteEditProposal | null> {
    const cur = this.proposals.get(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.proposals.set(id, next);
    return next;
  }

  async addDetour(d: Detour): Promise<void> {
    this.detours.set(d.id, d);
  }

  async addIncident(incident: Incident): Promise<void> {
    this.incidents.set(incident.id, incident);
    if (!this.incidentsByRoute.has(incident.routeId)) {
      this.incidentsByRoute.set(incident.routeId, new Set());
    }
    this.incidentsByRoute.get(incident.routeId)!.add(incident.id);
  }
  async listIncidents(routeId?: string): Promise<Incident[]> {
    const all = routeId
      ? (this.incidentsByRoute.get(routeId) ?? new Set())
      : new Set(this.incidents.keys());
    return [...all].map((id) => this.incidents.get(id)!).filter(Boolean);
  }
  async resolveIncident(id: string, by: string): Promise<void> {
    const cur = this.incidents.get(id);
    if (!cur) return;
    this.incidents.set(id, {
      ...cur,
      resolved: true,
      resolvedBy: by,
      resolvedAt: Date.now(),
    });
  }

  async addBusReport(report: BusReport): Promise<void> {
    this.busReports.set(report.id, report);
    if (!this.busReportsByRoute.has(report.routeId)) {
      this.busReportsByRoute.set(report.routeId, new Set());
    }
    this.busReportsByRoute.get(report.routeId)!.add(report.id);
  }
  async listBusReports(routeId: string, limit = 20): Promise<BusReport[]> {
    const ids = this.busReportsByRoute.get(routeId) ?? new Set();
    const all = [...ids].map((id) => this.busReports.get(id)!).filter(Boolean);
    return all.sort((a, b) => b.observedAt - a.observedAt).slice(0, limit);
  }
}

// ===== Init + singleton =====

let _store: Store | null = null;
let _storeReady: Promise<Store> | null = null;

export async function initStore(): Promise<Store> {
  if (_store) return _store;
  if (_storeReady) return _storeReady;
  _storeReady = (async () => {
    const explicit = Deno.env.get('PORTAMI_STORE');
    let store: Store;

    if (explicit === 'memory') {
      console.log('[store] PORTAMI_STORE=memory → in-memory store');
      store = new MemoryStore();
    } else {
      // Try KV with a probe to verify it actually works.
      const path = Deno.env.get('PORTAMI_KV_PATH');
      try {
        console.log(`[store] Trying Deno KV (path=${path ?? 'default'})…`);
        const kv = await Deno.openKv(path);
        // CRITICAL: probe immediately to surface 'no KV attached' BEFORE
        // anything else uses the store. openKv() returns a Promise that
        // *rejects* when no KV is attached; if we never await a method,
        // the rejection becomes an unhandled error and kills the server.
        await kv.get(['__probe__']);
        console.log('[store] Deno KV ready');
        store = new KvStore(kv);
      } catch (e) {
        console.warn(
          `[store] Deno KV unavailable (${(e as Error).message}). ` +
            `Falling back to in-memory store. Data will NOT persist between restarts. ` +
            `For Deno Deploy: attach a KV database in the project dashboard.`,
        );
        store = new MemoryStore();
      }
    }

    _store = store;
    return store;
  })();
  return _storeReady;
}

export function getStore(): Store {
  if (!_store) {
    // initStore() must be called at startup. If we get here without it,
    // fall back to memory so we don't crash — log a loud warning.
    console.error(
      '[store] getStore() called before initStore() — using memory. This is a bug.',
    );
    _store = new MemoryStore();
  }
  return _store;
}

export function resetStore() {
  _store = null;
  _storeReady = null;
}

// ===== Convenience shims (delegate to the singleton) =====
// These keep the existing call sites working without rewriting.

export const listRoutes = () => getStore().listRoutes();
export const getRoute = (id: string) => getStore().getRoute(id);
export const putRoute = (route: Route) => getStore().putRoute(route);

export const createTrip = (trip: Trip) => getStore().createTrip(trip);
export const getTrip = (id: string) => getStore().getTrip(id);
export const updateTrip = (id: string, patch: Partial<Trip>) => getStore().updateTrip(id, patch);
export const listActiveTrips = () => getStore().listActiveTrips();

export const listProposals = (routeId?: string) => getStore().listProposals(routeId);
export const getProposal = (id: string) => getStore().getProposal(id);
export const putProposal = (p: RouteEditProposal) => getStore().putProposal(p);
export const updateProposal = (id: string, patch: Partial<RouteEditProposal>) =>
  getStore().updateProposal(id, patch);

export const addDetour = (d: Detour) => getStore().addDetour(d);

export const addIncident = (i: Incident) => getStore().addIncident(i);
export const listIncidents = (routeId?: string) => getStore().listIncidents(routeId);
export const resolveIncident = (id: string, by: string) => getStore().resolveIncident(id, by);

export const addBusReport = (r: BusReport) => getStore().addBusReport(r);
export const listBusReports = (routeId: string, limit?: number) => getStore().listBusReports(routeId, limit);
export const updateRouteStopRequest = (id: string, info: Route['stopRequest']) => getStore().updateRouteStopRequest(id, info);