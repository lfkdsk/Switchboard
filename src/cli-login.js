// The page behind `switchboard login`: a signed-in person confirms that the
// computer asking is theirs. Approval takes a form carrying a value only that
// page has, so neither opening the link nor any other page can complete it.
import { getSession, sameOriginPost, sessionToken } from './auth.js';
import { escape, form, hash } from './app-api.js';
import { cliComplete, cliDeny, pendingCliLogin } from './registry.js';

function page(status, title, body) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Switchboard — CLI sign-in</title><style>
body{background:#0b0e14;color:#c9d1d9;font:14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;max-width:520px;margin:10vh auto;padding:0 20px}
h1{font-size:18px}strong{color:#fff}.code{font-size:30px;letter-spacing:3px;text-align:center;background:#11151f;border:1px solid #1e2430;border-radius:8px;padding:14px}
.danger{background:#3d1214;border:2px solid #f85149;border-radius:8px;padding:14px;color:#ffdcd7;font-size:16px}
form{display:flex;gap:10px;flex-wrap:wrap}button{font:inherit;color:#fff;background:#11151f;border:1px solid #6b7785;border-radius:6px;padding:9px 14px;cursor:pointer}
.allow{background:#2f81f7;border-color:#2f81f7}.danger~form .allow{background:#b62324;border-color:#f85149}
</style><h1>${title}</h1>${body}</html>`, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'same-origin',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'x-frame-options': 'DENY',
    },
  });
}
const refused = (status, why) => page(status, 'Nothing was authorized', `<p>${why}</p>`);
const gone = () => refused(404, 'This sign-in request has expired or was already answered. Run <code>switchboard login</code> again.');
// Bound to this session and this request.
const csrfFor = (request, state) => hash(`cli-login:${sessionToken(request)}:${state}`);

export async function cliLoginPage(request, env, url) {
  const row = await pendingCliLogin(env, url.searchParams.get('state') || '');
  if (!row) return gone();
  const session = await getSession(request, env);
  if (!session) {
    return new Response(null, { status: 302, headers: {
      location: `${url.origin}/auth/login?state=${encodeURIComponent('cli:' + row.state)}`, 'cache-control': 'no-store',
    } });
  }
  return page(200, 'A computer is asking to sign in to your account', `
<p>Approving lets that computer act as <strong>${escape(session.login)}</strong>, including opening a shell on your machines.</p>
${row.user_code ? `<p>Check that the terminal where you ran <code>switchboard login</code> shows this code:</p>
<p class="code">${escape(row.user_code)}</p>
<p>If it shows a different code, or you did not start this sign-in, choose Deny. Never approve a link someone sent you.</p>`
    : `<p class="danger">⚠ This request has no code to check, so we cannot confirm it comes from your computer.<br><br>
Older Switchboard CLIs and the desktop app do not show one. Approve only if you started this sign-in yourself, on your own computer, just now.
If someone sent you this link, choose Deny: approving would give them your machines.</p>`}
<form method="post" action="/cli/complete"><input type="hidden" name="state" value="${escape(row.state)}">
<input type="hidden" name="csrf" value="${await csrfFor(request, row.state)}">
<button name="decision" value="deny">Deny</button>
<button class="allow" name="decision" value="allow">${row.user_code ? 'The code matches — authorize' : 'I started this myself — authorize'}</button></form>`);
}

export async function cliLoginAnswer(request, env) {
  if (!sameOriginPost(request)) return refused(403, 'This answer did not come from the sign-in page.');
  const session = await getSession(request, env);
  if (!session) return refused(401, 'You are signed out. Open the link from your terminal again.');
  if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(request.headers.get('content-type') || '')) {
    return refused(415, 'Reload the sign-in page and try again.');
  }
  let fields;
  try { fields = await form(request); } catch (e) { return refused(e.status || 400, 'The answer could not be read.'); }
  const state = String(fields.get('state') || ''), decision = fields.get('decision');
  if (fields.get('csrf') !== await csrfFor(request, state)) {
    return refused(403, 'Your session changed since this page was opened. Open the link from your terminal again.');
  }
  if (decision === 'deny') {
    return await cliDeny(env, state) ? page(200, 'Sign-in denied', '<p>That computer was not given access.</p>') : gone();
  }
  if (decision !== 'allow') return refused(400, 'Choose authorize or deny.');
  return await cliComplete(env, state, { id: session.id, login: session.login })
    ? page(200, '✓ CLI authorized', '<p>Return to your terminal — it will continue automatically.</p>') : gone();
}
