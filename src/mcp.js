import { clientToken, handleApp, writeAudit } from './app-api.js';
import { bearerChallenge } from './oauth.js';

export const CURRENT_PROTOCOL_VERSION = '2026-07-28';
export const LEGACY_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SUPPORTED_PROTOCOL_VERSIONS = [CURRENT_PROTOCOL_VERSION, ...LEGACY_PROTOCOL_VERSIONS];
const VERSION_META = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_META = 'io.modelcontextprotocol/clientCapabilities';
const SERVER_INFO_META = 'io.modelcontextprotocol/serverInfo';
const MAX_BODY = 7 * 1024 * 1024;

const objectSchema = (properties, required = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const machine = { type: 'string', minLength: 1, maxLength: 256, description: 'Switchboard machine ID from list_machines.' };
const path = { type: 'string', maxLength: 4096, description: 'Path within the daemon operator-configured roots. Relative paths and ~ use the first root.' };

export const TOOLS = [
  {
    name: 'list_machines', scope: 'nodes:read',
    description: 'List the authorized Switchboard machines that currently permit peer access, including stable ID, name, online state, and OS.',
    inputSchema: objectSchema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'fs_list', scope: 'fs:read',
    description: 'List entries in a directory on one authorized machine. Returns at most 1,000 entries and reports truncation.',
    inputSchema: objectSchema({ machine_id: machine, path, limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200 } }, ['machine_id']),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'fs_stat', scope: 'fs:read',
    description: 'Read file or directory metadata (type, size, and modification time) on one authorized machine without changing it.',
    inputSchema: objectSchema({ machine_id: machine, path }, ['machine_id']),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'fs_read', scope: 'fs:read',
    description: 'Read a byte range from a regular file on one authorized machine. Data is base64 and each call is capped at 1 MiB.',
    inputSchema: objectSchema({
      machine_id: machine, path,
      offset: { type: 'integer', minimum: 0 },
      length: { type: 'integer', minimum: 0, maximum: 1048576, default: 1048576 },
    }, ['machine_id', 'path']),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'fs_search', scope: 'fs:read',
    description: 'Recursively search filenames and optionally UTF-8 file content on one authorized machine. Search is bounded to 200 results and daemon traversal limits.',
    inputSchema: objectSchema({
      machine_id: machine, path,
      glob: { type: 'string', maxLength: 256, description: 'Basename pattern using * and ?.' },
      content: { type: 'string', maxLength: 1024 },
      regex: { type: 'boolean', default: false },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
    }, ['machine_id']),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'fs_write', scope: 'fs:write',
    description: 'Atomically replace one file on an authorized machine. The decoded payload is capped at 5 MiB and the parent directory must already exist.',
    inputSchema: objectSchema({
      machine_id: machine, path,
      data: { type: 'string', description: 'File content encoded according to encoding.' },
      encoding: { type: 'string', enum: ['utf8', 'base64'], default: 'utf8' },
    }, ['machine_id', 'path', 'data']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'exec', scope: 'exec',
    description: 'Run a non-interactive shell command on an authorized machine as its daemon OS user. Output is capped at 1 MiB; timeout_s must be 1-600 seconds.',
    inputSchema: objectSchema({
      machine_id: machine,
      command: { type: 'string', minLength: 1, maxLength: 32768 },
      cwd: { type: 'string', maxLength: 4096 },
      timeout_s: { type: 'integer', minimum: 1, maximum: 600, default: 30 },
    }, ['machine_id', 'command']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
];

const PUBLIC_TOOL_FIELDS = ['name', 'description', 'inputSchema', 'annotations'];
function publicTool(tool) {
  return Object.fromEntries(PUBLIC_TOOL_FIELDS.map(key => [key, tool[key]]));
}

function rpcResponse(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id, code, message, data = undefined) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function response(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

async function readMessage(request) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY) throw Object.assign(new Error('request body is too large'), { status: 413 });
  const reader = request.body?.getReader();
  if (!reader) throw Object.assign(new Error('missing JSON-RPC body'), { status: 400 });
  const decoder = new TextDecoder();
  let size = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY) {
        await reader.cancel();
        throw Object.assign(new Error('request body is too large'), { status: 413 });
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  let message;
  try { message = JSON.parse(text); } catch { throw Object.assign(new Error('Parse error'), { status: 400, code: -32700 }); }
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
    throw Object.assign(new Error('Invalid Request'), { status: 400, code: -32600, id: message?.id });
  }
  return message;
}

function decodeHeader(value) {
  const match = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/.exec(value || '');
  if (!match) return value;
  try {
    const binary = atob(match[1]);
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, character => character.charCodeAt(0)));
  } catch { return null; }
}

