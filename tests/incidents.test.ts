import { assertEquals, assertExists } from '@std/assert';
import type { Incident } from '../types.ts';
import { getStore, initStore, resetStore } from '../db.ts';

async function setupMemory() {
  Deno.env.set('PORTAMI_STORE', 'memory');
  resetStore();
  await initStore();
  return getStore();
}

Deno.test('incidents: add and list by route', async () => {
  const s = await setupMemory();

  const i1: Incident = {
    id: 'i1',
    routeId: 'rA',
    kind: 'cancellation',
    reason: 'manifestación',
    reportedBy: 'alice',
    ts: Date.now(),
    resolved: false,
  };
  const i2: Incident = {
    id: 'i2',
    routeId: 'rB',
    kind: 'delay',
    reason: 'accidente',
    reportedBy: 'bob',
    ts: Date.now(),
    resolved: false,
  };
  await s.addIncident(i1);
  await s.addIncident(i2);

  const a = await s.listIncidents('rA');
  assertEquals(a.length, 1);
  assertEquals(a[0].id, 'i1');

  const b = await s.listIncidents('rB');
  assertEquals(b.length, 1);
  assertEquals(b[0].id, 'i2');

  const all = await s.listIncidents();
  assertEquals(all.length, 2);
});

Deno.test('incidents: resolve marks incident as resolved', async () => {
  const s = await setupMemory();
  await s.addIncident({
    id: 'i1',
    routeId: 'rA',
    kind: 'delay',
    reason: 'test',
    reportedBy: 'x',
    ts: Date.now(),
    resolved: false,
  });

  await s.resolveIncident('i1', 'admin');

  const all = await s.listIncidents();
  const inc = all.find((i) => i.id === 'i1');
  assertExists(inc);
  assertEquals(inc.resolved, true);
  assertEquals(inc.resolvedBy, 'admin');
  assertExists(inc.resolvedAt);
});
