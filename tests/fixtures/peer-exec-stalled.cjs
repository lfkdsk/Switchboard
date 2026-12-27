// `exec` over a transport whose send queue never drains (a stalled uplink) and
// whose command exits as soon as it has been given any stdin.
const { EventEmitter } = require("node:events");
const peer = require("../../cli/peer.js");

class StalledSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 0;
    this.bufferedAmount = 2 * 1024 * 1024;
    queueMicrotask(() => { this.readyState = 1; this.emit("open"); });
  }
  send(text) {
    if (text === "ping") return;
    const m = JSON.parse(text);
    if (m.type !== "exec-stdin") return;
    setTimeout(() => this.emit("message", Buffer.from(JSON.stringify({ type: "exec-exit", id: m.id, code: 0 })), false), 100);
  }
  close() { this.readyState = 3; queueMicrotask(() => this.emit("close")); }
  terminate() { this.readyState = 3; }
}

peer.cmdExec({
  server: "https://relay.invalid", agentToken: "token", machineId: "caller", WebSocket: StalledSocket,
  fetch: async () => ({ ok: true, status: 200, json: async () => ({
    now: Date.now(),
    nodes: [{ machine_id: "target-id", name: "target", online: true, peer: true, last_seen: Date.now() }],
  }) }),
}, { target: "target", command: "true" });
