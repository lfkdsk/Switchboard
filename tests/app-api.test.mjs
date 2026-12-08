import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleApp, hash } from '../src/app-api.js';
import { signSession } from '../src/auth.js';
import { verifyAgentToken } from '../src/registry.js';

// Real SQLite queries behind the same async D1 surface, including atomic batches.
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
    try { const result = statements.map(s => s.run()); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
}
const origin = 'https://shell.example';
const callback = 'https://fleet.lfkdsk.org/chat/switchboard/callback';
const verifier = 'v'.repeat(32);
async function setup() {
  const env = { DB: new DB(), SESSION_SECRET: 'test-secret' };
  const cookie = 'sb_session=' + await signSession({ id: 'owner', login: 'alice', exp: Math.floor(Date.now()/1000)+3600 }, env.SESSION_SECRET);
  env.DB.db.prepare('INSERT INTO machines (machine_id,account_id,account_login,name,created_at,last_seen,peer,platform) VALUES (?,?,?,?,?,?,?,?)')
    .run('node-1', 'owner', 'alice', 'laptop', Date.now(), Date.now(), 1, 'linux');
  const request = (path, b, extra = {}) => handleApp(new Request(origin + path, {
    method: b === undefined ? 'GET' : 'POST', headers: { cookie, origin, ...(b !== undefined ? { 'content-type': 'application/json' } : {}), ...extra },
    ...(b !== undefined ? { body: JSON.stringify(b) } : {}),
  }), env);
  return { env, cookie, request };
}
async function start(ctx, scopes = ['nodes:read','fs:read','fs:write','exec'], overrides = {}) {
  const state = crypto.randomUUID();
  const response = await ctx.request('/app/start', { state, verifier_hash: await hash(verifier), app: '<fleet>', return_to: callback, scopes, ...overrides });
  return { state, response };
}
async function complete(ctx, state, { decision = 'allow', scopes = ['nodes:read','fs:read'], nodes = ['node-1'] } = {}) {
  const page = await ctx.request('/app-login?state=' + state), html = await page.text();
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(html)?.[1] || '';
  const form = new URLSearchParams({ state, csrf, decision });
  for (const scope of scopes) form.append('scopes', scope);
  for (const node of nodes) form.append('nodes', node);
  return handleApp(new Request(origin + '/app/complete', { method: 'POST', headers: { cookie: ctx.cookie, origin }, body: form }), ctx.env);
}
async function authorize(ctx, scopes = ['nodes:read','fs:read'], nodes = ['node-1']) {
  const { state, response } = await start(ctx, scopes); assert.equal(response.status, 200);
  assert.equal((await complete(ctx, state, { scopes, nodes })).status, 302);
  const r = await ctx.request('/app/token', { state, verifier }); assert.equal(r.status, 200);
  return { state, ...(await r.json()) };
}
const bearer = token => ({ authorization: 'Bearer ' + token });

test('authorization page, explicit sensitive scopes, one-time exchange and hashed client-only credential', async () => {
  const ctx = await setup(), { state, response } = await start(ctx);
  assert.equal(response.status, 200);
  const page = await ctx.request('/app-login?state=' + state), html = await page.text();
  assert.match(html, /Authorize &lt;fleet&gt;/);
  assert.match(html, /value="fs:read" checked/);
  assert.doesNotMatch(html, /value="(?:exec|fs:write)" checked/);
  const redirect = await complete(ctx, state);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get('location'), callback + '?state=' + state);
  assert.equal((await ctx.request('/app/token', { state, verifier: 'wrong'.repeat(8) })).status, 400);
  const [a, b] = await Promise.all([ctx.request('/app/token', { state, verifier }), ctx.request('/app/token', { state, verifier })]);
  assert.deepEqual([a.status,b.status].sort(), [200,400]);
  const value = await (a.status === 200 ? a : b).json();
  assert.match(value.access_token, /^[a-f0-9]{64}$/);
  assert.deepEqual(value.scopes, ['nodes:read','fs:read']);
  assert.ok(Math.abs(value.expires_at - Date.now() - 30*86400000) < 2000);
  const stored = ctx.env.DB.db.prepare('SELECT * FROM client_tokens').get();
  assert.equal(stored.token_hash, await hash(value.access_token));
  assert.ok(!JSON.stringify(stored).includes(value.access_token));
  assert.equal(await verifyAgentToken(ctx.env, value.access_token), null);
  assert.equal((await complete(ctx, state)).status, 400);
  assert.equal((await start(ctx, ['exec'], { state })).response.status, 409);
});

