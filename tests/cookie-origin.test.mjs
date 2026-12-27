import test from 'node:test';
import assert from 'node:assert/strict';
import { startRelay, ORIGIN } from './fixtures/relay.mjs';

const WRITES = [
  ['/auth/session', { github_token: '' }], ['/auth/logout', ''],
  ['/api/machines/delete', { machine_id: 'none' }], ['/api/machines/revoke', { machine_id: 'none', grantee_id: 'x' }],
  ['/api/share-codes', { machine_id: 'none' }], ['/api/share-codes/redeem', { code: 'none' }],
  ['/api/apps/manual', {}], ['/api/apps/revoke', { id: 'none' }],
];

test('session-cookie writes are refused from any other origin', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  for (const [path, body] of WRITES) {
    for (const Origin of ['https://other.sb.test', 'http://sb.test', 'null', null]) {
      assert.equal((await relay.post(path, body, 'owner', { Origin })).status, 403, `${path} from ${Origin}`);
    }
    assert.notEqual((await relay.post(path, body, 'owner')).status, 403, `${path} from the dashboard`);
    if (path === '/auth/logout') continue; // has no body to describe
    assert.equal((await relay.post(path, body, 'owner', { 'content-type': 'text/plain' })).status, 415, `${path} as text`);
    assert.notEqual((await relay.post(path, body, 'owner', { 'content-type': 'application/json; charset=utf-8' })).status, 415);
  }
});

test('a machine cannot be deleted from another origin', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  await relay.run("INSERT INTO machines(machine_id,account_id,account_login,created_at,last_seen) VALUES ('node','owner','owner',0,0)");
  const count = async () => (await relay.db.prepare('SELECT count(*) AS n FROM machines').first()).n;
  await relay.post('/api/machines/delete', { machine_id: 'node' }, 'owner', { Origin: 'https://other.sb.test', 'content-type': 'text/plain' });
  assert.equal(await count(), 1);
  assert.equal((await relay.post('/api/machines/delete', { machine_id: 'node' }, 'owner')).status, 200);
  assert.equal(await count(), 0);
});

test('a session-cookie terminal opens only from the relay origin', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  await relay.daemon('owner');
  const Cookie = await relay.cookie('owner'), url = 'role=browser&machine=node';
  for (const Origin of ['https://other.sb.test', 'null']) assert.equal((await relay.open(url, { Cookie, Origin })).status, 403, Origin);
  assert.equal((await relay.open(url, { Cookie })).status, 403, 'browsers always send Origin on an upgrade');
  assert.equal((await relay.browser('owner')).status, 101);
});

test('token clients need no Origin', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  assert.equal((await relay.daemon('owner')).status, 101);
  assert.equal((await relay.peer('owner')).status, 101);
  assert.equal((await relay.open(`role=browser&token=${'t'.repeat(24)}`, {})).status, 101);
  assert.equal((await relay.post('/cli/start', { state: 's', verifier_hash: 'h' }, null, { Origin: null })).status, 200);
  const headers = { 'x-switchboard-agent': await relay.agentToken('owner') };
  assert.equal((await relay.mf.dispatchFetch(ORIGIN + '/api/nodes', { headers })).status, 200);
  const mcp = await relay.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, null, { Origin: null });
  assert.equal(mcp.status, 401, 'asks for a token rather than an Origin');
});
