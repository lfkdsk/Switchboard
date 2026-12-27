import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { listMachines } from '../src/registry.js';

// An unwatched daemon heartbeats every ~20s, so the dashboard has to use the
// relay's verdict instead of a heartbeat-age rule of its own.
test('the dashboard shows an idle machine online between heartbeats', async () => {
  const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const rule = /const online = ([^;]+);.*\n\s+const label = m\.name/.exec(html);
  assert.ok(rule, 'renderDashboard still derives `online`');
  const online = new Function('m', `return ${rule[1]}`);
  const rows = async (row) => listMachines({ DB: { prepare: () => ({ bind: () => ({ all: async () => ({ results: [row] }) }) }) } }, 'owner');
  const [idle] = await rows({ online: 1, last_seen: Date.now() - 19000 });
  assert.equal(online(idle), true);
  const [stopped] = await rows({ online: 0, last_seen: Date.now() });
  assert.equal(online(stopped), false);
});
