import { consentFormAction, getSession, json, sameOriginPost } from './auth.js';
import { SCOPES, hash } from './app-api.js';
import { listReachableMachines } from './registry.js';


const PRODUCTION_ORIGIN = 'https://shell.lfkdsk.org';
const ACCESS_TTL = 60 * 60 * 1000;
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000;
const AUTHORIZATION_TTL = 10 * 60 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const REGISTRATION_WINDOW = 60 * 60 * 1000;
const DEFAULT_REGISTRATION_LIMIT = 20;
const enc = new TextEncoder();

const escape = value => String(value).replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

function randomHex(bytes = 32) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function fail(error, status = 400, description = error) {
  throw Object.assign(new Error(error), { status, description, oauth: true });
}

function noStore(headers = {}) {
  return { 'cache-control': 'no-store', pragma: 'no-cache', ...headers };
}

function oauthReply(data, status = 200, headers = {}) {
  return json(data, status, noStore(headers));
}

function oauthError(error, status = 400, description = error, headers = {}) {
  return oauthReply({ error, error_description: description }, status, headers);
}

export function publicOrigin(_request, env) {
  const configured = env.MCP_PUBLIC_ORIGIN || PRODUCTION_ORIGIN;
  try {
    const url = new URL(configured);
    const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (!(url.protocol === 'https:' || localHttp) || url.username || url.password) throw new Error();
    return url.origin;
  } catch {
    return PRODUCTION_ORIGIN;
  }
}

export function resourceUri(request, env) {
  return `${publicOrigin(request, env)}/mcp`;
}

export function resourceMetadataUri(request, env) {
  return `${publicOrigin(request, env)}/.well-known/oauth-protected-resource`;
}

export function bearerChallenge(request, env, error = null) {
  const parts = [`resource_metadata="${resourceMetadataUri(request, env)}"`];
  if (error) parts.push(`error="${error}"`);
  parts.push(`scope="${SCOPES.join(' ')}"`);
  return `Bearer ${parts.join(', ')}`;
}

export async function pkceChallenge(verifier) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(verifier)));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function readText(request, max = 65536) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) fail('invalid_request', 413, 'request body is too large');
  const reader = request.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let size = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        fail('invalid_request', 413, 'request body is too large');
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

