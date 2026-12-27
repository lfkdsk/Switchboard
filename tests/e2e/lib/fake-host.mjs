// A scripted relay + daemon for driving public/index.html in a real browser.
//
// webshell-reload.mjs proves the page against the real relay and daemon; this
// fixture is for the cases that need exact control of ordering (a session list
// already in flight, a link that goes silent, a transfer cut half way), which
// the real processes only produce by luck. Everything is served from loopback:
// CDN requests are answered from node_modules so no test leaves the machine.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const cliRequire = createRequire(path.join(root, "cli/index.js"));
const { WebSocketServer } = cliRequire("ws");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".svg": "image/svg+xml", ".woff2": "font/woff2" };

// The three members index.html uses of @xterm/addon-fit, which is CDN-only here.
const FIT_ADDON = `globalThis.FitAddon = { FitAddon: class {
  activate(term) { this.term = term; } dispose() {}
  fit() {
    const term = this.term, parent = term?.element?.parentElement;
    if (!parent) return;
    const cell = term._core._renderService.dimensions.css.cell;
    if (!cell.width || !cell.height) return;
    const style = getComputedStyle(parent);
    const width = parseInt(style.width) - parseInt(style.paddingLeft) - parseInt(style.paddingRight);
    const height = parseInt(style.height) - parseInt(style.paddingTop) - parseInt(style.paddingBottom);
    if (isNaN(width) || isNaN(height)) return;
    const cols = Math.max(2, Math.floor(width / cell.width)), rows = Math.max(1, Math.floor(height / cell.height));
    if (cols !== term.cols || rows !== term.rows) { term._core._renderService.clear(); term.resize(cols, rows); }
  }
} };`;

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(check, description, timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  throw new Error("timed out waiting for " + description);
}

export function frame(sid, data) {
  const id = Buffer.from(sid), body = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([Buffer.from([id.length]), id, body]);
}

/** `api` maps "/path" to a (request, body) => json handler; `onMessage` may
 *  return true to take over a control message from the default daemon. */
export async function startHost({ api = {}, onMessage } = {}) {
  const host = {
    api, onMessage, sockets: [], messages: [], input: [], requests: [],
    sessions: new Map(), // sid -> { startedAt, offset }
    autoList: true, silent: false,
    send(message) { for (const s of host.sockets) if (s.readyState === 1) s.send(JSON.stringify(message)); },
    output(sid, data) {
      const session = host.sessions.get(sid);
      if (session) session.offset += Buffer.byteLength(data);
      for (const s of host.sockets) if (s.readyState === 1) s.send(frame(sid, data));
    },
    list() {
      return { type: "sessions", list: [...host.sessions].map(([sid, s]) => ({ sid, startedAt: s.startedAt, cwd: "/w/" + sid.slice(0, 4) })) };
    },
    of(type) { return host.messages.filter((m) => m.type === type); },
  };
  let clock = 1;
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, "http://x");
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      host.requests.push({ path: url.pathname, method: request.method, body });
      const handler = host.api[url.pathname];
      if (handler) {
        const value = await handler(request, body);
        response.writeHead(value?.status || 200, { "content-type": "application/json" });
        return response.end(JSON.stringify(value?.json ?? value));
      }
      const file = path.join(root, "public", url.pathname === "/" ? "index.html" : path.normalize(url.pathname));
      if (!fs.existsSync(file)) { response.writeHead(404); return response.end("{}"); }
      response.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
      response.end(fs.readFileSync(file));
    });
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (socket) => {
    host.sockets.push(socket);
    socket.on("close", () => { host.sockets = host.sockets.filter((s) => s !== socket); });
    const reply = (message) => { if (!host.silent && socket.readyState === 1) socket.send(JSON.stringify(message)); };
    reply({ type: "_relay", event: "access-context", accessVia: "owner" });
    reply({ type: "_relay", event: "daemon-online" });
    socket.on("message", (data, binary) => {
      if (binary) {
        host.input.push({ sid: data.toString("utf8", 1, 1 + data[0]), data: data.toString("utf8", 1 + data[0]) });
        return;
      }
      // Circuit's setWebSocketAutoResponse: the relay edge answers this itself.
      if (data.toString() === "ping") { if (!host.silent) socket.send("pong"); return; }
      const message = JSON.parse(data.toString());
      host.messages.push(message);
      if (host.silent || host.onMessage?.(message, reply)) return;
      switch (message.type) {
        case "capabilities":
          reply({ type: "capabilities", id: message.id, features: ["session-replay-v1", "pty-holder-v1"] }); break;
        case "ping": reply({ type: "pong", t: message.t }); break;
        case "list-sessions": reply(host.list()); break;
        case "open": {
          const fresh = !host.sessions.has(message.sid);
          if (fresh) host.sessions.set(message.sid, { startedAt: clock++, offset: 0 });
          const { offset } = host.sessions.get(message.sid);
          reply({ type: "reset", sid: message.sid, offset });
          reply({ type: "session-replay", sid: message.sid, mode: "snapshot", from: 0, to: offset, bytes: 0 });
          if (fresh && host.autoList) reply(host.list());
          break;
        }
        case "close":
          if (host.sessions.delete(message.sid) && host.autoList) reply(host.list());
          break;
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  host.origin = `http://127.0.0.1:${server.address().port}`;
  host.dropLink = () => { for (const s of host.sockets) s.terminate(); };
  host.close = async () => { host.dropLink(); wss.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); };
  return host;
}

export async function launchBrowser() {
  return chromium.launch({
    headless: true, args: ["--no-sandbox"],
    executablePath: process.env.SWITCHBOARD_E2E_CHROME || "/usr/bin/google-chrome",
  });
}

export async function openPage(browser, url, { viewport = { width: 1280, height: 720 } } = {}) {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.errors = [];
  page.on("pageerror", (error) => page.errors.push(String(error)));
  await context.route((target) => target.hostname !== "127.0.0.1", (route) => {
    const target = route.request().url();
    if (target.includes("addon-fit")) return route.fulfill({ contentType: "text/javascript", body: FIT_ADDON });
    const file = target.includes("xterm.min.js") ? "lib/xterm.js" : target.includes("xterm.min.css") ? "css/xterm.css" : null;
    return file ? route.fulfill({ path: path.join(root, "node_modules/@xterm/xterm", file) }) : route.abort();
  });
  // Expose the page's real Terminal instances without adding a production hook.
  await page.addInitScript(() => {
    globalThis.__terms = [];
    let Real;
    Object.defineProperty(globalThis, "Terminal", {
      configurable: true,
      get: () => Real,
      set(Constructor) {
        Real = new Proxy(Constructor, {
          construct(target, args) { const term = new target(...args); globalThis.__terms.push(term); return term; },
        });
      },
    });
  });
  await page.goto(url);
  return page;
}

export const connected = (page) =>
  page.waitForFunction(() => document.querySelector("#connText").textContent === "connected", null, { timeout: 8000 });
export const tabs = (page) => page.locator("#tabbar .tab").count();
export const screen = (page, index = -1) => page.evaluate((at) => {
  const buffer = globalThis.__terms.at(at).buffer.active, lines = [];
  for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i).translateToString(true));
  return lines.join("\n").trimEnd();
}, index);
