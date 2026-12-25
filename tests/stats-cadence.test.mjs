import test from "node:test";
import assert from "node:assert/strict";
import { createStatsCadence } from "../cli/lib/stats-cadence.js";

const OPTS = { fastMs: 2000, idleMs: 20000, graceMs: 60000 };
const T0 = 1_000_000_000; // any fixed epoch; only differences matter

test("first frame goes out immediately, then idle cadence with no watchers", () => {
  const c = createStatsCadence(OPTS);
  assert.equal(c.shouldSend(T0), true, "first tick after start sends");
  assert.equal(c.shouldSend(T0 + 2000), false, "fast tick withheld while idle");
  assert.equal(c.shouldSend(T0 + 18000), false, "still inside the idle interval");
  assert.equal(c.shouldSend(T0 + 20000), true, "idle interval elapsed");
});

test("interval tolerance absorbs setInterval drift", () => {
  const c = createStatsCadence(OPTS);
  c.shouldSend(T0);
  // 10 ticks of a 2s timer can land a hair early; that must still count.
  assert.equal(c.shouldSend(T0 + 20000 - 200), true);
});

test("watched = every fast tick", () => {
  const c = createStatsCadence(OPTS);
  c.shouldSend(T0);
  assert.equal(c.setWatching(true, T0 + 500), true, "idle → watched asks for a flush");
  assert.equal(c.shouldSend(T0 + 500, true), true, "the flush itself");
  assert.equal(c.shouldSend(T0 + 1500), false, "not a full fast interval yet");
  assert.equal(c.shouldSend(T0 + 2500), true, "next fast tick sends");
  assert.equal(c.shouldSend(T0 + 4500), true, "and the one after");
});

test("repeating the same watch state asks for no flush", () => {
  const c = createStatsCadence(OPTS);
  assert.equal(c.setWatching(true, T0), true);
  assert.equal(c.setWatching(true, T0 + 100), false, "already watched");
  assert.equal(c.setWatching(false, T0 + 200), false, "detach never flushes");
  assert.equal(c.setWatching(false, T0 + 300), false, "already idle");
});

test("grace keeps the fast cadence briefly after the last watcher leaves", () => {
  const c = createStatsCadence(OPTS);
  c.setWatching(true, T0);
  c.shouldSend(T0, true);
  c.setWatching(false, T0 + 1000);
  assert.equal(c.fast(T0 + 1000), true, "still fast inside the grace window");
  assert.equal(c.shouldSend(T0 + 3000), true, "fast tick during grace");
  assert.equal(c.fast(T0 + 61000), false, "grace over");
  // Last send was long enough ago that the first post-grace tick still sends…
  assert.equal(c.shouldSend(T0 + 61000), true);
  // …and from there the idle interval applies.
  assert.equal(c.shouldSend(T0 + 63000), false, "fast tick withheld once idle");
  assert.equal(c.shouldSend(T0 + 81000), true, "idle cadence resumes");
});

test("a client that turns out not to be watching leaves no grace period behind", () => {
  const c = createStatsCadence(OPTS);
  c.setWatching(true, T0);
  assert.equal(c.setWatching(false, T0 + 50, false), false, "still never flushes");
  assert.equal(c.fast(T0 + 50), false, "idle at once");
  // It must not cut short the grace period of a real watcher before it, either.
  c.setWatching(true, T0 + 1000);
  c.setWatching(false, T0 + 2000);
  c.setWatching(true, T0 + 3000);
  c.setWatching(false, T0 + 3050, false);
  assert.equal(c.fast(T0 + 61000), true);
  assert.equal(c.fast(T0 + 62000), false);
});

test("a forced send resets the clock for the next tick", () => {
  const c = createStatsCadence(OPTS);
  c.shouldSend(T0);
  assert.equal(c.shouldSend(T0 + 5000, true), true, "forced send mid-interval");
  assert.equal(c.shouldSend(T0 + 20000), false, "idle interval measured from the forced send");
  assert.equal(c.shouldSend(T0 + 5000 + 20000), true);
});
