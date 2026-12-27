/**
 * Sessions + GitHub identity for Switchboard.
 *
 * Browser auth reuses the shared lfkdsk-auth broker (GitHub OAuth at
 * auth.lfkdsk.org). After the broker hands the frontend a GitHub token, the
 * frontend POSTs it to /auth/session; we verify it against GitHub's /user API
 * and mint an HMAC-signed session cookie scoped to this origin.
 */

const COOKIE = "sb_session";
const SESSION_TTL = 7 * 24 * 3600; // seconds
const GITHUB_CLIENT_ID = "Ov23liCg29llKxJ7b0jv"; // public; same OAuth app as lfkdsk-auth
const AUTH_CALLBACK = "https://auth.lfkdsk.org/shell/callback";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function b64url(bytes) {
  let s = "";
  const a = new Uint8Array(bytes);
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlBytes(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return a;
}
async function hmacKey(secret) {
  return crypto.subtle.importKey("raw", enc.encode(secret || "dev-secret"),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signSession(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(body));
  return body + "." + b64url(sig);
}
export async function verifySession(token, secret) {
  if (!token) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let signature;
  try { signature = b64urlBytes(sig); } catch { return null; }
  const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret), signature, enc.encode(body));
  if (!ok) return null;
  let p;
  try { p = JSON.parse(dec.decode(b64urlBytes(body))); } catch { return null; }
  if (!p.exp || p.exp < Math.floor(Date.now() / 1000)) return null;
  return p; // { id, login, exp }
}

function getCookie(request, name) {
  const h = request.headers.get("Cookie") || "";
  for (const part of h.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > -1 && part.slice(0, i) === name) {
      try { return decodeURIComponent(part.slice(i + 1)); } catch { return null; }
    }
  }
  return null;
}
export const sessionToken = (request) => getCookie(request, COOKIE);
export function getSession(request, env) {
  return verifySession(sessionToken(request), env.SESSION_SECRET);
}
function sessionCookie(token) {
  return [`${COOKIE}=${token}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax", `Max-Age=${SESSION_TTL}`].join("; ");
}
function clearCookie() {
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
}

export async function githubUser(token) {
  if (!token) return null;
  let r;
  try {
    r = await fetch("https://api.github.com/user", {
      headers: {
        authorization: "Bearer " + token,
        "user-agent": "switchboard",
        accept: "application/vnd.github+json",
      },
    });
  } catch { return null; }
  if (!r.ok) return null;
  const u = await r.json();
  if (!u || u.id == null) return null;
  return { id: String(u.id), login: u.login };
}

// GET /auth/login → bounce to GitHub authorize (via the lfkdsk-auth callback).
export function handleLogin(url) {
  const state = url.searchParams.get("state") || "";
  const auth = new URL("https://github.com/login/oauth/authorize");
  auth.searchParams.set("client_id", GITHUB_CLIENT_ID);
  auth.searchParams.set("redirect_uri", AUTH_CALLBACK);
  auth.searchParams.set("scope", "read:user");
  if (state) auth.searchParams.set("state", state);
  return new Response(null, { status: 302, headers: { Location: auth.toString() } });
}

// Dashboard and login bodies are a few short fields. Returns the object, or a
// ready 400/413 response; `fields` must all be non-empty strings.
const MAX_JSON_BODY = 64 * 1024;
export async function readFields(request, fields) {
  const reader = request.body?.getReader();
  const decoder = new TextDecoder();
  let size = 0, text = "";
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_JSON_BODY) {
      await reader.cancel();
      return json({ error: "request body is too large" }, 413);
    }
    text += decoder.decode(value, { stream: true });
  }
  let body;
  try { body = JSON.parse(text + decoder.decode()); } catch { return json({ error: "bad json" }, 400); }
  const missing = fields.filter((field) => typeof body?.[field] !== "string" || !body[field]);
  return missing.length ? json({ error: "missing " + missing.join("/") }, 400) : body;
}

// POST /auth/session { github_token } → verify + set cookie.
export async function handleSession(request, env) {
  const body = await readFields(request, ["github_token"]);
  if (body instanceof Response) return body;
  const gh = await githubUser(body.github_token);
  if (!gh) return json({ error: "invalid github token" }, 401);
  const token = await signSession(
    { id: gh.id, login: gh.login, exp: Math.floor(Date.now() / 1000) + SESSION_TTL },
    env.SESSION_SECRET,
  );
  return json({ id: gh.id, login: gh.login }, 200, { "set-cookie": sessionCookie(token) });
}

// Local end-to-end tests cannot automate the shared GitHub broker. This route
// is deliberately unreachable unless both gates hold: an explicit dev-only
// binding and a loopback request URL. Setting the binding in production is not
// sufficient, and a localhost request without the binding is also refused.
export async function handleDevSession(request, env) {
  const host = new URL(request.url).hostname;
  const loopback = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (env.DEV_SESSION_BYPASS !== "1" || !loopback) return json({ error: "not_found" }, 404);
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  let body = {};
  try { body = await request.json(); } catch {}
  const id = String(env.DEV_SESSION_ACCOUNT_ID || body.id || "switchboard-dev");
  const login = String(env.DEV_SESSION_ACCOUNT_LOGIN || body.login || "switchboard-dev");
  if (!id || id.length > 100 || !login || login.length > 100) return json({ error: "invalid_identity" }, 400);
  const token = await signSession(
    { id, login, exp: Math.floor(Date.now() / 1000) + SESSION_TTL },
    env.SESSION_SECRET,
  );
  return json({ id, login, dev_only: true }, 200, { "set-cookie": sessionCookie(token), "cache-control": "no-store" });
}

export function handleLogout() {
  return json({ ok: true }, 200, { "set-cookie": clearCookie() });
}

// A same-origin form POST normally carries Origin: <this origin>. Browsers send "null" instead
// when the page's referrer policy is no-referrer (Fetch spec) and in a few privacy modes; accept
// that only when the browser itself vouches the request is same-origin. The CSRF token is still
// checked by the caller.
export function sameOriginPost(request) {
  const origin = request.headers.get('origin');
  if (origin === new URL(request.url).origin) return true;
  return origin === 'null' && request.headers.get('sec-fetch-site') === 'same-origin';
}

export function isJson(request) {
  return /^application\/json\s*(;|$)/i.test(request.headers.get('content-type') || '');
}

// CSP form-action for a consent page. Chrome applies form-action to the redirect that follows a
// form submit, so 'self' alone silently blocks the 302 back to the client (ChatGPT, Fleet, …) and
// the user ends up resubmitting an already-approved request. Allow exactly the client's origin.
export function consentFormAction(redirectUrl) {
  try {
    const u = new URL(redirectUrl);
    const loopback = u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    if (u.protocol === 'https:' || loopback) return `form-action 'self' ${u.origin}`;
  } catch {}
  return "form-action 'self'";
}
