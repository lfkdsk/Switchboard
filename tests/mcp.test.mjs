import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleMcp, CURRENT_PROTOCOL_VERSION } from '../src/mcp.js';
import { hash } from '../src/app-api.js';

class DB {
  constructor() { this.db = new DatabaseSync(':memory:'); this.db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8')); }
  prepare(sql) {
    const stmt = this.db.prepare(sql); let args = [];
    return { bind(...values) { args = values; return this; },
      async first() { return stmt.get(...args) || null; },
      async all() { return { results: stmt.all(...args) }; },
      run() { return { meta: { changes: Number(stmt.run(...args).changes) } }; },
    };
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try { const result = statements.map(statement => statement.run()); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}

const origin = 'https://shell.example', accessToken = 'a'.repeat(64);

function offlineCircuit() {
  const socket = new EventTarget();
  socket.accept = () => {};
  socket.close = () => {};
  socket.send = () => queueMicrotask(() => socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: '_relay', event: 'daemon-offline' }) })));
  return { idFromName: value => value, get: () => ({ fetch: async () => ({ webSocket: socket, status: 101 }) }) };
}

async function setup(scopes = ['nodes:read', 'fs:read'], circuit = offlineCircuit()) {
  const env = { DB: new DB(), MCP_PUBLIC_ORIGIN: origin, CIRCUIT: circuit };
  const now = Date.now();
  env.DB.db.prepare('INSERT INTO machines (machine_id,account_id,account_login,name,created_at,last_seen,peer,platform) VALUES (?,?,?,?,?,?,?,?)')
    .run('node-1', 'owner', 'alice', 'laptop', now, now, 1, 'linux');
  env.DB.db.prepare('INSERT INTO client_tokens (id,token_hash,account_id,app,scopes,nodes,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('token-1', await hash(accessToken), 'owner', 'MCP test', JSON.stringify(scopes), JSON.stringify(['node-1']), now, now + 60000);
  return env;
}

function legacy(env, method, params = {}, id = 1, extra = {}) {
  return handleMcp(new Request(origin + '/mcp', {
    method: 'POST', headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...(extra.headers || {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }), env);
}

function modern(env, method, params = {}, id = 1, overrides = {}) {
  const body = {
    jsonrpc: '2.0', id, method,
    params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': CURRENT_PROTOCOL_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} } },
  };
  const headers = {
    authorization: 'Bearer ' + accessToken,
    accept: 'application/json, text/event-stream', 'content-type': 'application/json',
    'MCP-Protocol-Version': CURRENT_PROTOCOL_VERSION, 'Mcp-Method': method,
    ...(method === 'tools/call' ? { 'Mcp-Name': params.name } : {}), ...(overrides.headers || {}),
  };
  if (overrides.body) Object.assign(body, overrides.body);
  return handleMcp(new Request(origin + '/mcp', { method: 'POST', headers, body: JSON.stringify(body) }), env);
}

test('MCP advertises OAuth on 401 and refuses GET when no SSE stream exists', async () => {
  const env = await setup();
  const get = await handleMcp(new Request(origin + '/mcp'), env);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  const unauthorized = await handleMcp(new Request(origin + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  }), env);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('www-authenticate'), `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="nodes:read fs:read fs:write exec"`);
});

test('legacy initialize negotiates a supported revision without requiring a session id', async () => {
  const env = await setup();
  const response = await legacy(env, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('mcp-session-id'), null);
  const value = await response.json();
  assert.equal(value.result.protocolVersion, '2025-06-18');
  assert.deepEqual(value.result.capabilities, { tools: { listChanged: false } });
});

test('current revision validates request metadata headers and exposes server/discover', async () => {
  const env = await setup();
  const discovered = await (await modern(env, 'server/discover')).json();
  assert.equal(discovered.result.resultType, 'complete');
  assert.ok(discovered.result.supportedVersions.includes(CURRENT_PROTOCOL_VERSION));
  const mismatch = await modern(env, 'ping', {}, 2, { headers: { 'Mcp-Method': 'tools/list' } });
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, -32020);
  const unsupported = await modern(env, 'ping', {}, 3, {
    headers: { 'MCP-Protocol-Version': '2099-01-01' },
    body: { params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01', 'io.modelcontextprotocol/clientCapabilities': {} } } },
  });
  assert.equal(unsupported.status, 400);
  const error = (await unsupported.json()).error;
  assert.equal(error.code, -32022);
  assert.ok(error.data.supported.includes(CURRENT_PROTOCOL_VERSION));
});

test('tools/list is scope-filtered with precise annotations', async () => {
  const env = await setup(['nodes:read', 'fs:read']);
  const response = await modern(env, 'tools/list');
  const result = (await response.json()).result;
  assert.equal(result.resultType, 'complete');
  assert.equal(result.cacheScope, 'private');
  assert.deepEqual(result.tools.map(tool => tool.name), ['list_machines', 'fs_list', 'fs_stat', 'fs_read', 'fs_search']);
  assert.ok(result.tools.slice(1).every(tool => tool.annotations.readOnlyHint === true));
  assert.ok(!result.tools.some(tool => ['fs_write', 'exec'].includes(tool.name)));
});

test('tools/call returns text, audits client name, and reports scope/offline errors as isError results', async () => {
  const env = await setup(['nodes:read', 'fs:read']);
  const listed = await modern(env, 'tools/call', { name: 'list_machines', arguments: {} }, 1);
  const listedResult = (await listed.json()).result;
  assert.equal(listedResult.isError, false);
  assert.match(listedResult.content[0].text, /"id":"node-1"/);

  const denied = await modern(env, 'tools/call', { name: 'fs_write', arguments: { machine_id: 'node-1', path: 'x', data: 'x' } }, 2);
  const deniedResult = (await denied.json()).result;
  assert.equal(deniedResult.isError, true);
  assert.match(deniedResult.content[0].text, /insufficient_scope/);

  const offline = await modern(env, 'tools/call', { name: 'fs_read', arguments: { machine_id: 'node-1', path: 'x' } }, 3);
  const offlineResult = (await offline.json()).result;
  assert.equal(offlineResult.isError, true);
  assert.match(offlineResult.content[0].text, /node_offline/);

  const rows = env.DB.db.prepare('SELECT app,operation,result FROM app_audit ORDER BY created_at,id').all();
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.app === 'MCP test'));
  assert.ok(rows.some(row => row.operation === 'mcp:fs_write' && row.result === 'insufficient_scope'));
  assert.ok(rows.some(row => row.operation === 'fs/read' && row.result === 'node_offline'));
});

test('node_outdated is an isError result and dashboard-style revocation immediately produces 401', async () => {
  const circuit = { idFromName: value => value, get: () => ({ fetch: async () => ({ status: 426 }) }) };
  const env = await setup(['fs:read'], circuit);
  const outdated = await modern(env, 'tools/call', { name: 'fs_stat', arguments: { machine_id: 'node-1', path: '.' } });
  const result = (await outdated.json()).result;
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /node_outdated/);
  env.DB.db.prepare('UPDATE client_tokens SET revoked_at=?').run(Date.now());
  const revoked = await modern(env, 'tools/list');
  assert.equal(revoked.status, 401);
  assert.match(revoked.headers.get('www-authenticate'), /error="invalid_token"/);
});

test('unknown tools are rejected as JSON-RPC errors and still audited with the client name', async () => {
  const env = await setup(['nodes:read']);
  const response = await modern(env, 'tools/call', { name: 'not_a_tool', arguments: {} });
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.error.code, -32602);
  const audit = env.DB.db.prepare('SELECT app,operation,result FROM app_audit').get();
  assert.deepEqual({ ...audit }, { app: 'MCP test', operation: 'mcp:not_a_tool', result: 'unknown_tool' });
});
