import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { alive, daemonRelay, until } from './fixtures/daemon-relay.mjs';

const options = { timeout: 40000, skip: process.platform === 'win32' ? 'POSIX process fixtures' : false };
// A command that finishes when the test says so, not after some guessed sleep.
const waitFor = (file) => `while [ ! -e '${file}' ]; do sleep 0.02; done`;
const touch = (file) => fs.writeFileSync(file, '');
const parts = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.part'));

test('revoking a guest ends their shell and command on the host, and nobody else\'s', options, async (t) => {
  const relay = await daemonRelay(t);
  relay.activeGrants = [{ accountId: 'guest', expiresAt: null }];
  await relay.up();
  const owner = relay.browser(), guest = relay.browser('guest');
  const mine = [await owner.shell('own-shell'), await owner.exec('own-exec', 'exec sleep 60')];
  const theirs = [await guest.shell('guest-shell'), await guest.exec('guest-exec', 'exec sleep 60')];
  assert.deepEqual([...mine, ...theirs].map(alive), [true, true, true, true]);

  relay.revoke('guest');
  await until(() => !theirs.some(alive), 'the guest processes to end');
  assert.deepEqual(mine.map(alive), [true, true]);
});

test('a guest revoked while the link was down loses their shell when it returns', options, async (t) => {
  const relay = await daemonRelay(t);
  relay.activeGrants = [{ accountId: 'gone', expiresAt: null }, { accountId: 'kept', expiresAt: null }];
  await relay.up([], { fast: true });
  const gone = relay.browser('gone'), kept = relay.browser('kept');
  const [goneShell, keptShell] = [await gone.shell('gone-shell'), await kept.shell('kept-shell')];
  gone.leave();
  relay.activeGrants = [{ accountId: 'kept', expiresAt: null }];
  relay.drop();
  await until(() => relay.links === 2, 'the daemon to come back');
  await until(() => !alive(goneShell), 'the revoked shell to end');
  assert.equal(alive(keptShell), true);
});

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

test('a lost link kills attached commands but keeps shells, their output, and detached jobs', options, async (t) => {
  const relay = await daemonRelay(t);
  await relay.up([], { fast: true });
  const go = path.join(relay.base, 'go');
  const tab = relay.browser();
  const shell = await tab.shell('long-lived');
  const attached = await tab.exec('attached-1', 'exec sleep 60');
  await tab.exec('detached-1', `echo early; ${waitFor(go)}; echo late; exit 7`, { detach: true });
  tab.type('long-lived', `${waitFor(go)}; echo MISSED-$((40+2)); touch '${go}.done'\n`);
  await until(() => tab.screen('long-lived').includes('touch'), 'the shell to echo its command');
  const offset = Math.max(...tab.messages.filter((m) => m.type === 'session-replay').map((m) => m.to));
  const seen = tab.screen('long-lived').length;

  relay.refuse = () => 503; // stay down until the shell has written into the void
  relay.drop();
  await until(() => !alive(attached), 'the attached command to be hung up');
  touch(go);
  await until(() => fs.existsSync(go + '.done'), 'the shell to carry on alone');
  relay.refuse = () => 0;
  await until(() => relay.links === 2, 'the daemon to come back');

  assert.equal(alive(shell), true);
  tab.send({ type: 'open', sid: 'long-lived', since: offset });
  await until(() => tab.screen('long-lived').slice(seen).includes('MISSED-42'), 'the missed output to be replayed');
  const { code, output } = await relay.cli(['wait', 'test', 'detached-1', '--server', relay.url]).done;
  assert.equal(code, 7, output);
  assert.equal((await relay.cli(['logs', 'test', 'detached-1', '--server', relay.url]).done).output, 'early\nlate\n');
});

test('after a crash, shells come back, finished jobs keep their result, and a cut-off job says so', options, async (t) => {
  const relay = await daemonRelay(t);
  const crashed = await relay.up();
  const tab = relay.browser();
  const shell = await tab.shell('survivor');
  await tab.exec('finished-1', 'echo done; exit 3', { detach: true });
  await until(() => {
    tab.send({ type: 'job-get', id: crypto.randomUUID(), job: 'finished-1' });
    return tab.messages.some((m) => m.type === 'job-status' && m.record.status === 'exited');
  }, 'the first job to finish');
  await tab.exec('cut-off-1', 'echo partial; exec sleep 60', { detach: true });
  const log = path.join(relay.home, '.switchboard/jobs/test-node/cut-off-1.log');
  await until(() => fs.readFileSync(log, 'utf8') === 'partial\n', 'the running job to write');

  crashed.kill('SIGKILL');
  await crashed.done;
  await relay.up(); // no --force: a dead daemon's record must not block the next one
  assert.equal(alive(shell), true);
  tab.type('survivor', 'echo STILL-$((40+2))\n');
  await until(() => tab.screen('survivor').includes('STILL-42'), 'the recovered shell to answer');

  const run = (...args) => relay.cli([...args, '--server', relay.url]).done;
  const [finished, cutOff, output] = await Promise.all([
    run('wait', 'test', 'finished-1'), run('wait', 'test', 'cut-off-1'), run('logs', 'test', 'cut-off-1'),
  ]);
  assert.equal(finished.code, 3, finished.output);
  assert.equal(cutOff.code, 255, 'never reported as a success');
  assert.match(cutOff.output, /daemon restarted while this job was running/);
  assert.equal(output.output, 'partial\n');
});

test('up --force hands the circuit and its shells to the new daemon', options, async (t) => {
  const relay = await daemonRelay(t);
  const old = await relay.up();
  const tab = relay.browser();
  const shell = await tab.shell('handed-over');
  const next = await relay.up(['--force']);
  assert.equal((await old.done).code, 0);
  tab.type('handed-over', 'echo STILL-$((40+2))\n');
  await until(() => tab.screen('handed-over').includes('STILL-42'), 'the new daemon to drive the old shell');
  assert.equal(alive(shell), true);
  const records = JSON.parse(fs.readFileSync(path.join(relay.home, '.switchboard/daemons.json'), 'utf8')).daemons;
  assert.deepEqual(records.map((r) => r.pid), [next.pid], 'the next `up` must be able to see the daemon that is running');
});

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
