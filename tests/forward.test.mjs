import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createRequire } from 'node:module';
import peer from '../cli/peer.js';
import tcp from '../cli/lib/tcp-forward.js';
import forwardLink from '../cli/lib/forward-link.js';
import { stampBrowserMessage, routeDaemonMessage, routeAllowsBrowser } from '../src/account-session-protocol.js';

const require = createRequire(new URL('../cli/index.js', import.meta.url));
const { WebSocket, WebSocketServer } = require('ws');
const root = path.resolve(import.meta.dirname, '..');
const delay = (ms) => new Promise(r => setTimeout(r, ms));
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise(r => server.close(r));
  return port;
}
async function until(predicate) {
  for (let i = 0; i < 500; i++) { if (predicate()) return; await delay(10); }
  throw new Error('Timed out waiting for condition');
}

// Real CLI daemon + client over real WebSockets. The in-process relay uses the
// Worker's actual identity stamping / response routing helpers, with isolated HOME.
// legacyRelay stands in for one that predates account-scoped sessions.
async function fixture(t, { noPeer = false, legacyRelay = false } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-forward-'));
  fs.mkdirSync(path.join(home, '.switchboard'));
  fs.writeFileSync(path.join(home, '.switchboard/config.json'), JSON.stringify({ agentToken: 'test-token', machineId: 'test-node' }));
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ nodes: [{ machine_id: 'test-node', name: 'test', online: true, peer: true }] }));
  });
  const port = await listen(server);
  // refuse: HTTP status for new handshakes per role; stall: never answer them.
  const refuse = {}, stats = { dials: 0, pings: 0, beats: 0 };
  const stalled = [];
  let stall = false;
  const verifyClient = ({ req }, answer) => {
    const role = new URL(req.url, 'http://localhost').searchParams.get('role');
    if (role === 'browser') { stats.dials++; if (stall) { stalled.push(req.socket); return; } }
    refuse[role] ? answer(false, refuse[role], 'refused by test') : answer(true);
  };
  const wss = new WebSocketServer({ server, verifyClient });
  let daemon, nonce, output = '', old = false, mute = false;
  const clients = new Map();
  const dead = new Set(); // half-open clients: nothing passes in either direction
  const tell = (event, ws) => {
    for (const client of ws ? [ws] : clients.keys()) if (!dead.has(client)) client.send(JSON.stringify({ type: '_relay', event }));
  };
  const relay = (msg) => { if (daemon?.readyState === 1) daemon.send(JSON.stringify(msg)); };
  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.searchParams.get('role') === 'daemon') {
      daemon = ws;
      nonce = url.searchParams.get('protocol-nonce');
      if (!legacyRelay) relay({ type: '_relay', event: 'account-sessions', version: 1, nonce, ownerAccountId: 'owner', activeGrants: [] });
      tell('daemon-online');
      if (legacyRelay) relay({ type: 'peer-status', online: clients.size > 0 });
      else for (const identity of clients.values()) relay({ type: '_relay', event: 'browser-status', online: true, ...identity });
      ws.on('close', () => { if (daemon === ws) { daemon = null; tell('daemon-offline'); } });
      ws.on('message', (data) => {
        if (data.toString() === 'ping') { ws.send('pong'); return; }
        if (legacyRelay) {
          if (JSON.parse(data).type === 'stats') stats.beats++;
          for (const browser of clients.keys()) browser.send(data.toString());
          return;
        }
        const scoped = routeDaemonMessage(data.toString());
        if (!scoped || typeof scoped.message !== 'string') return;
        let message = JSON.parse(scoped.message);
        if (message.type === 'stats' && scoped.route.kind === 'owner') stats.beats++;
        if (mute && message.type === 'capabilities') return;
        if (old && message.type === 'capabilities') message.features = message.features.filter(f => f !== 'tcp-v1');
        for (const [browser, identity] of clients) {
          if (browser.readyState === 1 && !dead.has(browser) && routeAllowsBrowser(scoped.route, identity, 'owner')) browser.send(JSON.stringify(message));
        }
      });
    } else {
      const identity = { accountId: 'owner', accessVia: 'owner', clientId: crypto.randomUUID(), protocolNonce: nonce };
      clients.set(ws, identity);
      tell(daemon ? 'daemon-online' : 'daemon-offline', ws);
      relay(legacyRelay ? { type: 'peer-status', online: true } : { type: '_relay', event: 'browser-status', online: true, ...identity });
      ws.on('message', (data) => {
        if (dead.has(ws)) return;
        if (data.toString() === 'ping') { stats.pings++; ws.send('pong'); return; }
        if (daemon?.readyState === 1) daemon.send(legacyRelay ? data.toString() : stampBrowserMessage(data.toString(), identity));
      });
      ws.on('close', () => {
        clients.delete(ws);
        relay(legacyRelay ? { type: 'peer-status', online: clients.size > 0 } : { type: '_relay', event: 'browser-status', online: false, ...identity });
      });
    }
  });
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) if (/^(SWITCHBOARD_|WEBTERM_|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID)/.test(key)) delete env[key];
  const child = spawn(process.execPath, ['cli/index.js', 'up', '--force', '--server', `http://127.0.0.1:${port}`, ...(noPeer ? ['--no-peer'] : [])], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  child.on('exit', code => { if (code) console.error('Test daemon exit', code, output); });
  const notices = [];
  const forwards = [];
  t.after(async () => {
    forwards.forEach(f => f.stop());
    const exited = child.exitCode !== null ? Promise.resolve() : once(child, 'exit');
    child.kill('SIGTERM');
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
    await exited;
    clearTimeout(kill);
    for (const ws of wss.clients) ws.terminate();
    for (const socket of stalled) socket.destroy();
    await new Promise(r => wss.close(r));
    await new Promise(r => server.close(r));
    fs.rmSync(home, { recursive: true, force: true });
  });
  try { await until(() => daemon); } catch (error) { throw new Error(`${error.message}\n${output}`); }
  const ctx = { server: `http://127.0.0.1:${port}`, agentToken: 'test-token', notify: line => notices.push(line), forwardSignals: false };
  return {
    ctx, notices, clients, env, refuse, stats, tell,
    setOld(value) { old = value; },
    setMute(value) { mute = value; },
    setStall(value) { stall = value; },
    halfOpen() { for (const ws of clients.keys()) dead.add(ws); },
    dropClients() { for (const ws of clients.keys()) ws.terminate(); },
    dropDaemon() { daemon.terminate(); },
    async cli(targetPort) {
      const localPort = await freePort();
      const child = spawn(process.execPath, ['cli/index.js', 'forward', 'test', `${localPort}:${targetPort}`, '--server', ctx.server], {
        cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const cli = { child, port: localPort, output: '', exit: once(child, 'exit') };
      child.stdout.on('data', d => { cli.output += d; });
      child.stderr.on('data', d => { cli.output += d; });
      t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
      await until(() => cli.output.includes('forwarding '));
      return cli;
    },
    async forward(targetPort, extra = [], timings) {
      const localPort = await freePort();
      const result = await peer.cmdForward({ ...ctx, forwardTimings: timings }, { target: 'test', specs: [`${localPort}:${targetPort}`, ...extra] });
      forwards.push(result);
      return { ...result, port: localPort };
    },
    async raw() {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?role=browser`);
      await once(ws, 'open');
      return ws;
    },
  };
}
function request(ws, message, type = 'tcp-close') {
  return new Promise(resolve => {
    const listener = data => {
      const msg = JSON.parse(data.toString());
      if (msg.id === message.id && msg.type === type) { ws.off('message', listener); resolve(msg); }
    };
    ws.on('message', listener);
    ws.send(JSON.stringify(message));
  });
}
async function roundtrip(port, data) {
  const socket = net.connect({ port, host: '127.0.0.1' });
  const chunks = [];
  socket.on('data', d => chunks.push(d));
  const done = once(socket, 'end');
  socket.end(data);
  await done;
  return Buffer.concat(chunks);
}

test('forward spec validation and IPv6 syntax', () => {
  assert.deepEqual(tcp.parseSpec('3425:3425'), { bindHost: '127.0.0.1', localPort: 3425, targetHost: '127.0.0.1', targetPort: 3425 });
  assert.equal(tcp.parseSpec('127.0.0.1:13425:localhost:3425').targetHost, 'localhost');
  assert.equal(tcp.parseSpec('[::1]:13425:[::1]:3425').targetHost, '::1');
  assert.equal(tcp.parseSpec('13425:localhost:3425').localPort, 13425);
  for (const spec of ['0:1', '1:65536', '1:remote:80', '1::80', '1:2:3:4:5', '1.5:80']) assert.throws(() => tcp.parseSpec(spec));
});

test('TCP forwarding through CLI daemon and scoped relay', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const echo = net.createServer({ allowHalfOpen: true }, socket => socket.pipe(socket));
  const echoPort = await listen(echo);
  t.after(() => echo.close());
  const forward = await f.forward(echoPort);
  await t.test('10 MB random binary roundtrip and client half-close', async () => {
    const data = crypto.randomBytes(10 * 1024 * 1024);
    assert.deepEqual(await roundtrip(forward.port, data), data);
  });
  await t.test('20 independent concurrent connections', async () => {
    await Promise.all(Array.from({ length: 20 }, async () => {
      const data = crypto.randomBytes(128 * 1024);
      assert.deepEqual(await roundtrip(forward.port, data), data);
    }));
  });
  await t.test('target half-close still permits remaining client input', async () => {
    let received = '';
    const app = net.createServer({ allowHalfOpen: true }, socket => {
      socket.on('data', data => { received += data; });
      socket.end('target ended first');
    });
    const fw = await f.forward(await listen(app));
    const socket = net.connect({ port: fw.port, host: '127.0.0.1', allowHalfOpen: true });
    let response = '';
    socket.on('data', data => { response += data; });
    await once(socket, 'end');
    assert.equal(response, 'target ended first');
    socket.end('client can still send');
    await until(() => received === 'client can still send');
    fw.stop();
    app.close();
  });
  await t.test('slow reader gets only one bounded block until it acknowledges', async () => {
    const app = net.createServer(socket => {
      socket.on('error', () => {});
      socket.end(Buffer.alloc(2 * 1024 * 1024, 0xff));
    });
    const port = await listen(app);
    const ws = await f.raw();
    const blocks = [];
    const id = crypto.randomUUID();
    ws.on('message', data => {
      const msg = JSON.parse(data.toString());
      if (msg.id === id && msg.type === 'tcp-data') blocks.push(msg);
    });
    await request(ws, { type: 'tcp-open', id, host: '127.0.0.1', port }, 'tcp-ready');
    await until(() => blocks.length === 1);
    await delay(100);
    assert.equal(blocks.length, 1);
    assert.ok(Buffer.from(blocks[0].data, 'base64').length <= 64 * 1024);
    ws.send(JSON.stringify({ type: 'tcp-ack', id }));
    await until(() => blocks.length === 2);
    ws.close();
    app.close();
  });
  await t.test('another client cannot close or write a stream it does not own', async () => {
    const owner = await f.raw();
    const other = await f.raw();
    const id = crypto.randomUUID();
    await request(owner, { type: 'tcp-open', id, host: '127.0.0.1', port: echoPort }, 'tcp-ready');
    other.send(JSON.stringify({ type: 'tcp-close', id }));
    other.send(JSON.stringify({ type: 'tcp-data', id, data: Buffer.from('wrong client').toString('base64') }));
    await delay(30);
    const result = await request(owner, { type: 'tcp-data', id, data: Buffer.from('owner only').toString('base64') }, 'tcp-data');
    assert.equal(Buffer.from(result.data, 'base64').toString(), 'owner only');
    owner.close();
    other.close();
  });
  await t.test('HTTP and SSE chunks arrive before response ends', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const app = http.createServer(async (req, res) => {
      if (req.url === '/') { res.end('hello via forward'); return; }
      res.setHeader('Content-Type', 'text/event-stream');
      res.write('data: first\n\n');
      await gate;
      res.write('data: second\n\n');
      res.end('data: done\n\n');
    });
    const port = await listen(app);
    const fw = await f.forward(port);
    try {
      assert.equal(await (await fetch(`http://127.0.0.1:${fw.port}/`)).text(), 'hello via forward');
      const res = await fetch(`http://127.0.0.1:${fw.port}/events`);
      const reader = res.body.getReader();
      assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: first\n\n');
      release();
      let tail = '';
      while (true) { const part = await reader.read(); if (part.done) break; tail += Buffer.from(part.value); }
      assert.equal(tail, 'data: second\n\ndata: done\n\n');
    } finally { release(); fw.stop(); app.closeAllConnections(); app.close(); }
  });
  await t.test('daemon rejects non-loopback target and invalid port', async () => {
    const ws = await f.raw();
    for (const host of ['192.168.1.2', 'example.com', '127.0.0.2', 'localhost.']) {
      const result = await request(ws, { type: 'tcp-open', id: crypto.randomUUID(), host, port: 80 });
      assert.match(result.error, /loopback/);
    }
    assert.match((await request(ws, { type: 'tcp-open', id: crypto.randomUUID(), host: '127.0.0.1', port: 0 })).error, /port/);
    ws.close();
  });
  await t.test('refused connection closes locally and reports reason', async () => {
    const fw = await f.forward(await freePort());
    const socket = net.connect(fw.port, '127.0.0.1');
    await once(socket, 'close');
    assert.ok(f.notices.some(line => /ECONNREFUSED/.test(line)));
    fw.stop();
  });
  await t.test('old daemon produces version requirement', async () => {
    f.setOld(true);
    await assert.rejects(f.forward(echoPort), /目标机 Switchboard CLI 需要 >= 1\.5\.0/);
    f.setOld(false);
  });
  await t.test('multiple specs and explicit public binding warning', async () => {
    const other = await freePort();
    const fw = await f.forward(echoPort, [`0.0.0.0:${other}:${echoPort}`]);
    assert.deepEqual(await roundtrip(other, Buffer.from('second listener')), Buffer.from('second listener'));
    assert.ok(f.notices.some(line => /WARNING.*non-loopback/.test(line)));
    fw.stop();
  });
  await t.test('failure binding a later spec cleans up earlier listeners', async () => {
    const port = await freePort();
    await assert.rejects(peer.cmdForward(f.ctx, {
      target: 'test', specs: [`${port}:${echoPort}`, `${port}:${echoPort}`],
    }), /EADDRINUSE/);
    const probe = net.createServer();
    await new Promise((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(port, '127.0.0.1', resolve);
    });
    probe.close();
  });
  await t.test('peer transport disconnect promptly closes target socket', async () => {
    let targetClosed = false;
    const app = net.createServer(socket => socket.on('close', () => { targetClosed = true; }));
    const port = await listen(app);
    const ws = await f.raw();
    await request(ws, { type: 'tcp-open', id: crypto.randomUUID(), host: '127.0.0.1', port }, 'tcp-ready');
    ws.terminate();
    await until(() => targetClosed);
    app.close();
  });
  await t.test('CLI argument parsing, status output and Ctrl-C cleanup', async () => {
    const port = await freePort();
    const child = spawn(process.execPath, ['cli/index.js', 'forward', 'test', `${port}:${echoPort}`, '--server', f.ctx.server], {
      cwd: root, env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    try {
      await until(() => output.includes(`forwarding 127.0.0.1:${port} → test 127.0.0.1:${echoPort}`));
      const socket = net.connect(port, '127.0.0.1');
      await once(socket, 'connect');
      const closed = once(socket, 'close');
      const exit = once(child, 'exit');
      child.kill('SIGINT');
      assert.deepEqual(await exit, [0, null]);
      await closed;
      const probe = net.createServer();
      await new Promise((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(port, '127.0.0.1', resolve);
      });
      probe.close();
    } finally { if (child.exitCode === null) child.kill('SIGKILL'); }
  });
  await t.test('stop closes active connections and all listeners', async () => {
    const fw = await f.forward(echoPort);
    const socket = net.connect(fw.port, '127.0.0.1');
    await once(socket, 'connect');
    const closed = once(socket, 'close');
    fw.stop();
    await closed;
    assert.ok(fw.servers.every(server => !server.listening));
  });
});

test('daemon --no-peer rejects TCP even if a relay forwards the request', { timeout: 15000 }, async t => {
  const f = await fixture(t, { noPeer: true });
  const ws = await f.raw();
  const result = await request(ws, { type: 'tcp-open', id: 'denied', host: '127.0.0.1', port: 80 });
  assert.match(result.error, /peer_denied/);
  ws.close();
});

// Everything below: the link to the relay fails while forwarding is under way.
async function echoServer(t) {
  const echo = net.createServer({ allowHalfOpen: true }, socket => { socket.on('error', () => {}); socket.pipe(socket); });
  t.after(() => echo.close());
  return listen(echo);
}
async function established(port) {
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write('hi');
  assert.equal(String((await once(socket, 'data'))[0]), 'hi');
  return socket;
}
const matching = (lines, pattern) => lines.filter(line => pattern.test(line));
const LOST = /connection to test lost/, BACK = /reconnected to test/;

test('forward survives a relay disconnect on the same local port', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t));
  const open = await established(fw.port);
  const closed = once(open, 'close');
  f.dropClients();
  const start = performance.now();
  await closed;
  assert.ok(performance.now() - start < 500, 'the old TCP connection closes at once');
  await until(() => matching(f.notices, BACK).length);
  assert.ok(fw.servers[0].listening);
  assert.equal(String(await roundtrip(fw.port, Buffer.from('again'))), 'again');
  assert.equal(matching(f.notices, LOST).length, 1);
  assert.equal(matching(f.notices, BACK).length, 1);
});

