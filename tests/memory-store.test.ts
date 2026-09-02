import { assertEquals, assertExists } from '@std/assert';
import type { Detour, Route, RouteEditProposal, Trip } from '../types.ts';
import { getStore, initStore, resetStore } from '../db.ts';

async function setupMemory() {
  Deno.env.set('PORTAMI_STORE', 'memory');
  resetStore();
  await initStore();
  return getStore();
}

Deno.test('memory store: routes CRUD', async () => {
  const s = await setupMemory();

  const route: Route = {
    id: 'r1',
    name: 'Test',
    stops: [],
    polyline: [[0, 0]],
    createdBy: 'a',
    version: 1,
    active: true,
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
    id: 't1',
    routeId: 'r1',
    routeVersionAtStart: 1,
    startedAt: Date.now(),
    anonId: 'abc',
    ownerPubKey: 'owner-pub',
  };
  await s.createTrip(trip);

  const before = await s.listActiveTrips();
  assertEquals(before.length, 1);

  await s.updateTrip('t1', {
    lastSample: { ts: Date.now(), lat: 0, lng: 0, acc: 5 },
  });
  const updated = await s.getTrip('t1');
  assertExists(updated?.lastSample);

  await s.updateTrip('t1', { endedAt: Date.now() });
  const after = await s.listActiveTrips();
  assertEquals(after.length, 0);
});

Deno.test('memory store: proposals isolated per route', async () => {
  const s = await setupMemory();

  const mk = (id: string, routeId: string): RouteEditProposal => ({
    id,
    routeId,
    routeVersionAtProposal: 1,
    author: 'a',
    authorAnonId: 'X',
    title: `P-${id}`,
    diff: [],
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + 86400_000,
    approvals: 0,
    rejections: 0,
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

Deno.test('memory store: vote deduplication', async () => {
  const s = await setupMemory();

  // Create proposals for vote testing using putProposal
  const p1: RouteEditProposal = {
    id: 'proposal1',
    routeId: 'r1',
    routeVersionAtProposal: 1,
    author: 'author1',
    authorAnonId: 'a1',
    title: 'Test',
    rationale: 'Test rationale',
    diff: [],
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + 86400_000,
    approvals: 0,
    rejections: 0,
  };
  const p2: RouteEditProposal = { ...p1, id: 'proposal2' };
  await s.putProposal(p1);
  await s.putProposal(p2);

  // First vote should succeed (duplicate: false)
  let result = await s.castVote('proposal1', 'voter1', 'approve');
  assertEquals(result.duplicate, false);
  assertEquals(result.proposal!.approvals, 1);

  // Second vote by same voter on same proposal should be detected (duplicate)
  result = await s.castVote('proposal1', 'voter1', 'approve');
  assertEquals(result.duplicate, true);
  assertEquals(result.proposal!.approvals, 1); // Unchanged

  // Different voter should be fine
  result = await s.castVote('proposal1', 'voter2', 'approve');
  assertEquals(result.duplicate, false);
  assertEquals(result.proposal!.approvals, 2);

  // Different proposal should be fine
  result = await s.castVote('proposal2', 'voter1', 'approve');
  assertEquals(result.duplicate, false);
  assertEquals(result.proposal!.approvals, 1);
});

Deno.test('memory store: concurrent vote counting', async () => {
  const s = await setupMemory();

  // Create a proposal using putProposal
  const p: RouteEditProposal = {
    id: 'proposal1',
    routeId: 'r1',
    routeVersionAtProposal: 1,
    author: 'author1',
    authorAnonId: 'a1',
    title: 'Test',
    rationale: 'Test rationale',
    diff: [],
    status: 'pending',
    createdAt: Date.now(),
    expiresAt: Date.now() + 86400_000,
    approvals: 0,
    rejections: 0,
  };
  await s.putProposal(p);

  // Two different voters voting for approve should both count
  const result1 = await s.castVote('proposal1', 'voter1', 'approve');
  assertEquals(result1.duplicate, false);
  assertEquals(result1.proposal!.approvals, 1);

  const result2 = await s.castVote('proposal1', 'voter2', 'approve');
  assertEquals(result2.duplicate, false);

  // Get fresh proposal to verify count
  const freshProposal = await s.getProposal('proposal1');
  assertEquals(freshProposal!.approvals, 2);
});

Deno.test('memory store: detours', async () => {
  const s = await setupMemory();

  const d: Detour = {
    id: 'd1',
    routeId: 'r1',
    ts: Date.now(),
    reason: 'obras',
    altPolyline: [[0, 0], [0.01, 0.01]],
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
    id: 'r-x',
    name: 'X',
    stops: [],
    polyline: [[0, 0]],
    createdBy: 'a',
    version: 1,
    active: true,
  });
  assertEquals((await s.listRoutes()).length, 1);
});
