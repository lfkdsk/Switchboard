// A real Worker + Circuit Durable Object + D1 on a local workerd, for tests
// that need actual WebSocket and storage semantics rather than fakes.
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { hash } from '../../src/app-api.js';
import { signSession } from '../../src/auth.js';

export const ORIGIN = 'https://sb.test';
export const NONCE = 'nonce'.repeat(8);
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(check, what, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(20);
  }
}

// circuitDelayMs holds a browser upgrade between the Worker's access check and
// the Circuit, which is where a concurrent revoke can land.
export async function startRelay(t, { circuitDelayMs = 0, ...bindings } = {}) {
  const bundle = await build({
    stdin: {
      resolveDir: new URL('../../src', import.meta.url).pathname,
      contents: `import worker from './index.js'; export { Circuit } from './index.js';
        export default { fetch(request, env, ctx) {
          const circuit = env.CIRCUIT, delayMs = ${Number(circuitDelayMs)};
          if (!delayMs) return worker.fetch(request, env, ctx);
          return worker.fetch(request, { ...env, CIRCUIT: {
            idFromName: (name) => circuit.idFromName(name),
            get: (id) => ({ fetch: async (inner) => {
              if (new URL(inner.url).searchParams.get('role') === 'browser') await new Promise((r) => setTimeout(r, delayMs));
              return circuit.get(id).fetch(inner);
            } }),
          } }, ctx);
        } };`,
    },
    bundle: true, write: false, format: 'esm', platform: 'browser', external: ['cloudflare:workers'],
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01',
    durableObjects: { CIRCUIT: { className: 'Circuit', useSQLite: true } },
    d1Databases: ['DB'], bindings: { SESSION_SECRET: 'test', ...bindings },
  }));
  t.after(() => mf.dispose());
  const db = await mf.getD1Database('DB');
  const schema = await readFile(new URL('../../schema.sql', import.meta.url), 'utf8');
  await db.batch(schema.replace(/--[^\n]*/g, '').split(';').map((s) => s.trim()).filter(Boolean)
    .map((sql) => db.prepare(sql)));

  const run = (sql, ...args) => db.prepare(sql).bind(...args).run();
  const agentToken = async (account) => {
    const token = `agent-${account}`.padEnd(40, 'x');
    await run('INSERT OR IGNORE INTO agent_tokens(token_hash,account_id,account_login,created_at) VALUES (?,?,?,?)',
      await hash(token), account, account, Date.now());
    return token;
  };
  const exp = Math.floor(Date.now() / 1000) + 3600; // fixed, so an account keeps one session
  const cookie = async (account) => `sb_session=${await signSession({ id: account, login: account, exp }, 'test')}`;
  const grant = (machine, account, expiresAt = null) => run(
    `INSERT OR REPLACE INTO machine_grants(machine_id,grantee_id,grantee_login,granted_by_id,granted_by_login,created_at,expires_at)
     VALUES (?,?,?,'owner','owner',?,?)`, machine, account, account, Date.now(), expiresAt);

  const open = async (query, headers) => {
    const response = await mf.dispatchFetch(`https://sb.test/ws?${query}`, { headers: { Upgrade: 'websocket', ...headers } });
    const ws = response.webSocket;
    if (!ws) return { status: response.status };
    const socket = { status: response.status, ws, messages: [], closed: null };
    ws.addEventListener('message', ({ data }) => {
      let value = data;
      if (typeof data === 'string') try { value = JSON.parse(data); } catch {}
      socket.messages.push(value);
    });
    ws.addEventListener('close', ({ code, reason }) => { socket.closed = { code, reason }; });
    ws.accept();
    t.after(() => { try { ws.close(); } catch {} });
    socket.send = (message) => ws.send(typeof message === 'string' ? message : JSON.stringify(message));
    return socket;
  };
  const daemon = async (account, { machine = 'node', legacy = false, peer = true } = {}) => open(
    `role=daemon&machine=${machine}${peer ? '&peer=1' : ''}` +
      (legacy ? '' : `&protocol=account-sessions-v1&protocol-nonce=${NONCE}`),
    { 'x-switchboard-agent': await agentToken(account) });
  const browser = async (account, machine = 'node') =>
    open(`role=browser&machine=${machine}`, { Origin: ORIGIN, Cookie: await cookie(account) });
  const peer = async (account, machine = 'node') =>
    open(`role=browser&machine=${machine}`, { 'x-switchboard-agent': await agentToken(account) });
  // What the dashboard sends; `headers` overrides it, and null drops a header.
  const post = async (path, body, account, headers = {}) => mf.dispatchFetch(ORIGIN + path, {
    method: 'POST',
    headers: Object.fromEntries(Object.entries({
      Origin: ORIGIN, 'content-type': 'application/json', ...(account ? { Cookie: await cookie(account) } : {}), ...headers,
    }).filter(([, value]) => value != null)),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  // The CLI login page as a person uses it: open it, then press a button.
  const cliPage = async (state, account) => mf.dispatchFetch(`${ORIGIN}/cli-login?state=${state}`, {
    redirect: 'manual', headers: account ? { Cookie: await cookie(account) } : {},
  });
  const cliAnswer = async (state, account, decision = 'allow', page = cliPage(state, account)) => {
    const csrf = (await (await page).text()).match(/name="csrf" value="([^"]+)"/)?.[1] || '';
    return post('/cli/complete', String(new URLSearchParams({ state, csrf, decision })), account,
      { 'content-type': 'application/x-www-form-urlencoded' });
  };
  return { mf, db, run, open, daemon, browser, peer, post, cliPage, cliAnswer, grant, cookie, agentToken };
}

export const scoped = (route, message) => ({ type: '_sb_daemon', version: 1, route, message });
export const fromBrowser = (socket, type) =>
  socket.messages.filter((m) => m.type === '_sb_browser' && m.message?.type === type);
export const relayEvents = (socket, event) =>
  socket.messages.filter((m) => m.type === '_relay' && m.event === event);