test('connections made while reconnecting wait and are then connected, without log noise', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t), [], { minDelay: 20, maxDelay: 100 });
  f.refuse.browser = 503;
  f.dropClients();
  await until(() => matching(f.notices, LOST).length);
  const before = f.stats.dials;
  const queued = [1, 2, 3].map(n => roundtrip(fw.port, Buffer.from(`queued ${n}`)));
  await until(() => f.stats.dials >= before + 5);
  delete f.refuse.browser;
  assert.deepEqual((await Promise.all(queued)).map(String), ['queued 1', 'queued 2', 'queued 3']);
  assert.equal(matching(f.notices, /^forward:/).length, 2, f.notices.join('\n'));
});

test('a connection that outwaits the reconnect is closed with one line of explanation', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t), [], { wait: 300 });
  f.refuse.browser = 503;
  f.dropClients();
  await until(() => matching(f.notices, LOST).length);
  const socket = net.connect(fw.port, '127.0.0.1');
  const start = performance.now();
  await once(socket, 'close');
  assert.ok(performance.now() - start >= 250);
  assert.equal(matching(f.notices, /no connection to test after 0\.3s/).length, 1);
});

test('half-open link: a new connection probes it and gets through in seconds', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t)); // real timings
  f.halfOpen();
  await delay(5200);
  assert.equal(matching(f.notices, LOST).length, 0);
  const start = performance.now();
  assert.equal(String(await roundtrip(fw.port, Buffer.from('through'))), 'through');
  const took = performance.now() - start;
  assert.ok(took > 1500 && took < 4000, `took ${took}ms`);
  assert.match(matching(f.notices, LOST)[0], /stopped responding/);
});

