'use strict';
const fs = require('node:fs/promises');
const constants = require('node:fs').constants;
const path = require('node:path');
const os = require('node:os');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { randomUUID } = require('node:crypto');
const READ_MAX = 1024 * 1024, WRITE_MAX = 5 * READ_MAX;
function fail(code) { throw Object.assign(new Error(code), { code }); }
function number(value, fallback, max) {
  if (value == null) return fallback;
  if (!Number.isSafeInteger(value) || value < 0 || value > max) fail('invalid_range');
  return value;
}
function inside(root, candidate) { const rel = path.relative(root, candidate); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); }
async function run(operation, args, roots) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('invalid_args');
  if (!Array.isArray(roots) || !roots.length) fail('invalid_roots');
  roots = await Promise.all(roots.map(r => fs.realpath(path.resolve(r))));
  const raw = args.path ?? '.';
  if (typeof raw !== 'string' || raw.includes('\0') || raw.length > 4096 || raw.split(/[\\/]/).includes('..')) fail('path_forbidden');
  const target = path.resolve(roots[0], raw === '~' ? roots[0] : raw.startsWith('~/') ? raw.slice(2) : raw);
  if (!roots.some(r => inside(r, target))) fail('path_forbidden');
  async function checked(file, missing = false) {
    let real;
    try { real = await fs.realpath(file); }
    catch (e) {
      if (!missing || e.code !== 'ENOENT') throw e;
      real = path.join(await fs.realpath(path.dirname(file)), path.basename(file));
    }
    if (!roots.some(r => inside(r, real))) fail('path_forbidden');
    return real;
  }
  const resolved = await checked(target, operation === 'write');
  async function regular(file) {
    const real = await checked(file);
    const fd = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = await fd.stat();
    if (!stat.isFile()) { await fd.close(); fail('not_regular_file'); }
    return { fd, stat };
  }
  if (operation === 'stat') {
    const st = await fs.stat(resolved);
    return { path: resolved, type: st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other', size: st.size, mtime_ms: st.mtimeMs };
  }
  if (operation === 'list') {
    const limit = number(args.limit, 200, 1000), entries = [];
    const dir = await fs.opendir(resolved);
    let truncated = false;
    for await (const e of dir) {
      if (entries.length >= limit) { truncated = true; break; }
      entries.push({ name: e.name, type: e.isSymbolicLink() ? 'symlink' : e.isDirectory() ? 'directory' : e.isFile() ? 'file' : 'other' });
    }
    return { path: resolved, entries, truncated };
  }
  if (operation === 'read') {
    const offset = number(args.offset, 0, Number.MAX_SAFE_INTEGER), length = number(args.length, READ_MAX, READ_MAX);
    const { fd, stat } = await regular(resolved);
    try {
      const buffer = Buffer.alloc(length), { bytesRead } = await fd.read(buffer, 0, length, offset);
      return { path: resolved, data: buffer.subarray(0, bytesRead).toString('base64'), encoding: 'base64', offset, bytes: bytesRead, size: stat.size, eof: offset + bytesRead >= stat.size };
    } finally { await fd.close(); }
  }
  if (operation === 'write') {
    if (typeof args.data !== 'string' || args.data.length > Math.ceil(WRITE_MAX / 3) * 4) fail('write_too_large');
    const encoding = args.encoding ?? 'utf8';
    if (!['utf8', 'base64'].includes(encoding)) fail('invalid_encoding');
    const data = Buffer.from(args.data, encoding);
    if (encoding === 'base64' && data.toString('base64') !== args.data) fail('invalid_encoding');
    if (data.length > WRITE_MAX) fail('write_too_large');
    const temp = path.join(path.dirname(resolved), '.switchboard-' + randomUUID());
    try {
      await fs.writeFile(temp, data, { flag: 'wx', mode: 0o600 });
      await fs.rename(temp, resolved);
    } finally { await fs.unlink(temp).catch(() => {}); }
    return { path: resolved, bytes: data.length };
  }
  if (operation === 'search') {
    const limit = number(args.limit, 100, 200);
    if (args.glob != null && (typeof args.glob !== 'string' || args.glob.length > 256)) fail('invalid_glob');
    if (args.content != null && (typeof args.content !== 'string' || args.content.length > 1024)) fail('invalid_content');
    if (args.regex != null && typeof args.regex !== 'boolean') fail('invalid_regex');
    const glob = new RegExp('^' + (args.glob ?? '*').split('').map(c => c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('') + '$');
    let content;
    try { content = args.regex ? new RegExp(args.content ?? '') : null; } catch { fail('invalid_regex'); }
    const results = [], queue = [resolved]; let visited = 0, readBytes = 0, truncated = false;
    // Below the starting directory, one entry this user may not read (or that
    // vanished meanwhile) is skipped and reported as an incomplete result.
    const skip = e => { if (!['EACCES', 'EPERM', 'ENOENT', 'ELOOP'].includes(e.code)) throw e; truncated = true; };
    walk: while (queue.length) {
      const next = queue.shift();
      let dir;
      try { dir = await fs.opendir(await checked(next)); }
      catch (e) { if (next === resolved) throw e; skip(e); continue; }
      for await (const entry of dir) {
        if (++visited > 10000 || results.length >= limit) { truncated = true; break walk; }
        const file = path.join(dir.path, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) { queue.push(file); continue; }
        if (!entry.isFile() || !glob.test(entry.name)) continue;
        if (args.content != null) {
          let opened;
          try { opened = await regular(file); } catch (e) { skip(e); continue; }
          const { fd, stat } = opened;
          try {
            if (stat.size > READ_MAX) { truncated = true; continue; }
            if (readBytes + stat.size > 16 * READ_MAX) { truncated = true; break walk; }
            const buffer = Buffer.alloc(Math.min(stat.size, READ_MAX));
            const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
            readBytes += bytesRead;
            const text = buffer.subarray(0, bytesRead).toString('utf8');
            if (content ? !content.test(text) : !text.includes(args.content)) continue;
          } finally { await fd.close(); }
        }
        results.push({ path: file });
      }
    }
    return { results, truncated };
  }
  fail('invalid_operation');
}
// Isolate regex evaluation and directory scans: a hostile regexp cannot stall
// the daemon event loop. Only the host supplies roots, never the HTTP caller.
function handleFs(operation, args, options = {}) {
  let roots;
  try { roots = options.roots || (process.env.SWITCHBOARD_FS_ROOTS ? JSON.parse(process.env.SWITCHBOARD_FS_ROOTS) : [os.homedir()]); }
  catch { return Promise.resolve({ error: 'invalid_roots' }); }
  return new Promise(resolve => {
    const worker = new Worker(__filename, { workerData: { operation, args, roots }, resourceLimits: { maxOldGenerationSizeMb: 64 } });
    let done = false;
    const finish = result => { if (done) return; done = true; clearTimeout(timer); void worker.terminate(); resolve(result); };
    const timer = setTimeout(() => finish({ error: 'fs_timeout' }), options.timeout ?? 10000);
    worker.once('message', finish);
    worker.once('error', () => finish({ error: 'fs_failed' }));
    worker.once('exit', () => finish({ error: 'fs_failed' }));
  });
}
if (!isMainThread && workerData?.operation) {
  run(workerData.operation, workerData.args, workerData.roots)
    .then(result => parentPort.postMessage(result), error => parentPort.postMessage({ error: error.code || 'fs_failed' }));
}
module.exports = { handleFs, READ_MAX, WRITE_MAX };
