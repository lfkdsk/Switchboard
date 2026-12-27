import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { cliRelay, delay, until } from "./fixtures/cli-relay.mjs";

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const leftovers = (dir) => fs.readdirSync(dir).filter((name) => name.includes("switchboard-") || name.endsWith(".part"));

test("exec keeps bytes, streams and exit codes intact while others run alongside", async (t) => {
  const f = await cliRelay(t);
  const input = crypto.randomBytes(3_000_000);
  const results = await Promise.all([0, 1, 2, 3, 4].map((n) =>
    f.exec([`cat; printf 'err-${n}' >&2; exit ${n + 3}`], input).done));
  results.forEach((r, n) => {
    assert.equal(r.code, n + 3);
    assert.equal(r.stderr, `err-${n}`);
    assert.ok(r.stdout.equals(input), "stdout differs");
  });
});

test("exec finishes while its own stdin pipe is still open", async (t) => {
  const f = await cliRelay(t);
  const child = f.exec(["echo hi"], null);
  const r = await Promise.race([child.done, delay(4000).then(() => null)]);
  assert.equal(r?.code, 0);
});

test("cp round-trips binary data and awkward names", async (t) => {
  const f = await cliRelay(t);
  const data = crypto.randomBytes(5_000_000);
  const source = path.join(f.base, "in $x 'q' \"d\".bin");
  fs.writeFileSync(source, data);
  assert.equal((await f.cp(source, "test:~/out $(id) '1'\n.bin").done).code, 0);
  assert.ok(fs.readFileSync(path.join(f.home, "out $(id) '1'\n.bin")).equals(data));
  const back = path.join(f.base, "back");
  assert.equal((await f.cp("test:~/out $(id) '1'\n.bin", back).done).code, 0);
  assert.ok(fs.readFileSync(back).equals(data));
});

test("detached job keeps its output and exit code after the caller leaves", async (t) => {
  const f = await cliRelay(t);
  const started = await f.exec(["--detach", "sleep 0.4; echo out; echo err >&2; exit 7"]).done;
  const job = started.stdout.toString().trim();
  const [wait, logs] = await Promise.all([
    f.client(["wait", "test", job]).done, f.client(["logs", "test", job, "--follow"]).done,
  ]);
  assert.equal(wait.code, 7);
  assert.equal(logs.stdout.toString(), "out\nerr\n");
});

test("cp over an existing file keeps that file's permissions", async (t) => {
  const f = await cliRelay(t);
  const source = path.join(f.base, "src"), local = path.join(f.base, "local"), remote = path.join(f.home, "remote");
  fs.writeFileSync(source, "new");
  for (const file of [local, remote]) { fs.writeFileSync(file, "old"); fs.chmodSync(file, 0o755); }
  assert.equal((await f.cp(source, "test:remote").done).code, 0);
  assert.equal(fs.readFileSync(remote, "utf8"), "new");
  assert.equal((fs.statSync(remote).mode & 0o777).toString(8), "755");
  assert.equal((await f.cp("test:remote", local).done).code, 0);
  assert.equal((fs.statSync(local).mode & 0o777).toString(8), "755");
});

test("cp upload refuses to replace something that is not a regular file", async (t) => {
  const f = await cliRelay(t);
  const source = path.join(f.base, "src"), fifo = path.join(f.home, "pipe");
  fs.writeFileSync(source, "new");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const r = await f.cp(source, "test:pipe").done;
  assert.ok(fs.lstatSync(fifo).isFIFO(), "the pipe was replaced by a regular file");
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not a regular file/);
});

test("exec, shell and cp notice a link that died without closing", async (t) => {
  const f = await cliRelay(t);
  fs.writeFileSync(path.join(f.home, "big"), crypto.randomBytes(2_000_000));
  fs.writeFileSync(path.join(f.base, "up"), crypto.randomBytes(2_000_000));
  const fast = { linkCheckMs: 100 };
  let dead = false, chunks = 0, acks = 0;
  // Like waking from sleep: every socket still looks open, but nothing arrives.
  f.state.toClient = (m) => !dead && m?.type !== "dl-end" && !(m?.type === "dl-chunk" && ++chunks > 3) &&
    !(m?.type === "exec-stdin-ready" && ++acks > 3);
  const clients = [
    f.peer("cmdExec", { target: "test", command: "sleep 30" }, fast),
    f.peer("cmdShell", { target: "test" }, fast),
    f.peer("cmdCopy", { source: "test:big", destination: path.join(f.base, "copy") }, fast),
    f.peer("cmdCopy", { source: path.join(f.base, "up"), destination: "test:copy" }, fast),
  ];
  await until(() => f.log().includes("sleep 30") && f.log().includes("shell started") && chunks > 3 && acks > 3, "clients");
  await delay(700); // several checks answered: a quiet but healthy link is left alone
  for (const c of clients) assert.equal(c.exitCode, null, c.text());
  dead = true;
  const results = await Promise.all(clients.map((c) => Promise.race([c.done, delay(5000).then(() => null)])));
  assert.deepEqual(results.map((r) => r?.code ?? "still waiting"), [255, 255, 1, 1]);
  assert.match(results[0].stderr, /stopped responding/);
  assert.deepEqual(leftovers(f.base), []);
});

