// Shared by build.mjs and tests/chatgpt-plugin.test.mjs: load both manifest sets and check they agree.
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = dirname(fileURLToPath(import.meta.url));
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

export function load() {
  return {
    upload: { plugin: read('upload/plugin.json'), mcp: read('upload/mcp.json') },
    desktop: { plugin: read('desktop/.codex-plugin/plugin.json'), mcp: read('desktop/.mcp.json') },
  };
}

// Returns a list of problems; empty means the package is consistent.
export function check({ upload, desktop }) {
  const errs = [];
  const iface = upload.plugin.extensions?.['com.openai']?.interface;
  for (const k of ['name', 'version', 'description']) {
    if (upload.plugin[k] !== desktop.plugin[k]) errs.push(`${k} differs between upload and desktop`);
  }
  if (JSON.stringify(iface) !== JSON.stringify(desktop.plugin.interface)) errs.push('interface differs between upload and desktop');
  if (!iface) errs.push('upload plugin.json lacks extensions.com.openai.interface');
  else {
    for (const k of ['displayName', 'shortDescription']) if (!iface[k] || iface[k].length > 30) errs.push(`${k} missing or over 30 chars`);
    if ((iface.defaultPrompt || []).length > 3 || (iface.defaultPrompt || []).some((p) => p.length > 128)) errs.push('defaultPrompt: at most 3 prompts of 128 chars');
    for (const k of ['logo', 'composerIcon']) if (!iface[k] || !existsSync(join(ROOT, iface[k]))) errs.push(`${k} file missing`);
  }
  const u = Object.values(upload.mcp.mcpServers || {});
  const d = Object.values(desktop.mcp.mcpServers || {});
  if (u.length !== 1 || d.length !== 1) errs.push('exactly one MCP server per plugin');
  else {
    if (u[0].type !== 'streamable-http') errs.push('upload MCP server must be streamable-http');
    if (u[0].url !== d[0].url) errs.push('MCP url differs');
    const ua = u[0].extensions?.['com.openai']?.auth, da = d[0].extensions?.['com.openai']?.auth;
    if (JSON.stringify(ua) !== JSON.stringify(da)) errs.push('MCP auth differs');
    if (ua?.client?.mode !== 'dcr' || !ua?.registrationUrl) errs.push('auth must use dcr with registrationUrl');
    const all = JSON.stringify([upload, desktop]);
    if (/clientSecret|client_secret|private_key|Bearer /i.test(all)) errs.push('no secrets in the package');
    for (const url of [u[0].url, ua?.authorizationUrl, ua?.tokenUrl, ua?.registrationUrl]) if (!/^https:\/\//.test(url || '')) errs.push(`not https: ${url}`);
  }
  return errs;
}
