// The real CLI daemon (and real CLI clients) in a throwaway HOME, against a
// scriptable loopback relay: it can refuse upgrades, go silent, drop the
// daemon's link, revoke accounts, and hand the circuit to a newer daemon.
// Identity stamping and routing are the Worker's own helpers.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import {
  routeAllowsBrowser, routeDaemonMessage, stampBrowserMessage,
} from '../../src/account-session-protocol.js';

const require = createRequire(new URL('../../cli/index.js', import.meta.url));
const { WebSocketServer } = require('ws');
const cli = path.resolve(import.meta.dirname, '../../cli/index.js');
const fastClock = path.resolve(import.meta.dirname, 'fast-clock.cjs');
export const OWNER = 'owner', MACHINE = 'test-node';

export async function until(check, what, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    // A killed child whose parent has not reaped it yet still answers kill(0).
    return process.platform !== 'linux' || !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
  } catch { return false; }
}

export async function daemonRelay(t, { config = { agentToken: 'test-token', machineId: MACHINE } } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'switchboard-daemon-'));
  const home = path.join(base, 'home'), bin = path.join(base, 'bin');
  fs.mkdirSync(path.join(home, '.switchboard'), { recursive: true });
  const configFile = path.join(home, '.switchboard/config.json');
  if (config) fs.writeFileSync(configFile, JSON.stringify(config));
  // Never open a browser, and never ask this machine's own systemd anything.
  fs.mkdirSync(bin);
  for (const [name, code] of [['xdg-open', 0], ['open', 0], ['systemctl', 3]]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  }

  const relay = {
    base, home, configFile, log: '',
    link: null,               // the daemon's current socket
    links: 0,                 // accepted daemon connections so far
    dials: [],                // every daemon upgrade request, accepted or not
    refuse: () => 0,          // (dial number) => HTTP status to refuse with
    pong: true,               // answer the daemon's edge pings
    activeGrants: [],
    onFrame: () => true,      // (message, 'up' | 'down') => false swallows it
    http: null,               // (req, res, url) for paths other than /api/nodes
  };
  const browsers = new Set();
  let nonce = null;

  const toDaemon = (value) => { if (relay.link?.readyState === 1) relay.link.send(value); };
  const control = (message) => toDaemon(JSON.stringify({ type: '_relay', ...message }));
  const announce = (b, online) => {
    const { accountId, accessVia, clientId, expiresAt } = b.identity;
    control({ event: 'browser-status', online, accountId, accessVia, clientId, expiresAt });
  };
  const forward = (b, data) => {
    const message = typeof data === 'string' ? JSON.parse(data) : null;
    if (message && relay.onFrame(message, 'up') === false) return;
    toDaemon(stampBrowserMessage(data, { ...b.identity, protocolNonce: nonce }));
  };
  const attach = (accountId, { expiresAt = null, deliver }) => {
    const accessVia = accountId === OWNER ? 'owner' : 'grant';
    const b = { identity: { accountId, accessVia, clientId: crypto.randomUUID(), expiresAt }, deliver };
    browsers.add(b);
    announce(b, true);
    return b;
  };
  const detach = (b) => { if (browsers.delete(b)) announce(b, false); };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/api/nodes') return relay.http(req, res, url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ nodes: [{ machine_id: MACHINE, name: 'test', online: true, peer: true, last_seen: Date.now() }] }));
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const query = new URL(req.url, 'http://localhost').searchParams;
    if (query.get('role') !== 'daemon') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        const b = attach(OWNER, { deliver: (data) => ws.send(data) });
        ws.on('message', (data, binary) => {
          if (!binary && data.toString() === 'ping') return ws.send('pong');
          forward(b, binary ? data : data.toString());
        });
        ws.on('error', () => {});
        ws.on('close', () => detach(b));
      });
      return;
    }
    relay.dials.push({ token: req.headers['x-switchboard-agent'], machine: query.get('machine') });
    const status = relay.refuse(relay.dials.length);
    if (status) {
      socket.end(`HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      relay.link?.close(4001, 'replaced by a newer daemon');
      relay.link = ws;
      relay.links++;
      nonce = query.get('protocol-nonce');
      control({ event: 'account-sessions', version: 1, nonce, ownerAccountId: OWNER, activeGrants: relay.activeGrants });
      for (const b of browsers) announce(b, true);
      ws.on('error', () => {});
      ws.on('message', (data, binary) => {
        if (!binary && data.toString() === 'ping') { if (relay.pong) ws.send('pong'); return; }
        const routed = routeDaemonMessage(binary ? data : data.toString());
        if (!routed) return;
        if (!binary && relay.onFrame(JSON.parse(routed.message), 'down') === false) return;
        for (const b of browsers) {
          if (routeAllowsBrowser(routed.route, b.identity, OWNER)) {
            b.deliver(binary ? Buffer.from(routed.message) : routed.message);
          }
        }
      });
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  relay.url = `http://127.0.0.1:${server.address().port}`;

  /** Lose the daemon's link the way the relay reports it to everyone else. */
  relay.drop = () => {
    const link = relay.link;
    relay.link = null;
    link?.terminate();
    for (const b of browsers) b.deliver(JSON.stringify({ type: '_relay', event: 'daemon-offline' }));
  };
  relay.revoke = (accountId) => {
    control({ event: 'access-revoked', accountId });
    for (const b of browsers) if (b.identity.accountId === accountId) detach(b);
  };

  /** A dashboard tab signed in as `accountId`. */
  relay.browser = (accountId = OWNER, options = {}) => {
    const tab = { messages: [], screens: new Map() };
    const b = attach(accountId, {
      ...options,
      deliver: (data) => {
        if (typeof data === 'string') { tab.messages.push(JSON.parse(data)); return; }
        const sid = data.toString('utf8', 1, 1 + data[0]);
        tab.screens.set(sid, (tab.screens.get(sid) || '') + data.toString('utf8', 1 + data[0]));
      },
    });
    tab.accountId = accountId;
    tab.leave = () => detach(b);
    tab.send = (message) => forward(b, JSON.stringify(message));
    tab.type = (sid, text) => forward(b, Buffer.concat([Buffer.from([sid.length]), Buffer.from(sid + text)]));
    tab.screen = (sid) => tab.screens.get(sid) || '';
    tab.find = (type, id) => tab.messages.find((m) => m.type === type && (id === undefined || m.id === id));
    /** Open a shell and return its pid. */
    tab.shell = async (sid) => {
      tab.send({ type: 'open', sid, cols: 80, rows: 24 });
      tab.type(sid, 'echo PID=$$\n');
      return Number((await until(() => /PID=(\d+)/.exec(tab.screen(sid)), `shell ${sid}\n${relay.log}`))[1]);
    };
    /** Run a command that prints its pid first, and return that pid. */
    tab.exec = async (id, cmd, extra = {}) => {
      tab.send({ type: 'exec', id, cmd: `echo $$ > '${base}/${id}.pid'; ${cmd}`, login: false, ...extra });
      const file = path.join(base, `${id}.pid`);
      const pid = Number(await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim(), `exec ${id}\n${relay.log}`));
      strays.push(pid);
      return pid;
    };
    return tab;
  };

  const env = { ...process.env, HOME: home, USERPROFILE: home, SHELL: '/bin/sh', PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  for (const key of Object.keys(env)) {
    if (/^(SWITCHBOARD_|WEBTERM_|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID)/.test(key)) delete env[key];
  }
  const children = new Set(), strays = [];
  /** Run the CLI. `.done` resolves with { code, output }. */
  relay.cli = (args, { fast = false, env: extra = {} } = {}) => {
    const child = spawn(process.execPath, [...(fast ? ['--require', fastClock] : []), cli, ...args],
      { cwd: base, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => { output += d; relay.log += d; });
    child.text = () => output;
    child.done = new Promise((resolve) => child.on('close', (code) => { children.delete(child); resolve({ code, output }); }));
    return child;
  };
  relay.up = async (args = [], options) => {
    const links = relay.links;
    const child = relay.cli(['up', '--server', relay.url, ...args], options);
    await until(() => relay.links > links, `the daemon to connect\n${relay.log}`);
    return child;
  };

  t.after(async () => {
    const all = [...children];
    for (const child of all) child.kill('SIGTERM');
    const hard = setTimeout(() => all.forEach((child) => child.kill('SIGKILL')), 2000);
    for (const ws of wss.clients) ws.terminate();
    await Promise.all(all.map((child) => child.done));
    clearTimeout(hard);
    for (const pid of strays) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    // Shell holders outlive the daemon by design; do not leave them behind.
    const { listPtyHolderSockets, stopPtyHolders } = require('./lib/pty-holder.js');
    const rootDir = path.join(home, '.switchboard/sessions');
    await stopPtyHolders({ rootDir, scope: MACHINE, timeout: 1500 }).catch(() => {});
    await until(() => !listPtyHolderSockets(rootDir).length, 'shell holders to finish').catch(() => {});
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return relay;
}
