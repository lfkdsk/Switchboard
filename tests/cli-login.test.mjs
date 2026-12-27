import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelay, ORIGIN } from './fixtures/relay.mjs';
import { hash } from '../src/app-api.js';

const options = { timeout: 30000 };
const start = async (relay, state, extra = {}) => (await relay.post('/cli/start',
  { state, verifier_hash: await hash('cli'), ...extra }, null, { Origin: null })).json();
const poll = async (relay, state) => (await relay.mf.dispatchFetch(`${ORIGIN}/cli/poll?state=${state}&verifier=cli`)).json();
const tokens = async (relay) => (await relay.db.prepare('SELECT count(*) AS n FROM agent_tokens').first()).n;

test('a signed-in visit to a CLI login link does not authorize it', options, async (t) => {
  const relay = await startRelay(t);
  await start(relay, 'link');
  await relay.cliPage('link', 'owner');
  assert.equal((await poll(relay, 'link')).status, 'pending');
  // The request the page used to make by itself on load.
  assert.notEqual((await relay.post('/cli/complete', { state: 'link' }, 'owner')).status, 200);
  assert.equal((await poll(relay, 'link')).status, 'pending');
  assert.equal(await tokens(relay), 0);
});

test('the login page names the request and account, shows the terminal code, and cannot be framed', options, async (t) => {
  const relay = await startRelay(t);
  assert.equal(existsSync(new URL('../public/cli-login.html', import.meta.url)), false, 'a static file would shadow the Worker page');
  const { code } = await start(relay, 'new', { show_code: true });
  assert.match(code, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  const response = await relay.cliPage('new', 'owner'), page = await response.text();
  assert.equal(response.status, 200);
  assert.match(page, /computer is asking to sign in to your account/i);
  assert.match(page, /<strong>owner<\/strong>/);
  assert.ok(page.includes(code));
  assert.doesNotMatch(page, /class="danger"/);
  assert.match(response.headers.get('content-security-policy'), /default-src 'none'.*frame-ancestors 'none'/);
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await relay.cliAnswer('new', 'owner')).status, 200);
  assert.equal((await poll(relay, 'new')).login, 'owner');
});

test('a CLI that shows no code can still sign in, behind a stronger warning', options, async (t) => {
  const relay = await startRelay(t);
  assert.deepEqual(await start(relay, 'old'), { ok: true });
  const page = await (await relay.cliPage('old', 'owner')).text();
  assert.match(page, /class="danger"/);
  assert.match(page, /no code to check/i);
  assert.equal((await relay.cliAnswer('old', 'owner')).status, 200);
  assert.equal((await poll(relay, 'old')).status, 'ready');
});

test('approval needs the page issued to this session, from this origin, with an explicit decision', options, async (t) => {
  const relay = await startRelay(t);
  await start(relay, 'guarded');
  await start(relay, 'other');
  const csrfFor = async (state, account) =>
    (await (await relay.cliPage(state, account)).text()).match(/name="csrf" value="([^"]+)"/)[1];
  const csrf = await csrfFor('guarded', 'owner');
  const answer = async (fields, account = 'owner', headers = {}) => (await relay.post('/cli/complete',
    String(new URLSearchParams({ state: 'guarded', csrf, decision: 'allow', ...fields })), account,
    { 'content-type': 'application/x-www-form-urlencoded', ...headers })).status;
  assert.equal(await answer({ csrf: '' }), 403);
  assert.equal(await answer({ csrf: await csrfFor('other', 'owner') }), 403, 'another login');
  assert.equal(await answer({ csrf: await csrfFor('guarded', 'mallory') }), 403, 'another account');
  assert.equal(await answer({}, 'owner', { Origin: 'https://other.sb.test' }), 403);
  assert.equal(await answer({}, 'owner', { Origin: null }), 403);
  assert.equal(await answer({}, null), 401);
  assert.equal(await answer({ decision: '' }), 400);
  assert.equal(await answer({}, 'owner', { 'content-type': 'text/plain' }), 415);
  assert.equal(await answer({ pad: 'x'.repeat(70000) }), 413);
  assert.equal((await poll(relay, 'guarded')).status, 'pending');
  const Cookie = `unrelated=1; ${await relay.cookie('owner')}`;
  assert.equal(await answer({}, 'owner', { Cookie }), 200, 'an unrelated cookie changing is not a new session');
});

