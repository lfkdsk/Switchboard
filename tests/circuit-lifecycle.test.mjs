import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { NONCE, startRelay, until, delay, scoped, fromBrowser, relayEvents } from './fixtures/relay.mjs';

test('a failed grant snapshot refuses the new daemon without resetting the circuit', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const daemon = await relay.daemon('owner'), browser = await relay.browser('owner');
  await relay.run('ALTER TABLE machine_grants RENAME TO machine_grants_gone');
  assert.equal((await relay.daemon('owner')).status, 503);
  browser.send({ type: 'still-here' });
  await until(() => fromBrowser(daemon, 'still-here').length, 'incumbent daemon to keep receiving frames');
});

// workerd reports a protocol error or an oversized frame through
// webSocketError only; no webSocketClose follows it.
async function rawSocket(relay, t, query, header) {
  const url = await relay.mf.ready;
  const socket = net.connect(url.port, url.hostname);
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  socket.write(`GET /ws?${query} HTTP/1.1\r\nHost: sb.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${header}\r\n\r\n`);
  const head = await new Promise((resolve) => socket.once('data', resolve));
  assert.match(head.toString('latin1'), /^HTTP\/1\.1 101/);
  return {
    breakProtocol: () => socket.write(Buffer.from([0x83, 0x80, 0, 0, 0, 0])), // reserved opcode
    sendText: (text) => { // zero mask, 16-bit length
      const body = Buffer.from(text);
      socket.write(Buffer.concat([Buffer.from([0x81, 0xfe, body.length >> 8, body.length & 255, 0, 0, 0, 0]), body]));
    },
  };
}

test('a browser socket that errors is reported to the daemon as gone', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const daemon = await relay.daemon('owner');
  const raw = await rawSocket(relay, t, 'role=browser&machine=node', `Origin: http://sb.test\r\nCookie: ${await relay.cookie('owner')}`);
  await until(() => relayEvents(daemon, 'browser-status').some((e) => e.online), 'browser online');
  raw.breakProtocol();
  await until(() => relayEvents(daemon, 'browser-status').some((e) => !e.online), 'browser offline');
});

test('a daemon socket that errors takes the machine offline', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const raw = await rawSocket(relay, t, 'role=daemon&machine=node&peer=1',
    `x-switchboard-agent: ${await relay.agentToken('owner')}`);
  const browser = await relay.browser('owner');
  raw.breakProtocol();
  await until(() => relayEvents(browser, 'daemon-offline').length, 'daemon-offline');
  await until(async () => (await relay.db.prepare('SELECT online FROM machines').first()).online === 0, 'machine offline in D1');
  const late = await relay.browser('owner');
  await until(() => relayEvents(late, 'daemon-offline').length, 'a later browser to be told the daemon is offline');
});

test('frames from a replaced daemon no longer reach browsers', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  // A raw socket ignores the relay's close frame, as a hung or in-flight daemon does.
  const old = await rawSocket(relay, t, 'role=daemon&machine=node&peer=1&protocol=account-sessions-v1&protocol-nonce=' + NONCE,
    `x-switchboard-agent: ${await relay.agentToken('owner')}`);
  const browser = await relay.browser('owner');
  const route = { kind: 'account', accountId: 'owner' };
  old.sendText(JSON.stringify(scoped(route, { type: 'before' })));
  await until(() => browser.messages.some((m) => m.type === 'before'), 'the raw daemon to be wired up');
  const fresh = await relay.daemon('owner');
  old.sendText(JSON.stringify(scoped(route, { type: 'stale' })));
  await delay(150);
  fresh.send(scoped(route, { type: 'fresh' }));
  await until(() => browser.messages.some((m) => m.type === 'fresh'), 'the live daemon');
  assert.equal(browser.messages.some((m) => m.type === 'stale'), false);
});
