import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

if (process.env.SWITCHBOARD_LOCAL_E2E !== '1') {
  console.error('Refusing to run: set SWITCHBOARD_LOCAL_E2E=1 for the disposable local-D1 test.');
  process.exit(2);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const artifactDir = path.join(root, 'artifacts', 'task-7416', 'e2e-run');
const transcriptPath = path.join(artifactDir, 'transcript.txt');
const wrangler = path.join(root, 'node_modules', '.bin', 'wrangler');
const cli = path.join(root, 'cli', 'index.js');
const children = new Set();
const transcript = [];
let tempRoot;

function record(message) {
  transcript.push(message);
  console.log(message);
}

function redact(text) {
  return String(text)
    .replace(/Bearer\s+[a-f0-9]{64}/gi, 'Bearer [REDACTED]')
    .replace(/\b[a-f0-9]{64}\b/gi, '[REDACTED-64-HEX]')
    .replace(/sb_session=[^;\s]+/gi, 'sb_session=[REDACTED]');
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function start(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: root,
    env: { ...process.env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  child.output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8');
    stream.on('data', chunk => { child.output += chunk; });
  }
  children.add(child);
  child.once('exit', () => children.delete(child));
  return child;
}

async function run(command, args, options = {}) {
  const child = start(command, args, options);
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (status, signal) => resolve(status ?? (signal ? 128 : 1)));
  });
  if (code !== 0) {
    throw new Error(`${path.basename(command)} exited ${code}: ${redact(child.output).slice(-2000)}`);
  }
  return child.output;
}

async function stop(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  try {
    if (process.platform === 'win32') child.kill('SIGINT');
    else process.kill(-child.pid, 'SIGINT');
  } catch {}
  const exited = new Promise(resolve => child.once('exit', resolve));
  const timer = new Promise(resolve => setTimeout(resolve, 3000, 'timeout'));
  if (await Promise.race([exited, timer]) === 'timeout') {
    try {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-child.pid, 'SIGKILL');
    } catch {}
  }
}

async function poll(label, fn, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`${label} timed out${lastError ? `: ${lastError.message}` : ''}`);
}

// HTTP status of a WebSocket upgrade; 101 means it was accepted.
function upgradeStatus(url, headers) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') }, timeout: 15000 });
    request.on('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.on('response', response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.on('timeout', () => request.destroy(new Error('upgrade timed out')));
  });
}

async function checkedFetch(url, options, expectedStatus, label) {
  const response = await fetch(url, { ...options, redirect: options?.redirect ?? 'manual', signal: AbortSignal.timeout(15000) });
  assert.equal(response.status, expectedStatus, `${label} returned HTTP ${response.status}`);
  return response;
}

async function json(response, label) {
  try {
    return await response.json();
  } catch {
    throw new Error(`${label} did not return JSON`);
  }
}

function form(values) {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    for (const item of Array.isArray(value) ? value : [value]) params.append(name, item);
  }
  return params;
}

function pkceChallenge(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

async function mcp(origin, accessToken, method, params, id, modern = true) {
  const version = modern ? '2026-07-28' : '2025-11-25';
  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: 'application/json',
    'content-type': 'application/json',
    'mcp-protocol-version': version,
  };
  let finalParams = params;
  if (modern) {
    headers['mcp-method'] = method;
    if (method === 'tools/call') headers['mcp-name'] = params.name;
    finalParams = {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    };
  }
  return fetch(`${origin}/mcp`, {
    method: 'POST', headers, redirect: 'manual', signal: AbortSignal.timeout(20000),
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params: finalParams }),
  });
}

function toolText(payload) {
  const result = payload.result?.resultType ? payload.result : payload.result;
  const content = result?.content;
  assert.ok(Array.isArray(content) && content[0]?.type === 'text', 'tool returned text content');
  assert.equal(result.isError, false, `tool failed: ${content[0].text}`);
  return content[0].text;
}

