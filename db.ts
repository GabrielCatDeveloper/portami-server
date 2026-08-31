// Pluggable persistence layer.
//
// Two backends:
//   - KvStore:    Deno KV (persistent, needs --unstable-kv and a KV
//                 attached on Deno Deploy)
//   - MemoryStore: in-process Map (no persistence across restarts,
//                 but always works — used as fallback)
//
// `getStore()` tries KV first. If that throws (e.g. on Deno Deploy
// without a KV attached), it logs a warning and falls back to memory.

import type { Route, RouteEditProposal, Trip, Detour } from './types.ts';

export type Store = {
  listRoutes(): Promise<Route[]>;
  getRoute(id: string): Promise<Route | null>;
  putRoute(route: Route): Promise<void>;

  createTrip(trip: Trip): Promise<void>;
  getTrip(id: string): Promise<Trip | null>;
  updateTrip(id: string, patch: Partial<Trip>): Promise<Trip | null>;
  listActiveTrips(): Promise<Trip[]>;

  listProposals(routeId?: string): Promise<RouteEditProposal[]>;
  getProposal(id: string): Promise<RouteEditProposal | null>;
  putProposal(p: RouteEditProposal): Promise<void>;
  updateProposal(id: string, patch: Partial<RouteEditProposal>): Promise<RouteEditProposal | null>;

  addDetour(d: Detour): Promise<void>;
};

// ===== Deno KV backend =====

function kvKeys() {
  return {
    route: (id: string) => ['route', id] as const,
    routesAll: () => ['route'] as const,
    trip: (id: string) => ['trip', id] as const,
    tripsAll: () => ['trip'] as const,
    proposal: (id: string) => ['proposal', id] as const,
    proposalsAll: () => ['proposal'] as const,
    proposalsByRoute: (routeId: string, id?: string) =>
      (id ? ['proposal_by_route', routeId, id] : ['proposal_by_route', routeId]) as [string, ...string[]],
    detour: (id: string) => ['detour', id] as const,
  };
}

class KvStore implements Store {
  constructor(private kv: Deno.Kv) {}

  async listRoutes(): Promise<Route[]> {
    const out: Route[] = [];
    for await (const e of this.kv.list<Route>({ prefix: kvKeys().routesAll() })) out.push(e.value);
    return out;
  }
  async getRoute(id: string) {
    return (await this.kv.get<Route>(kvKeys().route(id))).value ?? null;
  }
  async putRoute(route: Route) {
    await this.kv.set(kvKeys().route(route.id), route);
  }

  async createTrip(trip: Trip) {
    await this.kv.set(kvKeys().trip(trip.id), trip);
  }
  async getTrip(id: string) {
    return (await this.kv.get<Trip>(kvKeys().trip(id))).value ?? null;
  }
  async updateTrip(id: string, patch: Partial<Trip>): Promise<Trip | null> {
    const cur = await this.kv.get<Trip>(kvKeys().trip(id));
    if (!cur.value) return null;
    const next = { ...cur.value, ...patch };
    await this.kv.set(kvKeys().trip(id), next);
    return next;
  }
  async listActiveTrips(): Promise<Trip[]> {
    const out: Trip[] = [];
    for await (const e of this.kv.list<Trip>({ prefix: kvKeys().tripsAll() })) {
      if (!e.value.endedAt) out.push(e.value);
    }
    return out;
  }

  async listProposals(routeId?: string): Promise<RouteEditProposal[]> {
    const out: RouteEditProposal[] = [];
    const K = kvKeys();
    const prefix = routeId ? K.proposalsByRoute(routeId) : K.proposalsAll();
    for await (const e of this.kv.list<RouteEditProposal>({ prefix })) out.push(e.value);
    return out;
  }
  async getProposal(id: string) {
    return (await this.kv.get<RouteEditProposal>(kvKeys().proposal(id))).value ?? null;
  }
  async putProposal(p: RouteEditProposal) {
    const K = kvKeys();
    await this.kv.atomic()
      .set(K.proposal(p.id), p)
      .set(K.proposalsByRoute(p.routeId, p.id), p)
      .commit();
  }
  async updateProposal(id: string, patch: Partial<RouteEditProposal>) {
    const cur = await this.kv.get<RouteEditProposal>(kvKeys().proposal(id));
    if (!cur.value) return null;
    const next = { ...cur.value, ...patch };
    const K = kvKeys();
    await this.kv.atomic()
      .set(K.proposal(id), next)
      .set(K.proposalsByRoute(next.routeId, next.id), next)
      .commit();
    return next;
  }

  async addDetour(d: Detour) {
    await this.kv.set(kvKeys().detour(d.id), d);
  }
}

// ===== In-memory backend =====

class MemoryStore implements Store {
  private routes = new Map<string, Route>();
  private trips = new Map<string, Trip>();
  private proposals = new Map<string, RouteEditProposal>();
  private proposalsByRoute = new Map<string, Set<string>>(); // routeId -> set of proposalIds
  private detours = new Map<string, Detour>();