function validateProtocol(request, message) {
  const headerVersion = request.headers.get('mcp-protocol-version');
  const meta = message.params?._meta;
  const metaVersion = meta?.[VERSION_META];
  const modernAttempt = headerVersion === CURRENT_PROTOCOL_VERSION || metaVersion != null;
  if (!modernAttempt) {
    if (headerVersion && !LEGACY_PROTOCOL_VERSIONS.includes(headerVersion)) {
      return { error: rpcError(message.id, -32022, 'Unsupported protocol version', { supported: SUPPORTED_PROTOCOL_VERSIONS, requested: headerVersion }) };
    }
    return { modern: false, version: headerVersion || null };
  }
  if (typeof headerVersion !== 'string' || typeof metaVersion !== 'string' || headerVersion !== metaVersion) {
    return { error: rpcError(message.id, -32020, 'Header mismatch: MCP-Protocol-Version must match request _meta') };
  }
  if (!SUPPORTED_PROTOCOL_VERSIONS.includes(metaVersion)) {
    return { error: rpcError(message.id, -32022, 'Unsupported protocol version', { supported: SUPPORTED_PROTOCOL_VERSIONS, requested: metaVersion }) };
  }
  if (metaVersion !== CURRENT_PROTOCOL_VERSION) return { modern: false, version: metaVersion };
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) ||
      !meta[CLIENT_CAPABILITIES_META] || typeof meta[CLIENT_CAPABILITIES_META] !== 'object' || Array.isArray(meta[CLIENT_CAPABILITIES_META])) {
    return { error: rpcError(message.id, -32602, 'Modern requests require io.modelcontextprotocol/clientCapabilities in _meta') };
  }
  const methodHeader = request.headers.get('mcp-method');
  if (methodHeader !== message.method) {
    return { error: rpcError(message.id, -32020, 'Header mismatch: Mcp-Method does not match JSON-RPC method') };
  }
  if (message.method === 'tools/call') {
    const nameHeader = request.headers.get('mcp-name');
    if (decodeHeader(nameHeader) !== message.params?.name) {
      return { error: rpcError(message.id, -32020, 'Header mismatch: Mcp-Name does not match tool name') };
    }
  }
  return { modern: true, version: CURRENT_PROTOCOL_VERSION };
}

function originAllowed(request, env) {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  const allowed = new Set([new URL(request.url).origin, ...(env.MCP_ALLOWED_ORIGINS || '').split(',').map(value => value.trim()).filter(Boolean)]);
  return allowed.has(origin);
}

function scopesFor(token) {
  try {
    const scopes = JSON.parse(token.scopes);
    return Array.isArray(scopes) ? scopes : [];
  } catch { return []; }
}

function modernResult(value, modern, cache = false) {
  if (!modern) return value;
  return cache
    ? { resultType: 'complete', ...value, ttlMs: 300000, cacheScope: 'private' }
    : { resultType: 'complete', ...value };
}

