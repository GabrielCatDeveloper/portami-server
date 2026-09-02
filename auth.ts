// Signed Envelope Authentication Middleware
// =========================================
// Verifies Ed25519 signed requests on POST/PUT/DELETE mutations.
// The client sends a SignedEnvelope<T> as the body with signature headers.
// Signature is over: `${pub}|${nonce}|${ts}|${canonicalBody}`

// Use global crypto (Deno has crypto.subtle built-in)
// @ts-ignore - Deno provides global crypto
const cryptoApi = typeof crypto !== 'undefined'
  ? crypto
  : (globalThis as unknown as { crypto: Crypto }).crypto;
import { decodeBase64Url } from '@std/encoding';

// ===== Types =====

export type SignedEnvelope<T = unknown> = {
  pub: string;
  nonce: string;
  ts: number;
  body: T;
  sig: string;
};

export type AuthResult<T = unknown> =
  | { ok: true; pub: string; body: T }
  | { ok: false; status: number; error: string; code: string };

// ===== Canonical JSON (must match the frontend) =====

export function canonicalJSON(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJSON).join(',') + ']';
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return '{' + keys
    .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
    .map((k) =>
      JSON.stringify(k) + ':' +
      canonicalJSON((value as Record<string, unknown>)[k])
    )
    .join(',') +
    '}';
}

// ===== Nonce store (in-memory, per-process) =====

// Map of used nonces per pubkey, with timestamp for expiry.
// Nonces expire after NONCE_TTL_MS.
interface NonceEntry {
  usedAt: number;
}

const nonceStore = new Map<string, Map<string, NonceEntry>>();
const NONCE_TTL_MS = 10 * 60 * 1000; // 10 minutes (2x the default window for safety)

// Clean up expired nonces periodically
setInterval(() => {
  const now = Date.now();
  for (const [pub, nonces] of nonceStore.entries()) {
    for (const [nonce, entry] of nonces.entries()) {
      if (now - entry.usedAt > NONCE_TTL_MS) {
        nonces.delete(nonce);
      }
    }
    if (nonces.size === 0) nonceStore.delete(pub);
  }
}, 60_000);

function markNonceUsed(pub: string, nonce: string): boolean {
  if (!nonceStore.has(pub)) nonceStore.set(pub, new Map());
  const nonces = nonceStore.get(pub)!;
  if (nonces.has(nonce)) return false; // replay!
  nonces.set(nonce, { usedAt: Date.now() });
  return true;
}

// ===== Ed25519 Verification =====

// Cache imported keys to avoid repeated importKey calls
const keyCache = new Map<string, CryptoKey>();

async function importPubKey(pubB64Url: string): Promise<CryptoKey> {
  const cached = keyCache.get(pubB64Url);
  if (cached) return cached;

  const raw = decodeBase64Url(pubB64Url);
  const key = await cryptoApi.subtle.importKey(
    'raw',
    raw,
    { name: 'Ed25519' },
    true,
    ['verify'],
  );
  keyCache.set(pubB64Url, key);
  return key;
}

/**
 * Verify an Ed25519 signature.
 * sigInput is the canonical string that was signed: `${pub}|${nonce}|${ts}|${canonicalBody}`
 */
async function verifySig(
  pubB64Url: string,
  sigB64Url: string,
  sigInput: string,
): Promise<boolean> {
  try {
    const key = await importPubKey(pubB64Url);
    const sigBytes = decodeBase64Url(sigB64Url);
    const dataBytes = new TextEncoder().encode(sigInput);
    return await cryptoApi.subtle.verify('Ed25519', key, sigBytes, dataBytes);
  } catch {
    return false;
  }
}

// ===== Config =====

export type AuthConfig = {
  /** Max age of a signed request in ms (default: 5 minutes) */
  maxAgeMs?: number;
};

const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes

// ===== Core verification =====