test('half-open link: found by the heartbeat with no new connection, and open ones are closed', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t), [], { tick: 50, stale: 200, idle: 60000, probe: 200 });
  const open = await established(fw.port);
  const closed = once(open, 'close');
  f.halfOpen();
  await closed;
  await until(() => matching(f.notices, BACK).length);
  assert.equal(String(await roundtrip(fw.port, Buffer.from('ok'))), 'ok');
});

test('a silent but healthy link is pinged sparsely and never dropped', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  // The daemon sends stats every 20s to a lone forward; none in this window.
  await f.forward(await echoServer(t), [], { tick: 20, stale: 50, idle: 500, probe: 200 });
  await delay(1700);
  assert.ok(f.stats.pings >= 1 && f.stats.pings <= 3, `${f.stats.pings} pings`);
  assert.equal(matching(f.notices, LOST).length, 0);
});

// Heartbeats the target daemon sends in 5s: none when idle (one per 20s, and a
// client connecting has just reset that clock), at least two when watched.
async function beatsIn5s(f) {
  await delay(200); // let whatever was just sent take effect
  const before = f.stats.beats;
  await delay(5000);
  return f.stats.beats - before;
}

test('a lone forward leaves the target on its idle heartbeat, within the online window', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t));
  await established(fw.port);
  f.dropClients(); // a reconnect must not earn a fast spell either
  await until(() => matching(f.notices, BACK).length);
  await delay(200);
  const before = f.stats.beats, start = performance.now();
  while (f.stats.beats === before && performance.now() - start < 30000) await delay(50);
  const took = performance.now() - start;
  assert.ok(took > 15000 && took < 23000, `next heartbeat after ${took}ms`);
  assert.equal(String(await roundtrip(fw.port, Buffer.from('ok'))), 'ok');
  assert.equal(matching(f.notices, LOST).length, 1);
});

