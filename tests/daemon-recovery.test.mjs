import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { daemonRelay, until } from './fixtures/daemon-relay.mjs';

const options = { timeout: 40000, skip: process.platform === 'win32' ? 'POSIX process fixtures' : false };
const parts = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.part'));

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

for (const direction of ['upload', 'download']) {
  test(`a cp ${direction} cut off by the target going offline fails, keeps the old file, and can be retried`, options, async (t) => {
    const relay = await daemonRelay(t);
    await relay.up();
    const remote = path.join(relay.home, 'remote'), local = path.join(relay.base, 'local');
    for (const dir of [remote, local]) fs.mkdirSync(dir);
    const [from, to] = direction === 'upload' ? [local, remote] : [remote, local];
    const data = crypto.randomBytes(1024 * 1024);
    fs.writeFileSync(path.join(from, 'file.bin'), data);
    fs.writeFileSync(path.join(to, 'file.bin'), 'old');
    const copy = () => {
      const ends = [`test:${remote}/file.bin`, `${local}/file.bin`];
      return relay.cli(['cp', ...(direction === 'upload' ? ends.reverse() : ends), '--server', relay.url]);
    };

    let frames = 0;
    relay.onFrame = (message) => {
      if (!['exec-stdin', 'dl-chunk'].includes(message.type) || ++frames !== 4) return true;
      relay.drop();
      return false;
    };
    const child = copy();
    let result = null;
    void child.done.then((r) => { result = r; });
    await until(() => result, `cp to give up; it printed: ${child.text()}`);
    assert.equal(result.code, 1);
    assert.match(result.output, /offline/);
    assert.equal(fs.readFileSync(path.join(to, 'file.bin'), 'utf8'), 'old');
    await until(() => !parts(to).length, 'the partial file to be removed');

    await until(() => relay.links === 2, 'the daemon to come back');
    const retry = await copy().done;
    assert.equal(retry.code, 0, retry.output);
    assert.ok(fs.readFileSync(path.join(to, 'file.bin')).equals(data));
  });
}
