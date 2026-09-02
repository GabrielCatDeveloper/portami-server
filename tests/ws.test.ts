import { assertEquals } from '@std/assert';
import { createTrip, initStore, resetStore } from '../db.ts';
import { createTestKeyPair, makeTestEnvelope } from '../auth.ts';
import { handleConnection } from '../ws.ts';

class FakeSocket {
  static OPEN = 1;
  readyState = FakeSocket.OPEN;
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, (event: MessageEvent) => void>();

  addEventListener(type: string, listener: (event: MessageEvent) => void) {
    this.listeners.set(type, listener);
  }

  send(value: string) {
    this.sent.push(value);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
  }

  receive(value: string) {
    this.listeners.get('message')?.({ data: value } as MessageEvent);
  }
}

Deno.test('WebSocket requires an authenticated owner', async () => {
  Deno.env.set('PORTAMI_STORE', 'memory');
  resetStore();
  await initStore();
  const { priv, pub } = await createTestKeyPair();
  await createTrip({
    id: 't-owner',
    routeId: 'r-owner',
    routeVersionAtStart: 1,
    startedAt: Date.now(),
    anonId: 'test-user',
    ownerPubKey: pub,
  });
  const socket = new FakeSocket();
  handleConnection(socket as unknown as WebSocket);
  const auth = {
    kind: 'auth',
    ...await makeTestEnvelope({ tripId: 't-owner' }, priv, pub, 'ws-auth'),
  };
  socket.receive(JSON.stringify(auth));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(socket.closed, false);
  assertEquals(socket.sent.at(-1), JSON.stringify({ kind: 'pong' }));
  const subscribe = {
    kind: 'subscribe',
    tripId: 't-owner',
    ...await makeTestEnvelope({ tripId: 't-owner' }, priv, pub, 'ws-subscribe'),
  };
  socket.receive(JSON.stringify(subscribe));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(socket.closed, false);
  const unauthenticated = new FakeSocket();
  handleConnection(unauthenticated as unknown as WebSocket);
  unauthenticated.receive(JSON.stringify(subscribe));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(unauthenticated.closed, true);
  resetStore();
  Deno.env.delete('PORTAMI_STORE');
});