function toolResult(value, isError, modern) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return modernResult({ content: [{ type: 'text', text }], isError }, modern);
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function invalidArguments(name, args) {
  if (!isObject(args)) return 'arguments must be an object';
  const allowed = {
    list_machines: [], fs_list: ['machine_id', 'path', 'limit'], fs_stat: ['machine_id', 'path'],
    fs_read: ['machine_id', 'path', 'offset', 'length'], fs_search: ['machine_id', 'path', 'glob', 'content', 'regex', 'limit'],
    fs_write: ['machine_id', 'path', 'data', 'encoding'], exec: ['machine_id', 'command', 'cwd', 'timeout_s'],
  }[name];
  if (Object.keys(args).some(key => !allowed.includes(key))) return 'arguments contain an unknown property';
  if (name === 'list_machines') return null;
  if (typeof args.machine_id !== 'string' || !args.machine_id || args.machine_id.length > 256) return 'machine_id is required';
  if (args.path != null && (typeof args.path !== 'string' || args.path.length > 4096)) return 'path must be a string of at most 4096 characters';
  if (name === 'fs_list' && args.limit != null && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 1000)) return 'limit must be 1-1000';
  if (name === 'fs_read') {
    if (typeof args.path !== 'string') return 'path is required';
    if (args.offset != null && (!Number.isSafeInteger(args.offset) || args.offset < 0)) return 'offset must be a non-negative integer';
    if (args.length != null && (!Number.isInteger(args.length) || args.length < 0 || args.length > 1048576)) return 'length must be 0-1048576';
  }
  if (name === 'fs_search') {
    if (args.glob != null && (typeof args.glob !== 'string' || args.glob.length > 256)) return 'glob must be at most 256 characters';
    if (args.content != null && (typeof args.content !== 'string' || args.content.length > 1024)) return 'content must be at most 1024 characters';
    if (args.regex != null && typeof args.regex !== 'boolean') return 'regex must be boolean';
    if (args.limit != null && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)) return 'limit must be 1-200';
  }
  if (name === 'fs_write') {
    if (typeof args.path !== 'string' || typeof args.data !== 'string') return 'path and data are required';
    if (args.encoding != null && !['utf8', 'base64'].includes(args.encoding)) return 'encoding must be utf8 or base64';
  }
  if (name === 'exec') {
    if (typeof args.command !== 'string' || !args.command.trim() || args.command.length > 32768) return 'command is required and must be at most 32768 characters';
    if (args.cwd != null && (typeof args.cwd !== 'string' || args.cwd.length > 4096)) return 'cwd must be at most 4096 characters';
    if (args.timeout_s != null && (!Number.isInteger(args.timeout_s) || args.timeout_s < 1 || args.timeout_s > 600)) return 'timeout_s must be 1-600';
  }
  return null;
}

function operationFor(name, args, origin) {
  if (name === 'list_machines') return { path: '/api/v1/nodes', method: 'GET' };
  const suffix = {
    fs_list: 'fs/list', fs_stat: 'fs/stat', fs_read: 'fs/read', fs_search: 'fs/search', fs_write: 'fs/write', exec: 'exec',
  }[name];
  const body = name === 'exec'
    ? { cmd: args.command, ...(args.cwd == null ? {} : { cwd: args.cwd }), ...(args.timeout_s == null ? {} : { timeout: args.timeout_s * 1000 }) }
    : Object.fromEntries(Object.entries(args).filter(([key]) => key !== 'machine_id'));
  return { path: `/api/v1/nodes/${encodeURIComponent(args.machine_id)}/${suffix}`, method: 'POST', body, origin };
}

async function auditRejected(env, token, name, args, result, started) {
  const summary = name === 'exec' ? args?.command || '' : args?.path || '.';
  await writeAudit(env, {
    createdAt: started, token, machine: typeof args?.machine_id === 'string' ? args.machine_id : null,
    operation: `mcp:${name}`,
    summary: typeof summary === 'string' ? summary : JSON.stringify(summary), // JSON objects can defeat String()
    result, durationMs: Date.now() - started,
  });
}