test('any other client keeps the fast heartbeat, with or without a forward', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const other = await f.raw();
  await request(other, { type: 'capabilities', id: 'c' }, 'capabilities');
  assert.ok(await beatsIn5s(f) >= 2);
  const fw = await f.forward(await echoServer(t));
  await established(fw.port);
  assert.ok(await beatsIn5s(f) >= 2);
  fw.stop();
  assert.ok(await beatsIn5s(f) >= 2);
});

test('a client attaching next to a forward brings back the fast heartbeat', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  await f.forward(await echoServer(t));
  assert.equal(await beatsIn5s(f), 0);
  await f.raw();
  assert.ok(await beatsIn5s(f) >= 2);
});

test('a forward older than 1.6.1 stops counting as a watcher once it forwards something', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const port = await echoServer(t);
  const old = await f.raw();
  await request(old, { type: 'capabilities', id: 'c' }, 'capabilities');
  assert.ok(await beatsIn5s(f) >= 2);
  await request(old, { type: 'tcp-open', id: 'a', host: '127.0.0.1', port }, 'tcp-ready');
  const reply = await request(old, { type: 'tcp-data', id: 'a', data: Buffer.from('hi').toString('base64') }, 'tcp-data');
  assert.equal(String(Buffer.from(reply.data, 'base64')), 'hi');
  assert.equal(await beatsIn5s(f), 0);
});

