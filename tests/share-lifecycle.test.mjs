// grants.test.mjs covers these rules against a hand-written fake; here the
// statements themselves run, so a wrong WHERE clause has nowhere to hide.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeGrantSnapshot, createShareCode, listGrants, listSharedWithMe, machineAccess,
  redeemShareCode, registerMachine, revokeGrant,
} from '../src/registry.js';
import { SqliteD1 } from './fixtures/sqlite-d1.mjs';

const owner = { id: 'owner', login: 'alice' }, guest = { id: 'guest', login: 'bob' }, other = { id: 'other', login: 'eve' };
async function setup() {
  const env = { DB: new SqliteD1() };
  for (const machine of ['node-1', 'node-2']) await registerMachine(env, machine, owner, machine, true);
  const share = async (who, expiresAt = null, machine = 'node-1') => {
    const { share: { code } } = await createShareCode(env, machine, owner.id, expiresAt);
    return { code, ...await redeemShareCode(env, code, who) };
  };
  const via = async (who, machine = 'node-1') => (await machineAccess(env, machine, who.id))?.via ?? null;
  return { env, share, via };
}

test('one share code admits exactly one account even when two redeem it at once', async () => {
  const { env, via } = await setup();
  const { share: { code } } = await createShareCode(env, 'node-1', owner.id);
  env.DB.race(/FROM machine_share_codes/);
  const results = await Promise.all([redeemShareCode(env, code, guest), redeemShareCode(env, code, other)]);
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
  assert.equal([await via(guest), await via(other)].filter(Boolean).length, 1);
  assert.equal((await listGrants(env, 'node-1', owner.id)).length, 1);
});

test('a share code dies with its own deadline and with the access it carries', async () => {
  const { env, via } = await setup();
  for (const column of ['expires_at', 'access_expires_at']) {
    const { share: { code } } = await createShareCode(env, 'node-1', owner.id, Date.now() + 60_000);
    env.DB.exec(`UPDATE machine_share_codes SET ${column}=? WHERE redeemed_at IS NULL`, Date.now() - 1);
    assert.deepEqual(await redeemShareCode(env, code, guest), { ok: false, reason: 'invalid' }, column);
    env.DB.exec('DELETE FROM machine_share_codes');
  }
  assert.equal(await via(guest), null);
});

test('revoking ends one account on one machine and nothing else', async () => {
  const { env, share, via } = await setup();
  const first = await share(guest);
  await share(guest, null, 'node-2');
  await share(other);
  assert.equal((await revokeGrant(env, 'node-1', guest.id, other.id)).ok, false, 'a fellow guest may not revoke');
  assert.equal((await revokeGrant(env, 'node-1', guest.id, owner.id)).ok, true);

  assert.equal(await via(guest), null);
  assert.equal(await via(guest, 'node-2'), 'grant');
  assert.equal(await via(other), 'grant');
  assert.deepEqual((await listSharedWithMe(env, guest.id)).map((m) => m.machine_id), ['node-2']);
  assert.deepEqual((await activeGrantSnapshot(env, 'node-1', owner.id)).map((g) => g.accountId), [other.id]);
  assert.deepEqual((await listGrants(env, 'node-1', owner.id)).map((g) => g.grantee_id), [other.id]);

  // The spent code cannot undo the revocation; a new one can, on its own terms.
  assert.equal((await redeemShareCode(env, first.code, guest)).ok, false);
  assert.equal(await via(guest), null);
  const until = Date.now() + 60_000;
  assert.equal((await share(guest, until)).ok, true);
  assert.deepEqual(await machineAccess(env, 'node-1', guest.id), { accountId: owner.id, peer: true, via: 'grant', expiresAt: until });
});

test('expired access disappears everywhere without anyone revoking it', async () => {
  const { env, share, via } = await setup();
  await share(guest, Date.now() + 60_000);
  assert.equal(await via(guest), 'grant');
  env.DB.exec('UPDATE machine_grants SET expires_at=?', Date.now() - 1);
  assert.equal(await via(guest), null);
  assert.deepEqual(await listSharedWithMe(env, guest.id), []);
  assert.deepEqual(await activeGrantSnapshot(env, 'node-1', owner.id), []);
});

test('a machine id already claimed cannot be registered by another account', async () => {
  const { env, via } = await setup();
  assert.equal(await registerMachine(env, 'node-1', other, 'stolen', true), false);
  assert.equal(await via(owner), 'owner');
  assert.equal(env.DB.row("SELECT name FROM machines WHERE machine_id='node-1'").name, 'node-1');
});
