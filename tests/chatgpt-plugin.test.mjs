import test from 'node:test';
import assert from 'node:assert/strict';
import { load, check } from '../integrations/chatgpt-plugin/lib.mjs';

test('ChatGPT plugin manifests agree, use DCR over HTTPS and carry no secrets', () => {
  assert.deepEqual(check(load()), []);
});

test('ChatGPT plugin points at the production MCP endpoint', () => {
  const { upload } = load();
  const [server] = Object.values(upload.mcp.mcpServers);
  assert.equal(server.url, 'https://shell.lfkdsk.org/mcp');
  assert.equal(server.extensions['com.openai'].auth.resource, 'https://shell.lfkdsk.org/mcp');
});