test('behind a relay without per-client status, forward works and the heartbeat stays fast', { timeout: 30000 }, async t => {
  const f = await fixture(t, { legacyRelay: true });
  const fw = await f.forward(await echoServer(t));
  assert.equal(String(await roundtrip(fw.port, Buffer.from('ok'))), 'ok');
  assert.ok(await beatsIn5s(f) >= 2);
});

test('waking from sleep probes at once', { timeout: 30000, skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const cli = await f.cli(await echoServer(t)); // real timings; SIGSTOP stands in for sleep
  await delay(100);
  cli.child.kill('SIGSTOP');
  await delay(5500);
  f.halfOpen();
  cli.child.kill('SIGCONT');
  const start = performance.now();
  await until(() => BACK.test(cli.output));
  assert.ok(performance.now() - start < 4000);
  assert.match(cli.output, /stopped responding/);
  cli.child.kill('SIGTERM');
  assert.deepEqual(await cli.exit, [0, null]);
});

test('forward rides out a target daemon restart', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t));
  const open = await established(fw.port);
  const closed = once(open, 'close');
  f.dropDaemon(); // the real daemon redials after 1s
  await closed;
  assert.match(matching(f.notices, LOST)[0], /offline/);
  assert.equal(String(await roundtrip(fw.port, Buffer.from('back'))), 'back');
  // A replacement daemon can take over without an offline event in between.
  const second = await established(fw.port);
  const secondClosed = once(second, 'close');
  f.tell('daemon-online');
  await secondClosed;
  assert.equal(String(await roundtrip(fw.port, Buffer.from('new daemon'))), 'new daemon');
  assert.equal(matching(f.notices, LOST).length, 2);
});

