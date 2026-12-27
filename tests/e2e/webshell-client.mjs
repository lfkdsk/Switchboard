// Browser regression tests for public/index.html against a scripted host.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { connected, delay, launchBrowser, openPage, screen, startHost, tabs, until } from "./lib/fake-host.mjs";

const TOKEN = "?token=webshell-client-e2e-token-000";
let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function withHost(options, run) {
  const host = await startHost(options);
  let page;
  try {
    page = (url = "/" + TOKEN, settings) => openPage(browser, host.origin + url, settings);
    await run(host, page);
  } finally { await host.close(); }
}
// Browsers run a hidden tab's timers at 1 Hz, and xterm parses on timers.
const hideTab = (page) => page.evaluate(() => {
  const real = globalThis.setTimeout; globalThis.__hidden = true;
  globalThis.setTimeout = (fn, ms, ...args) => real(fn, globalThis.__hidden ? Math.max(1000, ms || 0) : ms, ...args);
});
const signedIn = (machines) => ({
  "/auth/me": () => ({ id: "1", login: "me" }),
  "/api/machines": () => ({ machines: machines() }),
  "/api/machines/shared": () => ({ machines: [] }),
  "/api/apps": () => ({ apps: [] }),
  "/api/apps/audit": () => ({ operations: [] }),
});
const machine = (over = {}) => ({ machine_id: "m1", name: "box", online: true, last_seen: Date.now(), created_at: 1, peer: true, ...over });

test("a session list already in flight does not drop a just-opened tab", () => withHost({}, async (host, open) => {
  const page = await open(); await connected(page);
  await until(() => host.sessions.size === 1, "first shell");
  await until(async () => (await tabs(page)) === 1, "one tab");
  await delay(100);
  const stale = host.list(), [first] = host.sessions.keys();
  host.autoList = false;
  host.onMessage = (m) => m.type === "open"; // the open is still on its way
  await page.click("#newTab");
  await until(() => host.of("open").some((m) => m.sid !== first), "second open");
  host.send(stale);
  await delay(200);
  await page.keyboard.type("x");
  await until(() => host.input.length, "input");
  assert.notEqual(host.input[0].sid, first, "keystrokes went to the other shell");
  assert.equal(await tabs(page), 2);
}));

test("a session list already in flight does not resurrect a closed tab", () => withHost({}, async (host, open) => {
  const page = await open(); await connected(page);
  await until(() => host.sessions.size === 1, "first shell");
  await page.click("#newTab"); await until(() => host.sessions.size === 2, "second shell");
  await until(async () => (await tabs(page)) === 2, "two tabs");
  const stale = host.list();
  host.autoList = false;
  const closing = [...host.sessions.keys()][1], opens = host.of("open").length;
  await page.locator("#tabbar .tab .x").nth(1).click();
  await until(() => host.of("close").length === 1, "close");
  host.send(stale); // generated before the daemon saw the close
  await delay(300);
  assert.equal(await tabs(page), 1);
  assert.equal(host.of("open").slice(opens).filter((m) => m.sid === closing).length, 0, "reopened a closed shell");
  assert.equal(host.sessions.has(closing), false);
}));

test("an idle machine on the 20s heartbeat stays online on the dashboard", () => withHost(
  { api: signedIn(() => [machine({ last_seen: Date.now() - 15000 })]) }, async (host, open) => {
    const page = await open("/");
    await page.waitForSelector(".machine");
    assert.match(await page.textContent(".machine .meta"), /^online/);
    await page.click(".m-more");
    assert.equal(await page.isDisabled(".action-delete"), true);
  }));

test("a link that goes silent is reconnected instead of shown as connected", () => withHost({}, async (host, open) => {
  const page = await open("/"); // clock must be installed before the page connects
  await page.clock.install();
  await page.goto(host.origin + "/" + TOKEN);
  await page.clock.runFor(500);
  await until(async () => (await page.textContent("#connText")) === "connected", "connected");
  const stalled = host.sockets[0];
  host.silent = true;
  await page.clock.runFor(16000); await page.clock.runFor(16000);
  await until(() => host.sockets.some((s) => s !== stalled), "a replacement connection");
}));

