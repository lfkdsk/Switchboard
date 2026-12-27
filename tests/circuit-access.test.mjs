import test from 'node:test';
import assert from 'node:assert/strict';
import { startRelay, until, delay, fromBrowser, relayEvents } from './fixtures/relay.mjs';
import { deleteMachine, redeemShareCode } from '../src/registry.js';

// An exec that reaches the daemon runs, so delivery is what these tests check.
async function tryExec(socket) {
  try { socket.send({ type: 'exec', id: 'x', cmd: 'id' }); } catch {}
  await delay(250);
}

for (const legacy of [false, true]) {
  test(`a previous owner's open tab cannot reach the next owner's ${legacy ? 'legacy' : 'scoped'} daemon`, { timeout: 30000 }, async (t) => {
    const relay = await startRelay(t);
    const first = await relay.daemon('alice', { legacy }), tab = await relay.browser('alice');
    first.ws.close();
    await until(() => relayEvents(tab, 'daemon-offline').length, 'daemon-offline');
    await until(async () => (await relay.db.prepare('SELECT online FROM machines').first()).online === 0, 'offline');
    assert.equal((await relay.post('/api/machines/delete', { machine_id: 'node' }, 'alice')).status, 200);
    // The CLI keeps its machine id across logout, so the id comes back under a new account.
    const second = await relay.daemon('bob', { legacy });
    await tryExec(tab);
    assert.equal(second.messages.filter((m) => m.type === 'exec' || m.message?.type === 'exec').length, 0);
  });
}

test('deleting a machine cuts off grantees whose sockets are still open', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const daemon = await relay.daemon('owner');
  await relay.grant('node', 'guest');
  const guest = await relay.browser('guest');
  // A sleeping laptop: the row looks offline while both sockets survive.
  await relay.run('UPDATE machines SET last_seen=0');
  assert.equal((await relay.post('/api/machines/delete', { machine_id: 'node' }, 'owner')).status, 200);
  await tryExec(guest);
  assert.equal(fromBrowser(daemon, 'exec').length, 0);
});

test('a revoke that lands while an upgrade is in flight still wins', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t, { circuitDelayMs: 500 });
  const daemon = await relay.daemon('owner');
  await relay.grant('node', 'guest');
  const dialing = relay.browser('guest');
  await delay(200);
  assert.equal((await relay.post('/api/machines/revoke', { machine_id: 'node', grantee_id: 'guest' }, 'owner')).status, 200);
  const guest = await dialing;
  if (guest.ws) await tryExec(guest);
  assert.equal(fromBrowser(daemon, 'exec').length, 0);
  assert.equal(guest.status, 403);
});

test('a daemon that comes back with peer access off drops the peers already connected', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  await relay.daemon('owner');
  const peer = await relay.peer('owner'), browser = await relay.browser('owner');
  const daemon = await relay.daemon('owner', { peer: false });
  assert.equal((await relay.peer('owner')).status, 403);
  await tryExec(peer);
  assert.equal(fromBrowser(daemon, 'exec').length, 0);
  await tryExec(browser);
  assert.equal(fromBrowser(daemon, 'exec').length, 1, 'the browser terminal is unaffected');
});

test('redeeming a new share code moves the deadline of sockets already open', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const daemon = await relay.daemon('owner');
  const share = async (expires_at) => {
    const { share: { code } } = await (await relay.post('/api/share-codes', { machine_id: 'node', expires_at }, 'owner')).json();
    assert.equal((await relay.post('/api/share-codes/redeem', { code }, 'guest')).status, 200);
  };
  await share(Date.now() + 1200);
  const guest = await relay.browser('guest');
  await share(null);
  await delay(1300);
  await tryExec(guest);
  assert.equal(fromBrowser(daemon, 'exec').length, 1, 'renewed access keeps working');
  assert.equal(relayEvents(daemon, 'access-expired').length, 0);
  assert.equal(relayEvents(daemon, 'browser-status').at(-1).expiresAt, null);

  await share(Date.now() + 400);
  await delay(500);
  await tryExec(guest);
  assert.equal(fromBrowser(daemon, 'exec').length, 1, 'shortened access ends on time');
});

test('a share code redeemed while its machine is being deleted leaves no grant behind', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  (await relay.daemon('owner')).ws.close();
  await until(async () => (await relay.db.prepare('SELECT online FROM machines').first()).online === 0, 'offline');
  const { share: { code } } = await (await relay.post('/api/share-codes', { machine_id: 'node' }, 'owner')).json();
  // The owner's delete lands at the first moment after the code is claimed.
  let deleted = null;
  const afterClaim = async (result) => {
    deleted ??= await deleteMachine({ DB: relay.db }, 'node', 'owner');
    return result;
  };
  const DB = {
    prepare: (sql) => {
      const statement = relay.db.prepare(sql);
      if (!sql.includes('UPDATE machine_share_codes')) return statement;
      return { bind: (...args) => {
        const claim = statement.bind(...args);
        return { claim, run: async () => afterClaim(await claim.run()) };
      } };
    },
    batch: async (statements) => {
      const results = await relay.db.batch(statements.map((s) => s.claim || s));
      return statements.some((s) => s.claim) ? afterClaim(results) : results;
    },
  };
  await redeemShareCode({ DB }, code, { id: 'guest', login: 'guest' });
  assert.deepEqual(deleted, { ok: true });
  assert.equal((await relay.db.prepare('SELECT count(*) AS n FROM machine_grants').first()).n, 0);
  // The host keeps its machine id, so the id comes back, possibly under another account.
  const next = await relay.daemon('bob');
  const guest = await relay.browser('guest');
  if (guest.ws) await tryExec(guest);
  assert.equal(fromBrowser(next, 'exec').length, 0);
  assert.equal(guest.status, 403);
});

test("a previous owner's upgrade still in flight cannot land on the next owner's daemon", { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t, { circuitDelayMs: 800 });
  (await relay.daemon('alice')).ws.close();
  await until(async () => (await relay.db.prepare('SELECT online FROM machines').first()).online === 0, 'offline');
  const dialing = relay.browser('alice'); // passes the Worker's check as the owner
  await delay(150);
  assert.equal((await relay.post('/api/machines/delete', { machine_id: 'node' }, 'alice')).status, 200);
  const second = await relay.daemon('bob');
  const tab = await dialing;
  if (tab.ws) await tryExec(tab);
  assert.equal(fromBrowser(second, 'exec').length, 0);
  assert.equal(tab.status, 403);
});

test('an upgrade in flight is admitted on the deadline and peer answer current when it lands', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t, { circuitDelayMs: 800 });
  const first = await relay.daemon('owner');
  const share = async (expires_at) => {
    const { share: { code } } = await (await relay.post('/api/share-codes', { machine_id: 'node', expires_at }, 'owner')).json();
    assert.equal((await relay.post('/api/share-codes/redeem', { code }, 'guest')).status, 200);
  };
  await share(null);
  const guestDialing = relay.browser('guest'); // checked by the Worker with no deadline
  await delay(150);
  const deadline = Date.now() + 60000;
  await share(deadline);
  await guestDialing;
  const announced = await until(() => relayEvents(first, 'browser-status').find((e) => e.accountId === 'guest'), 'guest online');
  assert.equal(announced.expiresAt, deadline);

  const peerDialing = relay.peer('owner'); // checked by the Worker while peer access was on
  await delay(150);
  const second = await relay.daemon('owner', { peer: false });
  const peer = await peerDialing;
  if (peer.ws) await tryExec(peer);
  assert.equal(fromBrowser(second, 'exec').length, 0);
  assert.equal(peer.status, 403);
});
