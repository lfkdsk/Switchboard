import test from 'node:test';
import assert from 'node:assert/strict';
import { getSession, handleLogout, handleSession, signSession } from '../src/auth.js';
import { clientToken, hash } from '../src/app-api.js';
import { handleOAuth, pkceChallenge } from '../src/oauth.js';
import { cliComplete, cliPoll, cliStart, verifyAgentToken } from '../src/registry.js';
import { SqliteD1 } from './fixtures/sqlite-d1.mjs';

const SESSION_SECRET = 'test-secret';
const seconds = () => Math.floor(Date.now() / 1000);
const withCookie = (value) => new Request('https://sb.test/', { headers: { cookie: `other=1; sb_session=${value}` } });

test('a session cookie is refused once expired, altered, or signed with another secret', async () => {
  const env = { SESSION_SECRET };
  const identity = { id: '101', login: 'alice', exp: seconds() + 60 };
  const good = await signSession(identity, SESSION_SECRET);
  assert.deepEqual(await getSession(withCookie(good), env), identity);

  const [, signature] = good.split('.');
  const forged = Buffer.from(JSON.stringify({ ...identity, id: '202' })).toString('base64url');
  const refused = {
    'another account under the old signature': `${forged}.${signature}`,
    'no signature': good.split('.')[0],
    'another secret': await signSession(identity, 'other-secret'),
    expired: await signSession({ ...identity, exp: seconds() - 1 }, SESSION_SECRET),
    'no expiry': await signSession({ id: '101', login: 'alice' }, SESSION_SECRET),
  };
  for (const [why, value] of Object.entries(refused)) assert.equal(await getSession(withCookie(value), env), null, why);
});

test('signing in sets a hardened seven-day cookie only for a token GitHub accepts; signing out clears it', async (t) => {
  const env = { SESSION_SECRET };
  let github;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'https://api.github.com/user');
    assert.equal(init.headers.authorization, 'Bearer gh-token');
    return github();
  });
  const signIn = () => handleSession(new Request('https://sb.test/auth/session', {
    method: 'POST', body: JSON.stringify({ github_token: 'gh-token' }),
  }), env);

  for (const answer of [
    () => new Response('{"message":"Bad credentials"}', { status: 401 }),
    () => { throw new TypeError('network down'); },
    () => Response.json({ login: 'no-id' }),
  ]) {
    github = answer;
    const refused = await signIn();
    assert.equal(refused.status, 401);
    assert.equal(refused.headers.get('set-cookie'), null);
  }

  github = () => Response.json({ id: 101, login: 'alice' });
  const cookie = (await signIn()).headers.get('set-cookie');
  for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Max-Age=604800']) assert.ok(cookie.includes(attribute), attribute);
  const session = await getSession(withCookie(/^sb_session=([^;]+)/.exec(cookie)[1]), env);
  assert.equal(session.id, '101', 'the account id is a string everywhere else');
  assert.ok(Math.abs(session.exp - seconds() - 604800) <= 2);
  assert.match(handleLogout().headers.get('set-cookie'), /^sb_session=;.*Max-Age=0/);
});

test('a CLI login hands its token over once, and only to the CLI that started it', async () => {
  const env = { DB: new SqliteD1() };
  await cliStart(env, 'state-1', await hash('cli-verifier'));
  assert.deepEqual(await cliPoll(env, 'state-1', 'cli-verifier'), { status: 'pending' });
  assert.equal(await cliComplete(env, 'never-started', { id: '101', login: 'alice' }), false);
  assert.equal(env.DB.row('SELECT count(*) AS n FROM agent_tokens').n, 0, 'an unknown state mints nothing');
  assert.equal(await cliComplete(env, 'state-1', { id: '101', login: 'alice' }), true);

  // The state is in the browser URL; someone who saw it must learn nothing, and
  // must not use the login up either.
  assert.deepEqual(await cliPoll(env, 'state-1', 'guess'), { status: 'denied' });
  const ready = await cliPoll(env, 'state-1', 'cli-verifier');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.login, 'alice');
  assert.deepEqual(await cliPoll(env, 'state-1', 'cli-verifier'), { status: 'unknown' });

  assert.equal(env.DB.row('SELECT count(*) AS n FROM cli_logins').n, 0, 'the plaintext token is gone');
  assert.equal(env.DB.row('SELECT token_hash FROM agent_tokens').token_hash, await hash(ready.agentToken));
  assert.deepEqual(await verifyAgentToken(env, ready.agentToken), { id: '101', login: 'alice' });
  assert.equal(await verifyAgentToken(env, ready.agentToken.replace(/^./, (c) => (c === '0' ? '1' : '0'))), null);
});

