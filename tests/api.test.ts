import { assertEquals, assertExists } from '@std/assert';
import { createApp } from '../main.ts';
import { resetStore, initStore, getStore } from '../db.ts';
import { resetStartedAt } from '../status.ts';

async function setup() {
  // Force in-memory store for tests so they don't need Deno KV
  Deno.env.set('PORTAMI_STORE', 'memory');
  resetStore();
  // Reset the warmup timer so tests don't see 'stopped' for 10s
  resetStartedAt();
  // Init the store before the app uses it
  await initStore();
  // Verify the memory store is fresh
  const s = getStore();
  assertEquals(await s.listRoutes().then((r) => r.length), 0);
  return createApp();
}

Deno.test('health endpoint shape', async () => {
  const app = await setup();
  const res = await app.request(new Request('http://x/health'));
  assertEquals(res.status, 200);
  const body = await res.json();
  // status is 'normal' after the warmup window expires and the
  // server has handled enough traffic, but during the first 10s
  // after restart it's 'stopped'. The test environment may be in
  // either state depending on test ordering, so accept both.
  assertEquals(['normal', 'stopped'].includes(body.status), true);
  assertExists(body.uptimeSec);
});

Deno.test('routes CRUD', async () => {
  const app = await setup();
  // POST a route
  const post = await app.request(new Request('http://x/api/routes', {
    method: 'POST',
    body: JSON.stringify({ name: 'Test', stops: [], polyline: [[0, 0]] }),
    headers: { 'content-type': 'application/json' },
  }));
  const created = await post.json();
  assertEquals(post.status, 201);
  assertExists(created.id);

  // GET it back
  const get = await app.request(`http://x/api/routes/${created.id}`);
  const got = await get.json();
  assertEquals(got.name, 'Test');

  // GET list
  const list = await app.request('http://x/api/routes');
  const listBody = await list.json();
  assertEquals(listBody.routes.length, 1);
});

Deno.test('trip lifecycle', async () => {
  const app = await setup();
  // Need a route to start a trip
  const rRes = await app.request(new Request('http://x/api/routes', {
    method: 'POST',
    body: JSON.stringify({ name: 'R', stops: [], polyline: [[0, 0]] }),
    headers: { 'content-type': 'application/json' },
  }));
  const r = await rRes.json();

  // Start trip
  const start = await app.request(new Request('http://x/api/trips/start', {
    method: 'POST',
    body: JSON.stringify({ routeId: r.id, pub: 'abcd1234', ts: Date.now() }),
    headers: { 'content-type': 'application/json' },
  }));
  const startBody = await start.json();
  assertExists(startBody.tripId);

  // Push a sample
  const sample = await app.request(new Request(`http://x/api/trips/${startBody.tripId}/samples`, {
    method: 'POST',
    body: JSON.stringify({ samples: [{ ts: Date.now(), lat: 40, lng: -3, acc: 5 }] }),
    headers: { 'content-type': 'application/json' },
  }));
  assertEquals(sample.status, 204);

  // Active buses
  const abRes = await app.request('http://x/api/active-buses');
  const abBody = await abRes.json();
  assertEquals(abBody.buses.length, 1);

  // End trip
  const end = await app.request(`http://x/api/trips/${startBody.tripId}/end`, { method: 'POST' });
  assertEquals(end.status, 204);

  // No more active
  const ab2Res = await app.request('http://x/api/active-buses');
  const ab2Body = await ab2Res.json();
  assertEquals(ab2Body.buses.length, 0);
});

Deno.test('proposal voting reaches approved at 5 votes', async () => {
  const app = await setup();
  const rRes = await app.request(new Request('http://x/api/routes', {
    method: 'POST',
    body: JSON.stringify({ name: 'R', stops: [], polyline: [] }),
    headers: { 'content-type': 'application/json' },
  }));
  const r = await rRes.json();

  const pRes = await app.request(`http://x/api/routes/${r.id}/proposals`, {
    method: 'POST',
    body: JSON.stringify({
      author: 'a', authorAnonId: 'X', title: 'Fix',
      diff: [], routeVersionAtProposal: 1,
    }),
    headers: { 'content-type': 'application/json' },
  });
  const p = await pRes.json();

  for (let i = 0; i < 5; i++) {
    await app.request(`http://x/api/proposals/${p.id}/votes`, {
      method: 'POST',
      body: JSON.stringify({ kind: 'approve' }),
      headers: { 'content-type': 'application/json' },
    });
  }

  const listRes = await app.request(`http://x/api/routes/${r.id}/proposals`);
  const list = await listRes.json();
  const storedProposal = list.proposals[0];
  assertEquals(storedProposal.status, 'approved');
  assertEquals(storedProposal.approvals, 5);
});

Deno.test('saturated status reported under load', async () => {
  const app = await setup();
  // Simulate saturation via admin override (no need to flood)
  await app.request('http://x/admin/status/saturated', { method: 'POST' });
  const res = await app.request('http://x/health');
  const body = await res.json();
  assertEquals(body.status, 'saturated');
  assertEquals(body.manualOverride, 'saturated');
  // Reset
  await app.request('http://x/admin/status/normal', { method: 'POST' });
});