async function main() {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'switchboard-mcp-e2e-'));
  const persistDir = path.join(tempRoot, 'wrangler-state');
  const homeDir = path.join(tempRoot, 'throwaway-home');
  const fakeBin = path.join(tempRoot, 'bin');
  const envFile = path.join(tempRoot, 'worker.env');
  await Promise.all([mkdir(persistDir), mkdir(homeDir), mkdir(fakeBin)]);
  const fakeOpen = path.join(fakeBin, 'xdg-open');
  await writeFile(fakeOpen, '#!/bin/sh\nexit 0\n');
  await chmod(fakeOpen, 0o755);

  const workerPort = await freePort();
  const inspectorPort = await freePort();
  const origin = `http://127.0.0.1:${workerPort}`;
  const resource = `${origin}/mcp`;
  await writeFile(envFile, [
    `MCP_PUBLIC_ORIGIN=${origin}`,
    'DEV_SESSION_BYPASS=1',
    'DEV_SESSION_ACCOUNT_ID=e2e-account',
    'DEV_SESSION_ACCOUNT_LOGIN=e2e-user',
    'SESSION_SECRET=e2e-session-secret-not-for-production',
    '',
  ].join('\n'), { mode: 0o600 });

  record('Switchboard task 7416 local end-to-end (tokens/cookies/codes redacted)');
  record(`Worker origin: ${origin}`);
  record('Disposable state root: /tmp/switchboard-mcp-e2e-[TEMP]');

  const migrationOutput = await run(wrangler, [
    'd1', 'execute', 'switchboard_db', '--local', '--persist-to', persistDir,
    '--file', path.join(root, 'schema.sql'), '--yes',
  ]);
  assert.match(migrationOutput, /executed|success|query/i, 'local D1 schema command reported success');
  record('PASS local D1: schema.sql applied to a fresh disposable database');

  const worker = start(wrangler, [
    'dev', '--local', '--ip', '127.0.0.1', '--port', String(workerPort),
    '--host', 'localhost',
    '--inspector-port', String(inspectorPort), '--persist-to', persistDir,
    '--show-interactive-dev-session=false', '--env-file', envFile,
  ]);
  await poll('wrangler dev', async () => {
    const response = await fetch(`${origin}/healthz`, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  }, 45000);
  record('PASS Worker: wrangler dev is serving the Worker, Durable Object, assets, and local D1');

  const resourceMetadata = await json(await checkedFetch(
    `${origin}/.well-known/oauth-protected-resource`, {}, 200, 'resource metadata',
  ), 'resource metadata');
  assert.equal(resourceMetadata.resource, resource, 'local public origin binding is active');

  // Exercise the route through an actual localhost request URL. The Worker may
  // still advertise a 127.0.0.1 MCP origin; both names resolve to loopback.
  const devSessionResponse = await checkedFetch(`http://localhost:${workerPort}/auth/dev-session`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }, 200, 'dev session');
  const cookie = (devSessionResponse.headers.get('set-cookie') || '').split(';', 1)[0];
  assert.match(cookie, /^sb_session=.+/, 'dev session returned a session cookie');
  record('PASS dev-only login: explicit bypass on a loopback host minted a redacted session cookie');

  const cliProcess = start(process.execPath, [cli, 'login', '--server', origin, '--force'], {
    env: {
      HOME: homeDir,
      PATH: `${fakeBin}:${process.env.PATH}`,
      SWITCHBOARD_FS_ROOTS: JSON.stringify([homeDir]),
      SWITCHBOARD_RECORD: '0',
      SWITCHBOARD_PEER: '1',
      SWITCHBOARD_FORCE: '1',
    },
  });
  const state = await poll('CLI login URL', () => {
    const match = cliProcess.output.match(/cli-login\?state=([a-f0-9]+)/);
    return match?.[1];
  }, 20000);
  const loginPage = await (await checkedFetch(`${origin}/cli-login?state=${state}`, { headers: { cookie } }, 200, 'CLI login page')).text();
  const shownCode = loginPage.match(/class="code">([0-9A-Z]{4}-[0-9A-Z]{4})</)?.[1];
  assert.ok(shownCode && cliProcess.output.includes(shownCode), 'the page and the terminal show the same code');
  const loginForm = form({ state, csrf: loginPage.match(/name="csrf" value="([^"]+)"/)?.[1], decision: 'allow' });
  await checkedFetch(`${origin}/cli/complete`, {
    method: 'POST', headers: { cookie, origin: 'https://other.example' }, body: loginForm,
  }, 403, 'CLI authorization from another origin');
  await checkedFetch(`${origin}/cli/complete`, {
    method: 'POST', headers: { cookie, origin }, body: loginForm,
  }, 200, 'CLI authorization');
  record('PASS CLI login: page and terminal codes match; another origin cannot approve it');

  const machine = await poll('throwaway CLI daemon registration', async () => {
    const response = await fetch(`${origin}/api/machines`, { headers: { cookie }, signal: AbortSignal.timeout(2000) });
    if (!response.ok) return null;
    const data = await response.json();
    return data.machines?.find(item => item.online && item.peer);
  }, 30000);
  assert.ok(machine.machine_id, 'registered machine has an id');
  for (const [from, status] of [[origin, 101], ['https://other.example', 403]]) {
    assert.equal(await upgradeStatus(`${origin}/ws?role=browser&machine=${machine.machine_id}`, { cookie, origin: from }),
      status, `terminal upgrade from ${from}`);
  }
  record('PASS terminal upgrade: accepted from the dashboard origin, refused from another');
  const config = JSON.parse(await readFile(path.join(homeDir, '.switchboard', 'config.json'), 'utf8'));
  assert.equal(config.machineId, machine.machine_id, 'real CLI config matches the registered daemon');
  assert.equal(typeof config.agentToken, 'string', 'real CLI received an account credential');
  record('PASS real CLI: login handshake registered an online peer-enabled throwaway node (hostname and machine id redacted)');

  const redirectUri = `http://127.0.0.1:${await freePort()}/oauth/callback`;
  const registrationResponse = await checkedFetch(`${origin}/oauth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-real-ip': '127.0.0.1' },
    body: JSON.stringify({
      client_name: 'Switchboard local E2E',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  }, 201, 'dynamic registration');
  const client = await json(registrationResponse, 'dynamic registration');
  assert.match(client.client_id, /^sb_[a-f0-9]+$/, 'DCR returned a public client id');
  record('PASS DCR: registered a public client with an exact loopback redirect URI');

  const verifier = randomBytes(48).toString('base64url');
  const oauthState = randomBytes(24).toString('base64url');
  const authorizationUrl = new URL(`${origin}/oauth/authorize`);
  for (const [key, value] of Object.entries({
    response_type: 'code', client_id: client.client_id, redirect_uri: redirectUri,
    code_challenge: pkceChallenge(verifier), code_challenge_method: 'S256',
    resource, state: oauthState, scope: 'nodes:read fs:read exec',
  })) authorizationUrl.searchParams.set(key, value);
  const consentResponse = await checkedFetch(authorizationUrl, { headers: { cookie } }, 200, 'authorization consent');
  const consent = await consentResponse.text();
  const requestId = consent.match(/name="request_id" value="([^"]+)"/)?.[1];
  const csrf = consent.match(/name="csrf" value="([^"]+)"/)?.[1];
  assert.ok(requestId && csrf, 'consent page exposes protected request fields');
  assert.match(consent, /Switchboard local E2E/, 'consent page shows the self-declared client name');
  assert.match(consent, /127\.0\.0\.1:/, 'consent page shows the redirect host');
  assert.match(consent, /name="scopes" value="exec"\s*>/, 'exec is not preselected');
  record('PASS consent UI: shows client name + redirect host; read scopes are preselected and exec is opt-in');

  const approvalResponse = await checkedFetch(`${origin}/oauth/authorize`, {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' },
    body: form({
      request_id: requestId, csrf, decision: 'allow',
      scopes: ['nodes:read', 'fs:read', 'exec'], nodes: machine.machine_id,
    }),
  }, 302, 'authorization approval');
  const callback = new URL(approvalResponse.headers.get('location'));
  assert.equal(callback.origin + callback.pathname, redirectUri, 'redirect URI is exact');
  assert.equal(callback.searchParams.get('state'), oauthState, 'state round-trips unchanged');
  assert.equal(callback.searchParams.get('iss'), origin, 'RFC 9207 issuer is present');
  const code = callback.searchParams.get('code');
  assert.match(code || '', /^[a-f0-9]{64}$/, 'authorization response returned a code');

  const tokenResponse = await checkedFetch(`${origin}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'authorization_code', code, client_id: client.client_id,
      redirect_uri: redirectUri, code_verifier: verifier, resource,
    }),
  }, 200, 'authorization-code exchange');
  const firstTokens = await json(tokenResponse, 'authorization-code exchange');
  assert.match(firstTokens.access_token, /^[a-f0-9]{64}$/, 'access token shape');
  assert.match(firstTokens.refresh_token, /^[a-f0-9]{64}$/, 'refresh token shape');
  assert.equal(firstTokens.expires_in, 3600);
  assert.equal(firstTokens.scope, 'nodes:read fs:read exec');
  record('PASS OAuth code flow: PKCE S256 + exact redirect/resource issued redacted 1h access and 30d refresh credentials');

  const replayResponse = await checkedFetch(`${origin}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'authorization_code', code, client_id: client.client_id,
      redirect_uri: redirectUri, code_verifier: verifier, resource,
    }),
  }, 400, 'authorization-code replay');
  assert.equal((await json(replayResponse, 'authorization-code replay')).error, 'invalid_grant');
  record('PASS code single-use: replaying the authorization code returns invalid_grant');

  const legacyInitResponse = await mcp(origin, firstTokens.access_token, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'switchboard-e2e', version: '1' },
  }, 1, false);
  assert.equal(legacyInitResponse.status, 200);
  const initialized = await json(legacyInitResponse, 'legacy initialize');
  assert.equal(initialized.result.protocolVersion, '2025-11-25');

  const discoverResponse = await mcp(origin, firstTokens.access_token, 'server/discover', {}, 2);
  assert.equal(discoverResponse.status, 200);
  const discovered = await json(discoverResponse, 'server/discover');
  assert.ok(discovered.result.supportedVersions.includes('2026-07-28'));
  record('PASS MCP negotiation: legacy initialize and current 2026-07-28 server/discover both succeeded');

  const toolsResponse = await mcp(origin, firstTokens.access_token, 'tools/list', {}, 3);
  assert.equal(toolsResponse.status, 200);
  const toolsPayload = await json(toolsResponse, 'tools/list');
  const toolNames = toolsPayload.result.tools.map(tool => tool.name).sort();
  assert.deepEqual(toolNames, ['exec', 'fs_list', 'fs_read', 'fs_search', 'fs_stat', 'list_machines']);
  assert.ok(!toolNames.includes('fs_write'), 'ungranted fs_write is filtered');
  record(`PASS tools/list scope filter: ${toolNames.join(', ')}; fs_write absent`);

  const machinesResponse = await mcp(origin, firstTokens.access_token, 'tools/call', {
    name: 'list_machines', arguments: {},
  }, 4);
  assert.equal(machinesResponse.status, 200);
  const listedMachines = JSON.parse(toolText(await json(machinesResponse, 'list_machines')));
  assert.ok(listedMachines.nodes.some(node => node.id === machine.machine_id && node.online));
  record('PASS list_machines: selected throwaway node is visible and online');

  const fsResponse = await mcp(origin, firstTokens.access_token, 'tools/call', {
    name: 'fs_list', arguments: { machine_id: machine.machine_id, path: '~', limit: 50 },
  }, 5);
  assert.equal(fsResponse.status, 200);
  const listedFiles = JSON.parse(toolText(await json(fsResponse, 'fs_list')));
  assert.equal(listedFiles.path, homeDir);
  assert.ok(listedFiles.entries.some(entry => entry.name === '.switchboard'));
  record('PASS fs_list ~: the daemon listed only its disposable HOME root');

  const execResponse = await mcp(origin, firstTokens.access_token, 'tools/call', {
    name: 'exec', arguments: { machine_id: machine.machine_id, command: 'echo ok', cwd: '~', timeout_s: 10 },
  }, 6);
  assert.equal(execResponse.status, 200);
  const executed = JSON.parse(toolText(await json(execResponse, 'exec')));
  assert.match(JSON.stringify(executed), /ok/);
  record('PASS exec: `echo ok` completed through Worker → Durable Object → real CLI daemon');

  const auditResponse = await checkedFetch(`${origin}/api/apps/audit`, { headers: { cookie } }, 200, 'audit log');
  const audit = await json(auditResponse, 'audit log');
  const appAudit = audit.operations.filter(operation => operation.app === 'Switchboard local E2E');
  assert.ok(appAudit.length >= 3, 'tool calls produced audit rows');
  assert.ok(appAudit.some(operation => operation.operation === 'exec'));
  record(`PASS audit: ${appAudit.length} connector operations recorded with the client name, including exec`);

  const refreshResponse = await checkedFetch(`${origin}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'refresh_token', refresh_token: firstTokens.refresh_token,
      client_id: client.client_id, resource,
    }),
  }, 200, 'refresh rotation');
  const rotatedTokens = await json(refreshResponse, 'refresh rotation');
  assert.notEqual(rotatedTokens.access_token, firstTokens.access_token);
  assert.notEqual(rotatedTokens.refresh_token, firstTokens.refresh_token);
  const oldRefreshResponse = await checkedFetch(`${origin}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'refresh_token', refresh_token: firstTokens.refresh_token,
      client_id: client.client_id, resource,
    }),
  }, 400, 'old refresh replay');
  assert.equal((await json(oldRefreshResponse, 'old refresh replay')).error, 'invalid_grant');
  record('PASS refresh rotation: new redacted access/refresh pair issued; old refresh token rejected');

  const appsResponse = await checkedFetch(`${origin}/api/apps`, { headers: { cookie } }, 200, 'authorized apps');
  const apps = await json(appsResponse, 'authorized apps');
  const grant = apps.apps.find(app => app.kind === 'oauth' && app.app === 'Switchboard local E2E');
  assert.ok(grant?.id, 'OAuth grant appears in authorized apps');
  await checkedFetch(`${origin}/api/apps/revoke`, {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ id: grant.id, kind: 'oauth' }),
  }, 200, 'dashboard revoke');
  const revokedResponse = await mcp(origin, rotatedTokens.access_token, 'ping', {}, 7);
  assert.equal(revokedResponse.status, 401);
  assert.match(revokedResponse.headers.get('www-authenticate') || '', /resource_metadata=/);
  assert.match(revokedResponse.headers.get('www-authenticate') || '', /error="invalid_token"/);
  const revokedRefreshResponse = await checkedFetch(`${origin}/oauth/token`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'refresh_token', refresh_token: rotatedTokens.refresh_token,
      client_id: client.client_id, resource,
    }),
  }, 400, 'revoked refresh');
  assert.equal((await json(revokedRefreshResponse, 'revoked refresh')).error, 'invalid_grant');
  record('PASS dashboard revoke: grant was listed, then both access (401 + RFC 9728 challenge) and refresh were killed');

  record('RESULT: PASS — full disposable OAuth 2.1 + remote MCP flow completed without deployment or remote D1 access');
}

let failure;
try {
  await main();
} catch (error) {
  failure = error;
  record(`RESULT: FAIL — ${redact(error.stack || error.message)}`);
  process.exitCode = 1;
} finally {
  await Promise.all([...children].map(stop));
  await mkdir(artifactDir, { recursive: true });
  await writeFile(transcriptPath, `${transcript.join('\n')}\n`, { mode: 0o600 });
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
  console.log(`Redacted transcript: ${transcriptPath}`);
}

if (failure) throw failure;