test('a denied CLI login stays denied and tells the CLI', options, async (t) => {
  const relay = await startRelay(t);
  await start(relay, 'no');
  const page = await (await relay.cliPage('no', 'owner')).text();
  assert.equal((await relay.cliAnswer('no', 'owner', 'deny')).status, 200);
  assert.equal((await poll(relay, 'no')).status, 'denied');
  assert.equal((await relay.cliAnswer('no', 'owner', 'allow', new Response(page))).status, 404);
  assert.equal((await relay.cliPage('no', 'owner')).status, 404);
  assert.equal((await poll(relay, 'no')).status, 'denied');
  assert.equal(await tokens(relay), 0);
});

test('unknown, expired and collected CLI logins cannot be opened or answered', options, async (t) => {
  const relay = await startRelay(t);
  for (const state of ['done', 'late']) await start(relay, state);
  const [done, late] = await Promise.all(['done', 'late'].map(async (s) => (await relay.cliPage(s, 'owner')).text()));
  assert.equal((await relay.cliAnswer('done', 'owner')).status, 200);
  assert.equal((await relay.cliAnswer('done', 'owner', 'deny', new Response(done))).status, 404, 'already approved');
  assert.equal((await poll(relay, 'done')).status, 'ready');
  await relay.run("UPDATE cli_logins SET created_at=? WHERE state='late'", Date.now() - 600001);
  for (const [state, page] of [['done', done], ['late', late]]) {
    for (const decision of ['allow', 'deny']) {
      assert.equal((await relay.cliAnswer(state, 'owner', decision, new Response(page))).status, 404, `${state} ${decision}`);
    }
  }
  for (const state of ['done', 'late', 'never', '']) assert.equal((await relay.cliPage(state, 'owner')).status, 404, state);
  assert.equal(await tokens(relay), 1);
});

test('a signed-out visitor signs in first and comes back to the same request', options, async (t) => {
  const relay = await startRelay(t);
  await start(relay, 'later');
  const response = await relay.cliPage('later', null);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('location'), `${ORIGIN}/auth/login?state=cli%3Alater`);
  assert.equal((await poll(relay, 'later')).status, 'pending');
});

// Runs the real `switchboard login` against a stub relay that denies it.
async function runLogin(t, startReply, { status = 200, app = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'sb-login-')), requests = [];
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    if (request.url === '/cli/start') { requests.push(JSON.parse(body)); response.statusCode = status; }
    response.end(JSON.stringify(request.url === '/cli/start' ? startReply : { status: 'denied' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.close(); await rm(home, { recursive: true, force: true }); });
  const env = { PATH: home, HOME: home, USERPROFILE: home }; // no xdg-open on PATH, so no browser
  if (app) {
    env.SWITCHBOARD_STATUS_FILE = join(home, `switchboard-status-${process.pid}-1.ndjson`);
    await writeFile(env.SWITCHBOARD_STATUS_FILE, '');
  }
  const cli = fileURLToPath(new URL('../cli/index.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'login', '--server', `http://127.0.0.1:${server.address().port}`], { env, cwd: home });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
  const [exitCode] = await once(child, 'close');
  return { exitCode, output, request: requests[0] };
}

test('the CLI prints the code to compare, and works with relays that send none', options, async (t) => {
  const [current, older, app, refused] = await Promise.all([
    runLogin(t, { ok: true, code: 'ABCD-1234' }), runLogin(t, { ok: true }),
    runLogin(t, { ok: true }, { app: true }), runLogin(t, { error: 'no' }, { status: 500 }),
  ]);
  assert.equal(current.request.show_code, true);
  assert.match(current.output, /cli-login\?state=[0-9a-f]{32}[\s\S]*only if the page shows this code:\s+ABCD-1234/);
  assert.match(older.output, /cli-login\?state=/);
  assert.doesNotMatch(older.output, /code/);
  assert.equal(app.request.show_code, false, 'a desktop app has no terminal to show it in');
  for (const run of [current, older, app]) {
    assert.match(run.output, /Authorization was denied/);
    assert.equal(run.exitCode, 1);
  }
  assert.match(refused.output, /HTTP 500/);
  assert.doesNotMatch(refused.output, /cli-login/);
});
