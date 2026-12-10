#!/usr/bin/env node
// Build the two ChatGPT plugin ZIPs into integrations/chatgpt-plugin/dist/:
//   switchboard-chatgpt-upload.zip  — plugin.json + mcp.json at the root (ChatGPT web upload / plugin portal)
//   switchboard-chatgpt-desktop.zip — .codex-plugin/plugin.json + .mcp.json (ChatGPT desktop)
// Both carry the same assets/ and skills/. Needs the `zip` command.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, load, check } from './lib.mjs';

const errs = check(load());
if (errs.length) { console.error('plugin manifests are inconsistent:\n  ' + errs.join('\n  ')); process.exit(1); }
const dist = join(ROOT, 'dist');
mkdirSync(dist, { recursive: true });
for (const layout of ['upload', 'desktop']) {
  const stage = mkdtempSync(join(tmpdir(), `sb-plugin-${layout}-`));
  try {
    for (const dir of ['assets', 'skills']) cpSync(join(ROOT, dir), join(stage, dir), { recursive: true });
    rmSync(join(stage, 'assets', 'icon-dialog.png'), { force: true });   // only for the manual dialog
    cpSync(join(ROOT, layout), stage, { recursive: true });
    const out = join(dist, `switchboard-chatgpt-${layout}.zip`);
    rmSync(out, { force: true });
    execFileSync('zip', ['-qrX', out, '.'], { cwd: stage, stdio: 'inherit' });
    console.log('built', out);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}
