import { assertEquals, assertExists } from '@std/assert';
import { planJourney } from '../journey.ts';
import type { LatLng } from '../types.ts';
import { initStore, listRoutes, putRoute, resetStore } from '../db.ts';
import { seedRoutes } from '../seed.ts';

async function setupWithSeed() {
  Deno.env.set('PORTAMI_STORE', 'memory');
  resetStore();
  await initStore();
  // Seed if empty (in-memory store loses between tests)
  if ((await listRoutes()).length === 0) {
    for (const r of seedRoutes) await putRoute(r);
  }
}

Deno.test('journey planner: end-to-end via the same route', async () => {
  await setupWithSeed();

  const from: LatLng = { lat: 40.4170, lng: -3.7035 }; // Sol
  const to: LatLng = { lat: 40.4067, lng: -3.6907 }; // Atocha
  const res = await planJourney({ from, to, maxBoardings: 2 });
  console.log('journeys found:', res.journeys.length);
  for (const j of res.journeys) {
    console.log(
      '  journey:',
      j.boardings,
      'boardings,',
      j.steps.map((s) =>
        s.kind === 'ride'
          ? `${s.routeId}:${s.fromStopId}->${s.toStopId}`
          : 'walk'
      ).join(', '),
    );
  }
  // Metro L1 has Sol → Atocha as adjacent stops
  const found = res.journeys.find((j) =>
    j.steps.some((s) =>
      s.kind === 'ride' && s.routeId === 'r-madrid-1' &&
      s.fromStopId === 's4' && s.toStopId === 's5'
    )
  );
  assertExists(found, 'expected a direct Metro L1 ride from Sol to Atocha');
  assertEquals(found!.boardings, 1, 'one boarding, no transfers');
  // No running required for a direct ride
  assertEquals(found!.maxRequiredWalkSpeedMs, 0);
});

Deno.test('journey planner: respects maxBoardings and orders by transfers', async () => {
  await setupWithSeed();
  const from: LatLng = { lat: 40.4194, lng: -3.6931 }; // Cibeles
  const to: LatLng = { lat: 40.4935, lng: -3.5668 }; // Airport T1
  const res = await planJourney({ from, to, maxBoardings: 4 });
  // All returned journeys should respect the cap
  for (const j of res.journeys) {
    assertEquals(
      j.boardings <= 4,
      true,
      `journey exceeds maxBoardings: ${j.boardings}`,
    );
  }
  // Sorted by boardings first, then arrival time
  for (let i = 1; i < res.journeys.length; i++) {
    if (res.journeys[i].boardings === res.journeys[i - 1].boardings) {
      assertEquals(
        res.journeys[i].arriveByUtc >= res.journeys[i - 1].arriveByUtc,
        true,
        'not sorted by arrival time within same boardings',
      );
    } else {
      assertEquals(
        res.journeys[i].boardings >= res.journeys[i - 1].boardings,
        true,
        'not sorted by boardings',
      );
    }
  }
});

Deno.test('journey planner: filters by vehicleKinds (no trains when only bus)', async () => {
  await setupWithSeed();
  const from: LatLng = { lat: 41.3874, lng: 2.1686 }; // Plaça Catalunya
  const to: LatLng = { lat: 41.7200, lng: 1.8200 }; // Manresa
  const busOnly = await planJourney({
    from,
    to,
    vehicleKinds: ['bus'],
    maxBoardings: 4,
  });
  for (const j of busOnly.journeys) {
    for (const s of j.steps) {
      if (s.kind === 'ride') {
        assertEquals(
          s.vehicleKind !== 'train',
          true,
          'train ride present with bus filter',
        );
      }
    }
  }
});

Deno.test('journey planner: returns empty when no candidates within walk radius', async () => {
  await setupWithSeed();
  // Pick two points 1000 km apart
  const from: LatLng = { lat: 40.4170, lng: -3.7035 };
  const to: LatLng = { lat: 48.8566, lng: 2.3522 }; // Paris
  const res = await planJourney({ from, to, walkRadiusM: 100 });
  assertEquals(res.journeys.length, 0, 'should find no journeys when too far');
});
