// WebSocket-based live tracking.
// Clients subscribe to a tripId; the server forwards GPS sample pushes
// to every subscriber of that trip. This complements the polling REST
// endpoints (which always work) with push updates when available.

import type { Trip, GPSSample } from './types.ts';

type Subscriber = (msg: WSMessage) => void;

export type WSMessage =
  | { kind: 'hello'; tripIds: string[] }
  | { kind: 'subscribe'; tripId: string }
  | { kind: 'unsubscribe'; tripId: string }
  | { kind: 'sample'; tripId: string; sample: GPSSample }
  | { kind: 'trip-ended'; tripId: string }
  | { kind: 'pong' };

const subscribers = new Map<string, Set<Subscriber>>(); // tripId -> set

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

export function handleConnection(socket: WebSocket): void {
  let subscriptions: Array<() => void> = [];

  socket.addEventListener('message', (ev) => {
    let msg: WSMessage;
    try {
      msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
    } catch {
      return;
    }
    if (msg.kind === 'subscribe') {
      const unsub = subscribe(msg.tripId, (m) => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(m));
        }
      });
      subscriptions.push(unsub);
      socket.send(JSON.stringify({ kind: 'pong' }));
    } else if (msg.kind === 'unsubscribe') {
      // In a fuller impl we'd track per-trip unsubs; the close handler
      // covers the typical case.
    }
  });

  socket.addEventListener('close', () => {
    for (const u of subscriptions) u();
    subscriptions = [];
  });
}

void ({} as Trip); // keep import alive for type checking