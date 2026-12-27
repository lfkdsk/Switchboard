// Preloaded into a CLI under test: its timers and its clock both run 20x fast,
// so backoff, heartbeat and polling deadlines keep their real proportions.
const RATE = 20;
const { setTimeout: realTimeout, setInterval: realInterval } = globalThis;
const realNow = Date.now;
const start = realNow();
Date.now = () => start + (realNow() - start) * RATE;
globalThis.setTimeout = (fn, ms, ...args) => realTimeout(fn, (ms || 0) / RATE, ...args);
globalThis.setInterval = (fn, ms, ...args) => realInterval(fn, (ms || 0) / RATE, ...args);
