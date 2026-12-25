/**
 * The relay link behind `switchboard forward`: one WebSocket at a time, kept
 * alive across laptop sleep, relay restarts and target daemon restarts.
 *
 * Liveness uses the same bare "ping" as the daemon (index.js sendStats): the
 * relay edge answers "pong" without waking the Durable Object, so it is free.
 * It is still sent only after silence — rarely when nothing is being forwarded.
 */

const DEFAULT_TIMINGS = {
  tick: 2000, // local bookkeeping only; sends nothing by itself
  jump: 3000, // a tick this late means the machine slept
  stale: 5000, // silence after which the link is no longer trusted blindly
  idle: 20000, // silence before a ping while no connection is open
  probe: 5000, // how long a routine ping may go unanswered
  fastProbe: 2000, // same, after a wake-up or when a new connection is waiting
  attempt: 15000, // one whole reconnect attempt, dial through capability check
  minDelay: 1000,
  maxDelay: 30000,
  demandDelay: 5000, // backoff cap while a local connection is waiting
  stable: 30000, // a link that lasted this long starts the backoff afresh
  wait: 10000, // how long a new local connection waits for the link
};

// Retrying these handshake refusals cannot succeed: bad login, no access (or
// peer connections disabled), a grant to a daemon too old to serve it.
const FATAL_STATUS = new Set([401, 403, 426]);
const FATAL_EVENTS = {
  "access-revoked": "Machine access was revoked.",
  "access-expired": "Machine access expired.",
  "daemon-upgrade-required": "The target's owner must upgrade its Switchboard daemon before this grant can be used.",
};

// A monotonic clock stands still during sleep on Linux; the wall clock can be
// set back. Taking the larger elapsed time notices sleep everywhere, and a
// false alarm costs one ping.
const stamp = () => ({ mono: performance.now(), wall: Date.now() });
const since = (t) => Math.max(performance.now() - t.mono, Date.now() - t.wall);

/**
 * dial(onFailure, first) opens a socket; check(ws) resolves once the target is
 * usable, or rejects (error.retryable when asking again may help).
 * onUp(reconnected) means new connections may be opened; onDown(error) that
 * everything opened so far is gone; onFatal(error) that there is no way back.
 */
function createForwardLink({ dial, check, onUp, onDown, onFatal, onMessage, isBusy, hasWaiting, timings }) {
  const T = { ...DEFAULT_TIMINGS, ...timings };
  let ws = null, ready = false, stopped = false, started = false;
  let attempts = 0, attemptTimer = null, retryTimer = null, retryAt = 0, failedAt = 0;
  let heard = stamp(), readyAt = stamp(), ticked = stamp(), probe = null, ticker = null;

  function dropSocket() {
    clearTimeout(attemptTimer);
    clearTimeout(retryTimer);
    clearTimeout(probe?.timer);
    retryTimer = probe = null;
    ready = false;
    const old = ws;
    ws = null;
    return old;
  }

  function connect() {
    dropSocket()?.terminate();
    let current = null;
    const failed = (error) => { if (current && ws === current) lost(error); };
    current = ws = dial(failed, !started);
    if (started) attemptTimer = setTimeout(() => failed(new Error("connection attempt timed out")), T.attempt);
    current.on("open", () => {
      check(current).then(() => {
        if (ws !== current) return;
        clearTimeout(attemptTimer);
        const reconnected = started;
        started = ready = true;
        heard = stamp();
        readyAt = stamp();
        onUp(reconnected);
      }, (error) => {
        error.fatal = !error.retryable;
        failed(error);
      });
    });
    current.on("close", (code) => {
      // 4003/4004 are the relay's "blocked" closes (src/circuit.js). The event
      // frame normally precedes them, but does not have to.
      if (code === 4003) return failed(fatal("Machine access was revoked or expired."));
      if (code === 4004) return failed(fatal(FATAL_EVENTS["daemon-upgrade-required"]));
      failed(new Error("relay connection closed"));
    });
    current.on("message", (data, binary) => {
      if (ws !== current) return;
      heard = stamp();
      const text = binary ? "" : data.toString("utf8");
      // After a wake-up the kernel can still hand us frames from before the
      // sleep, so a fast probe accepts nothing but the answer to its ping.
      if (probe && (text === "pong" || !probe.fast)) {
        clearTimeout(probe.timer);
        probe = null;
        onUp(false);
      }
      if (binary || text === "pong") return;
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (msg.type !== "_relay") return onMessage(msg);
      if (Object.hasOwn(FATAL_EVENTS, msg.event)) return failed(fatal(FATAL_EVENTS[msg.event]));
      if (msg.event === "daemon-offline") return failed(new Error("target went offline"));
      // Sent once on connect; later on it means a new daemon took over, which
      // knows none of the TCP connections opened through the previous one.
      if (msg.event === "daemon-online" && ready) failed(new Error("target daemon restarted"));
    });
  }

  function lost(error, retryNow = false) {
    const wasReady = ready;
    dropSocket()?.terminate();
    if (error.fatal || FATAL_STATUS.has(error.statusCode) || !started) {
      stop();
      return onFatal(error);
    }
    if (wasReady && since(readyAt) >= T.stable) attempts = 0;
    if (wasReady) onDown(error);
    if (stopped) return;
    failedAt = performance.now();
    // Jittered, so that a relay restart doesn't bring everyone back in step.
    const backoff = Math.min(T.maxDelay, T.minDelay * 2 ** attempts) * (0.5 + Math.random() / 2);
    schedule(retryNow && attempts === 0 ? 0 : backoff);
    attempts++;
  }

  function schedule(delay) {
    if (hasWaiting()) delay = Math.min(delay, Math.max(0, failedAt + T.demandDelay - performance.now()));
    clearTimeout(retryTimer);
    retryAt = performance.now() + delay;
    retryTimer = setTimeout(connect, delay);
  }

  function ping(fast) {
    if (probe && (probe.fast || !fast)) return;
    clearTimeout(probe?.timer);
    probe = {
      fast,
      timer: setTimeout(() => lost(new Error("relay stopped responding"), true), fast ? T.fastProbe : T.probe),
    };
    try { ws.send("ping"); } catch {}
  }

  function tick() {
    const slept = since(ticked) > T.tick + T.jump;
    ticked = stamp();
    if (!started) return;
    if (!ready) { if (slept) connect(); } // timers and half-made sockets are stale too
    else if (slept) ping(true);
    else if (since(heard) >= (isBusy() ? T.stale : T.idle)) ping(false);
  }

  function stop() {
    if (stopped) return null;
    stopped = true;
    clearInterval(ticker);
    return dropSocket();
  }

  connect();
  ticker = setInterval(tick, T.tick);
  return {
    timings: T,
    send(message) { if (ready && ws.readyState === 1) ws.send(JSON.stringify(message)); },
    // May a new connection be opened right now? If not, get there faster: the
    // caller waits for onUp.
    usable() {
      if (ready && !probe?.fast && since(heard) < T.stale) return true;
      if (ready) ping(true);
      else if (retryTimer) schedule(Math.max(0, retryAt - performance.now()));
      return false;
    },
    // Returns the socket, if any, for the caller to hang up on.
    stop,
  };
}

function fatal(message) { return Object.assign(new Error(message), { fatal: true }); }

module.exports = { createForwardLink };
