import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { handleOAuth, pkceChallenge, publicOrigin } from '../src/oauth.js';
import { handleApp, clientToken, hash } from '../src/app-api.js';
import { handleDevSession, signSession } from '../src/auth.js';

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

const origin = 'https://shell.example';
const resource = `${origin}/mcp`;
const redirect = 'https://claude.ai/api/mcp/auth_callback';
const verifier = 'correct-verifier-'.padEnd(64, 'v');

async function setup(overrides = {}) {
  const env = { DB: new DB(), SESSION_SECRET: 'test-secret', MCP_PUBLIC_ORIGIN: origin, ...overrides };
  const cookie = 'sb_session=' + await signSession({ id: 'owner', login: 'alice', exp: Math.floor(Date.now() / 1000) + 3600 }, env.SESSION_SECRET);
  env.DB.db.prepare('INSERT INTO machines (machine_id,account_id,account_login,name,created_at,last_seen,peer,platform) VALUES (?,?,?,?,?,?,?,?)')
    .run('node-1', 'owner', 'alice', 'laptop', Date.now(), Date.now(), 1, 'linux');
  return { env, cookie };
}

function oauth(ctx, path, { method = 'GET', headers = {}, body } = {}) {
  return handleOAuth(new Request(origin + path, { method, headers, ...(body == null ? {} : { body }) }), ctx.env);
}

async function register(ctx, redirectUris = [redirect], name = 'Claude') {
  const response = await oauth(ctx, '/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': crypto.randomUUID() },
    body: JSON.stringify({ client_name: name, redirect_uris: redirectUris, token_endpoint_auth_method: 'none' }),
  });
  return { response, body: await response.clone().json() };
}

async function approve(ctx, clientId, { scopes = ['nodes:read', 'fs:read'], nodes = ['node-1'], decision = 'allow', state = 'opaque-client-state' } = {}) {
  const challenge = await pkceChallenge(verifier);
  const query = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: 'S256', resource,
    scope: 'nodes:read fs:read fs:write exec', state,
  });
  const page = await oauth(ctx, '/oauth/authorize?' + query, { headers: { cookie: ctx.cookie } });
  const html = await page.text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(html)?.[1];
  const csrf = /name="csrf" value="([a-f0-9]+)"/.exec(html)?.[1];
  assert.ok(requestId && csrf, html);
  const form = new URLSearchParams({ request_id: requestId, csrf, decision });
  for (const scope of scopes) form.append('scopes', scope);
  for (const node of nodes) form.append('nodes', node);
  const response = await oauth(ctx, '/oauth/authorize', {
    method: 'POST', headers: { cookie: ctx.cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body: form,
  });
  return { response, location: new URL(response.headers.get('location')) };
}

async function exchange(ctx, clientId, code, codeVerifier = verifier) {
  return oauth(ctx, '/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirect, code, code_verifier: codeVerifier, resource }),
  });
}

