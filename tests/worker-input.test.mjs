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
  assert.equal((await relay.cliAnswer('seen-in-url', 'owner')).status, 200);
  assert.equal((await poll(relay, 'seen-in-url', 'thief')).status, 'denied');
  assert.equal((await poll(relay, 'seen-in-url', 'cli')).status, 'ready');
});

test('a completed CLI login cannot be rebound to a second account', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  await relay.post('/cli/start', { state: 'once', verifier_hash: await hash('cli') });
  const page = async (account) => new Response(await (await relay.cliPage('once', account)).text());
  const [first, again, other] = [await page('owner'), await page('owner'), await page('mallory')];
  assert.equal((await relay.cliAnswer('once', 'owner', 'allow', first)).status, 200);
  assert.equal((await relay.cliAnswer('once', 'mallory', 'allow', other)).status, 404);
  assert.equal((await relay.cliAnswer('once', 'owner', 'allow', again)).status, 200, 'resubmitting the page is harmless');
  const { agentToken, login } = await poll(relay, 'once', 'cli');
  assert.equal(login, 'owner');
  const { results } = await relay.db.prepare('SELECT token_hash,account_id FROM agent_tokens').all();
  assert.deepEqual(results, [{ token_hash: await hash(agentToken), account_id: 'owner' }]);
});

test('a CLI login expires after ten minutes even if nobody starts another', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const start = async (state) => relay.post('/cli/start', { state, verifier_hash: await hash('cli') });
  await start('one');
  await start('two');
  assert.equal((await relay.cliAnswer('two', 'owner')).status, 200);
  const page = new Response(await (await relay.cliPage('one', 'owner')).text());
  await relay.run('UPDATE cli_logins SET created_at=?', Date.now() - 600001);
  assert.equal((await relay.cliAnswer('one', 'owner', 'allow', page)).status, 404);
  assert.equal((await poll(relay, 'two', 'cli')).status, 'unknown');
});

test('a malformed session cookie reads as signed out', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  for (const Cookie of ['sb_session=%', 'sb_session=a.!!!']) {
    const get = (path) => relay.mf.dispatchFetch('https://sb.test' + path, { headers: { Cookie } });
    assert.deepEqual(await (await get('/auth/me')).json(), { login: null });
    assert.equal((await get('/api/machines')).status, 401);
  }
});

test('dashboard JSON endpoints bound the body and reject wrong types', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const big = JSON.stringify({ state: 'big', verifier_hash: 'x', pad: 'x'.repeat(70000) });
  assert.equal((await relay.post('/cli/start', big)).status, 413);
  assert.equal((await relay.post('/auth/session', big)).status, 413);
  assert.equal((await relay.db.prepare('SELECT count(*) AS n FROM cli_logins').first()).n, 0);
  for (const [path, body, account] of [
    ['/auth/session', null], ['/cli/start', { state: {}, verifier_hash: 'x' }],
    ['/api/machines/delete', { machine_id: {} }, 'owner'], ['/api/share-codes', { machine_id: [] }, 'owner'],
    ['/api/share-codes/redeem', { code: { toString: 1, valueOf: 1 } }, 'owner'],
    ['/api/machines/revoke', { machine_id: 'node', grantee_id: { toString: 1, valueOf: 1 } }, 'owner'],
  ]) assert.equal((await relay.post(path, body, account)).status, 400, path);
});

test('MCP tool calls with non-string names or summaries stay JSON-RPC errors', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t), token = 'c'.repeat(64), hostile = { toString: 1, valueOf: 1 };
  await relay.run('INSERT INTO client_tokens(id,token_hash,account_id,app,scopes,nodes,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)',
    't', await hash(token), 'owner', 'client', '["exec"]', '[]', 0, Date.now() + 60000);
  const call = async (params) => {
    const response = await relay.mf.dispatchFetch('https://sb.test/mcp', { method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await call({ name: hostile })).error.code, -32602);
  assert.equal((await call({ name: 'exec', arguments: { machine_id: 'node', command: hostile } })).result.isError, true);
});

test('the app consent form is bounded like the other bodies', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const post = async (body) => relay.mf.dispatchFetch('https://sb.test/app/complete', {
    method: 'POST', body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://sb.test', Cookie: await relay.cookie('owner') },
  });
  assert.equal((await post('state=x&pad=' + 'x'.repeat(70000))).status, 413);
  assert.deepEqual(await (await post('state=x&decision=allow')).json(), { error: 'invalid_state' }, 'a normal form still parses');
});
