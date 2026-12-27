import test from 'node:test';
import assert from 'node:assert/strict';
import { daemonRelay, until } from './fixtures/daemon-relay.mjs';

const options = { timeout: 40000, skip: process.platform === 'win32' ? 'POSIX process fixtures' : false };

for (const how of ['reconnects', 'restarts']) {
  test(`a daemon that ${how} with a shell open stays up and lists it`, options, async (t) => {
    const relay = await daemonRelay(t);
    let daemon = await relay.up([], { fast: true });
    await relay.browser().shell('open-shell');
    if (how === 'reconnects') relay.drop();
    else daemon = await relay.up(['--force'], { fast: true });
    await until(() => relay.links === 2, 'the second connection');
    const tab = relay.browser();
    await until(() => daemon.exitCode !== null || tab.find('sessions'), 'a session list');
    assert.equal(daemon.exitCode, null, relay.log);
    assert.deepEqual(tab.messages.filter((m) => m.type === 'sessions').map((m) => m.list.map((s) => s.sid)).at(-1), ['open-shell']);
  });
}
