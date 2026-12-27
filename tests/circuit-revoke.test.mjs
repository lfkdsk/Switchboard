import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { NONCE, startRelay, until, delay, scoped, fromBrowser, relayEvents } from './fixtures/relay.mjs';

const { WebSocket } = createRequire(new URL('../cli/index.js', import.meta.url))('ws');
const revoke = (relay, grantee, caller) => relay.post('/api/machines/revoke', { machine_id: 'node', grantee_id: grantee }, caller);

// Two kinds of client. relay.browser() / relay.daemon() are Miniflare's
// in-process sockets, which never notice a close the Circuit starts: a client
// that ignores being hung up on. dial() is a real connection that honours it.
async function dial(relay, t, query, headers) {
  const { host } = await relay.mf.ready;
  const ws = new WebSocket(`ws://${host}/ws?machine=node&${query}`, { headers });
  const messages = [];
  ws.on('message', (data) => messages.push(JSON.parse(data)));
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
  return {
    messages,
    async closeCode(who) {
      const code = new Promise((resolve) => ws.once('close', resolve));
      await until(() => ws.readyState !== WebSocket.OPEN, `${who} to be hung up on`);
      ws.terminate(); // workerd leaves the TCP connection for us to end
      return code;
    },
  };
}
const dialBrowser = async (relay, t, account) => dial(relay, t, 'role=browser', {
  cookie: await relay.cookie(account), origin: `http://${(await relay.mf.ready).host}`,
});

test('revoking a share cuts its open sockets off at once and leaves everyone else connected', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const daemon = await relay.daemon('owner');
  await relay.grant('node', 'guest');
  await relay.grant('node', 'friend');
  const tab = await dialBrowser(relay, t, 'guest'), stubborn = await relay.peer('guest');
  const friend = await relay.browser('friend'), owner = await relay.browser('owner');

  assert.equal((await revoke(relay, 'guest', 'friend')).status, 404, 'only the owner or the guest may revoke');
  stubborn.send({ type: 'before-revoke' });
  await until(() => fromBrowser(daemon, 'before-revoke').length, 'the guest to be connected');

  const response = await revoke(relay, 'guest', 'owner');
  assert.deepEqual(await response.json(), { ok: true, disconnected: 2 });
  assert.equal(await tab.closeCode('the guest'), 4003);
  assert.equal(relayEvents(tab, 'access-revoked').length, 1);
  await until(() => relayEvents(daemon, 'access-revoked').length, 'the daemon to be told');
  assert.equal(relayEvents(daemon, 'access-revoked')[0].accountId, 'guest', 'so it can end the guest shells');
  assert.equal((await relay.browser('guest')).status, 403);
  assert.equal((await relay.peer('guest')).status, 403);

  stubborn.send({ type: 'after-revoke' });
  daemon.send(scoped({ kind: 'account', accountId: 'guest' }, { type: 'guest-output' }));
  daemon.send(scoped({ kind: 'account', accountId: 'friend' }, { type: 'friend-output' }));
  await until(() => friend.messages.some((m) => m.type === 'friend-output'), 'the friend to keep receiving output');
  assert.equal(stubborn.messages.some((m) => m.type === 'guest-output'), false);
  for (const [name, socket] of Object.entries({ friend, owner })) {
    socket.send({ type: `from-${name}` });
    await until(() => fromBrowser(daemon, `from-${name}`).length, `${name} to still reach the daemon`);
  }
  assert.equal(fromBrowser(daemon, 'after-revoke').length, 0);
});

test('a guest can leave on their own', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  await relay.daemon('owner');
  await relay.grant('node', 'guest');
  const tab = await dialBrowser(relay, t, 'guest');
  assert.equal((await revoke(relay, 'guest', 'guest')).status, 200);
  assert.equal(await tab.closeCode('the guest'), 4003);
});

test('access that runs out on an open socket stops input and output both ways', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const daemon = await relay.daemon('owner');
  const deadline = Date.now() + 1500;
  await relay.grant('node', 'typist', deadline);
  await relay.grant('node', 'reader', deadline);
  const typist = await relay.browser('typist'), reader = await dialBrowser(relay, t, 'reader');
  typist.send({ type: 'in-time' });
  await until(() => fromBrowser(daemon, 'in-time').length, 'input before the deadline');

  await delay(deadline - Date.now() + 20);
  typist.send({ type: 'too-late' });
  daemon.send(scoped({ kind: 'account', accountId: 'reader' }, { type: 'secret' }));
  assert.equal(await reader.closeCode('the reader'), 4003);
  for (const accountId of ['typist', 'reader']) {
    await until(() => relayEvents(daemon, 'access-expired').some((e) => e.accountId === accountId), `the daemon to hear about ${accountId}`);
  }
  assert.equal(fromBrowser(daemon, 'too-late').length, 0);
  assert.equal(reader.messages.some((m) => m.type === 'secret'), false);
});

test('a share revoked while the daemon was away is enforced when it comes back', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const first = await relay.daemon('owner');
  await relay.grant('node', 'gone');
  await relay.grant('node', 'kept');
  const gone = await dialBrowser(relay, t, 'gone'), kept = await relay.browser('kept');
  first.ws.close();
  await until(() => relayEvents(gone, 'daemon-offline').length, 'daemon-offline');
  await relay.run("UPDATE machine_grants SET revoked_at=1 WHERE grantee_id='gone'");

  const second = await relay.daemon('owner');
  assert.equal(await gone.closeCode('the revoked guest'), 4003);
  await until(() => relayEvents(second, 'account-sessions').length, 'the grant snapshot');
  assert.deepEqual(relayEvents(second, 'account-sessions')[0].activeGrants, [{ accountId: 'kept', expiresAt: null }]);
  kept.send({ type: 'still-in' });
  await until(() => fromBrowser(second, 'still-in').length, 'the live share to keep working');
});

test('a restarted daemon takes the circuit over without the machine ever looking offline', { timeout: 30000 }, async (t) => {
  const relay = await startRelay(t);
  const online = async () => (await relay.db.prepare('SELECT online FROM machines').first()).online;
  const first = await dial(relay, t, `role=daemon&peer=1&protocol=account-sessions-v1&protocol-nonce=${NONCE}`,
    { 'x-switchboard-agent': await relay.agentToken('owner') });
  const browser = await relay.browser('owner');
  const second = await relay.daemon('owner');
  assert.equal(await first.closeCode('the first daemon'), 4001, 'the code that tells it to exit rather than fight back');
  browser.send({ type: 'hello' });
  await until(() => fromBrowser(second, 'hello').length, 'the new daemon to receive input');
  assert.equal(fromBrowser(first, 'hello').length, 0);
  assert.equal(relayEvents(browser, 'daemon-offline').length, 0);
  assert.equal(await online(), 1);

  second.ws.close();
  await until(() => relayEvents(browser, 'daemon-offline').length, 'the real disconnect to be reported');
  await until(async () => (await online()) === 0, 'the machine to go offline');
});
