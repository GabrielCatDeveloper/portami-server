import { assertEquals, assertExists } from '@std/assert';
import type { Route, RouteEditProposal, Trip, Detour } from '../types.ts';
import { getStore, resetStore, initStore } from '../db.ts';

async function setupMemory() {
  Deno.env.set('PORTAMI_STORE', 'memory');
  resetStore();
  await initStore();
  return getStore();
}

Deno.test('memory store: routes CRUD', async () => {
  const s = await setupMemory();

  const route: Route = {
    id: 'r1', name: 'Test', stops: [], polyline: [[0, 0]],
    createdBy: 'a', version: 1, active: true,
  };
  await s.putRoute(route);

  const got = await s.getRoute('r1');
  assertExists(got);
  assertEquals(got.name, 'Test');

  const list = await s.listRoutes();
  assertEquals(list.length, 1);
});

Deno.test('memory store: trip lifecycle', async () => {
  const s = await setupMemory();

  const trip: Trip = {
    id: 't1', routeId: 'r1', routeVersionAtStart: 1,
    startedAt: Date.now(), anonId: 'abc',
  };
  await s.createTrip(trip);

  const before = await s.listActiveTrips();
  assertEquals(before.length, 1);

  await s.updateTrip('t1', { lastSample: { ts: Date.now(), lat: 0, lng: 0, acc: 5 } });
  const updated = await s.getTrip('t1');
  assertExists(updated?.lastSample);

  await s.updateTrip('t1', { endedAt: Date.now() });
  const after = await s.listActiveTrips();
  assertEquals(after.length, 0);
});

Deno.test('memory store: proposals isolated per route', async () => {
  const s = await setupMemory();

  const mk = (id: string, routeId: string): RouteEditProposal => ({
    id, routeId, routeVersionAtProposal: 1,
    author: 'a', authorAnonId: 'X', title: `P-${id}`,
    diff: [], status: 'pending',
    createdAt: Date.now(), expiresAt: Date.now() + 86400_000,
    approvals: 0, rejections: 0,
  });

  await s.putProposal(mk('p1', 'rA'));
  await s.putProposal(mk('p2', 'rA'));
  await s.putProposal(mk('p3', 'rB'));

  const forA = await s.listProposals('rA');
  assertEquals(forA.length, 2);

  const forB = await s.listProposals('rB');
  assertEquals(forB.length, 1);

  const all = await s.listProposals();
  assertEquals(all.length, 3);
});

Deno.test('memory store: detours', async () => {
  const s = await setupMemory();

  const d: Detour = {
    id: 'd1', routeId: 'r1', ts: Date.now(),
    reason: 'obras', altPolyline: [[0, 0], [0.01, 0.01]],
    reporter: 'a',
  };
  await s.addDetour(d);
});

Deno.test('fallback to memory when KV unavailable (simulating Deno Deploy)', async () => {
  // Simulate "no KV attached" by opening KV with a bad path that
  // cannot be created. The openKv promise must reject; our probe
  // catches that and falls back.
  Deno.env.delete('PORTAMI_STORE');
  Deno.env.set('PORTAMI_KV_PATH', '/this/path/does/not/exist/kv.db');
  resetStore();
  // Must not throw — should silently fall back.
  const s = await initStore();
  // It must be usable even though KV failed
  await s.putRoute({
    id: 'r-x', name: 'X', stops: [], polyline: [[0, 0]],
    createdBy: 'a', version: 1, active: true,
  });
  assertEquals((await s.listRoutes()).length, 1);
});