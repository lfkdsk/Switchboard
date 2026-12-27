'use strict';
// When should a stats frame actually go to the relay?
//
// Every relayed frame is a Durable Object request (billed 20:1 for incoming
// WebSocket messages), and a fleet of always-on daemons used to send one every
// 2s each, around the clock, mostly to nobody. The daemon keeps its 2s tick —
// the bare "ping" is answered at the relay edge by setWebSocketAutoResponse,
// which Cloudflare does not bill, so RTT and half-open detection stay sharp —
// but stats frames only ride every tick while someone is attached (a browser
// terminal, a peer exec/shell). Idle machines drop to the idle cadence, which
// the relay's online window (src/registry.js ONLINE_WINDOW_MS) is sized
// against: three missed idle beats mean offline.
//
// The daemon stays on the fast cadence for a grace period after the last
// watcher leaves, so closing and reopening a terminal doesn't bounce between
// cadences.
function createStatsCadence({ fastMs = 2000, idleMs = 20000, graceMs = 60000 } = {}) {
  let watching = false;
  let leftAt = 0; // when the last watcher detached; 0 = never had one
  let lastSentAt = 0; // last relay stats frame

  return {
    // Record whether anyone is attached. Returns true exactly when the
    // transition deserves an immediate fresh frame (idle → watched), so a
    // terminal that just opened isn't stuck with a stale idle-cadence reading.
    setWatching(isWatching, now = Date.now()) {
      if (isWatching === watching) return false;
      watching = isWatching;
      if (!isWatching) {
        leftAt = now;
        return false;
      }
      return true;
    },

    fast(now = Date.now()) {
      return watching || (leftAt !== 0 && now - leftAt < graceMs);
    },

    // One gate per tick: true = put the stats frame(s) on the wire now.
    // A forced send (watcher just attached, protocol renegotiated) counts as a
    // real send so the next tick measures from it.
    shouldSend(now = Date.now(), force = false) {
      const interval = this.fast(now) ? fastMs : idleMs;
      // 250ms tolerance: setInterval drift must not stretch a 10-tick cadence
      // into an 11-tick one.
      // A clock that was set back makes the last send look like the future;
      // waiting for it to come round again would report nothing for the whole
      // correction, and the relay marks a silent machine offline.
      const elapsed = now - lastSentAt;
      if (!force && elapsed >= 0 && elapsed < interval - 250) return false;
      lastSentAt = now;
      return true;
    },
  };
}

module.exports = { createStatsCadence };
