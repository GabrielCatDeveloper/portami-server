import { getTrip } from './db.ts';
import type { GPSSample, Trip } from './types.ts';
import { verifySignedEnvelope } from './auth.ts';

type Subscriber = (msg: WSMessage) => void;

export type WSMessage =
  | {
    kind: 'auth';
    pub: string;
    nonce: string;
    ts: number;
    body: { tripId?: string };
    sig: string;
  }
  | { kind: 'hello'; tripIds: string[] }
  | { kind: 'subscribe'; tripId: string }
  | { kind: 'unsubscribe'; tripId: string }
  | { kind: 'sample'; tripId: string; sample: GPSSample }
  | { kind: 'trip-ended'; tripId: string }
  | { kind: 'pong' };

const subscribers = new Map<string, Set<Subscriber>>();

export function subscribe(tripId: string, fn: Subscriber): () => void {
  let set = subscribers.get(tripId);
  if (!set) {
    set = new Set();
    subscribers.set(tripId, set);
  }
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0) subscribers.delete(tripId);
  };
}

export function broadcastSample(tripId: string, sample: GPSSample): void {
  const set = subscribers.get(tripId);
  if (!set) return;
  const msg: WSMessage = { kind: 'sample', tripId, sample };
  for (const fn of set) fn(msg);
}

export function broadcastTripEnded(tripId: string): void {
  const set = subscribers.get(tripId);
  if (!set) return;
  const msg: WSMessage = { kind: 'trip-ended', tripId };
  for (const fn of set) fn(msg);
  subscribers.delete(tripId);
}

function fail(socket: WebSocket, code: string) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ kind: 'error', code }));
  }
  socket.close(1008, 'authentication required');
}

export function handleConnection(socket: WebSocket): void {
  const unsubs = new Map<string, () => void>();
  let authenticated = false;
  let authPub = '';
  const timeout = setTimeout(() => {
    if (!authenticated) fail(socket, 'AUTH_TIMEOUT');
  }, 5000);

  const close = () => {
    clearTimeout(timeout);
    for (const unsub of unsubs.values()) unsub();
    unsubs.clear();
  };

  socket.addEventListener('message', async (ev) => {
    const raw = typeof ev.data === 'string' ? ev.data : '';
    if (raw.length > 64 * 1024) {
      fail(socket, 'MESSAGE_TOO_LARGE');
      return;
    }
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.kind === 'auth') {
      if (authenticated) {
        fail(socket, 'ALREADY_AUTHENTICATED');
        return;
      }
      const result = await verifySignedEnvelope(msg, new Headers(), {
        maxAgeMs: 30_000,
      });
      if (
        !result.ok || !result.body || typeof result.body !== 'object' ||
        typeof (result.body as { tripId?: unknown }).tripId !== 'string'
      ) {
        fail(socket, 'INVALID_AUTH');
        return;
      }
      authenticated = true;
      authPub = result.pub;
      clearTimeout(timeout);
      socket.send(JSON.stringify({ kind: 'pong' }));
      return;
    }

    if (!authenticated) {
      fail(socket, 'AUTH_REQUIRED');
      return;
    }

    if (msg.kind === 'subscribe') {
      const tripId = msg.tripId;
      if (
        typeof tripId !== 'string' || unsubs.has(tripId) || unsubs.size >= 50
      ) {
        fail(socket, 'INVALID_SUBSCRIBE');
        return;
      }
      const trip = await getTrip(tripId);
      if (!trip || trip.ownerPubKey !== authPub) {
        fail(socket, 'NOT_OWNER');
        return;
      }
      const unsub = subscribe(tripId, (m) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(m));
        }
      });
      unsubs.set(tripId, unsub);
      socket.send(JSON.stringify({ kind: 'pong' }));
      return;
    }

    if (msg.kind === 'unsubscribe') {
      const tripId = msg.tripId;
      if (typeof tripId === 'string') {
        unsubs.get(tripId)?.();
        unsubs.delete(tripId);
      }
      socket.send(JSON.stringify({ kind: 'pong' }));
    }
  });

  socket.addEventListener('close', close);
  socket.addEventListener('error', close);
}

void ({} as Trip);