test("shell reports a lost link instead of exiting 0 silently", async (t) => {
  const f = await cliRelay(t);
  const child = f.client(["shell", "test"]);
  await until(() => f.log().includes("shell started"), "shell");
  for (const ws of f.clients.keys()) ws.terminate();
  const r = await child.done;
  assert.equal(r.code, 255);
  assert.match(r.stdout + r.stderr, /connection .*closed|lost/i);
});

test("shell fails when the remote shell could not be opened", async (t) => {
  const f = await cliRelay(t);
  f.state.toDaemon = (m) => {
    if (m?.type !== "open") return true;
    for (const ws of f.clients.keys()) ws.send(JSON.stringify({ type: "exit", sid: m.sid, code: null }));
    return false;
  };
  const r = await f.client(["shell", "test"]).done;
  assert.equal(r.code, 255);
});

test("a command that ignores SIGTERM does not outlive a caller that went away", async (t) => {
  const f = await cliRelay(t);
  const child = f.exec(["trap '' TERM INT HUP; echo $$; while :; do sleep 0.2; done"]);
  const pid = Number(await once(child.stdout, "data").then(([d]) => d.toString()));
  child.kill("SIGKILL");
  try { await until(() => !alive(pid), "remote command to stop", 9000); }
  finally { try { process.kill(-pid, "SIGKILL"); } catch {} }
});

test("Ctrl-C while still connecting does not run the command afterwards", async (t) => {
  const f = await cliRelay(t);
  let release, waiting = false;
  f.state.acceptClient = () => { waiting = true; return new Promise((r) => { release = r; }); };
  const child = f.exec(["touch ran"]);
  await until(() => waiting, "handshake");
  await delay(100);
  child.kill("SIGINT");
  await delay(100);
  release();
  const r = await child.done;
  assert.equal(fs.existsSync(path.join(f.home, "ran")), false, "the cancelled command ran anyway");
  assert.equal(r.code, 130);
});

test("an interrupted cp download leaves no partial file", async (t) => {
  const f = await cliRelay(t);
  fs.writeFileSync(path.join(f.home, "big"), crypto.randomBytes(2_000_000));
  const dir = path.join(f.base, "dst");
  fs.mkdirSync(dir);
  let chunks = 0;
  f.state.toClient = (m) => m?.type !== "dl-chunk" || ++chunks < 4;
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
    chunks = 0;
    const child = f.cp("test:big", path.join(dir, "big"));
    await until(() => leftovers(dir).length && chunks >= 4, "partial file");
    child.kill(signal);
    const r = await child.done;
    assert.deepEqual(fs.readdirSync(dir), [], signal);
    assert.equal(r.code, code);
  }
});

test("stopping the daemon mid-upload leaves no partial file", async (t) => {
  const f = await cliRelay(t);
  const source = path.join(f.base, "src");
  fs.writeFileSync(source, crypto.randomBytes(2_000_000));
  let chunks = 0;
  f.state.toDaemon = (m) => m?.type !== "exec-stdin" || ++chunks < 4;
  const child = f.cp(source, "test:target");
  await until(() => leftovers(f.home).length && chunks >= 4, "partial file");
  f.daemon.kill("SIGTERM");
  await f.daemon.exited;
  assert.deepEqual(leftovers(f.home), []);
  child.kill();
});