const origin = 'https://shell.example', resource = `${origin}/mcp`, redirect = 'https://claude.ai/callback';
const access = 'a'.repeat(64), refresh = 'b'.repeat(64);
async function oauthGrant({ accessExpires, refreshExpires }) {
  const env = { DB: new SqliteD1(), SESSION_SECRET, MCP_PUBLIC_ORIGIN: origin };
  const now = Date.now();
  env.DB.exec('INSERT INTO oauth_clients (client_id,client_name,redirect_uris,created_at) VALUES (?,?,?,?)',
    'client', 'Connector', JSON.stringify([redirect]), now);
  env.DB.exec(`INSERT INTO oauth_grants
    (id,client_id,account_id,app,scopes,nodes,access_token_hash,access_expires_at,refresh_token_hash,refresh_expires_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  'grant', 'client', 'owner', 'Connector', '["nodes:read"]', '["node-1"]',
  await hash(access), now + accessExpires, await hash(refresh), now + refreshExpires, now, now);
  const token = (params) => handleOAuth(new Request(origin + '/oauth/token', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params),
  }), env);
  const renew = (overrides = {}) => token({ grant_type: 'refresh_token', client_id: 'client', refresh_token: refresh, resource, ...overrides });
  const who = (value) => clientToken(env, new Request(resource, { headers: { authorization: `Bearer ${value}` } }));
  return { env, token, renew, who };
}

test('an expired access token is renewed once; refused renewals leave the refresh token usable', async () => {
  const { env, renew, who } = await oauthGrant({ accessExpires: -1, refreshExpires: 60_000 });
  assert.equal(await who(access), null, 'the access token has expired');
  for (const [overrides, error] of [
    [{ client_id: 'someone-else' }, 'invalid_grant'],
    [{ resource: 'https://evil.example/mcp' }, 'invalid_target'],
    [{ refresh_token: 'c'.repeat(64) }, 'invalid_grant'],
  ]) {
    const refused = await renew(overrides);
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error, error);
  }

  // Two processes of one client waking up together must not both get a pair.
  env.DB.race(/FROM oauth_grants WHERE refresh_token_hash/);
  const answers = await Promise.all([renew(), renew()]);
  assert.deepEqual(answers.map((r) => r.status).sort(), [200, 400]);
  const renewed = await answers.find((r) => r.status === 200).json();
  const identity = await who(renewed.access_token);
  assert.equal(identity.account_id, 'owner');
  assert.deepEqual([identity.scopes, identity.nodes], ['["nodes:read"]', '["node-1"]'], 'renewal does not widen the grant');
  assert.ok(identity.expires_at > Date.now() + 59 * 60_000);
});

test('an expired refresh token cannot bring a grant back', async () => {
  const { env, renew } = await oauthGrant({ accessExpires: -1, refreshExpires: -1 });
  const before = env.DB.row('SELECT * FROM oauth_grants');
  assert.equal((await renew()).status, 400);
  assert.deepEqual(env.DB.row('SELECT * FROM oauth_grants'), before);
});

test('an authorization code past its five minutes is worthless', async () => {
  const { env, token } = await oauthGrant({ accessExpires: 0, refreshExpires: 0 });
  const code = 'd'.repeat(64), verifier = 'v'.repeat(64);
  const exchange = () => token({ grant_type: 'authorization_code', client_id: 'client', redirect_uri: redirect, code, code_verifier: verifier, resource });
  env.DB.exec(`INSERT INTO oauth_authorizations
    (id,client_id,redirect_uri,code_challenge,resource,requested_scopes,selected_scopes,nodes,status,account_id,account_login,code_hash,created_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,'ready',?,?,?,?,?)`,
  'auth', 'client', redirect, await pkceChallenge(verifier), resource, '["exec"]', '["exec"]', '["node-1"]', 'owner', 'alice',
  await hash(code), 0, Date.now() - 1);
  assert.equal((await exchange()).status, 400);
  assert.equal(env.DB.row('SELECT count(*) AS n FROM oauth_grants').n, 1, 'no grant was minted');
  env.DB.exec('UPDATE oauth_authorizations SET expires_at=?', Date.now() + 60_000);
  assert.equal((await exchange()).status, 200, 'the same request works in time');
});
