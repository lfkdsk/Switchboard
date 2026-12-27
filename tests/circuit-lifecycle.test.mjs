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