test("a browser upload cut off by the relay link leaves no truncated file", async (t) => {
  const f = await cliRelay(t);
  const ws = await f.raw();
  const seen = [];
  ws.on("message", (d, binary) => { if (!binary) seen.push(JSON.parse(d.toString())); });
  ws.send(JSON.stringify({ type: "open", sid: "upload-shell", cols: 80, rows: 24 }));
  await until(() => f.log().includes("shell started"), "shell");
  ws.send(JSON.stringify({ type: "ul-open", id: "up-1", sid: "upload-shell", name: "photo.jpg" }));
  await until(() => seen.some((m) => m.type === "ul-ready"), "ul-ready");
  ws.send(JSON.stringify({ type: "ul-chunk", id: "up-1", data: Buffer.alloc(5000, 1).toString("base64") }));
  const file = path.join(f.home, "photo.jpg");
  await until(() => fs.existsSync(file) && fs.statSync(file).size === 5000, "partial upload");
  f.state.daemon.terminate();
  await until(() => f.state.connections === 2, "daemon reconnect");
  assert.equal(fs.existsSync(file), false, "a truncated photo.jpg was left behind");
  ws.terminate();
});

test("exec does not pile piped stdin up in memory", async (t) => {
  const f = await cliRelay(t);
  const child = f.exec(["sleep 3"], null);
  const chunk = Buffer.alloc(1024 * 1024);
  let sent = 0;
  (function feed() { while (child.stdin.writable && sent < 600) { sent++; if (!child.stdin.write(chunk)) { child.stdin.once("drain", feed); return; } } })();
  await until(() => f.clients.size, "client");
  for (const ws of f.clients.keys()) ws._socket.pause(); // a slow link
  await delay(1500);
  child.kill("SIGKILL");
  assert.ok(sent < 30, `client buffered ${sent} MiB for a link that was not moving`);
});

test("a very long --timeout does not fire at once", async (t) => {
  const f = await cliRelay(t);
  const r = await f.exec(["--timeout", "3000000", "sleep 0.5; echo done"]).done;
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.toString(), "done\n");
});

test("a slow target is not reported as too old", async (t) => {
  const f = await cliRelay(t);
  f.state.toDaemon = (m) => m?.type !== "capabilities";
  const source = path.join(f.base, "src");
  fs.writeFileSync(source, "x");
  const [cp, jobs, forward] = await Promise.all([
    f.cp(source, "test:x").done, f.client(["jobs", "test"]).done,
    f.client(["forward", "test", "18999:1"]).done,
  ]);
  for (const r of [cp, jobs, forward]) {
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /did not answer/);
    assert.doesNotMatch(r.stderr, /daemon is too old|需要/);
  }
});

test("exec resolves a relative --cwd from the target's home", async (t) => {
  const f = await cliRelay(t); // the daemon itself runs in f.base, not in home
  fs.mkdirSync(path.join(f.home, "project"));
  const r = await f.exec(["--cwd", "project", "pwd"]).done;
  assert.equal(r.stdout.toString().trim(), path.join(f.home, "project"), r.stderr);
});

test("a reader that stops early ends exec without a crash", async (t) => {
  const f = await cliRelay(t);
  const child = f.exec(["yes"]);
  await once(child.stdout, "data");
  child.stdout.destroy();
  const r = await child.done;
  assert.doesNotMatch(r.stderr, /EPIPE|node:events/);
});

test("cp accepts any file name the filesystem accepts", async (t) => {
  const f = await cliRelay(t);
  const name = "文".repeat(80); // 240 bytes; the limit is 255
  const source = path.join(f.base, "src");
  fs.writeFileSync(source, "data");
  const up = await f.cp(source, `test:${name}`).done;
  assert.equal(up.code, 0, up.stderr);
  const down = await f.cp(`test:${name}`, path.join(f.base, name)).done;
  assert.equal(down.code, 0, down.stderr);
});

