// Main HTTP server (Hono on Deno).
//
// Endpoints mirror what the app expects (see mocks/handlers.ts in the
// portami app). Keep them in sync when adding new ones.

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  addBusReport,
  addDetour,
  addIncident,
  castVote,
  createTrip,
  getIncident,
  getProposal,
  getRoute,
  getTrip,
  initStore,
  listActiveTrips,
  listBusReports,
  listIncidents,
  listProposals,
  listRoutes,
  putProposal,
  putRoute,
  resolveIncident,
  updateRouteStopRequest,
  updateTrip,
} from './db.ts';
import { seedRoutes } from './seed.ts';
import type {
  GPSSample,
  Incident,
  JourneyPlanRequest,
  LatLng,
  Route,
  RouteEditProposal,
  StopRequestInfo,
} from './types.ts';
import { planJourney } from './journey.ts';
import {
  beginRequest,
  currentStatus,
  endRequest,
  getManualStatus,
  getStartedAt,
  metricsSnapshot,
  resetStartedAt,
  setManualStatus,
} from './status.ts';
import { broadcastSample, broadcastTripEnded, handleConnection } from './ws.ts';
import { verifySignedEnvelope } from './auth.ts';
import { distanceToPolyline } from './geo/distance.ts';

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

// ===== Rate Limiting =====

interface RateLimitEntry {
  count: number;
  resetAt: number;
}
const rateLimitByIP = new Map<string, RateLimitEntry>();
// Reserved for future pubkey rate limiting when writes require auth
const rateLimitByPub = new Map<string, RateLimitEntry>();

const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute
const RATE_LIMIT_MAX_IP = 60; // per IP per window
const RATE_LIMIT_MAX_PUB = 20; // per public key for authenticated writes
// Reserved for future use when writes require auth
const _RATE_LIMIT_MAX_PUB = 20; // per pubkey per window (stricter for mutations)

function rateLimitCheck(
  key: string,
  limit: number,
  store: Map<string, RateLimitEntry>,
): { allowed: boolean; remaining: number; retryAfterSec: number } {
  const now = Date.now();
  let entry = store.get(key);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS };
    store.set(key, entry);
  }
  entry.count++;
  const remaining = Math.max(0, limit - entry.count);
  const retryAfterSec = Math.ceil((entry.resetAt - now) / 1000);
  return { allowed: entry.count <= limit, remaining, retryAfterSec };
}

function rateLimitHeaders(
  h: Headers,
  remaining: number,
  retryAfterSec: number,
): Headers {
  h.set('X-RateLimit-Remaining', String(remaining));
  h.set('Retry-After', String(retryAfterSec));
  return h;
}

// ===== Security Headers =====

function securityHeaders(res: Response): Response {
  const h = new Headers(res.headers);
  h.set('X-Content-Type-Options', 'nosniff');
  h.set('X-Frame-Options', 'DENY');
  h.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  h.set('Permissions-Policy', 'geolocation=(self), microphone=(), camera=()');
  // CSP: restrictive but allows unpkg for leaflet
  h.set(
    'Content-Security-Policy',
    "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' https://unpkg.com; " +
      "style-src 'self' 'unsafe-inline' https://unpkg.com; " +
      "img-src 'self' data: https://*.tile.openstreetmap.org https://*.tile.osm.org https://unpkg.com; " +
      "connect-src 'self' https://*.tile.openstreetmap.org https://*.tile.osm.org; " +
      "frame-ancestors 'none';",
  );
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers: h,
  });
}

// ===== Admin Auth =====

function requireAdminToken(c: {
  json: (body: object, status?: number) => Response;
  req: { header: (name: string) => string | undefined; raw: Request };
}): boolean {
  const adminToken = Deno.env.get('ADMIN_TOKEN');
  if (!adminToken) {
    // No token configured - deny always (no PORTAMI_ADMIN_UNSAFE bypass)
    return false;
  }
  // Token required - check Authorization header
  const auth = c.req.header('Authorization') ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : auth;
  // Constant-time comparison would be better, but Deno doesn't have crypto.timingSafeEqual for strings easily
  return token === adminToken;
}

// ===== Validation Helpers =====

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

