import test from 'node:test';
import assert from 'node:assert/strict';
import { startRelay } from './fixtures/relay.mjs';
import { hash } from '../src/app-api.js';

const poll = async (relay, state, verifier) => (await relay.mf.dispatchFetch(
  `https://sb.test/cli/poll?state=${state}&verifier=${verifier}`)).json();

test('a CLI login state cannot be re-registered with another verifier', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  await relay.post('/cli/start', { state: 'seen-in-url', verifier_hash: await hash('cli') });
  assert.equal((await relay.post('/cli/start', { state: 'seen-in-url', verifier_hash: await hash('thief') })).status, 409);
  assert.equal((await relay.post('/cli/complete', { state: 'seen-in-url' }, 'owner')).status, 200);
  assert.equal((await poll(relay, 'seen-in-url', 'thief')).status, 'denied');
  assert.equal((await poll(relay, 'seen-in-url', 'cli')).status, 'ready');
});

test('a completed CLI login cannot be rebound to a second account', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  await relay.post('/cli/start', { state: 'once', verifier_hash: await hash('cli') });
  assert.equal((await relay.post('/cli/complete', { state: 'once' }, 'owner')).status, 200);
  assert.equal((await relay.post('/cli/complete', { state: 'once' }, 'mallory')).status, 404);
  assert.equal((await relay.post('/cli/complete', { state: 'once' }, 'owner')).status, 200, 'reloading the page is harmless');
  const { agentToken, login } = await poll(relay, 'once', 'cli');
  assert.equal(login, 'owner');
  const { results } = await relay.db.prepare('SELECT token_hash,account_id FROM agent_tokens').all();
  assert.deepEqual(results, [{ token_hash: await hash(agentToken), account_id: 'owner' }]);
});
