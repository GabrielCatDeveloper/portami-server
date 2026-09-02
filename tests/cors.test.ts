// ============================================================
// CORS middleware tests
//
// The PWA is hosted at https://gabrielcatdeveloper.github.io (and
// other origins). Before this middleware existed, the browser
// blocked every API call with "No 'Access-Control-Allow-Origin'
// header is present on the requested resource".
// ============================================================
import { assertEquals, assertExists } from '@std/assert';
import { createApp } from '../main.ts';
import { initStore, resetStore } from '../db.ts';
import { resetStartedAt } from '../status.ts';

async function setup() {
  Deno.env.set('PORTAMI_STORE', 'memory');
  // Make sure CORS_ORIGINS env is empty during tests so the
  // DEFAULT_CORS_ORIGINS list is used (predictable in CI).
  Deno.env.delete('CORS_ORIGINS');
  resetStore();
  resetStartedAt();
  await initStore();
  return createApp();
}

const GH_PAGES_ORIGIN = 'https://gabrielcatdeveloper.github.io';
const LOCAL_ORIGIN = 'http://localhost:5173';
const EVIL_ORIGIN = 'https://evil.example';

Deno.test('CORS: preflight OPTIONS from GitHub Pages origin returns 204 + Access-Control-Allow-Origin', async () => {
  const app = await setup();
  const res = await app.request(
    new Request('http://x/api/trips/start', {
      method: 'OPTIONS',
      headers: {
        Origin: GH_PAGES_ORIGIN,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers':
          'content-type, x-portami-sig, x-portami-pub, x-portami-nonce, x-portami-ts',
      },
    }),
  );
  // Hono's cors() responds 204 No Content for preflights.
  assertEquals(res.status, 204);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), GH_PAGES_ORIGIN);
  assertEquals(
    res.headers.get('Access-Control-Allow-Methods')?.includes('POST'),
    true,
  );
  // All signed-envelope headers must be allowed on the preflight
  const allowed = res.headers.get('Access-Control-Allow-Headers') ?? '';
  for (
    const h of [
      'x-portami-sig',
      'x-portami-pub',
      'x-portami-nonce',
      'x-portami-ts',
      'content-type',
    ]
  ) {
    assertEquals(
      allowed.toLowerCase().includes(h),
      true,
      `expected ${h} in allowed headers`,
    );
  }
});

Deno.test('CORS: preflight from localhost dev origin works too', async () => {
  const app = await setup();
  const res = await app.request(
    new Request('http://x/api/routes', {
      method: 'OPTIONS',
      headers: {
        Origin: LOCAL_ORIGIN,
        'Access-Control-Request-Method': 'GET',
      },
    }),
  );
  assertEquals(res.status, 204);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), LOCAL_ORIGIN);
});

Deno.test('CORS: actual GET response includes Access-Control-Allow-Origin for allowed origin', async () => {
  const app = await setup();
  const res = await app.request(
    new Request('http://x/api/routes', {
      headers: { Origin: GH_PAGES_ORIGIN },
    }),
  );
  assertEquals(res.status, 200);
  assertEquals(res.headers.get('Access-Control-Allow-Origin'), GH_PAGES_ORIGIN);
});

Deno.test('CORS: disallowed origin gets a fallback origin (not "*", not the request origin)', async () => {
  const app = await setup();
  const res = await app.request(
    new Request('http://x/api/routes', { headers: { Origin: EVIL_ORIGIN } }),
  );
  // We still return 200 (CORS is enforced by the BROWSER, not the
  // server). The browser will refuse to expose the response to JS
  // because the response's Allow-Origin won't match the request's
  // Origin. We respond with the first allowed origin so the dev
  // header stays consistent and curl-based monitoring still works.
  assertEquals(res.status, 200);
  const aco = res.headers.get('Access-Control-Allow-Origin');
  assertExists(aco);
  assertEquals(aco !== EVIL_ORIGIN, true, 'evil origin must NOT be reflected');
  assertEquals(aco !== '*', true, 'we never emit a wildcard');
});

Deno.test('CORS: CORS_ORIGINS env var replaces the default allow-list', async () => {
  Deno.env.set('CORS_ORIGINS', 'https://my-staging.example');
  try {
    resetStore();
    resetStartedAt();
    await initStore();
    const app = createApp();

    // Allowed origin from env.
    const ok = await app.request(
      new Request('http://x/api/routes', {
        headers: { Origin: 'https://my-staging.example' },
      }),
    );
    assertEquals(
      ok.headers.get('Access-Control-Allow-Origin'),
      'https://my-staging.example',
    );

    // Previously-allowed default origin is now rejected (fallback).
    const gh = await app.request(
      new Request('http://x/api/routes', {
        headers: { Origin: GH_PAGES_ORIGIN },
      }),
    );
    assertEquals(
      gh.headers.get('Access-Control-Allow-Origin'),
      'https://my-staging.example',
    );
    assertEquals(
      gh.headers.get('Access-Control-Allow-Origin') !== GH_PAGES_ORIGIN,
      true,
    );
  } finally {
    Deno.env.delete('CORS_ORIGINS');
  }
});