async function callTool(request, env, token, name, args, modern) {
  const started = Date.now(), tool = TOOLS.find(item => item.name === name);
  if (!tool) {
    const label = typeof name === 'string' ? name : JSON.stringify(name ?? 'unknown');
    await auditRejected(env, token, label, args, 'unknown_tool', started);
    return { protocolError: rpcError(null, -32602, `Unknown tool: ${label}`) };
  }
  if (!scopesFor(token).includes(tool.scope)) {
    await auditRejected(env, token, name, args, 'insufficient_scope', started);
    return { result: toolResult({ error: 'insufficient_scope', required_scope: tool.scope }, true, modern) };
  }
  const invalid = invalidArguments(name, args);
  if (invalid) {
    await auditRejected(env, token, name, args, 'invalid_arguments', started);
    return { result: toolResult({ error: 'invalid_arguments', message: invalid }, true, modern) };
  }
  const operation = operationFor(name, args, new URL(request.url).origin);
  const headers = { authorization: request.headers.get('authorization') };
  if (operation.body !== undefined) headers['content-type'] = 'application/json';
  const apiResponse = await handleApp(new Request(new URL(operation.path, request.url), {
    method: operation.method, headers, ...(operation.body === undefined ? {} : { body: JSON.stringify(operation.body) }),
  }), env);
  let value;
  try { value = await apiResponse.json(); } catch { value = { error: 'invalid_node_response' }; }
  return { result: toolResult(value, !apiResponse.ok || !!value?.error, modern) };
}

async function dispatch(request, env, message, token, protocol) {
  const modern = protocol.modern;
  if (message.method === 'initialize') {
    const requested = message.params?.protocolVersion;
    const selected = LEGACY_PROTOCOL_VERSIONS.includes(requested) ? requested : LEGACY_PROTOCOL_VERSIONS[0];
    return response(rpcResponse(message.id, {
      protocolVersion: selected,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'Switchboard', version: '1.0.0' },
      instructions: 'Use list_machines before filesystem or exec tools. Writes and commands affect the selected remote machine.',
    }));
  }
  if (message.method === 'notifications/initialized') return new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } });
  if (message.method === 'server/discover') {
    return response(rpcResponse(message.id, modernResult({
      supportedVersions: SUPPORTED_PROTOCOL_VERSIONS,
      capabilities: { tools: { listChanged: false } },
      _meta: { [SERVER_INFO_META]: { name: 'Switchboard', version: '1.0.0' } },
      instructions: 'Scoped remote access to the user-selected Switchboard machines.',
      ttlMs: 300000,
      cacheScope: 'public',
    }, true)));
  }
  if (message.method === 'ping') return response(rpcResponse(message.id, modernResult({}, modern)));
  if (message.method === 'tools/list') {
    const scopes = scopesFor(token);
    const tools = TOOLS.filter(tool => scopes.includes(tool.scope)).map(publicTool);
    return response(rpcResponse(message.id, modernResult({ tools }, modern, true)));
  }
  if (message.method === 'tools/call') {
    const called = await callTool(request, env, token, message.params?.name, message.params?.arguments ?? {}, modern);
    if (called.protocolError) return response({ ...called.protocolError, id: message.id });
    return response(rpcResponse(message.id, called.result));
  }
  if (message.id == null) return new Response(null, { status: 400, headers: { 'cache-control': 'no-store' } });
  return response(rpcError(message.id, -32601, `Method not found: ${message.method}`), modern ? 404 : 200);
}

export async function handleMcp(request, env) {
  if (request.method !== 'POST') {
    return response({ error: 'method_not_allowed' }, 405, { allow: 'POST' });
  }
  if (!originAllowed(request, env)) return response(rpcError(null, -32600, 'Invalid Origin'), 403);
  const token = await clientToken(env, request);
  if (!token) {
    const hasBearer = !!request.headers.get('authorization');
    return response({ error: 'invalid_token' }, 401, {
      'www-authenticate': bearerChallenge(request, env, hasBearer ? 'invalid_token' : null),
    });
  }
  let message;
  try { message = await readMessage(request); }
  catch (error) { return response(rpcError(error.id, error.code || -32600, error.message), error.status || 400); }
  const protocol = validateProtocol(request, message);
  if (protocol.error) return response(protocol.error, 400);
  return dispatch(request, env, message, token, protocol);
}
