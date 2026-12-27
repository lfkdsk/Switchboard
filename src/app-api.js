import { consentFormAction, isJson, json, getSession, sameOriginPost } from './auth.js';
import { listReachableMachines, machineAccess } from './registry.js';
import { nodeRequest } from './node-request.js';

export const SCOPES = ['nodes:read', 'fs:read', 'fs:write', 'exec'];
const CALLBACK = 'https://fleet.lfkdsk.org/chat/switchboard/callback';
const TTL = 30 * 86400000;
const enc = new TextEncoder();
export async function hash(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(value)))].map(b => b.toString(16).padStart(2, '0')).join('');
}
const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
const fail = (code, status = 400) => { throw Object.assign(new Error(code), { status }); };
export const escape = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const reply = (data, status = 200) => json(data, status, { 'cache-control': 'no-store' });
async function body(request) {
  const reader = request.body?.getReader();
  let size = 0, text = ''; const decoder = new TextDecoder();
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > 7 * 1024 * 1024) { await reader.cancel(); fail('body_too_large', 413); }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally { reader.releaseLock(); }
  }
  try { const b = JSON.parse(text); if (!b || typeof b !== 'object' || Array.isArray(b)) fail('bad_json'); return b; }
  catch { fail('bad_json'); }
}
// The consent form is a handful of short fields.
export async function form(request) {
  const reader = request.body?.getReader(), chunks = [];
  let size = 0;
  while (reader) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.byteLength;
    if (size > 64 * 1024) { await reader.cancel(); fail('body_too_large', 413); }
    chunks.push(value);
  }
  return new Response(new Blob(chunks), { headers: { 'content-type': request.headers.get('content-type') || '' } }).formData();
}
export async function clientToken(env, request) {
  const token = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') || '')?.[1];
  if (!token) return null;
  const tokenHash = await hash(token), now = Date.now();
  const app = await env.DB.prepare('SELECT * FROM client_tokens WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?')
    .bind(tokenHash, now).first();
  if (app) return { ...app, token_kind: 'app' };
  return env.DB.prepare(`SELECT id,access_token_hash AS token_hash,account_id,app,scopes,nodes,
    created_at,access_expires_at AS expires_at,revoked_at,'oauth' AS token_kind
    FROM oauth_grants WHERE access_token_hash=? AND revoked_at IS NULL AND access_expires_at>?`)
    .bind(tokenHash, now).first();
}
async function login(env, state) {
  return env.DB.prepare('SELECT * FROM app_logins WHERE state=? AND expires_at>?').bind(state || '', Date.now()).first();
}
function sameOrigin(request) {
  if (!sameOriginPost(request)) fail('invalid_origin', 403);
}
function sameOriginJson(request) {
  sameOrigin(request);
  if (!isJson(request)) fail('invalid_content_type', 415);
}
export async function handleApp(request, env) {
  const url = new URL(request.url), p = url.pathname;
  try {
    if (p.startsWith('/api/v1/')) return await api(request, env, url);
    if (p === '/app/start' && request.method === 'POST') {
      const b = await body(request);
      const allowed = (env.APP_RETURN_TO_ALLOWLIST || CALLBACK).split(',').map(s => s.trim());
      if (!allowed.includes(b.return_to)) fail('invalid_return_to');
      if (typeof b.state !== 'string' || !/^[A-Za-z0-9_-]{24,128}$/.test(b.state) ||
          typeof b.verifier_hash !== 'string' || !/^[a-f0-9]{64}$/.test(b.verifier_hash) ||
          typeof b.app !== 'string' || !b.app.trim() || b.app.length > 100 ||
          !Array.isArray(b.scopes) || !b.scopes.length || b.scopes.some(s => !SCOPES.includes(s))) fail('invalid_request');
      const r = await env.DB.prepare(`INSERT OR IGNORE INTO app_logins
        (state,verifier_hash,app,return_to,scopes,created_at,expires_at) VALUES (?,?,?,?,?,?,?)`)
        .bind(b.state, b.verifier_hash, b.app, b.return_to, JSON.stringify([...new Set(b.scopes)]), Date.now(), Date.now() + 600000).run();
      if (!r.meta.changes) fail('state_reused', 409);
      return reply({ login_url: `${url.origin}/app-login?state=${encodeURIComponent(b.state)}` });
    }
    if (p === '/app/token' && request.method === 'POST') {
      const b = await body(request), row = await login(env, b.state);
      if (!row || typeof b.verifier !== 'string' || b.verifier.length < 24 || b.verifier.length > 256 || await hash(b.verifier) !== row.verifier_hash) fail('invalid_grant');
      if (row.status !== 'ready') fail(row.status === 'denied' ? 'denied' : 'invalid_grant');
      const token = random(), id = crypto.randomUUID(), now = Date.now();
      // Atomic INSERT ... SELECT consumes only a ready grant. The batch transitions
      // it in the same transaction; concurrent exchanges cannot both mint a token.
      const results = await env.DB.batch([
        env.DB.prepare(`INSERT INTO client_tokens (id,token_hash,account_id,app,scopes,nodes,created_at,expires_at)
          SELECT ?,?,account_id,app,scopes,nodes,?,? FROM app_logins WHERE state=? AND status='ready' AND expires_at>?`)
          .bind(id, await hash(token), now, now + TTL, b.state, now),
        env.DB.prepare("UPDATE app_logins SET status='consumed' WHERE state=? AND status='ready'").bind(b.state),
      ]);
      if (!results[0].meta.changes) fail('invalid_grant');
      return reply({ access_token: token, token_type: 'Bearer', expires_at: now + TTL, scopes: JSON.parse(row.scopes), nodes: JSON.parse(row.nodes) });
    }
    const session = await getSession(request, env);
    if (p === '/app-login' && request.method === 'GET') {
      const row = await login(env, url.searchParams.get('state'));
      if (!row || row.status !== 'pending') fail('invalid_state');
      if (!session) return Response.redirect(`${url.origin}/auth/login?state=${encodeURIComponent('app:' + row.state)}`, 302);
      const machines = await listReachableMachines(env, session.id);
      const csrf = await hash((request.headers.get('cookie') || '') + row.state);
      return new Response(`<!doctype html><meta charset="utf-8"><title>Authorize application</title>
        <h1>Authorize ${escape(row.app)}</h1><p>This application name is supplied by the requester. Only authorize an application you trust.</p>
        <form method="post" action="/app/complete"><input type="hidden" name="state" value="${escape(row.state)}">
        <input type="hidden" name="csrf" value="${csrf}"><h2>Permissions</h2>
        ${JSON.parse(row.scopes).map(s => `<label><input type="checkbox" name="scopes" value="${s}" ${['nodes:read','fs:read'].includes(s) ? 'checked' : ''}>${s}</label><br>`).join('')}
        <h2>Machines</h2><p>Selected machines only; future machines require new authorization.</p>
        ${machines.map(m => `<label><input type="checkbox" name="nodes" value="${escape(m.machine_id)}" checked>${escape(m.name || m.machine_id)} (${m.shared ? 'shared' : 'owned'})</label><br>`).join('')}
        <button name="decision" value="allow">Allow</button><button name="decision" value="deny">Deny</button></form>`,
        { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': `default-src 'none'; ${consentFormAction(row.return_to)}; frame-ancestors 'none'; base-uri 'none'`, 'referrer-policy': 'same-origin' } });
    }
    if (!session) fail('not_signed_in', 401);
    if (p === '/app/complete' && request.method === 'POST') {
      sameOrigin(request);
      const f = await form(request), row = await login(env, f.get('state'));
      if (!row || row.status !== 'pending') fail('invalid_state');
      if (f.get('csrf') !== await hash((request.headers.get('cookie') || '') + row.state)) fail('invalid_csrf', 403);
      if (!['allow', 'deny'].includes(f.get('decision'))) fail('invalid_decision');
      const denied = f.get('decision') === 'deny';
      const scopes = [...new Set(f.getAll('scopes'))], nodes = [...new Set(f.getAll('nodes'))];
      const reachable = await listReachableMachines(env, session.id);
      if (scopes.some(s => !JSON.parse(row.scopes).includes(s)) || nodes.some(n => !reachable.some(m => m.machine_id === n))) fail('invalid_selection');
      const r = await env.DB.prepare(`UPDATE app_logins SET status=?,account_id=?,account_login=?,scopes=?,nodes=? WHERE state=? AND status='pending' AND expires_at>?`)
        .bind(denied ? 'denied' : 'ready', session.id, session.login, JSON.stringify(scopes), JSON.stringify(nodes), row.state, Date.now()).run();
      if (!r.meta.changes) fail('invalid_state');
      const target = new URL(row.return_to); target.searchParams.set('state', row.state);
      if (denied) target.searchParams.set('error', 'denied');
      return new Response(null, { status: 302, headers: { location: target.href, 'cache-control': 'no-store' } });
    }
    if (p === '/api/apps' && request.method === 'GET') {
      const { results } = await env.DB.prepare(`SELECT * FROM (
        SELECT id,app,scopes,nodes,created_at,expires_at,NULL AS refresh_expires_at,revoked_at,'app' AS kind
          FROM client_tokens WHERE account_id=?
        UNION ALL
        SELECT id,app,scopes,nodes,created_at,access_expires_at AS expires_at,refresh_expires_at,revoked_at,'oauth' AS kind
          FROM oauth_grants WHERE account_id=?
      ) ORDER BY created_at DESC LIMIT 100`).bind(session.id, session.id).all();
      return reply({ apps: results });
    }
    if (p === '/api/apps/manual' && request.method === 'POST') {
      sameOriginJson(request);
      const b = await body(request), app = typeof b.app === 'string' ? b.app.trim() : '';
      const scopes = Array.isArray(b.scopes) ? [...new Set(b.scopes)] : [];
      const nodes = Array.isArray(b.nodes) ? [...new Set(b.nodes)] : [];
      if (!app || app.length > 100 || !scopes.length || scopes.some(scope => !SCOPES.includes(scope)) ||
          nodes.some(node => typeof node !== 'string')) fail('invalid_request');
      const reachable = await listReachableMachines(env, session.id);
      if (nodes.some(node => !reachable.some(machine => machine.machine_id === node))) fail('invalid_selection');
      const token = random(), id = crypto.randomUUID(), now = Date.now(), expiresAt = now + TTL;
      await env.DB.prepare(`INSERT INTO client_tokens
        (id,token_hash,account_id,app,scopes,nodes,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?)`)
        .bind(id, await hash(token), session.id, app, JSON.stringify(scopes), JSON.stringify(nodes), now, expiresAt).run();
      return reply({ id, access_token: token, token_type: 'Bearer', expires_at: expiresAt, scopes, nodes });
    }
    if (p === '/api/apps/revoke' && request.method === 'POST') {
      sameOriginJson(request);
      const b = await body(request);
      if (b.kind != null && !['app', 'oauth'].includes(b.kind)) fail('invalid_request');
      const now = Date.now();
      if (b.kind !== 'oauth') await env.DB.prepare('UPDATE client_tokens SET revoked_at=? WHERE id=? AND account_id=?').bind(now, b.id, session.id).run();
      if (b.kind !== 'app') await env.DB.prepare('UPDATE oauth_grants SET revoked_at=?,updated_at=? WHERE id=? AND account_id=?').bind(now, now, b.id, session.id).run();
      return reply({ ok: true });
    }
    if (p === '/api/apps/audit' && request.method === 'GET') {
      const { results } = await env.DB.prepare('SELECT * FROM app_audit WHERE account_id=? ORDER BY created_at DESC LIMIT 100').bind(session.id).all();
      return reply({ operations: results });
    }
    return reply({ error: 'not_found' }, 404);
  } catch (e) { return reply({ error: e.status ? e.message : 'internal_error' }, e.status || 500); }
}

async function api(request, env, url) {
  const started = Date.now();
  let token = null, machine = null, operation = url.pathname.slice(0, 200), summary = '', result = 'internal_error';
  try {
    token = await clientToken(env, request);
    if (!token) fail('invalid_token', 401);
    if (url.pathname === '/api/v1/token/revoke' && request.method === 'POST') {
      const now = Date.now();
      if (token.token_kind === 'oauth') {
        await env.DB.prepare('UPDATE oauth_grants SET revoked_at=?,updated_at=? WHERE id=? AND account_id=?')
          .bind(now, now, token.id, token.account_id).run();
      } else {
        await env.DB.prepare('UPDATE client_tokens SET revoked_at=? WHERE id=? AND account_id=?')
          .bind(now, token.id, token.account_id).run();
      }
      result = 'ok'; return reply({ ok: true });
    }
    const scopes = JSON.parse(token.scopes), nodes = JSON.parse(token.nodes);
    if (url.pathname === '/api/v1/nodes' && request.method === 'GET') {
      if (!scopes.includes('nodes:read')) fail('insufficient_scope', 403);
      const available = (await listReachableMachines(env, token.account_id)).filter(m => m.peer && (nodes === null || nodes.includes(m.machine_id)));
      result = 'ok'; return reply({ nodes: available.map(m => ({ id: m.machine_id, name: m.name, online: m.online, os: m.platform, shared: !!m.shared })) });
    }
    const match = /^\/api\/v1\/nodes\/([^/]+)\/(exec|fs\/(list|stat|read|write|search))$/.exec(url.pathname);
    if (!match || request.method !== 'POST') fail('not_found', 404);
    machine = decodeURIComponent(match[1]); operation = match[2];
    const b = await body(request);
    summary = String(operation === 'exec' ? b.cmd || '' : b.path || '.').slice(0, 256);
    const scope = operation === 'exec' ? 'exec' : operation === 'fs/write' ? 'fs:write' : 'fs:read';
    if (!scopes.includes(scope)) fail('insufficient_scope', 403);
    if (nodes !== null && !nodes.includes(machine)) fail('node_forbidden', 403);
    const access = await machineAccess(env, machine, token.account_id);
    if (!access) fail('node_forbidden', 403);
    if (!access.peer) fail('peer_denied', 403);
    if (operation === 'exec' && (typeof b.cmd !== 'string' || !b.cmd.trim() || b.cmd.length > 32768 ||
        (b.cwd != null && typeof b.cwd !== 'string') || (b.timeout != null && (!Number.isInteger(b.timeout) || b.timeout < 1 || b.timeout > 600000)))) fail('invalid_exec');
    const response = await nodeRequest(env, machine, token.account_id, access, operation, b);
    result = response.error || 'ok';
    return reply(response, response.error ? (response.error === 'node_outdated' ? 426 : 400) : 200);
  } catch (e) {
    result = e.status ? e.message : 'internal_error'; return reply({ error: result }, e.status || 500);
  } finally {
    await writeAudit(env, { createdAt: started, token, machine, operation, summary, result, durationMs: Date.now() - started });
  }
}

export async function writeAudit(env, { createdAt = Date.now(), token = null, machine = null, operation, summary = '', result, durationMs = 0 }) {
  await env.DB.prepare(`INSERT INTO app_audit (id,created_at,account_id,app,machine_id,operation,summary,result,duration_ms) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(), createdAt, token?.account_id || null, token?.app || null, machine,
      String(operation || '').slice(0, 200), String(summary || '').slice(0, 256), String(result || 'internal_error'), Math.max(0, Math.trunc(durationMs))).run();
}