test("a session grace longer than 24 days does not close shells at once", async (t) => {
  const f = await cliRelay(t, { env: { SWITCHBOARD_SESSION_GRACE: "30d" } });
  const ws = await f.raw();
  ws.send(JSON.stringify({ type: "open", sid: "grace-shell", cols: 80, rows: 24 }));
  const shell = Number((await until(() => /shell started \(pid (\d+)/.exec(f.log()), "shell"))[1]);
  ws.terminate(); // the last window leaves: the daemon starts its countdown
  await delay(500);
  assert.ok(alive(shell), "the shell was closed as soon as its window left");
  f.daemon.kill("SIGTERM"); // the daemon leaves: the shell's holder starts its own
  await f.daemon.exited;
  await delay(500);
  assert.ok(alive(shell), "the shell was closed as soon as the daemon stopped");
});

test("a malformed frame from a client does not take the daemon down", async (t) => {
  const f = await cliRelay(t);
  const ws = await f.raw();
  const seen = [];
  ws.on("message", (d, binary) => { if (!binary) seen.push(JSON.parse(d.toString())); });
  ws.send(JSON.stringify({ type: "open", sid: "frames-shell", cols: 80, rows: 24 }));
  await until(() => f.log().includes("shell started"), "shell");
  ws.send(JSON.stringify({ type: "ul-open", id: "up-1", sid: "frames-shell", name: "notes.txt" }));
  await until(() => seen.some((m) => m.type === "ul-ready"), "ul-ready");
  const bad = { toString: 0 }; // survives JSON, cannot be turned into a string
  for (const frame of [
    { type: "exec", id: 12345678, cmd: "true" },
    { type: "exec", id: "ex-000001", cmd: "true", cwd: bad },
    { type: "capabilities", id: bad },
    { type: "dl-open", id: "dl-000001", path: 5 },
    { type: "ul-chunk", id: "up-1", data: 5 },
    { type: "open", sid: bad },
    { type: "job-get", id: "job-0001", job: bad },
  ]) {
    ws.send(JSON.stringify(frame));
    await delay(100);
    assert.equal(f.daemon.exitCode, null, `the daemon died on ${JSON.stringify(frame)}\n${f.log().slice(-600)}`);
  }
  const r = await f.exec(["echo still here"]).done;
  assert.equal(r.stdout.toString(), "still here\n");
});

test("exec says why when its connection to the relay fails", async (t) => {
  const f = await cliRelay(t);
  f.state.acceptClient = (socket) => socket.destroy();
  const r = await f.exec(["echo hi"]).done;
  assert.equal(r.code, 255);
  assert.match(r.stderr, /Connection failed/);
});

test("a relay that never completes the handshake does not hang the client", async (t) => {
  const f = await cliRelay(t);
  const held = [];
  f.state.acceptClient = (socket) => { held.push(socket); return new Promise(() => {}); }; // connected, then silence
  const fast = { handshakeTimeoutMs: 300 };
  const source = path.join(f.base, "src");
  fs.writeFileSync(source, "x");
  const clients = [
    f.peer("cmdExec", { target: "test", command: "echo hi" }, fast),
    f.peer("cmdCopy", { source, destination: "test:x" }, fast),
    f.peer("cmdJobs", { target: "test" }, fast),
  ];
  const results = await Promise.all(clients.map((c) => Promise.race([c.done, delay(4000).then(() => null)])));
  for (const socket of held) socket.destroy();
  assert.deepEqual(results.map((r) => r?.code ?? "still waiting"), [255, 1, 1]);
  for (const r of results) assert.match(r.stderr, /handshake has timed out/);
});

test("shell detaches on Ctrl-] when its input is a pipe", async (t) => {
  const f = await cliRelay(t);
  const child = f.client(["shell", "test"]); // stdin stays open, as under a harness
  await until(() => f.log().includes("shell started"), "shell");
  child.stdin.write(Buffer.from([0x1d]));
  const r = await Promise.race([child.done, delay(4000).then(() => null)]);
  assert.equal(r?.code, 0, "still attached");
  assert.match(r.stdout.toString(), /\[detached\]/);
});

test("an absurd terminal size does not freeze the shell", async (t) => {
  const f = await cliRelay(t);
  const ws = await f.raw();
  let output = "";
  ws.on("message", (d, binary) => { if (binary) output += d.subarray(1 + d[0]).toString(); });
  const sid = "huge-terminal";
  ws.send(JSON.stringify({ type: "open", sid, cols: 80, rows: 24 }));
  const started = await until(() => /shell started \(pid (\d+), holder (\d+)\)/.exec(f.log()), "shell");
  let answered = false;
  try {
    ws.send(JSON.stringify({ type: "resize", sid, cols: 1e9, rows: 1e9 }));
    await delay(300);
    ws.send(Buffer.concat([Buffer.from([sid.length]), Buffer.from(sid), Buffer.from("echo alive-$((40+2))\n")]));
    answered = await until(() => output.includes("alive-42"), "the shell to answer", 5000).catch(() => false);
    assert.ok(answered, "the shell stopped answering after the resize");
  } finally {
    // A frozen holder ignores everything but SIGKILL; do not leave it spinning.
    if (!answered) for (const pid of started.slice(1)) try { process.kill(Number(pid), "SIGKILL"); } catch {}
  }
});