function validateLatLng(lat: unknown, lng: unknown): LatLng | null {
  if (!isFiniteNumber(lat) || !isFiniteNumber(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

const MAX_ARRAY_LEN = 1000;
const MAX_POLYLINE_POINTS = 5000;

// ===== Test Mode Config =====

// Check env at runtime, not module load time, so tests can set these after import
function isTestMode(): boolean {
  return Deno.env.get('PORTAMI_ENV') === 'test' &&
    (Deno.env.get('DENO_ENV') === 'test' ||
      Deno.env.get('PORTAMI_TEST_MODE') === '1');
}

// Check if auth is disabled
function isAuthDisabled(): boolean {
  // In production, auth is never disabled
  if (!isTestMode()) {
    return false;
  }
  // In test mode, check PORTAMI_AUTH_DISABLED
  const authDisabledEnv = Deno.env.get('PORTAMI_AUTH_DISABLED');
  // PORTAMI_AUTH_DISABLED='1' only works in test mode (bypass)
  if (authDisabledEnv === '1') {
    return true;
  }
  // PORTAMI_AUTH_DISABLED='0' in test mode enforces auth (for signature tests)
  if (authDisabledEnv === '0') {
    return false;
  }
  // Not set in test mode: default to disabled for backward compat
  return true;
}

// ===== Central Auth Helper =====

/**
 * Parse and verify signed envelope for mutations.
 * Returns { pub, body } on success, or throws a Response on failure.
 *
 * Requires all 4 headers: X-Portami-Pub, X-Portami-Nonce, X-Portami-Ts, X-Portami-Sig
 * These must match the envelope fields.
 *
 * When PORTAMI_AUTH_DISABLED=1 in test mode, skips signature verification but
 * still requires valid envelope structure with sig and non-null body.
 */
async function requireAuth<T>(
  c: {
    json: (body: object, status?: number) => Response;
    req: { header: (name: string) => string | undefined; raw: Request };
  },
  rawBody: unknown,
  options: { maxAgeMs?: number; skipBodyValidation?: boolean } = {},
): Promise<{ pub: string; body: T }> {
  // Check if auth is disabled in test mode
  const authDisabled = isAuthDisabled();

  // Extract all 4 required headers
  const headerPub = c.req.header('X-Portami-Pub');
  const headerNonce = c.req.header('X-Portami-Nonce');
  const headerTs = c.req.header('X-Portami-Ts');
  const headerSig = c.req.header('X-Portami-Sig');

  const hasAllHeaders = headerPub && headerNonce && headerTs && headerSig;

  // Do not let a caller mix body and header identities
  const bodyEnvelope = rawBody as Record<string, unknown> | null;
  if (
    hasAllHeaders &&
    bodyEnvelope &&
    (bodyEnvelope.pub !== headerPub ||
      bodyEnvelope.nonce !== headerNonce ||
      bodyEnvelope.ts !== Number(headerTs) ||
      bodyEnvelope.sig !== headerSig)
  ) {
    throw new Response(
      JSON.stringify({
        error: 'Auth header/body mismatch',
        code: 'AUTH_MISMATCH',
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }

  // When auth is fully disabled (test mode + PORTAMI_AUTH_DISABLED=1), return test user
  if (authDisabled) {
    // Still require valid envelope structure (sig and non-null body)
    const bodyObj = rawBody as Record<string, unknown>;
    if (
      bodyObj && typeof bodyObj === 'object' && !Array.isArray(bodyObj) &&
      'pub' in bodyObj && 'nonce' in bodyObj && 'ts' in bodyObj &&
      'sig' in bodyObj && 'body' in bodyObj &&
      bodyObj.body !== null
    ) {
      return { pub: 'test-user', body: bodyObj.body as T };
    }
    // Even with auth disabled, require valid envelope structure
    throw new Response(
      JSON.stringify({
        error: 'Invalid envelope structure',
        code: 'INVALID_ENVELOPE',
      }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }

  // Auth is enabled (production, or test mode with PORTAMI_AUTH_DISABLED=0)
  // All 4 headers are required
  if (!hasAllHeaders) {
    throw new Response(
      JSON.stringify({ error: 'Missing auth headers', code: 'MISSING_AUTH' }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }

  // Verify signature (production path)
  const result = await verifySignedEnvelope<T>(
    rawBody,
    c.req.raw.headers,
    { maxAgeMs: options.maxAgeMs ?? 30_000 },
  );

  if (!result.ok) {
    throw new Response(
      JSON.stringify({ error: result.error, code: result.code }),
      {
        status: result.status,
        headers: { 'content-type': 'application/json' },
      },
    );
  }

  if (isTestMode()) {
    return { pub: result.pub, body: result.body };
  }

  const pubCheck = rateLimitCheck(
    result.pub,
    RATE_LIMIT_MAX_PUB,
    rateLimitByPub,
  );
  if (!pubCheck.allowed) {
    throw new Response(
      JSON.stringify({ error: 'Rate limit exceeded', code: 'RATE_LIMIT_PUB' }),
      {
        status: 429,
        headers: rateLimitHeaders(new Headers(), 0, pubCheck.retryAfterSec),
      },
    );
  }

  return { pub: result.pub, body: result.body };
}

// ===== Main App =====

export function createApp(): Hono {
  const app = new Hono();
  const corsOrigins = resolveCorsOrigins();

  // CORS
  app.use(
    '*',
    cors({
      origin: (
        origin,
      ) => (origin && corsOrigins.includes(origin) ? origin : corsOrigins[0]),
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      allowHeaders: CORS_ALLOWED_HEADERS,
      maxAge: 86400,
      credentials: false,
    }),
  );

  app.use('*', async (c, next) => {
    if (isTestMode()) {
      await next();
      return;
    }
    if (c.req.method === 'OPTIONS') {
      await next();
      return;
    }
    if (
      c.req.method === 'POST' || c.req.method === 'PUT' ||
      c.req.method === 'DELETE'
    ) {
      const clientIP = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
        c.req.header('cf-connecting-ip') ??
        'unknown';
      const check = rateLimitCheck(clientIP, RATE_LIMIT_MAX_IP, rateLimitByIP);
      if (!check.allowed) {
        const res = c.json(
          { error: 'Rate limit exceeded', code: 'RATE_LIMIT_IP' },
          429,
        );
        return securityHeaders(
          new Response(null, {
            status: 429,
            headers: rateLimitHeaders(res.headers, 0, check.retryAfterSec),
          }),
        );
      }
    }
    await next();
  });

  app.use('*', async (_c, next) => {
    const t = beginRequest();
    await next();
    endRequest(t);
  });

  // Global error handler
  app.onError((err, c) => {
    if (err instanceof SyntaxError && err.message.includes('JSON')) {
      return securityHeaders(
        c.json({ error: 'Malformed JSON', code: 'MALFORMED_JSON' }, 400),
      );
    }
    if (err instanceof Response) {
      return securityHeaders(err);
    }
    console.error('[server] unhandled error:', err);
    return securityHeaders(
      c.json({ error: 'Internal server error', code: 'INTERNAL_ERROR' }, 500),
    );
  });

  // ===== Health =====
  app.get('/health', async (c) => {
    const routes = await listRoutes();
    const trips = await listActiveTrips();
    const proposals = await listProposals();
    const status = currentStatus();
    return securityHeaders(c.json({
      status,
      uptimeSec: Math.floor((Date.now() - getStartedAt()) / 1000),
      tripsActive: trips.length,
      routes: routes.length,
      pendingProposals: proposals.filter((p) => p.status === 'pending').length,
      ts: new Date().toISOString(),
      manualOverride: getManualStatus(),
      metrics: metricsSnapshot(),
    }));
  });

  // ===== Admin =====
  app.post('/admin/status/:s', (c) => {
    if (!requireAdminToken(c)) {
      return securityHeaders(
        c.json({ error: 'Unauthorized', code: 'ADMIN_UNAUTHORIZED' }, 401),
      );
    }
    const s = c.req.param('s');
    if (s !== 'normal' && s !== 'saturated' && s !== 'stopped') {
      return securityHeaders(
        c.json({ error: 'Invalid status', code: 'INVALID_STATUS' }, 400),
      );
    }
    setManualStatus(s);
    return securityHeaders(c.json({ ok: true, manual: s }));
  });

  app.post('/admin/restart-marker', (c) => {
    if (!requireAdminToken(c)) {
      return securityHeaders(
        c.json({ error: 'Unauthorized', code: 'ADMIN_UNAUTHORIZED' }, 401),
      );
    }
    resetStartedAt();
    return securityHeaders(c.json({ ok: true }));
  });

  // ===== Routes =====
  app.get('/api/routes', async (c) => {
    const routes = await listRoutes();
    return securityHeaders(c.json({ routes }));
  });

  app.get('/api/routes/nearby', async (c) => {
    const lat = parseFloat(c.req.query('lat') ?? '');
    const lng = parseFloat(c.req.query('lng') ?? '');
    if (Number.isNaN(lat) || Number.isNaN(lng)) {
      return securityHeaders(
        c.json({ error: 'Invalid lat/lng', code: 'INVALID_LAT_LNG' }, 400),
      );
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return securityHeaders(
        c.json(
          { error: 'Lat/lng out of range', code: 'LAT_LNG_OUT_OF_RANGE' },
          400,
        ),
      );
    }

    const routes = await listRoutes();
    const NEARBY_RADIUS_M = 5000;

    const out = routes.filter((r) => {
      if (!r.polyline || r.polyline.length < 2) return false;
      const dist = distanceToPolyline({ lat, lng }, r.polyline);
      return dist <= NEARBY_RADIUS_M;
    });

    return securityHeaders(c.json({ routes: out }));
  });

  app.get('/api/routes/:id', async (c) => {
    const id = c.req.param('id');
    const r = await getRoute(id);
    if (!r) {
      return securityHeaders(
        c.json({ error: 'Not found', code: 'ROUTE_NOT_FOUND' }, 404),
      );
    }
    return securityHeaders(c.json(r));
  });

  // POST /api/routes - create route
  app.post('/api/routes', async (c) => {
    const clientIP = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
      c.req.header('cf-connecting-ip') ??
      'unknown';
    const ipCheck = rateLimitCheck(clientIP, RATE_LIMIT_MAX_IP, rateLimitByIP);
    if (!ipCheck.allowed) {
      const res = c.json({
        error: 'Rate limit exceeded',
        code: 'RATE_LIMIT_IP',
      }, 429);
      return securityHeaders(
        new Response(null, {
          status: 429,
          headers: rateLimitHeaders(res.headers, 0, ipCheck.retryAfterSec),
        }),
      );
    }

    const rawBody = await c.req.raw.clone().json().catch(() => null);
    if (rawBody === null) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON body', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: { pub: string; body: Partial<Route> };
    try {
      auth = await requireAuth<Partial<Route>>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    const body = auth.body;
    const createdBy = auth.pub;

    // Validate required fields
    if (
      !body.name || typeof body.name !== 'string' ||
      body.name.trim().length === 0
    ) {
      return securityHeaders(
        c.json({ error: 'name is required', code: 'MISSING_NAME' }, 400),
      );
    }
    if (!Array.isArray(body.stops)) {
      return securityHeaders(
        c.json({ error: 'stops must be an array', code: 'INVALID_STOPS' }, 400),
      );
    }
    if (!Array.isArray(body.polyline)) {
      return securityHeaders(
        c.json(
          { error: 'polyline must be an array', code: 'INVALID_POLYLINE' },
          400,
        ),
      );
    }

    // Validate stops
    for (const stop of body.stops) {
      if (!stop.id || !stop.name) continue;
      if (!validateLatLng(stop.lat, stop.lng)) {
        return securityHeaders(
          c.json({
            error: 'Invalid stop lat/lng',
            code: 'INVALID_STOP_LAT_LNG',
          }, 400),
        );
      }
    }

    // Validate polyline
    if (body.polyline.length > MAX_POLYLINE_POINTS) {
      return securityHeaders(
        c.json(
          { error: 'Polyline too large', code: 'POLYLINE_TOO_LARGE' },
          400,
        ),
      );
    }
    for (const pt of body.polyline) {
      if (!Array.isArray(pt) || pt.length !== 2) {
        return securityHeaders(
          c.json({
            error: 'Invalid polyline point',
            code: 'INVALID_POLYLINE_POINT',
          }, 400),
        );
      }
      if (!validateLatLng(pt[0], pt[1])) {
        return securityHeaders(
          c.json({
            error: 'Invalid polyline lat/lng',
            code: 'INVALID_POLYLINE_LAT_LNG',
          }, 400),
        );
      }
    }

    const routeId = `r-${crypto.randomUUID().slice(0, 8)}`;

    const route: Route = {
      id: routeId,
      name: body.name.trim(),
      stops: body.stops ?? [],
      polyline: body.polyline ?? [],
      createdBy,
      version: 1,
      active: true,
      createdAt: Date.now(),
      vehicleKind: body.vehicleKind,
      schedules: body.schedules,
      operator: body.operator,
      direction: body.direction,
      stopRequest: body.stopRequest,
    };

    await putRoute(route);
    return securityHeaders(c.json(route, 201));
  });

  // ===== Proposals =====
  app.get('/api/routes/:id/proposals', async (c) => {
    const routeId = c.req.param('id');
    const list = await listProposals(routeId);
    return securityHeaders(c.json({ proposals: list }));
  });

  app.post('/api/routes/:id/proposals', async (c) => {
    const routeId = c.req.param('id');
    const route = await getRoute(routeId);
    if (!route) {
      return securityHeaders(
        c.json({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' }, 404),
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    if (!rawBody) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: { pub: string; body: Record<string, unknown> };
    try {
      auth = await requireAuth<Record<string, unknown>>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    const body = auth.body;
    const title = body.title;
    const diff = body.diff;
    const routeVersion = body.routeVersionAtProposal;
    if (typeof title !== 'string' || title.trim().length === 0) {
      return securityHeaders(
        c.json({ error: 'title required', code: 'MISSING_TITLE' }, 400),
      );
    }
    if (!Array.isArray(diff) || diff.length > MAX_ARRAY_LEN) {
      return securityHeaders(
        c.json({ error: 'invalid diff', code: 'INVALID_DIFF' }, 400),
      );
    }
    if (
      routeVersion !== undefined &&
      (!Number.isInteger(routeVersion) || (routeVersion as number) < 1)
    ) {
      return securityHeaders(
        c.json({
          error: 'invalid route version',
          code: 'INVALID_ROUTE_VERSION',
        }, 400),
      );
    }
    const id = `p-${crypto.randomUUID().slice(0, 8)}`;
    const p: RouteEditProposal = {
      id,
      routeId,
      routeVersionAtProposal: (routeVersion as number) ?? route.version,
      author: auth.pub,
      authorAnonId: auth.pub.slice(0, 8),
      title: (body.title as string) ?? '',
      rationale: body.rationale as string | undefined,
      diff: (body.diff as unknown[]) ?? [],
      status: 'pending',
      createdAt: Date.now(),
      expiresAt: Date.now() + 30 * 86400_000,
      approvals: 0,
      rejections: 0,
    };
    await putProposal(p);
    return securityHeaders(c.json({ id }, 201));
  });

  // Vote on proposal
  app.post('/api/proposals/:id/votes', async (c) => {
    const id = c.req.param('id');
    const p = await getProposal(id);
    if (!p) {
      return securityHeaders(
        c.json(
          { error: 'Proposal not found', code: 'PROPOSAL_NOT_FOUND' },
          404,
        ),
      );
    }

    // Check proposal status BEFORE getting auth (optimistic check)
    if (p.status !== 'pending') {
      return securityHeaders(
        c.json({
          error: 'Proposal is not pending',
          code: 'PROPOSAL_NOT_PENDING',
        }, 400),
      );
    }
    if (p.expiresAt < Date.now()) {
      return securityHeaders(
        c.json(
          { error: 'Proposal has expired', code: 'PROPOSAL_EXPIRED' },
          400,
        ),
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    if (!rawBody) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: { pub: string; body: { kind?: string } };
    try {
      auth = await requireAuth<{ kind?: string }>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    const kind = auth.body.kind;
    if (!kind || (kind !== 'approve' && kind !== 'reject')) {
      return securityHeaders(
        c.json({
          error: 'kind must be approve or reject',
          code: 'INVALID_KIND',
        }, 400),
      );
    }

    const voter = auth.pub;

    // Atomic vote - check vote and update proposal in one operation
    const voteResult = await castVote(id, voter, kind);
    if (voteResult.duplicate) {
      return securityHeaders(
        c.json({ error: 'Already voted', code: 'DUPLICATE_VOTE' }, 409),
      );
    }
    if (voteResult.conflict || !voteResult.proposal) {
      return securityHeaders(
        c.json({
          error: 'Vote conflict; retry the request',
          code: 'VOTE_CONFLICT',
        }, 409),
      );
    }

    const updatedProposal = voteResult.proposal;
    return securityHeaders(
      c.json({
        approvals: updatedProposal.approvals,
        rejections: updatedProposal.rejections,
        status: updatedProposal.status,
      }),
    );
  });

  // ===== Trips =====
  app.post('/api/trips/start', async (c) => {
    const clientIP = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ??
      c.req.header('cf-connecting-ip') ??
      'unknown';
    const ipCheck = rateLimitCheck(clientIP, RATE_LIMIT_MAX_IP, rateLimitByIP);
    if (!ipCheck.allowed) {
      const res = c.json({
        error: 'Rate limit exceeded',
        code: 'RATE_LIMIT_IP',
      }, 429);
      return securityHeaders(
        new Response(null, {
          status: 429,
          headers: rateLimitHeaders(res.headers, 0, ipCheck.retryAfterSec),
        }),
      );
    }

    const rawBody = await c.req.raw.clone().json().catch(() => null);
    if (rawBody === null) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON body', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: { pub: string; body: { routeId?: string; ts?: number } };
    try {
      auth = await requireAuth<{ routeId?: string; ts?: number }>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    const routeId = auth.body.routeId;
    if (!routeId || typeof routeId !== 'string') {
      return securityHeaders(
        c.json({ error: 'routeId required', code: 'MISSING_ROUTE_ID' }, 400),
      );
    }

    const route = await getRoute(routeId);
    if (!route) {
      return securityHeaders(
        c.json({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' }, 404),
      );
    }

    const id = `t-${crypto.randomUUID().slice(0, 8)}`;
    await createTrip({
      id,
      routeId,
      routeVersionAtStart: route.version,
      startedAt: auth.body.ts ?? Date.now(),
      anonId: auth.pub.slice(0, 8),
      ownerPubKey: auth.pub,
    });
    return securityHeaders(c.json({ tripId: id }));
  });

  app.post('/api/trips/:id/samples', async (c) => {
    const id = c.req.param('id');
    const trip = await getTrip(id);
    if (!trip) {
      return securityHeaders(
        c.json({ error: 'Trip not found', code: 'TRIP_NOT_FOUND' }, 404),
      );
    }

    const rawBody = await c.req.json().catch(() => null);
    if (!rawBody) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: { pub: string; body: { samples?: GPSSample[] } };
    try {
      auth = await requireAuth<{ samples?: GPSSample[] }>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    // Ownership check
    if (auth.pub !== trip.ownerPubKey) {
      return securityHeaders(
        c.json({ error: 'Not authorized', code: 'NOT_OWNER' }, 403),
      );
    }

    const body = auth.body;
    if (!Array.isArray(body.samples)) {
      return securityHeaders(
        c.json({ error: 'Invalid samples', code: 'INVALID_SAMPLES' }, 400),
      );
    }

    if (body.samples.length > MAX_ARRAY_LEN) {
      return securityHeaders(
        c.json({ error: 'Too many samples', code: 'TOO_MANY_SAMPLES' }, 400),
      );
    }

    for (const sample of body.samples) {
      if (
        !isFiniteNumber(sample.ts) ||
        !validateLatLng(sample.lat, sample.lng)
      ) {
        return securityHeaders(
          c.json(
            { error: 'Invalid sample lat/lng/ts', code: 'INVALID_SAMPLE' },
            400,
          ),
        );
      }
      if (
        sample.acc !== undefined &&
        (!isFiniteNumber(sample.acc) || sample.acc < 0)
      ) {
        return securityHeaders(
          c.json({ error: 'Invalid accuracy', code: 'INVALID_ACC' }, 400),
        );
      }
    }

    const last = body.samples[body.samples.length - 1];
    const updated = await updateTrip(id, { lastSample: last });
    if (!updated) {
      return securityHeaders(
        c.json({ error: 'Trip not found', code: 'TRIP_NOT_FOUND' }, 404),
      );
    }
    broadcastSample(id, last!);
    return securityHeaders(c.body(null, 204));
  });

  app.get('/api/trips/:id', async (c) => {
    const id = c.req.param('id');
    const t = await getTrip(id);
    if (!t) {
      return securityHeaders(
        c.json({ error: 'Not found', code: 'TRIP_NOT_FOUND' }, 404),
      );
    }
    const route = await getRoute(t.routeId);
    return securityHeaders(c.json({ trip: t, route }));
  });

  app.post('/api/trips/:id/end', async (c) => {
    const id = c.req.param('id');
    const trip = await getTrip(id);
    if (!trip) {
      return securityHeaders(
        c.json({ error: 'Trip not found', code: 'TRIP_NOT_FOUND' }, 404),
      );
    }

    const rawBody = await c.req.raw.clone().json().catch(() => null);
    let auth: { pub: string; body: Record<string, unknown> };
    try {
      auth = await requireAuth<Record<string, unknown>>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    // Verify ownership: auth.pub must match trip owner
    if (auth.pub !== trip.ownerPubKey) {
      return securityHeaders(
        c.json({ error: 'Not authorized', code: 'NOT_OWNER' }, 403),
      );
    }

    const updated = await updateTrip(id, { endedAt: Date.now() });
    if (!updated) {
      return securityHeaders(
        c.json({ error: 'Trip not found', code: 'TRIP_NOT_FOUND' }, 404),
      );
    }
    broadcastTripEnded(id);
    return securityHeaders(c.body(null, 204));
  });

  // Active buses
  app.get('/api/routes/:id/active-buses', async (c) => {
    const routeId = c.req.param('id');
    const all = await listActiveTrips();
    const filtered = all.filter((t) => t.routeId === routeId && t.lastSample);
    const route = await getRoute(routeId);
    return securityHeaders(c.json({
      buses: filtered.map((t) => ({
        tripId: t.id,
        anonId: t.anonId,
        startedAt: t.startedAt,
        position: t.lastSample,
        vehicleKind: route?.vehicleKind ?? undefined,
      })),
    }));
  });

  app.get('/api/active-buses', async (c) => {
    const all = await listActiveTrips();
    const enriched = all.filter((t) => t.lastSample).map((t) => ({
      tripId: t.id,
      routeId: t.routeId,
      anonId: t.anonId,
      startedAt: t.startedAt,
      position: t.lastSample,
    }));
    return securityHeaders(c.json({ buses: enriched }));
  });

  // ===== Detours =====
  app.post('/api/detours', async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    if (!rawBody) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: {
      pub: string;
      body: {
        routeId?: string;
        reason?: string;
        altPolyline?: [number, number][];
      };
    };
    try {
      auth = await requireAuth<{
        routeId?: string;
        reason?: string;
        altPolyline?: [number, number][];
      }>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    const body = auth.body;
    if (!body.routeId || !body.reason || !Array.isArray(body.altPolyline)) {
      return securityHeaders(
        c.json(
          { error: 'Missing required fields', code: 'MISSING_FIELDS' },
          400,
        ),
      );
    }
    if (!await getRoute(body.routeId)) {
      return securityHeaders(
        c.json({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' }, 404),
      );
    }
    const id = `d-${crypto.randomUUID().slice(0, 6)}`;
    await addDetour({
      id,
      ts: Date.now(),
      routeId: body.routeId,
      reason: body.reason,
      altPolyline: body.altPolyline,
      reporter: auth.pub,
    });
    return securityHeaders(c.body(null, 201));
  });

  // ===== Incidents =====
  app.post('/api/incidents', async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    if (!rawBody) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: {
      pub: string;
      body: {
        routeId?: string;
        kind?: string;
        reason?: string;
        endsAt?: number;
      };
    };
    try {
      auth = await requireAuth<{
        routeId?: string;
        kind?: string;
        reason?: string;
        endsAt?: number;
      }>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    const body = auth.body;
    if (!body.routeId) {
      return securityHeaders(
        c.json({ error: 'routeId required', code: 'MISSING_ROUTE_ID' }, 400),
      );
    }
    if (!await getRoute(body.routeId)) {
      return securityHeaders(
        c.json({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' }, 404),
      );
    }
    const validKinds = ['cancellation', 'delay', 'diversion', 'other'];
    if (!body.kind || !validKinds.includes(body.kind)) {
      return securityHeaders(
        c.json({
          error: `kind must be one of: ${validKinds.join(', ')}`,
          code: 'INVALID_KIND',
        }, 400),
      );
    }
    if (
      !body.reason || typeof body.reason !== 'string' ||
      body.reason.trim().length === 0
    ) {
      return securityHeaders(
        c.json({ error: 'reason required', code: 'MISSING_REASON' }, 400),
      );
    }
    if (
      body.endsAt !== undefined &&
      (!isFiniteNumber(body.endsAt) || body.endsAt < Date.now())
    ) {
      return securityHeaders(
        c.json({
          error: 'endsAt must be a future timestamp',
          code: 'INVALID_ENDS_AT',
        }, 400),
      );
    }

    const id = `i-${crypto.randomUUID().slice(0, 6)}`;
    await addIncident({
      id,
      routeId: body.routeId,
      kind: body.kind as Incident['kind'],
      reason: body.reason.trim(),
      reportedBy: auth.pub,
      ts: Date.now(),
      endsAt: body.endsAt,
      resolved: false,
    });
    return securityHeaders(c.json({ id }, 201));
  });

  app.get('/api/incidents', async (c) => {
    const url = new URL(c.req.url);
    const routeId = url.searchParams.get('routeId') ?? undefined;
    const incidents = await listIncidents(routeId);
    const now = Date.now();
    const visible = incidents.filter(
      (i) => !i.resolved && (i.endsAt === undefined || i.endsAt > now),
    );
    return securityHeaders(c.json({ incidents: visible }));
  });

  app.post('/api/incidents/:id/resolve', async (c) => {
    const id = c.req.param('id');

    // Get the incident first to check existence and ownership
    const incident = await getIncident(id);
    if (!incident) {
      return securityHeaders(
        c.json(
          { error: 'Incident not found', code: 'INCIDENT_NOT_FOUND' },
          404,
        ),
      );
    }

    const rawBody = await c.req.raw.clone().json().catch(() => null);
    let auth: { pub: string; body: Record<string, unknown> };
    try {
      auth = await requireAuth<Record<string, unknown>>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    // Only reportedBy can resolve (future: moderators)
    if (auth.pub !== incident.reportedBy) {
      return securityHeaders(
        c.json({ error: 'Not authorized', code: 'NOT_AUTHORIZED' }, 403),
      );
    }

    await resolveIncident(id, auth.pub);
    return securityHeaders(c.json({ ok: true }));
  });

  // ===== Stop request (collaborative) =====
  app.put('/api/routes/:id/stop-request', async (c) => {
    const id = c.req.param('id');
    const rawBody = await c.req.raw.clone().json().catch(() => null);
    if (!rawBody || typeof rawBody !== 'object') {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: { pub: string; body: Record<string, unknown> };
    try {
      auth = await requireAuth<Record<string, unknown>>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    // Validate and sanitize auth.body - ignore confirmations from client (server-side)
    const body = auth.body as Record<string, unknown>;
    const validTypes = ['button', 'shout', 'app', 'other', 'unknown'];
    const stopRequestUpdate: StopRequestInfo = {
      type: validTypes.includes(body.type as string)
        ? body.type as StopRequestInfo['type']
        : 'unknown',
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      buttonPhotoUrl: typeof body.buttonPhotoUrl === 'string'
        ? body.buttonPhotoUrl
        : undefined,
      // confirmations is derived server-side, not from client
    };

    const updated = await updateRouteStopRequest(id, stopRequestUpdate);
    if (!updated) {
      return securityHeaders(
        c.json({ error: 'Not found', code: 'ROUTE_NOT_FOUND' }, 404),
      );
    }
    return securityHeaders(
      c.json({ ok: true, stopRequest: updated.stopRequest }),
    );
  });

  // ===== Bus reports =====
  app.get('/api/routes/:id/bus-reports', async (c) => {
    const id = c.req.param('id');
    const url = new URL(c.req.url);
    const limit = parseInt(url.searchParams.get('limit') ?? '20', 10);
    if (limit < 1 || limit > 100) {
      return securityHeaders(
        c.json({ error: 'limit must be 1-100', code: 'INVALID_LIMIT' }, 400),
      );
    }
    const list = await listBusReports(id, limit);
    return securityHeaders(c.json({ reports: list }));
  });

  app.post('/api/routes/:id/bus-reports', async (c) => {
    const id = c.req.param('id');
    const rawBody = await c.req.json().catch(() => null);
    if (!rawBody) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }

    let auth: {
      pub: string;
      body: {
        plate?: string;
        hasStopButton?: boolean;
        buttonPhotoUrl?: string;
        notes?: string;
      };
    };
    try {
      auth = await requireAuth<{
        plate?: string;
        hasStopButton?: boolean;
        buttonPhotoUrl?: string;
        notes?: string;
      }>(c, rawBody);
    } catch (err) {
      if (err instanceof Response) return securityHeaders(err);
      throw err;
    }

    const body = auth.body;
    if (
      !body.plate || typeof body.plate !== 'string' ||
      body.plate.trim().length === 0
    ) {
      return securityHeaders(
        c.json({ error: 'plate required', code: 'MISSING_PLATE' }, 400),
      );
    }
    if (!await getRoute(id)) {
      return securityHeaders(
        c.json({ error: 'Route not found', code: 'ROUTE_NOT_FOUND' }, 404),
      );
    }
    if (body.buttonPhotoUrl && typeof body.buttonPhotoUrl !== 'string') {
      return securityHeaders(
        c.json({
          error: 'Invalid buttonPhotoUrl',
          code: 'INVALID_button_PHOTO_url',
        }, 400),
      );
    }
    if (
      body.buttonPhotoUrl &&
      (body.buttonPhotoUrl.length > 200_000 ||
        !/^data:image\/(?:png|jpe?g|webp|gif);base64,/.test(
            body.buttonPhotoUrl,
          ) &&
          !body.buttonPhotoUrl.startsWith('https://'))
    ) {
      return securityHeaders(
        c.json({ error: 'Invalid photo URL', code: 'INVALID_PHOTO_URL' }, 400),
      );
    }

    const rid = `br-${crypto.randomUUID().slice(0, 8)}`;
    await addBusReport({
      id: rid,
      routeId: id,
      plate: body.plate.trim(),
      observedAt: Date.now(),
      hasStopButton: body.hasStopButton,
      buttonPhotoUrl: body.buttonPhotoUrl,
      notes: body.notes,
      reportedBy: auth.pub,
    });
    return securityHeaders(c.json({ id: rid }, 201));
  });

  // ===== Journey planner =====
  app.post('/api/journey-plan', async (c) => {
    const rawBody = await c.req.json().catch(() => null);
    if (!rawBody) {
      return securityHeaders(
        c.json({ error: 'Invalid JSON', code: 'INVALID_JSON' }, 400),
      );
    }
    const body = rawBody as JourneyPlanRequest;

    if (!body.from || !body.to) {
      return securityHeaders(
        c.json({ error: 'from and to required', code: 'MISSING_FROM_TO' }, 400),
      );
    }
    if (!validateLatLng(body.from.lat, body.from.lng)) {
      return securityHeaders(
        c.json({ error: 'Invalid from lat/lng', code: 'INVALID_FROM' }, 400),
      );
    }
    if (!validateLatLng(body.to.lat, body.to.lng)) {
      return securityHeaders(
        c.json({ error: 'Invalid to lat/lng', code: 'INVALID_TO' }, 400),
      );
    }
    if (body.maxBoardings !== undefined) {
      if (
        !Number.isInteger(body.maxBoardings) || body.maxBoardings < 1 ||
        body.maxBoardings > 10
      ) {
        return securityHeaders(
          c.json({
            error: 'maxBoardings must be 1-10',
            code: 'INVALID_MAX_BOARDINGS',
          }, 400),
        );
      }
    }
    if (body.walkRadiusM !== undefined) {
      if (
        !isFiniteNumber(body.walkRadiusM) || body.walkRadiusM < 50 ||
        body.walkRadiusM > 5000
      ) {
        return securityHeaders(
          c.json({
            error: 'walkRadiusM must be 50-5000',
            code: 'INVALID_WALK_RADIUS',
          }, 400),
        );
      }
    }
    if (body.maxWalkSpeedMs !== undefined) {
      if (
        !isFiniteNumber(body.maxWalkSpeedMs) || body.maxWalkSpeedMs < 0.5 ||
        body.maxWalkSpeedMs > 10
      ) {
        return securityHeaders(
          c.json({
            error: 'maxWalkSpeedMs must be 0.5-10',
            code: 'INVALID_MAX_WALK_SPEED',
          }, 400),
        );
      }
    }

    const result = await planJourney(body);
    return securityHeaders(c.json(result));
  });

  return app;
}

// Entry point — only runs when this file is executed directly
if (import.meta.main) {
  const port = Number(Deno.env.get('PORT') ?? 8000);

  // Initialize the store before serving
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
  (globalThis as unknown as { __portamiServer: Deno.HttpServer })
    .__portamiServer = server;

  console.log(`portami-server listening on http://0.0.0.0:${port}`);
  console.log(`  - REST: /api/*`);
  console.log(`  - Health: /health`);
  console.log(`  - WebSocket: /ws`);
}
