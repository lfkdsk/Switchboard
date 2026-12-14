const net = require("node:net");

const CHUNK = 64 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const VERSION_ERROR = "目标机 Switchboard CLI 需要 >= 1.5.0 (tcp-v1)";

function targetAddress(host, port) {
  if (!LOOPBACK.has(host)) throw new Error("targetHost must be loopback: 127.0.0.1, ::1 or localhost");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("port must be an integer from 1 to 65535");
  // Do not let a hosts-file or DNS override turn localhost into a remote target.
  return { host: host === "localhost" ? "127.0.0.1" : host, port };
}

function parseSpec(spec) {
  const parts = spec.match(/\[[^\]]+\]|[^:]+/g) || [];
  if (parts.join(":") !== spec || parts.length < 2 || parts.length > 4) {
    throw new Error(`Invalid forward spec: ${spec}; use [bindHost:]localPort:[targetHost:]targetPort (bracket IPv6)`);
  }
  const unbracket = (s) => s.replace(/^\[(.*)\]$/, "$1");
  let bindHost = "127.0.0.1", targetHost = "127.0.0.1", local, remote;
  if (parts.length === 2) [local, remote] = parts;
  else if (parts.length === 4) [bindHost, local, targetHost, remote] = parts;
  else if (/^\d+$/.test(parts[0])) [local, targetHost, remote] = parts;
  else [bindHost, local, remote] = parts;
  bindHost = unbracket(bindHost);
  targetHost = unbracket(targetHost);
  if (!/^\d+$/.test(local) || !/^\d+$/.test(remote)) throw new Error("ports must be integers from 1 to 65535");
  const localPort = Number(local), targetPort = Number(remote);
  targetAddress(targetHost, targetPort);
  if (localPort < 1 || localPort > 65535) throw new Error("localPort must be from 1 to 65535");
  return { bindHost, localPort, targetHost, targetPort };
}

// One outstanding block in each direction. ACK only after the destination
// socket's write callback: backpressure propagates across the entire relay,
// without pausing the shared WebSocket (which would block unrelated streams).
function bridge(socket, id, send, onClose = () => {}, onError = () => {}) {
  let pending = false, writing = false, readEnd = false, sentEnd = false;
  let receivedEnd = false, closed = false, socketClosed = false;
  const emit = (type, extra = {}) => { if (!closed) send({ type, id, ...extra }); };
  function pump() {
    if (closed || pending) return;
    const data = socket.read(Math.min(CHUNK, socket.readableLength));
    if (data?.length) {
      pending = true;
      emit("tcp-data", { data: data.toString("base64") });
    } else if (readEnd && !sentEnd) {
      sentEnd = true;
      emit("tcp-end");
    }
    if (socketClosed && !pending) close();
  }
  function close(error, notify = true) {
    if (closed) return;
    if (error) onError(error);
    if (notify) emit("tcp-close", error ? { error: error.message } : {});
    closed = true;
    socket.destroy();
    onClose();
  }
  socket.on("readable", pump);
  socket.on("end", () => { readEnd = true; pump(); });
  socket.on("error", (error) => close(error));
  socket.on("close", () => {
    socketClosed = true;
    if (!readEnd || !receivedEnd) close();
    else pump();
  });
  return {
    close,
    receive(message) {
      if (closed) return;
      switch (message.type) {
        case "tcp-data": {
          if (writing || receivedEnd || typeof message.data !== "string" ||
              message.data.length > Math.ceil(CHUNK / 3) * 4 ||
              !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(message.data)) {
            return close(new Error("invalid TCP data or flow control violation"));
          }
          const data = Buffer.from(message.data, "base64");
          if (!data.length || data.length > CHUNK) return close(new Error("invalid TCP block size"));
          writing = true;
          socket.write(data, (error) => {
            writing = false;
            if (error) close(error);
            else emit("tcp-ack");
          });
          break;
        }
        case "tcp-ack":
          if (!pending) return close(new Error("unexpected TCP ACK"));
          pending = false;
          pump();
          break;
        case "tcp-end":
          if (receivedEnd || writing) return close(new Error("unexpected TCP end"));
          receivedEnd = true;
          socket.end();
          break;
        case "tcp-close": close(message.error ? new Error(message.error) : null, false); break;
      }
    },
  };
}

function createTarget(send, { allowed = () => true, maxConnections = 128 } = {}) {
  const streams = new Map();
  return {
    streams,
    receive(msg) {
      if (msg.type !== "tcp-open") return streams.get(msg.id)?.receive(msg);
      if (!msg.id || streams.has(msg.id)) return;
      let address;
      try {
        if (!allowed()) throw new Error("peer_denied: target does not accept peer connections");
        if (streams.size >= maxConnections) throw new Error("too many TCP connections");
        address = targetAddress(msg.host, msg.port);
      } catch (error) {
        send({ type: "tcp-close", id: msg.id, error: error.message });
        return;
      }
      const socket = net.createConnection({ ...address, allowHalfOpen: true });
      const stream = bridge(socket, msg.id, send, () => streams.delete(msg.id));
      streams.set(msg.id, stream);
      const timer = setTimeout(() => stream.close(new Error("TCP connect timed out")), 10000);
      socket.once("close", () => clearTimeout(timer));
      socket.once("connect", () => {
        clearTimeout(timer);
        send({ type: "tcp-ready", id: msg.id });
      });
    },
    close(id) { streams.get(id)?.close(null, false); },
    closeAll() { for (const stream of streams.values()) stream.close(null, false); },
  };
}

module.exports = { bridge, createTarget, parseSpec, targetAddress, LOOPBACK, VERSION_ERROR };
