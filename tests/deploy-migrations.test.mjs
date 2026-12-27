import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
function shape(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) => [name, {
    columns: db.prepare(`PRAGMA table_info(${name})`).all()
      .map(({ name: column, type, notnull, dflt_value, pk }) => ({ column, type, notnull, dflt_value, pk }))
      .sort((a, b) => a.column.localeCompare(b.column)),
    indexes: db.prepare(`PRAGMA index_list(${name})`).all()
      .map((index) => `${index.unique}:${db.prepare(`PRAGMA index_info(${index.name})`).all().map((c) => c.name)}`).sort(),
  }]));
}

test('CI migrations bring the production database to schema.sql and keep its rows', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(read('tests/fixtures/production-baseline.sql'));
  db.exec(`INSERT INTO machines (machine_id,account_id,account_login,name,created_at,last_seen,peer) VALUES ('node','owner','alice','box',1,2,1);
    INSERT INTO agent_tokens (token_hash,account_id,account_login,created_at) VALUES ('hash','owner','alice',1);
    INSERT INTO machine_grants VALUES ('node','guest','bob','owner','alice',1,NULL,NULL);`);

  const dir = new URL('../deploy-migrations/', import.meta.url);
  // Wrangler applies them in file-name order.
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith('.sql')).sort()) db.exec(read(`deploy-migrations/${name}`));

  const fresh = new DatabaseSync(':memory:');
  fresh.exec(read('schema.sql'));
  assert.deepEqual(shape(db), shape(fresh));
  assert.deepEqual({ ...db.prepare('SELECT machine_id,name,peer,platform FROM machines').get() },
    { machine_id: 'node', name: 'box', peer: 1, platform: null });
  assert.equal(db.prepare('SELECT count(*) AS n FROM agent_tokens').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM machine_grants WHERE revoked_at IS NULL').get().n, 1);
});