export async function verifySignedEnvelope<T>(
  envelope: unknown,
  _headers: Headers,
  config: AuthConfig = {},
): Promise<AuthResult<T>> {
  const maxAgeMs = config.maxAgeMs ?? DEFAULT_MAX_AGE_MS;

  // Validate envelope shape
  if (!envelope || typeof envelope !== 'object') {
    return {
      ok: false,
      status: 401,
      error: 'Missing request body',
      code: 'MISSING_BODY',
    };
  }

  const env = envelope as Partial<SignedEnvelope<T>>;

  if (typeof env.pub !== 'string' || !env.pub) {
    return {
      ok: false,
      status: 401,
      error: 'Missing pub in envelope',
      code: 'MISSING_PUB',
    };
  }
  if (typeof env.nonce !== 'string' || !env.nonce) {
    return {
      ok: false,
      status: 401,
      error: 'Missing nonce in envelope',
      code: 'MISSING_NONCE',
    };
  }
  if (typeof env.ts !== 'number' || !Number.isFinite(env.ts)) {
    return {
      ok: false,
      status: 401,
      error: 'Missing or invalid ts in envelope',
      code: 'INVALID_TS',
    };
  }
  if (typeof env.sig !== 'string' || !env.sig) {
    return {
      ok: false,
      status: 401,
      error: 'Missing sig in envelope',
      code: 'MISSING_SIG',
    };
  }
  if (env.body === undefined) {
    return {
      ok: false,
      status: 401,
      error: 'Missing body in envelope',
      code: 'MISSING_BODY_FIELD',
    };
  }

  // Timestamp window check
  const now = Date.now();
  if (Math.abs(now - env.ts) > maxAgeMs) {
    return {
      ok: false,
      status: 401,
      error: `Request timestamp expired (${maxAgeMs / 1000}s window)`,
      code: 'TIMESTAMP_EXPIRED',
    };
  }

  // Verify signature
  const canonicalBody = canonicalJSON(env.body);
  const sigInput = `${env.pub}|${env.nonce}|${env.ts}|${canonicalBody}`;
  const valid = await verifySig(env.pub, env.sig, sigInput);
  if (!valid) {
    return {
      ok: false,
      status: 403,
      error: 'Invalid signature',
      code: 'INVALID_SIG',
    };
  }

  // Replay protection: mark nonce as used after successful signature verification
  if (!markNonceUsed(env.pub, env.nonce)) {
    return {
      ok: false,
      status: 401,
      error: 'Nonce already used',
      code: 'REPLAY_DETECTED',
    };
  }

  return { ok: true, pub: env.pub, body: env.body };
}

// ===== Helper to create a standard error response =====

export function authError(
  c: { json: (body: object, status?: number) => Response },
  result: AuthResult,
): Response {
  if (result.ok) {
    // Should never happen, but satisfy TypeScript
    return c.json({ error: 'Unexpected success', code: 'UNEXPECTED' }, 500);
  }
  return c.json({
    error: result.error,
    code: result.code,
  }, result.status);
}

// ===== Test helpers =====

/** Create a deterministic test keypair for use in tests only. */
export async function createTestKeyPair(): Promise<
  { pub: string; priv: CryptoKey }
> {
  const keyPair = await cryptoApi.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ]) as CryptoKeyPair;
  const privJwk = await cryptoApi.subtle.exportKey('jwk', keyPair.privateKey);
  const priv = await cryptoApi.subtle.importKey(
    'jwk',
    privJwk,
    { name: 'Ed25519' },
    true,
    ['sign'],
  );
  const pubBytes = await cryptoApi.subtle.exportKey('raw', keyPair.publicKey);
  const pub = btoa(String.fromCharCode(...new Uint8Array(pubBytes)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { pub, priv };
}

/** Sign data with a test key (Ed25519). */
export async function signWithKey(
  priv: CryptoKey,
  data: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(data);
  const sig = await cryptoApi.subtle.sign('Ed25519', priv, bytes);
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Build a test envelope with valid signature. */
export async function makeTestEnvelope<T>(
  body: T,
  priv: CryptoKey,
  pub: string,
  nonce = 'test-nonce-1',
  ts = Date.now(),
): Promise<SignedEnvelope<T>> {
  const canonicalBody = canonicalJSON(body);
  const sigInput = `${pub}|${nonce}|${ts}|${canonicalBody}`;
  const sig = await signWithKey(priv, sigInput);
  return { pub, nonce, ts, body, sig };
}
