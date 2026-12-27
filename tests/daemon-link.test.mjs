import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { daemonRelay, until, MACHINE } from './fixtures/daemon-relay.mjs';

const options = { timeout: 30000, skip: process.platform === 'win32' ? 'POSIX process fixtures' : false };
const settled = (ms = 300) => new Promise((r) => setTimeout(r, ms));

function loginServer(relay, answers) {
  const seen = { polls: 0 };
  relay.http = async (req, res, url) => {
    if (url.pathname === '/cli/start') {
      let body = '';
      for await (const chunk of req) body += chunk;
      seen.start = JSON.parse(body);
      return res.end('{"ok":true}');
    }
    assert.equal(url.pathname, '/cli/poll');
    seen.state = url.searchParams.get('state');
    seen.verifier = url.searchParams.get('verifier');
    const answer = answers[Math.min(seen.polls++, answers.length - 1)];
    if (typeof answer === 'number') { res.statusCode = answer; return res.end('<html>bad gateway</html>'); }
    return res.end(JSON.stringify(answer));
  };
  return seen;
}

test('login rides out relay hiccups, keeps this machine\'s id, and connects with the new credential', options, async (t) => {
  const relay = await daemonRelay(t, { config: { machineId: MACHINE, agentToken: 'expired-token' } });
  const seen = loginServer(relay, [502, { status: 'pending' }, { status: 'ready', agentToken: 'renewed-token', login: 'alice' }]);
  const child = relay.cli(['login', '--server', relay.url], { fast: true });
  await until(() => relay.links, `the daemon to connect\n${relay.log}`);

  assert.deepEqual(relay.dials, [{ token: 'renewed-token', machine: MACHINE }]);
  assert.equal(seen.state, seen.start.state);
  assert.equal(crypto.createHash('sha256').update(seen.verifier).digest('hex'), seen.start.verifier_hash);
  assert.equal(child.text().includes(seen.verifier), false, 'the verifier never appears next to the URL');
  assert.deepEqual(JSON.parse(fs.readFileSync(relay.configFile, 'utf8')),
    { machineId: MACHINE, agentToken: 'renewed-token', login: 'alice', server: relay.url });
});

test('a first login writes a private config with a new machine id', options, async (t) => {
  const relay = await daemonRelay(t, { config: null });
  loginServer(relay, [{ status: 'ready', agentToken: 'first-token', login: 'alice' }]);
  relay.cli(['login', '--server', relay.url], { fast: true });
  await until(() => relay.links, `the daemon to connect\n${relay.log}`);
  const { machineId } = JSON.parse(fs.readFileSync(relay.configFile, 'utf8'));
  assert.match(machineId, /^[0-9a-f-]{36}$/);
  assert.equal(relay.dials[0].machine, machineId);
  assert.equal(fs.statSync(relay.configFile).mode & 0o777, 0o600);
});

test('a denied login exits nonzero, exposes nothing, and leaves the old credential alone', options, async (t) => {
  const config = { machineId: MACHINE, agentToken: 'old-token', login: 'alice' };
  const relay = await daemonRelay(t, { config });
  loginServer(relay, [{ status: 'denied' }]);
  const { code, output } = await relay.cli(['login', '--server', relay.url], { fast: true }).done;
  assert.equal(code, 1, output);
  assert.match(output, /denied/);
  assert.equal(relay.dials.length, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(relay.configFile, 'utf8')), config);
});

test('logout forgets the credential but not which machine this is', options, async (t) => {
  const relay = await daemonRelay(t, { config: { machineId: MACHINE, agentToken: 'token', login: 'alice', server: 'http://127.0.0.1:9' } });
  assert.equal((await relay.cli(['logout']).done).code, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(relay.configFile, 'utf8')), { machineId: MACHINE, server: 'http://127.0.0.1:9' });
  const { code, output } = await relay.cli(['exec', 'test', 'true', '--server', relay.url]).done;
  assert.equal(code, 1);
  assert.match(output, /Not signed in/);
});

for (const status of [401, 403]) {
  test(`a daemon whose credential the relay rejects (${status}) stops and says why`, options, async (t) => {
    const relay = await daemonRelay(t);
    relay.refuse = () => status;
    const statusFile = path.join(relay.base, 'status.ndjson');
    const { code, output } = await relay.cli(['up', '--server', relay.url],
      { fast: true, env: { SWITCHBOARD_STATUS_FILE: statusFile } }).done;
    assert.equal(code, 1, 'nonzero, so a supervisor sees the failure');
    assert.match(output, /switchboard login/);
    assert.equal(relay.dials.length, 1, 'no retry loop on a dead credential');
    const events = fs.readFileSync(statusFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(events.filter((e) => e.ev === 'fatal').map(({ reason, code: c }) => ({ reason, c })), [{ reason: 'auth', c: status }]);
  });
}

test('a daemon outlasts a relay that answers 5xx and then connects', options, async (t) => {
  const relay = await daemonRelay(t);
  relay.refuse = (dial) => (dial <= 3 ? 503 : 0);
  await relay.up([], { fast: true });
  assert.equal(relay.dials.length, 4);
});

test('a dropped link is redialed', options, async (t) => {
  const relay = await daemonRelay(t);
  await relay.up([], { fast: true });
  relay.drop();
  await until(() => relay.links === 2, `the daemon to come back\n${relay.log}`);
});

test('a link that stops answering pings is abandoned and redialed', options, async (t) => {
  const relay = await daemonRelay(t);
  relay.pong = false; // the socket stays open: only the silence gives it away
  await relay.up([], { fast: true });
  const silent = relay.link;
  await until(() => relay.links >= 2, `the daemon to redial\n${relay.log}`);
  relay.pong = true;
  assert.match(relay.log, /half-open/);
  assert.notEqual(relay.link, silent);
});

test('a daemon replaced by a newer one exits cleanly instead of taking the circuit back', options, async (t) => {
  const relay = await daemonRelay(t);
  const child = await relay.up([], { fast: true });
  relay.link.close(4001, 'replaced by a newer daemon');
  const { code } = await child.done;
  assert.equal(code, 0, 'systemd restarts on failure, so this must not look like one');
  await settled();
  assert.equal(relay.dials.length, 1);
  assert.equal(fs.existsSync(path.join(relay.home, '.switchboard/daemons.json')), false);
});
