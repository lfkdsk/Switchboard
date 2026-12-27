// Real CLI daemon + real CLI clients over a loopback relay, all in a throwaway
// HOME. The relay uses the Worker's own identity stamping / routing helpers.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import {
  routeAllowsBrowser, routeDaemonMessage, stampBrowserMessage,
} from "../../src/account-session-protocol.js";

const require = createRequire(new URL("../../cli/index.js", import.meta.url));
const { WebSocket, WebSocketServer } = require("ws");
export const cli = path.resolve(import.meta.dirname, "../../cli/index.js");
export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(predicate, what = "condition", ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(15);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export function isolatedEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  for (const key of Object.keys(env)) {
    if (/^(SWITCHBOARD_|WEBTERM_|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_EXEC_PID)/.test(key)) delete env[key];
  }
  return { ...env, SHELL: "/bin/bash", ...extra };
}

export async function cliRelay(t, { env: extraEnv = {} } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "switchboard-cli-"));
  const home = path.join(base, "home");
  fs.mkdirSync(path.join(home, ".switchboard"), { recursive: true });
  fs.writeFileSync(path.join(home, ".switchboard/config.json"),
    JSON.stringify({ agentToken: "test-token", machineId: "test-node" }));
  const state = {
    daemon: null, nonce: null, connections: 0,
    acceptClient: () => true, // (socket) => may return a promise to hold the handshake, or destroy it
    toClient: () => true, // (message, ws) => false drops the frame
    toDaemon: () => true,
  };
  const clients = new Map();
  const server = http.createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ nodes: [{ machine_id: "test-node", name: "test", online: true, peer: true }] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const wss = new WebSocketServer({ noServer: true });
  const control = (msg) => { if (state.daemon?.readyState === 1) state.daemon.send(JSON.stringify({ type: "_relay", ...msg })); };
  server.on("upgrade", async (req, socket, head) => {
    const role = new URL(req.url, "http://localhost").searchParams.get("role");
    if (role !== "daemon") await state.acceptClient(socket);
    if (socket.destroyed) return;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  wss.on("connection", (ws, req) => {
    const params = new URL(req.url, "http://localhost").searchParams;
    if (params.get("role") === "daemon") {
      state.daemon = ws;
      state.connections++;
      state.nonce = params.get("protocol-nonce");
      control({ event: "account-sessions", version: 1, nonce: state.nonce, ownerAccountId: "owner", activeGrants: [] });
      ws.on("message", (data, binary) => {
        if (!binary && data.toString() === "ping") { ws.send("pong"); return; }
        const routed = routeDaemonMessage(binary ? data : data.toString());
        if (!routed) return;
        const message = binary ? null : JSON.parse(routed.message);
        for (const [browser, identity] of clients) {
          if (browser.readyState !== 1 || !routeAllowsBrowser(routed.route, identity, "owner")) continue;
          if (!state.toClient(message, browser)) continue;
          browser.send(binary ? Buffer.from(routed.message) : routed.message);
        }
      });
      return;
    }
    const identity = { accountId: "owner", accessVia: "owner", clientId: crypto.randomUUID(), protocolNonce: state.nonce };
    clients.set(ws, identity);
    control({ event: "browser-status", online: true, ...identity });
    ws.on("message", (data, binary) => {
      if (!binary && data.toString() === "ping") { if (state.toClient("pong", ws)) ws.send("pong"); return; }
      const message = binary ? null : JSON.parse(data.toString());
      if (state.toDaemon(message) && state.daemon?.readyState === 1) {
        state.daemon.send(stampBrowserMessage(binary ? data : data.toString(), identity));
      }
    });
    ws.on("close", () => {
      clients.delete(ws);
      control({ event: "browser-status", online: false, ...identity });
    });
  });

  const env = isolatedEnv(home, extraEnv);
  const children = new Set();
  let log = "";
  function start(args, options = {}) {
    const child = spawn(process.execPath, [cli, ...args], { cwd: base, env: { ...env, ...options.env }, stdio: options.stdio || "pipe" });
    children.add(child);
    child.exited = new Promise((resolve) => child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal }); }));
    return child;
  }
  const daemon = start(["up", "--force", "--server", url], { stdio: ["ignore", "pipe", "pipe"] });
  daemon.stdout.on("data", (d) => { log += d; });
  daemon.stderr.on("data", (d) => { log += d; });

  t.after(async () => {
    const all = [...children];
    for (const child of all) child.kill("SIGTERM");
    const hard = setTimeout(() => all.forEach((child) => child.kill("SIGKILL")), 2000);
    for (const ws of wss.clients) ws.terminate();
    await Promise.all(all.map((child) => child.exited));
    clearTimeout(hard);
    // Shell holders outlive the daemon by design; do not leave them behind.
    // One removes its socket last, after its final records are on disk.
    const { listPtyHolderSockets, stopPtyHolders } = require("./lib/pty-holder.js");
    const rootDir = path.join(home, ".switchboard/sessions");
    await stopPtyHolders({ rootDir, scope: "test-node", timeout: 1500 }).catch(() => {});
    await until(() => !listPtyHolderSockets(rootDir).length, "shell holders to finish").catch(() => {});
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await until(() => state.connections, `daemon to connect\n${log}`);

  return {
    base, home, url, env, state, clients, daemon,
    log: () => log,
    /** Start a CLI client; `.done` resolves with its exit and complete output. */
    client(args, options = {}) {
      const child = start([args[0], "--server", url, ...args.slice(1)], options);
      const out = [], err = [];
      child.stdout?.on("data", (d) => out.push(d));
      child.stderr?.on("data", (d) => err.push(d));
      child.text = () => Buffer.concat(out).toString() + Buffer.concat(err).toString();
      child.done = child.exited.then((result) => ({ ...result, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString() }));
      return child;
    },
    exec(args, input = "") {
      const child = this.client(["exec", "test", ...args]);
      child.stdin.on("error", () => {});
      if (input !== null) child.stdin.end(input);
      return child;
    },
    cp(source, destination) {
      const child = this.client(["cp", source, destination]);
      child.stdin.end();
      return child;
    },
    /** Call one peer command directly, with context overrides the CLI has no flag for. */
    peer(command, options, overrides) {
      const ctx = { server: url, agentToken: "test-token", machineId: "caller", ...overrides };
      const code = `require(${JSON.stringify(path.resolve(cli, "../peer.js"))})[${JSON.stringify(command)}]` +
        `(${JSON.stringify(ctx)}, ${JSON.stringify(options)}).catch((e) => { console.error(e.message); process.exit(1); })`;
      const child = spawn(process.execPath, ["-e", code], { cwd: base, env, stdio: "pipe" });
      children.add(child);
      child.exited = new Promise((resolve) => child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal }); }));
      const err = [];
      child.stderr.on("data", (d) => err.push(d));
      child.stdout.on("data", () => {});
      child.text = () => Buffer.concat(err).toString();
      child.done = child.exited.then((result) => ({ ...result, stderr: child.text() }));
      return child;
    },
    async raw() {
      const ws = new WebSocket(url.replace("http", "ws") + "/ws?role=browser");
      ws.on("error", () => {});
      await once(ws, "open");
      return ws;
    },
  };
}