test('a daemon that does not answer the capability check after a reconnect is retried', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const fw = await f.forward(await echoServer(t), [], { minDelay: 20 });
  const before = f.stats.dials;
  f.setMute(true); // e.g. the relay still holds the socket of a machine that fell asleep
  f.dropClients();
  await until(() => f.stats.dials >= before + 2);
  f.setMute(false);
  assert.equal(String(await roundtrip(fw.port, Buffer.from('ok'))), 'ok');
});

test('forward exits non-zero with the reason when reconnecting cannot help', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const target = await echoServer(t);
  const cases = [
    ['access revoked', () => f.tell('access-revoked'), /access was revoked/],
    ['access expired', () => f.tell('access-expired'), /access expired/],
    ['blocked close code', () => { for (const ws of f.clients.keys()) ws.close(4003, 'x'); }, /revoked or expired/],
    ['no access on reconnect', () => { f.refuse.browser = 403; f.dropClients(); }, /refused the connection \(403\)/],
    ['login expired on reconnect', () => { f.refuse.browser = 401; f.dropClients(); }, /refused the connection \(401\)/],
    ['tcp-v1 gone on reconnect', () => { f.setOld(true); f.dropClients(); }, /tcp-v1/],
  ];
  for (const [name, act, reason] of cases) await t.test(name, async () => {
    const cli = await f.cli(target);
    act();
    try { assert.deepEqual(await cli.exit, [1, null]); }
    finally { delete f.refuse.browser; f.setOld(false); }
    assert.match(cli.output, reason);
  });
});