test('OAuth metadata and DCR advertise a public PKCE authorization server and validate redirect URIs', async () => {
  const ctx = await setup();
  const protectedResource = await (await oauth(ctx, '/.well-known/oauth-protected-resource')).json();
  assert.equal(protectedResource.resource, resource);
  assert.deepEqual(protectedResource.authorization_servers, [origin]);
  assert.deepEqual(protectedResource.scopes_supported, ['nodes:read', 'fs:read', 'fs:write', 'exec']);
  const metadata = await (await oauth(ctx, '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, origin);
  assert.equal(metadata.registration_endpoint, origin + '/oauth/register');
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);

  for (const uri of ['http://evil.example/callback', 'http://127.0.0.2/callback', 'https://ok.example/cb#fragment']) {
    const { response, body } = await register(ctx, [uri]);
    assert.equal(response.status, 400);
    assert.equal(body.error, 'invalid_redirect_uri');
  }
  const { response, body } = await register(ctx, [redirect, 'http://localhost:3456/callback', 'http://127.0.0.1:9999/cb']);
  assert.equal(response.status, 201);
  assert.match(body.client_id, /^sb_[a-f0-9]{48}$/);
  assert.equal(ctx.env.DB.db.prepare('SELECT client_name FROM oauth_clients WHERE client_id=?').get(body.client_id).client_name, 'Claude');
  assert.equal(publicOrigin(new Request(origin), { MCP_PUBLIC_ORIGIN: 'http://not-loopback.example' }), 'https://shell.lfkdsk.org');
  assert.equal(publicOrigin(new Request(origin), { MCP_PUBLIC_ORIGIN: 'http://localhost:8787' }), 'http://localhost:8787');
});

test('DCR is rate limited per source bucket', async () => {
  const ctx = await setup({ OAUTH_DCR_LIMIT: '1' });
  const headers = { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.8' };
  const body = JSON.stringify({ client_name: 'one', redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
  assert.equal((await oauth(ctx, '/oauth/register', { method: 'POST', headers, body })).status, 201);
  const second = await oauth(ctx, '/oauth/register', { method: 'POST', headers, body });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).error, 'too_many_requests');
});

test('authorization code is PKCE-bound and single-use; refresh rotates hashes and revoke kills both credentials', async () => {
  const ctx = await setup(), registration = await register(ctx);
  const clientId = registration.body.client_id;
  const approval = await approve(ctx, clientId);
  assert.equal(approval.response.status, 302);
  assert.equal(approval.location.searchParams.get('state'), 'opaque-client-state');
  assert.equal(approval.location.searchParams.get('iss'), origin);
  const code = approval.location.searchParams.get('code');
  assert.match(code, /^[a-f0-9]{64}$/);

  const wrong = await exchange(ctx, clientId, code, 'wrong-verifier-'.padEnd(64, 'x'));
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error, 'invalid_grant');
  const [first, second] = await Promise.all([exchange(ctx, clientId, code), exchange(ctx, clientId, code)]);
  assert.deepEqual([first.status, second.status].sort(), [200, 400]);
  const issuedResponse = first.status === 200 ? first : second;
  const issued = await issuedResponse.json();
  assert.match(issued.access_token, /^[a-f0-9]{64}$/);
  assert.match(issued.refresh_token, /^[a-f0-9]{64}$/);
  assert.equal(issued.expires_in, 3600);
  assert.equal(issued.scope, 'nodes:read fs:read');
  const stored = ctx.env.DB.db.prepare('SELECT * FROM oauth_grants').get();
  assert.equal(stored.access_token_hash, await hash(issued.access_token));
  assert.equal(stored.refresh_token_hash, await hash(issued.refresh_token));
  assert.ok(!JSON.stringify(stored).includes(issued.access_token));
  assert.ok(!JSON.stringify(stored).includes(issued.refresh_token));

  const refreshRequest = value => oauth(ctx, '/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: value, resource }),
  });
  const rotatedResponse = await refreshRequest(issued.refresh_token);
  assert.equal(rotatedResponse.status, 200);
  const rotated = await rotatedResponse.json();
  assert.notEqual(rotated.access_token, issued.access_token);
  assert.notEqual(rotated.refresh_token, issued.refresh_token);
  assert.equal((await refreshRequest(issued.refresh_token)).status, 400);
  assert.equal(await clientToken(ctx.env, new Request(resource, { headers: { authorization: 'Bearer ' + issued.access_token } })), null);
  assert.ok(await clientToken(ctx.env, new Request(resource, { headers: { authorization: 'Bearer ' + rotated.access_token } })));

  const revoked = await oauth(ctx, '/oauth/revoke', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: rotated.refresh_token, client_id: clientId }),
  });
  assert.equal(revoked.status, 200);
  assert.equal(await clientToken(ctx.env, new Request(resource, { headers: { authorization: 'Bearer ' + rotated.access_token } })), null);
  assert.equal((await refreshRequest(rotated.refresh_token)).status, 400);
});

test('consent names the self-declared client and redirect host, deny uses access_denied', async () => {
  const ctx = await setup(), registration = await register(ctx, [redirect], '<self-declared>');
  const challenge = await pkceChallenge(verifier);
  const query = new URLSearchParams({ response_type: 'code', client_id: registration.body.client_id, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: 'S256', resource, scope: 'nodes:read fs:read', state: 'deny-state' });
  const page = await oauth(ctx, '/oauth/authorize?' + query, { headers: { cookie: ctx.cookie } });
  const html = await page.text();
  assert.match(html, /&lt;self-declared&gt;/);
  assert.match(html, /claude\.ai/);
  assert.match(html, /self-declared/i);
  assert.doesNotMatch(html, /value="(?:fs:write|exec)"/);
  const denied = await approve(ctx, registration.body.client_id, { decision: 'deny', scopes: [], nodes: [], state: 'deny-state' });
  assert.equal(denied.location.searchParams.get('error'), 'access_denied');
  assert.equal(denied.location.searchParams.get('state'), 'deny-state');
});