async function jsonBody(request) {
  let parsed;
  try { parsed = JSON.parse(await readText(request)); } catch { fail('invalid_client_metadata', 400, 'body must be a JSON object'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('invalid_client_metadata', 400, 'body must be a JSON object');
  return parsed;
}

async function formBody(request) {
  const type = (request.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  const text = await readText(request);
  if (type === 'application/json') {
    let value;
    try { value = JSON.parse(text); } catch { fail('invalid_request', 400, 'invalid JSON body'); }
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('invalid_request');
    return new URLSearchParams(Object.entries(value).map(([key, item]) => [key, String(item)]));
  }
  if (type && type !== 'application/x-www-form-urlencoded') fail('invalid_request', 415, 'use application/x-www-form-urlencoded');
  return new URLSearchParams(text);
}

function validRedirectUri(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
}

function parseRedirectUris(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20 ||
      value.some(uri => !validRedirectUri(uri)) || new Set(value).size !== value.length) {
    fail('invalid_redirect_uri', 400, 'redirect_uris must contain unique HTTPS URLs or HTTP localhost/127.0.0.1 URLs');
  }
  return value;
}

function registrationBucket(request) {
  const source = request.headers.get('cf-connecting-ip') || request.headers.get('x-real-ip') || 'unknown';
  return source.slice(0, 128);
}

async function rateLimitRegistration(request, env) {
  const now = Date.now(), bucket = await hash(registrationBucket(request));
  await env.DB.prepare(`INSERT INTO oauth_registration_limits (bucket,window_start,count) VALUES (?,?,1)
    ON CONFLICT(bucket) DO UPDATE SET
      window_start=CASE WHEN ?-window_start>=? THEN ? ELSE window_start END,
      count=CASE WHEN ?-window_start>=? THEN 1 ELSE count+1 END`)
    .bind(bucket, now, now, REGISTRATION_WINDOW, now, now, REGISTRATION_WINDOW).run();
  const row = await env.DB.prepare('SELECT count,window_start FROM oauth_registration_limits WHERE bucket=?').bind(bucket).first();
  const configured = Number(env.OAUTH_DCR_LIMIT);
  const limit = Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_REGISTRATION_LIMIT;
  if (row.count > limit) {
    const retry = Math.max(1, Math.ceil((row.window_start + REGISTRATION_WINDOW - now) / 1000));
    fail('too_many_requests', 429, `registration rate limit exceeded; retry in ${retry} seconds`);
  }
}

function metadata(request, env, kind) {
  const origin = publicOrigin(request, env), resource = `${origin}/mcp`;
  if (kind === 'resource') {
    return oauthReply({
      resource,
      resource_name: 'Switchboard MCP',
      authorization_servers: [origin],
      scopes_supported: SCOPES,
      bearer_methods_supported: ['header'],
    });
  }
  return oauthReply({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    revocation_endpoint: `${origin}/oauth/revoke`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: SCOPES,
    authorization_response_iss_parameter_supported: true,
  });
}

async function register(request, env) {
  await rateLimitRegistration(request, env);
  const body = await jsonBody(request);
  if (body.token_endpoint_auth_method != null && body.token_endpoint_auth_method !== 'none') {
    fail('invalid_client_metadata', 400, 'only public clients with token_endpoint_auth_method=none are supported');
  }
  if (body.grant_types != null && (!Array.isArray(body.grant_types) ||
      body.grant_types.some(value => !['authorization_code', 'refresh_token'].includes(value)))) {
    fail('invalid_client_metadata', 400, 'unsupported grant_types');
  }
  if (body.response_types != null && (!Array.isArray(body.response_types) ||
      body.response_types.some(value => value !== 'code'))) {
    fail('invalid_client_metadata', 400, 'only response_type=code is supported');
  }
  const redirectUris = parseRedirectUris(body.redirect_uris);
  const name = body.client_name == null ? 'Unnamed MCP client' : String(body.client_name).trim();
  if (!name || name.length > 100) fail('invalid_client_metadata', 400, 'client_name must be 1-100 characters');
  const clientId = `sb_${randomHex(24)}`, now = Date.now();
  await env.DB.prepare('INSERT INTO oauth_clients (client_id,client_name,redirect_uris,created_at) VALUES (?,?,?,?)')
    .bind(clientId, name, JSON.stringify(redirectUris), now).run();
  return oauthReply({
    client_id: clientId,
    client_id_issued_at: Math.floor(now / 1000),
    client_name: name,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  }, 201);
}

function parseScopes(value) {
  const scopes = [...new Set(String(value || '').split(/\s+/).filter(Boolean))];
  if (!scopes.length || scopes.some(scope => !SCOPES.includes(scope))) fail('invalid_scope', 400, 'requested scope is not supported');
  return scopes;
}

async function authorizationRow(env, id) {
  return env.DB.prepare(`SELECT a.*,c.client_name,c.redirect_uris FROM oauth_authorizations a
    JOIN oauth_clients c ON c.client_id=a.client_id WHERE a.id=? AND a.expires_at>?`)
    .bind(id || '', Date.now()).first();
}

function authorizationRedirect(row, origin, values) {
  const target = new URL(row.redirect_uri);
  for (const [key, value] of Object.entries(values)) if (value != null) target.searchParams.set(key, value);
  if (row.state != null) target.searchParams.set('state', row.state);
  target.searchParams.set('iss', origin);
  return new Response(null, { status: 302, headers: noStore({ location: target.href, 'referrer-policy': 'no-referrer' }) });
}

async function beginAuthorization(request, env, url) {
  const clientId = url.searchParams.get('client_id') || '';
  const client = await env.DB.prepare('SELECT * FROM oauth_clients WHERE client_id=?').bind(clientId).first();
  if (!client) fail('invalid_client', 400, 'unknown client_id');
  const redirectUri = url.searchParams.get('redirect_uri');
  if (!redirectUri || !JSON.parse(client.redirect_uris).includes(redirectUri)) fail('invalid_request', 400, 'redirect_uri is not registered');
  if (url.searchParams.get('response_type') !== 'code') fail('unsupported_response_type');
  if (url.searchParams.get('code_challenge_method') !== 'S256') fail('invalid_request', 400, 'PKCE S256 is required');
  const challenge = url.searchParams.get('code_challenge') || '';
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) fail('invalid_request', 400, 'invalid code_challenge');
  const resources = url.searchParams.getAll('resource');
  const expectedResource = resourceUri(request, env);
  if (resources.length !== 1 || resources[0] !== expectedResource) fail('invalid_target', 400, `resource must be ${expectedResource}`);
  const scopes = url.searchParams.has('scope') ? parseScopes(url.searchParams.get('scope')) : SCOPES;
  const state = url.searchParams.get('state');
  if (state != null && state.length > 1024) fail('invalid_request', 400, 'state is too long');
  const id = crypto.randomUUID(), now = Date.now();
  await env.DB.prepare(`INSERT INTO oauth_authorizations
    (id,client_id,redirect_uri,code_challenge,state,resource,requested_scopes,created_at,expires_at)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(id, clientId, redirectUri, challenge, state, expectedResource, JSON.stringify(scopes), now, now + AUTHORIZATION_TTL).run();
  return authorizationRow(env, id);
}

function consentPage(request, row, machines, csrf) {
  const requested = JSON.parse(row.requested_scopes);
  const redirectHost = new URL(row.redirect_uri).host;
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Authorize MCP connector</title><style>body{font:16px system-ui;max-width:680px;margin:48px auto;padding:0 20px;color:#191919}fieldset{border:1px solid #ccc;border-radius:8px;margin:18px 0;padding:16px}label{display:block;margin:8px 0}.warn{background:#fff4d6;padding:12px;border-radius:8px}.actions{display:flex;gap:10px}button{padding:9px 16px}</style>
    <h1>Authorize ${escape(row.client_name)}</h1>
    <p>Redirect destination: <strong>${escape(redirectHost)}</strong></p>
    <p class="warn">The client name is self-declared. Confirm the name and redirect host before granting access.</p>
    <form method="post" action="/oauth/authorize"><input type="hidden" name="request_id" value="${escape(row.id)}"><input type="hidden" name="csrf" value="${csrf}">
    <fieldset><legend>Permissions</legend>${requested.map(scope => `<label><input type="checkbox" name="scopes" value="${scope}" ${['nodes:read', 'fs:read'].includes(scope) ? 'checked' : ''}> ${scope}</label>`).join('')}</fieldset>
    <fieldset><legend>Machines</legend><p>Only selected machines are available. Future machines require a new grant.</p>${machines.length ? machines.map(machine => `<label><input type="checkbox" name="nodes" value="${escape(machine.machine_id)}" checked> ${escape(machine.name || machine.machine_id)} (${machine.shared ? 'shared' : 'owned'})</label>`).join('') : '<p>No reachable machines.</p>'}</fieldset>
    <div class="actions"><button name="decision" value="allow">Allow</button><button name="decision" value="deny">Deny</button></div></form></html>`, {
      headers: noStore({
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; ${consentFormAction(row.redirect_uri)}; frame-ancestors 'none'; base-uri 'none'`,
        'referrer-policy': 'same-origin',
      }),
    });
}

async function authorizeGet(request, env, url) {
  const row = url.searchParams.has('request_id')
    ? await authorizationRow(env, url.searchParams.get('request_id'))
    : await beginAuthorization(request, env, url);
  if (!row || row.status !== 'pending') fail('invalid_request', 400, 'authorization request is invalid or expired');
  const session = await getSession(request, env);
  if (!session) {
    return Response.redirect(`${new URL(request.url).origin}/auth/login?state=${encodeURIComponent(`oauth:${row.id}`)}`, 302);
  }
  const machines = await listReachableMachines(env, session.id);
  const csrf = await hash((request.headers.get('cookie') || '') + row.id);
  return consentPage(request, row, machines, csrf);
}

async function authorizePost(request, env) {
  if (!sameOriginPost(request)) fail('invalid_request', 403, 'invalid Origin');
  const session = await getSession(request, env);
  if (!session) fail('access_denied', 401, 'sign in before approving a connector');
  const form = await formBody(request), row = await authorizationRow(env, form.get('request_id'));
  if (row && row.status !== 'pending') fail('invalid_request', 400, 'this authorization was already answered; return to the app and reconnect if it did not finish');
  if (!row) fail('invalid_request', 400, 'authorization request is invalid or expired; return to the app and start the connection again');
  if (form.get('csrf') !== await hash((request.headers.get('cookie') || '') + row.id)) fail('invalid_request', 403, 'invalid CSRF token');
  const decision = form.get('decision');
  if (!['allow', 'deny'].includes(decision)) fail('invalid_request', 400, 'invalid consent decision');
  const origin = publicOrigin(request, env);
  if (decision === 'deny') {
    const result = await env.DB.prepare("UPDATE oauth_authorizations SET status='denied',account_id=?,account_login=? WHERE id=? AND status='pending' AND expires_at>?")
      .bind(session.id, session.login, row.id, Date.now()).run();
    if (!result.meta.changes) fail('invalid_request', 400, 'authorization request was already used');
    return authorizationRedirect(row, origin, { error: 'access_denied', error_description: 'The user denied access' });
  }
  const requested = JSON.parse(row.requested_scopes);
  const scopes = [...new Set(form.getAll('scopes'))], nodes = [...new Set(form.getAll('nodes'))];
  const reachable = await listReachableMachines(env, session.id);
  if (scopes.some(scope => !requested.includes(scope)) || nodes.some(node => !reachable.some(machine => machine.machine_id === node))) {
    fail('invalid_request', 400, 'scope or machine selection was tampered with');
  }
  const code = randomHex(), now = Date.now();
  const result = await env.DB.prepare(`UPDATE oauth_authorizations SET
    status='ready',account_id=?,account_login=?,selected_scopes=?,nodes=?,code_hash=?,expires_at=?
    WHERE id=? AND status='pending' AND expires_at>?`)
    .bind(session.id, session.login, JSON.stringify(scopes), JSON.stringify(nodes), await hash(code), now + CODE_TTL, row.id, now).run();
  if (!result.meta.changes) fail('invalid_request', 400, 'authorization request was already used');
  return authorizationRedirect(row, origin, { code });
}

async function exchangeCode(params, request, env) {
  const code = params.get('code') || '', clientId = params.get('client_id') || '';
  const redirectUri = params.get('redirect_uri') || '', verifier = params.get('code_verifier') || '';
  if (!/^[a-f0-9]{64}$/.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) fail('invalid_grant');
  const row = await env.DB.prepare(`SELECT a.*,c.client_name FROM oauth_authorizations a
    JOIN oauth_clients c ON c.client_id=a.client_id
    WHERE a.code_hash=? AND a.status='ready' AND a.expires_at>?`)
    .bind(await hash(code), Date.now()).first();
  if (!row || row.client_id !== clientId || row.redirect_uri !== redirectUri || await pkceChallenge(verifier) !== row.code_challenge) fail('invalid_grant');
  const suppliedResource = params.get('resource');
  if (suppliedResource != null && suppliedResource !== row.resource) fail('invalid_target');
  const accessToken = randomHex(), refreshToken = randomHex(), id = crypto.randomUUID(), now = Date.now();
  const accessExpires = now + ACCESS_TTL, refreshExpires = now + REFRESH_TTL;
  const results = await env.DB.batch([
    env.DB.prepare(`INSERT INTO oauth_grants
      (id,client_id,account_id,app,scopes,nodes,access_token_hash,access_expires_at,refresh_token_hash,refresh_expires_at,created_at,updated_at)
      SELECT ?,client_id,account_id,?,selected_scopes,nodes,?,?,?,?,?,? FROM oauth_authorizations
      WHERE id=? AND code_hash=? AND status='ready' AND expires_at>?`)
      .bind(id, row.client_name, await hash(accessToken), accessExpires, await hash(refreshToken), refreshExpires, now, now, row.id, row.code_hash, now),
    env.DB.prepare("UPDATE oauth_authorizations SET status='consumed',code_hash=NULL WHERE id=? AND status='ready'").bind(row.id),
  ]);
  if (!results[0].meta.changes) fail('invalid_grant');
  return oauthReply({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_TTL / 1000),
    refresh_token: refreshToken,
    scope: JSON.parse(row.selected_scopes).join(' '),
    resource: row.resource,
  });
}

async function refresh(params, request, env) {
  const token = params.get('refresh_token') || '', clientId = params.get('client_id') || '';
  if (!/^[a-f0-9]{64}$/.test(token) || !clientId) fail('invalid_grant');
  const oldHash = await hash(token), now = Date.now();
  const row = await env.DB.prepare(`SELECT * FROM oauth_grants WHERE refresh_token_hash=?
    AND revoked_at IS NULL AND refresh_expires_at>?`).bind(oldHash, now).first();
  if (!row || row.client_id !== clientId) fail('invalid_grant');
  const suppliedResource = params.get('resource');
  const expectedResource = resourceUri(request, env);
  if (suppliedResource != null && suppliedResource !== expectedResource) fail('invalid_target');
  const accessToken = randomHex(), refreshToken = randomHex();
  const accessExpires = now + ACCESS_TTL, refreshExpires = now + REFRESH_TTL;
  const result = await env.DB.prepare(`UPDATE oauth_grants SET access_token_hash=?,access_expires_at=?,
    refresh_token_hash=?,refresh_expires_at=?,updated_at=? WHERE id=? AND refresh_token_hash=?
    AND revoked_at IS NULL AND refresh_expires_at>?`)
    .bind(await hash(accessToken), accessExpires, await hash(refreshToken), refreshExpires, now, row.id, oldHash, now).run();
  if (!result.meta.changes) fail('invalid_grant');
  return oauthReply({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: Math.floor(ACCESS_TTL / 1000),
    refresh_token: refreshToken,
    scope: JSON.parse(row.scopes).join(' '),
    resource: expectedResource,
  });
}

async function token(request, env) {
  const params = await formBody(request), grantType = params.get('grant_type');
  if (grantType === 'authorization_code') return exchangeCode(params, request, env);
  if (grantType === 'refresh_token') return refresh(params, request, env);
  fail('unsupported_grant_type');
}

async function revoke(request, env) {
  const params = await formBody(request), tokenValue = params.get('token') || '';
  if (/^[a-f0-9]{64}$/.test(tokenValue)) {
    const tokenHash = await hash(tokenValue);
    await env.DB.prepare(`UPDATE oauth_grants SET revoked_at=?,updated_at=?
      WHERE revoked_at IS NULL AND (access_token_hash=? OR refresh_token_hash=?)`)
      .bind(Date.now(), Date.now(), tokenHash, tokenHash).run();
  }
  return new Response(null, { status: 200, headers: noStore() });
}

export async function handleOAuth(request, env) {
  const url = new URL(request.url), path = url.pathname;
  try {
    if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp') {
      if (!['GET', 'HEAD'].includes(request.method)) return oauthError('method_not_allowed', 405, 'use GET', { allow: 'GET, HEAD' });
      const response = metadata(request, env, 'resource');
      return request.method === 'HEAD' ? new Response(null, response) : response;
    }
    if (path === '/.well-known/oauth-authorization-server') {
      if (!['GET', 'HEAD'].includes(request.method)) return oauthError('method_not_allowed', 405, 'use GET', { allow: 'GET, HEAD' });
      const response = metadata(request, env, 'server');
      return request.method === 'HEAD' ? new Response(null, response) : response;
    }
    if (path === '/oauth/register' && request.method === 'POST') return await register(request, env);
    if (path === '/oauth/authorize' && request.method === 'GET') return await authorizeGet(request, env, url);
    if (path === '/oauth/authorize' && request.method === 'POST') return await authorizePost(request, env);
    if (path === '/oauth/token' && request.method === 'POST') return await token(request, env);
    if (path === '/oauth/revoke' && request.method === 'POST') return await revoke(request, env);
    return oauthError('not_found', 404, 'OAuth endpoint not found');
  } catch (error) {
    if (error?.oauth) {
      const headers = error.status === 429 ? { 'retry-after': '3600' } : {};
      return oauthError(error.message, error.status, error.description, headers);
    }
    return oauthError('server_error', 500, 'OAuth request failed');
  }
}
