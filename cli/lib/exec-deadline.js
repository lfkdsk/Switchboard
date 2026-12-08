'use strict';
const { spawn } = require('node:child_process');
function killProcessTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    killer.on('error', () => { try { child.kill('SIGKILL'); } catch {} });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  }
}
function execDeadline(child, timeout, onTimeout) {
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600000) return () => {};
  const timer = setTimeout(() => { onTimeout(); killProcessTree(child); }, timeout);
  const clear = () => clearTimeout(timer);
  child.once('close', clear); child.once('error', clear);
  return clear;
}
module.exports = { execDeadline, killProcessTree };
