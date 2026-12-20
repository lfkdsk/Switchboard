import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

// Legacy (pre-account-sessions) circuits — every token circuit — get the
// aggregated {type:"peer-status", online} bool. The scoped rewrite briefly made
// the connect notification exclude the very browser that had just arrived, so
// the first viewer on a token circuit never flipped the daemon to online: the
// menu-bar viewer indicator stayed dark, session cleanup never got cancelled,
// and the daemon kept its idle heartbeat cadence. This pins the fixed sequence.
test('token circuit: daemon learns when the first browser arrives and leaves', { timeout: 30000 }, async (t) => {
  const bundle = await build({
    entryPoints: ['src/index.js'], bundle: true, write: false,
    format: 'esm', platform: 'browser', external: ['cloudflare:workers'],
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2025-01-01',
    durableObjects: { CIRCUIT: { className: 'Circuit', useSQLite: true } },
    d1Databases: ['DB'], bindings: { SESSION_SECRET: 'test' },
  }));
  t.after(() => mf.dispose());

  const token = 't'.repeat(32);
  const dial = (role) => mf.dispatchFetch(`https://sb.test/ws?role=${role}&token=${token}`, {
    headers: { Upgrade: 'websocket' },
  });

  const daemonResp = await dial('daemon');
  assert.equal(daemonResp.status, 101);
  const daemon = daemonResp.webSocket;
  daemon.accept();
  t.after(() => { try { daemon.close(); } catch {} });

  const peerEvents = [];
  daemon.addEventListener('message', (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'peer-status') peerEvents.push(!!msg.online);
    } catch {}
  });

  const waitFor = async (cond, what) => {
    for (let i = 0; i < 100; i++) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`timed out waiting for ${what}; saw peer-status ${JSON.stringify(peerEvents)}`);
  };

  const browserResp = await dial('browser');
  assert.equal(browserResp.status, 101);
  const browser = browserResp.webSocket;
  browser.accept();

  // The arriving browser must count itself: the daemon hears online:true.
  await waitFor(() => peerEvents.includes(true), 'peer-status online:true after browser connect');

  const seen = peerEvents.length;
  browser.close();
  // …and the departure flips it back off (the closing socket is excluded).
  await waitFor(
    () => peerEvents.length > seen && peerEvents[peerEvents.length - 1] === false,
    'peer-status online:false after browser close',
  );
});
