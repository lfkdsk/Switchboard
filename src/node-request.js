// HTTP adapter over the existing account-scoped peer WebSocket protocol.
// Only constructed messages cross this boundary, never caller-supplied wire fields.
export async function nodeRequest(env, machine, accountId, access, operation, body) {
  const headers = { Upgrade: 'websocket', 'x-switchboard-account': accountId, 'x-switchboard-access': access.via, 'x-switchboard-peer': '1' };
  if (access.expiresAt != null) headers['x-switchboard-expires'] = String(access.expiresAt);
  const response = await env.CIRCUIT.get(env.CIRCUIT.idFromName('m:' + machine)).fetch(new Request(
    `https://switchboard.internal/ws?role=browser&machine=${encodeURIComponent(machine)}`, { headers }));
  const ws = response.webSocket;
  if (!ws) return { error: response.status === 426 ? 'node_outdated' : 'node_unavailable' };
  const id = crypto.randomUUID(), capabilityId = crypto.randomUUID();
  const timeout = operation === 'exec' ? (body.timeout ?? 30000) : 30000;
  return new Promise(resolve => {
    let done = false, started = false, truncated = false;
    const out = [], err = [];
    let outputBytes = 0;
    const finish = value => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { ws.close(1000, 'request complete'); } catch {}
      resolve(value);
    };
    const send = message => { try { ws.send(JSON.stringify(message)); } catch { finish({ error: 'node_disconnected' }); } };
    let timer = setTimeout(() => finish({ error: 'node_outdated' }), 5000);
    ws.addEventListener('message', event => {
      let m; try { m = JSON.parse(event.data); } catch { return; }
      if (m.type === '_relay' && m.event === 'daemon-offline') return finish({ error: 'node_offline' });
      if (m.type === '_relay' && ['access-revoked', 'access-expired'].includes(m.event)) return finish({ error: m.event });
      if (m.id === capabilityId && m.type === 'capabilities' && !started) {
        const required = ['account-sessions-v1', operation === 'exec' ? 'exec-timeout-v1' : 'fs-v1'];
        if (required.some(f => !m.features?.includes(f))) return finish({ error: 'node_outdated' });
        started = true; clearTimeout(timer);
        timer = setTimeout(() => {
          if (operation === 'exec') try { send({ type: 'exec-kill', id, signal: 'SIGKILL' }); } catch {}
          finish({ error: 'node_timeout' });
        }, timeout + 3000);
        if (operation === 'exec') send({ type: 'exec', id, cmd: body.cmd, cwd: body.cwd, timeout, login: false });
        else send({ type: 'fs', id, operation: operation.slice(3), args: body });
      }
      if (m.id !== id) return;
      if (m.type === 'fs-result') return finish(m.result);
      if (m.type === 'exec-out' || m.type === 'exec-err') {
        const binary = atob(m.data), remaining = Math.max(0, 1024 * 1024 - outputBytes);
        const chunk = Uint8Array.from(binary.slice(0, remaining), c => c.charCodeAt(0));
        outputBytes += chunk.length;
        if (binary.length > remaining) truncated = true;
        if (chunk.length) (m.type === 'exec-out' ? out : err).push(chunk);
      }
      if (m.type === 'exec-exit') {
        const decode = chunks => { const bytes = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0)); let pos = 0; for (const c of chunks) { bytes.set(c, pos); pos += c.length; } return new TextDecoder().decode(bytes); };
        finish({ stdout: decode(out), stderr: decode(err), exit_code: m.code, signal: m.signal, timed_out: !!m.timed_out, truncated, ...(m.error ? { error: m.error } : {}) });
      }
    });
    ws.addEventListener('close', () => finish({ error: 'node_disconnected' }));
    ws.addEventListener('error', () => finish({ error: 'node_disconnected' }));
    ws.accept();
    send({ type: 'capabilities', id: capabilityId });
  });
}