  async listRoutes(): Promise<Route[]> {
    return [...this.routes.values()];
  }
  async getRoute(id: string): Promise<Route | null> {
    return this.routes.get(id) ?? null;
  }
  async putRoute(route: Route): Promise<void> {
    this.routes.set(route.id, route);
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
}

// ===== Module-level singleton =====

let _store: Store | null = null;

export function getStore(): Store {
  if (_store) return _store;
  _store = createStore();
  return _store;
}

export function resetStore() {
  _store = null;
}

function createStore(): Store {
  const explicit = Deno.env.get('PORTAMI_STORE');
  if (explicit === 'memory') {
    console.log('[store] Using in-memory store (no persistence)');
    return new MemoryStore();
  }
  if (explicit === 'kv') {
    return createKvStoreSync();
  }
  // Default: try KV, fall back to memory
  try {
    return createKvStoreSync();
  } catch (e) {
    console.warn(
      `[store] Deno.openKv failed (${(e as Error).message}). ` +
        `Falling back to in-memory store. ` +
        `For Deno Deploy: attach a KV database in the dashboard. ` +
        `For self-hosted: pass PORTAMI_KV_PATH or PORTAMI_STORE=memory.`,
    );
    return new MemoryStore();
  }
}

function createKvStoreSync(): Store {
  const path = Deno.env.get('PORTAMI_KV_PATH') ?? undefined;
  // Note: this is synchronous-feeling because openKv returns a Promise,
  // but the wrapper hides that by lazily opening on first use.
  const kvPromise = Deno.openKv(path);
  // We need an eagerly-available handle, so resolve immediately.
  // To do that without making getStore async, wrap in a "lazy proxy".
  return new ProxyKvStore(kvPromise);
}

class ProxyKvStore implements Store {
  private kv: Deno.Kv | null = null;
  constructor(private kvPromise: Promise<Deno.Kv>) {}

  private async get(): Promise<Deno.Kv> {
    if (!this.kv) {
      this.kv = await this.kvPromise;
      console.log(`[store] Deno KV ready (path=${Deno.env.get('PORTAMI_KV_PATH') ?? 'default'})`);
    }
    return this.kv;
  }

  async listRoutes(): Promise<Route[]> {
    const kv = await this.get();
    const out: Route[] = [];
    for await (const e of kv.list<Route>({ prefix: ['route'] })) out.push(e.value);
    return out;
  }
  async getRoute(id: string): Promise<Route | null> {
    const kv = await this.get();
    return (await kv.get<Route>(['route', id])).value ?? null;
  }
  async putRoute(route: Route): Promise<void> {
    const kv = await this.get();
    await kv.set(['route', route.id], route);
  }

  async createTrip(trip: Trip): Promise<void> {
    const kv = await this.get();
    await kv.set(['trip', trip.id], trip);
  }
  async getTrip(id: string): Promise<Trip | null> {
    const kv = await this.get();
    return (await kv.get<Trip>(['trip', id])).value ?? null;
  }
  async updateTrip(id: string, patch: Partial<Trip>): Promise<Trip | null> {
    const kv = await this.get();
    const cur = await kv.get<Trip>(['trip', id]);
    if (!cur.value) return null;
    const next = { ...cur.value, ...patch };
    await kv.set(['trip', id], next);
    return next;
  }
  async listActiveTrips(): Promise<Trip[]> {
    const kv = await this.get();
    const out: Trip[] = [];
    for await (const e of kv.list<Trip>({ prefix: ['trip'] })) {
      if (!e.value.endedAt) out.push(e.value);
    }
    return out;
  }

  async listProposals(routeId?: string): Promise<RouteEditProposal[]> {
    const kv = await this.get();
    const out: RouteEditProposal[] = [];
    const prefix = routeId ? ['proposal_by_route', routeId] : ['proposal'];
    for await (const e of kv.list<RouteEditProposal>({ prefix })) out.push(e.value);
    return out;
  }
  async getProposal(id: string): Promise<RouteEditProposal | null> {
    const kv = await this.get();
    return (await kv.get<RouteEditProposal>(['proposal', id])).value ?? null;
  }
  async putProposal(p: RouteEditProposal): Promise<void> {
    const kv = await this.get();
    await kv.atomic()
      .set(['proposal', p.id], p)
      .set(['proposal_by_route', p.routeId, p.id], p)
      .commit();
  }
  async updateProposal(id: string, patch: Partial<RouteEditProposal>): Promise<RouteEditProposal | null> {
    const kv = await this.get();
    const cur = await kv.get<RouteEditProposal>(['proposal', id]);
    if (!cur.value) return null;
    const next = { ...cur.value, ...patch };
    await kv.atomic()
      .set(['proposal', id], next)
      .set(['proposal_by_route', next.routeId, next.id], next)
      .commit();
    return next;
  }

  async addDetour(d: Detour): Promise<void> {
    const kv = await this.get();
    await kv.set(['detour', d.id], d);
  }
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
export const updateProposal = (id: string, patch: Partial<RouteEditProposal>) => getStore().updateProposal(id, patch);

export const addDetour = (d: Detour) => getStore().addDetour(d);