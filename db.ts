// Deno KV-backed persistence. Single-file DB, atomic ops, perfect for
// this app's scale. Replace with Postgres + Redis later if needed.

import type { Route, RouteEditProposal, Trip, Detour } from './types.ts';

let kv: Deno.Kv | null = null;

export async function getKv(): Promise<Deno.Kv> {
  if (kv) return kv;
  const path = Deno.env.get('PORTAMI_KV_PATH') ?? './data/portami.db';
  kv = await Deno.openKv(path);
  return kv;
}

// Keys
const K = {
  route: (id: string) => ['route', id],
  routesAll: () => ['route'],
  trip: (id: string) => ['trip', id],
  tripsAll: () => ['trip'],
  proposal: (id: string) => ['proposal', id],
  proposalsAll: () => ['proposal'],
  proposalsByRoute: (routeId: string, id?: string) =>
    id ? ['proposal_by_route', routeId, id] : ['proposal_by_route', routeId],
  detour: (id: string) => ['detour', id],
};

// ===== Routes =====

export async function listRoutes(): Promise<Route[]> {
  const kv = await getKv();
  const out: Route[] = [];
  for await (const entry of kv.list<Route>({ prefix: K.routesAll() })) out.push(entry.value);
  return out;
}

export async function getRoute(id: string): Promise<Route | null> {
  const kv = await getKv();
  const r = await kv.get<Route>(K.route(id));
  return r.value ?? null;
}

export async function putRoute(route: Route): Promise<void> {
  const kv = await getKv();
  await kv.atomic().set(K.route(route.id), route).commit();
}

// ===== Trips =====

export async function createTrip(trip: Trip): Promise<void> {
  const kv = await getKv();
  await kv.atomic().set(K.trip(trip.id), trip).commit();
}

export async function getTrip(id: string): Promise<Trip | null> {
  const kv = await getKv();
  const t = await kv.get<Trip>(K.trip(id));
  return t.value ?? null;
}

export async function updateTrip(id: string, patch: Partial<Trip>): Promise<Trip | null> {
  const kv = await getKv();
  const cur = await kv.get<Trip>(K.trip(id));
  if (!cur.value) return null;
  const next: Trip = { ...cur.value, ...patch };
  await kv.set(K.trip(id), next);
  return next;
}

export async function listActiveTrips(): Promise<Trip[]> {
  const kv = await getKv();
  const out: Trip[] = [];
  for await (const entry of kv.list<Trip>({ prefix: K.tripsAll() })) {
    if (!entry.value.endedAt) out.push(entry.value);
  }
  return out;
}

// ===== Proposals =====

export async function listProposals(routeId?: string): Promise<RouteEditProposal[]> {
  const kv = await getKv();
  const out: RouteEditProposal[] = [];
  if (routeId) {
    for await (const entry of kv.list<RouteEditProposal>({ prefix: K.proposalsByRoute(routeId) })) out.push(entry.value);
  } else {
    for await (const entry of kv.list<RouteEditProposal>({ prefix: K.proposalsAll() })) out.push(entry.value);
  }
  return out;
}

export async function getProposal(id: string): Promise<RouteEditProposal | null> {
  const kv = await getKv();
  const p = await kv.get<RouteEditProposal>(K.proposal(id));
  return p.value ?? null;
}

export async function putProposal(p: RouteEditProposal): Promise<void> {
  const kv = await getKv();
  await kv.atomic()
    .set(K.proposal(p.id), p)
    .set(K.proposalsByRoute(p.routeId, p.id), p)
    .commit();
}

export async function updateProposal(id: string, patch: Partial<RouteEditProposal>): Promise<RouteEditProposal | null> {
  const kv = await getKv();
  const cur = await kv.get<RouteEditProposal>(K.proposal(id));
  if (!cur.value) return null;
  const next = { ...cur.value, ...patch };
  await kv.atomic()
    .set(K.proposal(id), next)
    .set(K.proposalsByRoute(next.routeId, next.id), next)
    .commit();
  return next;
}

// ===== Detours =====

export async function addDetour(d: Detour): Promise<void> {
  const kv = await getKv();
  await kv.set(K.detour(d.id), d);
}

export async function listDetours(routeId?: string): Promise<Detour[]> {
  const kv = await getKv();
  const out: Detour[] = [];
  for await (const entry of kv.list<Detour>({ prefix: ['detour'] })) {
    if (!routeId || entry.value.routeId === routeId) out.push(entry.value);
  }
  return out;
}