// WebSocket connection registry.
// The PWA app opens a WebSocket to /ws and sends a 'hello' message with
// its anonId. While the connection is alive, the device is considered
// online and eligible to receive pending trip-share deliveries.

import type { Trip } from './types.ts';

type WSConn = {
  socket: WebSocket;
  pubkey: string; // anonId of the device owner
  deviceId?: string;
  connectedAt: number;
  lastSeen: number;
};

class ConnectionRegistry {
  /** pubkey -> set of connections (one user can be on multiple devices) */
  private byPubkey = new Map<string, Set<WSConn>>();
  /** all open connections (for broadcast fanout) */
  private all = new Set<WSConn>();

  add(socket: WebSocket, pubkey: string, deviceId?: string) {
    const conn: WSConn = {
      socket,
      pubkey,
      deviceId,
      connectedAt: Date.now(),
      lastSeen: Date.now(),
    };
    if (!this.byPubkey.has(pubkey)) this.byPubkey.set(pubkey, new Set());
    this.byPubkey.get(pubkey)!.add(conn);
    this.all.add(conn);
    return conn;
  }

  remove(conn: WSConn) {
    this.byPubkey.get(conn.pubkey)?.delete(conn);
    if (this.byPubkey.get(conn.pubkey)?.size === 0) {
      this.byPubkey.delete(conn.pubkey);
    }
    this.all.delete(conn);
  }

  isOnline(pubkey: string): boolean {
    return this.byPubkey.has(pubkey);
  }

  /** Returns a list of socket connections for the given pubkey. */
  connectionsOf(pubkey: string): WSConn[] {
    return [...(this.byPubkey.get(pubkey) ?? [])];
  }

  /** Send a JSON message to all connections of a pubkey. */
  sendTo(pubkey: string, msg: unknown): number {
    const conns = this.connectionsOf(pubkey);
    const data = JSON.stringify(msg);
    let n = 0;
    for (const c of conns) {
      if (c.socket.readyState === 1 /* OPEN */) {
        try {
          c.socket.send(data);
          n++;
        } catch { /* ignore */ }
      }
    }
    return n;
  }

  /** All currently-online pubkeys. */
  onlinePubkeys(): string[] {
    return [...this.byPubkey.keys()];
  }
}

export const connections = new ConnectionRegistry();

// ============================================================
// Trip share delivery — server-side retry of pending deliveries.
//
// For every active trip, the server keeps a list of "shareWith"
// pubkeys it should push GPS samples to. Every RETRY_INTERVAL_MS
// we iterate pending deliveries and re-send the latest sample to any
// device that hasn't acknowledged it yet.
//
// On the next sample POST, the trip's lastSample is updated and
// pendingDeliveries is reset (so the next cycle starts clean).
// ============================================================

const RETRY_INTERVAL_MS = 5 * 60_000; // 5 min

type PendingDelivery = {
  pubkey: string;
  lastAttempt: number;
  attempts: number;
  delivered: boolean;
  deliveredAt?: number;
};

const pendingByTrip = new Map<string, Map<string, PendingDelivery>>();

/** Mark a trip as shareable with the given list of pubkeys. */
export function setShareWith(tripId: string, pubkeys: string[]) {
  const m = new Map<string, PendingDelivery>();
  for (const pk of pubkeys) {
    m.set(pk, { pubkey: pk, lastAttempt: 0, attempts: 0, delivered: false });
  }
  pendingByTrip.set(tripId, m);
}

export function getShareWith(tripId: string): PendingDelivery[] {
  return [...(pendingByTrip.get(tripId)?.values() ?? [])];
}

export function markDelivered(tripId: string, pubkey: string) {
  const m = pendingByTrip.get(tripId);
  if (!m) return;
  const p = m.get(pubkey);
  if (p && !p.delivered) {
    p.delivered = true;
    p.deliveredAt = Date.now();
  }
}

export function removeShareWith(tripId: string, pubkey: string) {
  pendingByTrip.get(tripId)?.delete(pubkey);
}

export function clearShare(tripId: string) {
  pendingByTrip.delete(tripId);
}

/** Re-send the latest sample of the trip to every pending share. */
export function retryPendingDeliveries(trips: Trip[]) {
  for (const t of trips) {
    if (t.endedAt) {
      clearShare(t.id);
      continue;
    }
    const pending = pendingByTrip.get(t.id);
    if (!pending) continue;
    for (const [pk, p] of pending) {
      if (p.delivered) continue;
      const sent = connections.sendTo(pk, {
        kind: 'server-trip-share',
        tripId: t.id,
        routeId: t.routeId,
        routeName: undefined, // server could fetch
        position: t.lastSample
          ? {
            lat: t.lastSample.lat,
            lng: t.lastSample.lng,
            ts: t.lastSample.ts,
            speed: t.lastSample.speed,
          }
          : undefined,
        ts: Date.now(),
      });
      p.lastAttempt = Date.now();
      p.attempts++;
      if (sent > 0) {
        // the WS message was sent; the client should mark delivered
        // via a separate "ack-trip-share" call. For now, we optimistically
        // consider it delivered.
        p.delivered = true;
        p.deliveredAt = Date.now();
      }
    }
  }
}

// Background interval: every 5 min, retry pending deliveries.
let retryHandle: number | null = null;
let tripSource: () => Promise<Trip[]> | Trip[] = () => [];

export function startDeliveryLoop(getActiveTrips: typeof tripSource) {
  tripSource = getActiveTrips;
  if (retryHandle !== null) return;
  retryHandle = setInterval(async () => {
    try {
      const trips = await tripSource();
      await retryPendingDeliveries(trips);
    } catch (e) {
      console.warn('[delivery] retry failed', e);
    }
  }, RETRY_INTERVAL_MS) as unknown as number;
  console.log(
    `[delivery] retry loop started (every ${RETRY_INTERVAL_MS / 1000}s)`,
  );
}

export function stopDeliveryLoop() {
  if (retryHandle !== null) {
    clearInterval(retryHandle);
    retryHandle = null;
  }
}

void ({} as unknown as Trip);