test('SIGTERM and SIGINT exit at once while reconnecting', { timeout: 60000, skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const target = await echoServer(t);
  const outages = [
    ['between attempts', () => { f.refuse.browser = 503; }],
    ['during a stuck handshake', () => { f.setStall(true); }],
  ];
  for (const [name, outage] of outages) for (const signal of ['SIGTERM', 'SIGINT']) await t.test(`${signal} ${name}`, async () => {
    const cli = await f.cli(target);
    const before = f.stats.dials;
    outage();
    f.dropClients();
    await until(() => f.stats.dials > before);
    const socket = net.connect(cli.port, '127.0.0.1');
    socket.on('error', () => {});
    await once(socket, 'connect');
    const closed = once(socket, 'close');
    await delay(50);
    const start = performance.now();
    cli.child.kill(signal);
    try { assert.deepEqual(await cli.exit, [0, null]); }
    finally { delete f.refuse.browser; f.setStall(false); }
    assert.ok(performance.now() - start < 1000);
    await closed;
  });
});

test('reconnect backoff grows, is jittered and capped, and shortens for a waiting connection', { timeout: 30000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const now = t.mock.method(performance, 'now', () => Date.now());
  let waiting = false, up = 0;
  const dials = [], sockets = [];
  const link = forwardLink.createForwardLink({
    dial(onFailure) {
      const ws = new EventEmitter();
      Object.assign(ws, { readyState: 1, send() {}, terminate() {}, fail: () => onFailure(new Error('down')) });
      dials.push(Date.now());
      sockets.push(ws);
      return ws;
    },
    check: async () => {}, onUp() { up++; }, onDown() {}, onFatal: assert.fail, onMessage() {},
    isBusy: () => false, hasWaiting: () => waiting,
  });
  sockets[0].emit('open');
  await Promise.resolve();
  assert.equal(up, 1);
  const gaps = [];
  const failOnce = () => {
    const from = Date.now(), count = dials.length;
    sockets.at(-1).fail();
    while (dials.length === count) t.mock.timers.tick(10);
    return dials.at(-1) - from;
  };
  for (let i = 0; i < 12; i++) gaps.push(failOnce());
  gaps.forEach((gap, i) => {
    const full = Math.min(30000, 1000 * 2 ** i);
    assert.ok(gap >= full / 2 && gap <= full + 10, `gap ${i} is ${gap}ms`);
  });
  assert.ok(new Set(gaps.slice(5)).size > 1, 'capped delays still vary');
  waiting = true;
  assert.ok(failOnce() <= 5010);
  waiting = false;
  sockets.at(-1).fail();
  const count = dials.length;
  waiting = true;
  assert.equal(link.usable(), false);
  t.mock.timers.tick(5000);
  assert.equal(dials.length, count + 1);
  link.stop();
  now.mock.restore();
});