test("a transfer cut off by a disconnect is reported", () => withHost({
  onMessage: (m, reply) => { if (m.type === "ul-open") { reply({ type: "ul-ready", id: m.id }); return true; } },
}, async (host, open) => {
  const page = await open(); await connected(page);
  await until(() => host.sessions.size === 1, "shell");
  await page.evaluate(() => { globalThis.__toasts = []; new MutationObserver((r) => { for (const x of r) for (const n of x.addedNodes) __toasts.push(n.textContent); }).observe(document.querySelector("#toasts"), { childList: true }); });
  page.on("dialog", (d) => d.accept("/big"));
  await page.click("#btnDownload");
  await until(() => host.of("dl-open").length, "download request");
  await page.setInputFiles("#fileInput", { name: "a.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(200000) });
  await until(() => host.of("ul-end").length, "upload sent"); // ul-done never comes
  host.dropLink();
  await delay(500);
  const toasts = (await page.evaluate(() => __toasts)).join("|");
  assert.match(toasts, /Upload failed/); assert.match(toasts, /Download failed/);
}));

test("an output flood in a background tab recovers through a snapshot", () => withHost({}, async (host, open) => {
  const page = await open(); await connected(page);
  await until(() => host.sessions.size === 1, "shell"); await delay(200);
  await hideTab(page);
  const [sid] = host.sessions.keys(), opens = host.of("open").length;
  const chunk = Buffer.alloc(1 << 20, "0123456789abcde\n");
  for (let i = 0; i < 70; i++) host.output(sid, chunk);
  await delay(2500);
  assert.deepEqual(page.errors, [], "xterm discarded output");
  await page.evaluate(() => { globalThis.__hidden = false; });
  await until(() => host.of("open").slice(opens).some((m) => m.snapshot), "a snapshot request", 20000);
  host.output(sid, "AFTER");
  await until(async () => (await screen(page)) === "AFTER", "output after the resync");
}));

test("output queued before a reset does not survive into the snapshot", () => withHost({}, async (host, open) => {
  const page = await open(); await connected(page);
  await until(() => host.sessions.size === 1, "shell"); await delay(200);
  const [sid] = host.sessions.keys();
  await hideTab(page); // keeps the live output queued when the reset arrives
  const live = "OLD\r\n".repeat(200), snapshot = "SNAPSHOT";
  host.output(sid, live);
  host.send({ type: "reset", sid, offset: live.length });
  host.send({ type: "session-replay", sid, mode: "snapshot", from: 0, to: live.length, bytes: snapshot.length });
  host.output(sid, snapshot);
  await until(async () => (await screen(page)).includes("SNAPSHOT"), "snapshot"); await delay(200);
  assert.equal(await screen(page), "SNAPSHOT");
}));

test("history with unterminated OSC sequences does not freeze the page", () => withHost({
  onMessage: (m, reply) => {
    const data = Buffer.from("\x1b]".repeat(100 * 1024)), size = data.length;
    if (m.type === "sess-list") { reply({ type: "sess-list", id: m.id, sessions: [{ sid: "A", from: 0, off: size }] }); return true; }
    if (m.type !== "sess-read") return false;
    const part = data.subarray(m.from, m.from + m.len);
    reply({ type: "sess-chunk", id: m.id, sid: "A", off: m.from, next: m.from + part.length, data: part.toString("base64") }); return true;
  },
}, async (host, open) => {
  host.sessions.set("A", { startedAt: 1, offset: 0 });
  const page = await open(); await connected(page);
  const started = Date.now();
  await page.click("#btnHistory");
  await page.waitForFunction(() => /lines/.test(document.querySelector("#historyStatus").textContent), null, { timeout: 5000 });
  assert.ok(Date.now() - started < 3000);
}));

const historyHost = (delayMs = 0) => (m, reply) => {
  const size = 200 * 1024;
  if (m.type === "sess-list") { reply({ type: "sess-list", id: m.id, sessions: [{ sid: "A", from: 0, off: size }, { sid: "B", from: 0, off: size }] }); return true; }
  if (m.type !== "sess-read") return false;
  const len = Math.min(m.len, size - m.from), line = `${m.sid}-line\n`;
  setTimeout(() => reply({ type: "sess-chunk", id: m.id, sid: m.sid, off: m.from, next: m.from + len,
    data: Buffer.from(line.repeat(Math.ceil(len / line.length)).slice(0, len)).toString("base64") }), delayMs);
  return true;
};
async function historyPage(host, open) {
  host.sessions.set("A", { startedAt: 1, offset: 0 }); host.sessions.set("B", { startedAt: 2, offset: 0 });
  const page = await open(); await connected(page);
  await until(async () => (await tabs(page)) === 2, "two tabs");
  return page;
}

test("reopening history on another tab does not mix two shells", () => withHost({ onMessage: historyHost(200) }, async (host, open) => {
  const page = await historyPage(host, open);
  await page.click("#btnHistory");
  await until(() => host.of("sess-read").length === 1, "first page of A");
  await page.click("#historyClose");
  await page.locator("#tabbar .tab").nth(1).click();
  await page.click("#btnHistory");
  await page.waitForFunction(() => /lines/.test(document.querySelector("#historyStatus").textContent));
  await delay(1200);
  const count = async (q) => { await page.fill("#historySearch", q); return Number((await page.textContent("#historyStatus")).match(/(\d+) matches/)[1]); };
  assert.equal(await count("A-line"), 0); assert.ok(await count("B-line") > 1000);
}));

test("leaving through the brand link closes the terminal connection", () => withHost(
  { api: signedIn(() => [machine()]) }, async (host, open) => {
    const page = await open("/?machine=m1"); await connected(page);
    await page.click("#brand");
    await page.waitForSelector("#view-dashboard.active");
    host.send({ type: "stats", host: "box", cpu: 0.1 });
    await delay(300);
    assert.equal(await page.isVisible("#stats"), false, "host stats leaked onto the dashboard");
    await until(() => host.sockets.length === 0, "socket close");
  }));

test("the terminal is re-fitted when the header grows", () => withHost({}, async (host, open) => {
  const page = await open("/" + TOKEN, { viewport: { width: 390, height: 700 } }); await connected(page);
  await until(() => host.sessions.size === 1, "shell"); await delay(200);
  host.send({ type: "stats", host: "a-fairly-long-hostname", platform: "linux", cpu: 0.5, memUsed: 8e9, memTotal: 16e9, ip: "192.168.100.100" });
  await delay(400);
  const { bottom, limit } = await page.evaluate(() => ({
    bottom: document.querySelector(".shell-host:not([hidden]) .xterm-screen").getBoundingClientRect().bottom,
    limit: document.querySelector("#termHost").getBoundingClientRect().bottom,
  }));
  assert.ok(bottom <= limit + 1, `terminal bottom ${bottom} is below the visible area ${limit}`);
}));

test("the dashboard stops claiming online once the relay is unreachable", () => {
  let down = false;
  const api = signedIn(() => [machine()]);
  const mine = api["/api/machines"];
  api["/api/machines"] = () => (down ? { status: 503, json: {} } : mine());
  return withHost({ api }, async (host, open) => {
    const page = await open("/");
    await page.waitForSelector(".machine .dot.on");
    down = true;
    await delay(4000); // one 3s poll
    assert.equal(await page.locator(".machine .dot.on").count(), 0);
    assert.doesNotMatch(await page.textContent(".machine .meta"), /^online/);
    down = false;
    await page.waitForSelector(".machine .dot.on", { timeout: 5000 });
  });
});

test("the history panel does not follow the user to another machine", () => withHost(
  { api: signedIn(() => [machine()]), onMessage: historyHost() }, async (host, open) => {
    host.sessions.set("A", { startedAt: 1, offset: 0 });
    const page = await open("/?machine=m1"); await connected(page);
    await until(async () => (await tabs(page)) === 1, "tab");
    await page.click("#btnHistory"); await page.waitForFunction(() => /lines/.test(document.querySelector("#historyStatus").textContent));
    await page.click("#backBtn"); await page.click(".open-shell"); await connected(page);
    assert.equal(await page.isVisible("#historyPanel"), false);
  }));

test("confirming an IME composition with Enter does not submit", () => withHost(
  { api: { ...signedIn(() => [machine()]), "/api/share-codes/redeem": () => ({ status: 404, json: { error: "invalid" } }) } }, async (host, open) => {
    const page = await open("/");
    await page.waitForSelector(".machine");
    await page.fill("#shareCodeInput", "ABCD");
    await page.evaluate(() => document.querySelector("#shareCodeInput").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, isComposing: true, bubbles: true })));
    await delay(200);
    assert.equal(host.requests.filter((r) => r.path === "/api/share-codes/redeem").length, 0);
    await page.press("#shareCodeInput", "Enter");
    await until(() => host.requests.some((r) => r.path === "/api/share-codes/redeem"), "redeem");
  }));