test('reject redirect abuse, expired state, denied grant, scope/node tampering, origin and CSRF', async () => {
  const ctx = await setup();
  for (const return_to of ['https://evil.example', callback + '?next=evil', callback + '/extra']) {
    assert.equal((await start(ctx, ['exec'], { return_to })).response.status, 400);
  }
  const { state } = await start(ctx, ['fs:read']);
  assert.equal((await complete(ctx, state, { scopes: ['exec'] })).status, 400);
  assert.equal((await complete(ctx, state, { scopes: ['fs:read'], nodes: ['stranger'] })).status, 400);
  const denied = await complete(ctx, state, { decision: 'deny', scopes: [] });
  assert.equal(denied.status, 302); assert.match(denied.headers.get('location'), /error=denied/);
  assert.equal((await (await ctx.request('/app/token', { state, verifier })).json()).error, 'denied');
  const pending = await start(ctx);
  const form = new URLSearchParams({ state: pending.state, decision: 'allow', csrf: 'bad' });
  for (const testOrigin of ['https://evil.example', origin]) {
    const r = await handleApp(new Request(origin+'/app/complete', { method:'POST', headers:{ cookie:ctx.cookie, origin:testOrigin }, body:form }), ctx.env);
    assert.equal(r.status, 403);
  }
  ctx.env.DB.db.prepare('UPDATE app_logins SET expires_at=0 WHERE state=?').run(pending.state);
  assert.equal((await ctx.request('/app-login?state='+pending.state)).status, 400);
  const login = await start(ctx);
  const r = await handleApp(new Request(origin+'/app-login?state='+login.state), ctx.env);
  assert.equal(r.status, 302); assert.match(r.headers.get('location'), /auth\/login\?state=app%3A/);
});

test('token scope, machine allowlist, expiry, immediate revoke, and durable audit', async () => {
  const ctx = await setup(), token = await authorize(ctx), headers = bearer(token.access_token);
  const nodes = await ctx.request('/api/v1/nodes', undefined, headers);
  assert.deepEqual((await nodes.json()).nodes.map(n => [n.id,n.os,n.shared]), [['node-1','linux',false]]);
  for (const path of ['fs/write','exec']) {
    const r = await ctx.request('/api/v1/nodes/node-1/'+path, { path:'secret', cmd:'echo x' }, headers);
    assert.equal(r.status, 403); assert.equal((await r.json()).error, 'insufficient_scope');
  }
  assert.equal((await ctx.request('/api/v1/nodes/other/fs/read', {}, headers)).status, 403);
  ctx.env.DB.db.prepare('UPDATE machines SET peer=0').run();
  assert.equal((await (await ctx.request('/api/v1/nodes/node-1/fs/read', {}, headers)).json()).error,'peer_denied');
  ctx.env.DB.db.prepare('UPDATE client_tokens SET expires_at=0').run();
  assert.equal((await ctx.request('/api/v1/nodes', undefined, headers)).status,401);
  ctx.env.DB.db.prepare('UPDATE client_tokens SET expires_at=?').run(Date.now()+100000);
  const apps = await (await ctx.request('/api/apps')).json();
  assert.equal((await ctx.request('/api/apps/revoke', { id:apps.apps[0].id })).status,200);
  assert.equal((await ctx.request('/api/v1/nodes', undefined, headers)).status,401);
  const rows = ctx.env.DB.db.prepare('SELECT * FROM app_audit ORDER BY created_at').all();
  assert.equal(rows.length,7);
  assert.equal(rows[0].account_id,'owner'); assert.equal(rows[0].app,'<fleet>');
  assert.equal(rows[1].operation,'fs/write'); assert.equal(rows[1].summary,'secret');
  assert.equal(rows[1].result,'insufficient_scope'); assert.ok(rows.every(r => r.duration_ms >= 0));
  assert.equal((await (await ctx.request('/api/apps/audit')).json()).operations.length,5);
});

test('shared machine grants are rechecked on each call, client token cannot manage applications', async () => {
  const ctx = await setup();
  ctx.env.DB.db.prepare("UPDATE machines SET account_id='other'").run();
  ctx.env.DB.db.prepare('INSERT INTO machine_grants VALUES (?,?,?,?,?,?,?,NULL)').run('node-1','owner','alice','other','bob',Date.now(),Date.now()+100000);
  const token = await authorize(ctx), headers = bearer(token.access_token);
  assert.equal((await (await ctx.request('/api/v1/nodes',undefined,headers)).json()).nodes[0].shared,true);
  ctx.env.DB.db.prepare('UPDATE machine_grants SET revoked_at=?').run(Date.now());
  assert.equal((await ctx.request('/api/v1/nodes/node-1/fs/read',{},headers)).status,403);
  ctx.env.DB.db.prepare('UPDATE machine_grants SET revoked_at=NULL,expires_at=0').run();
  assert.equal((await ctx.request('/api/v1/nodes/node-1/fs/read',{},headers)).status,403);
  assert.equal((await handleApp(new Request(origin+'/api/apps',{ headers }),ctx.env)).status,401);
  const none = await authorize(ctx, ['nodes:read'], []);
  assert.deepEqual((await (await ctx.request('/api/v1/nodes',undefined,bearer(none.access_token))).json()).nodes,[]);
  assert.equal((await ctx.request('/api/v1/token/revoke',{},headers)).status,200);
  assert.equal((await ctx.request('/api/v1/nodes',undefined,headers)).status,401);
});