test('dashboard can mint a one-time connector token with the same scope/machine policy and revoke it', async () => {
  const ctx = await setup();
  const manual = await handleApp(new Request(origin + '/api/apps/manual', {
    method: 'POST', headers: { cookie: ctx.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'Pioneer connector', scopes: ['nodes:read', 'fs:read'], nodes: ['node-1'] }),
  }), ctx.env);
  assert.equal(manual.status, 200);
  const value = await manual.json();
  assert.match(value.access_token, /^[a-f0-9]{64}$/);
  assert.equal(ctx.env.DB.db.prepare('SELECT token_hash FROM client_tokens WHERE id=?').get(value.id).token_hash, await hash(value.access_token));
  assert.ok(await clientToken(ctx.env, new Request(resource, { headers: { authorization: 'Bearer ' + value.access_token } })));
  const revoke = await handleApp(new Request(origin + '/api/apps/revoke', {
    method: 'POST', headers: { cookie: ctx.cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ id: value.id, kind: 'app' }),
  }), ctx.env);
  assert.equal(revoke.status, 200);
  assert.equal(await clientToken(ctx.env, new Request(resource, { headers: { authorization: 'Bearer ' + value.access_token } })), null);
});

test('legacy client-token revoke route also revokes OAuth access and refresh state', async () => {
  const ctx = await setup();
  const accessToken = 'a'.repeat(64), refreshToken = 'b'.repeat(64), now = Date.now();
  ctx.env.DB.db.prepare(`INSERT INTO oauth_clients (client_id,client_name,redirect_uris,created_at) VALUES (?,?,?,?)`)
    .run('client', 'Connector', JSON.stringify([redirect]), now);
  ctx.env.DB.db.prepare(`INSERT INTO oauth_grants
    (id,client_id,account_id,app,scopes,nodes,access_token_hash,access_expires_at,refresh_token_hash,refresh_expires_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('grant', 'client', 'owner', 'Connector', JSON.stringify(['nodes:read']), JSON.stringify(['node-1']),
      await hash(accessToken), now + 3600000, await hash(refreshToken), now + 86400000, now, now);
  const response = await handleApp(new Request(origin + '/api/v1/token/revoke', {
    method: 'POST', headers: { authorization: 'Bearer ' + accessToken },
  }), ctx.env);
  assert.equal(response.status, 200);
  assert.ok(ctx.env.DB.db.prepare('SELECT revoked_at FROM oauth_grants WHERE id=?').get('grant').revoked_at);
  assert.equal(await clientToken(ctx.env, new Request(resource, { headers: { authorization: 'Bearer ' + accessToken } })), null);
  const refresh = await oauth(ctx, '/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: 'client', refresh_token: refreshToken, resource }),
  });
  assert.equal(refresh.status, 400);
  assert.equal((await refresh.json()).error, 'invalid_grant');
});

test('development session bypass requires both the explicit binding and a loopback hostname', async () => {
  const env = { SESSION_SECRET: 'test', DEV_SESSION_BYPASS: '1' };
  assert.equal((await handleDevSession(new Request('https://shell.lfkdsk.org/auth/dev-session', { method: 'POST' }), env)).status, 404);
  assert.equal((await handleDevSession(new Request('http://localhost:8787/auth/dev-session', { method: 'POST' }), { SESSION_SECRET: 'test' })).status, 404);
  const allowed = await handleDevSession(new Request('http://127.0.0.1:8787/auth/dev-session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'local-user', login: 'local' }),
  }), env);
  assert.equal(allowed.status, 200);
  assert.match(allowed.headers.get('set-cookie'), /^sb_session=/);
  assert.equal((await allowed.json()).dev_only, true);
});
