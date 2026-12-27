/**
 * Switchboard relay — Cloudflare Worker entry + router.
 *
 * Two access modes:
 *   - anonymous: /ws?role=…&token=<secret>      (token is the credential)
 *   - bound:     /ws?role=…&machine=<id>        (account-gated)
 *       daemon  → header x-switchboard-agent: <agent token>  (→ account)
 *       browser → sb_session cookie             (→ account; owner or grantee)
 *                 …or the same agent token, which is how one of your machines
 *                 dials an owned/shared target (peer mode; target opts in).
 *
 * HTTP: GitHub-OAuth sessions (/auth/*), the CLI-login handshake (/cli/*),
 * the dashboard API (/api/*), the CLI's own node list (/api/nodes), and static
 * assets (the frontend in ./public).
 */

import { handleApp } from "./app-api.js";
import { handleMcp } from "./mcp.js";
import { cliLoginAnswer, cliLoginPage } from "./cli-login.js";
import { handleOAuth } from "./oauth.js";
import { Circuit } from "./circuit.js";
import { guardUpgrade } from "./upgrade-guard.js";
import { handleLogin, handleSession, handleDevSession, handleLogout, getSession, isJson, json, readFields, sameOriginPost } from "./auth.js";
import {
  cliStart, cliPoll,
  listMachines, listSharedWithMe, listReachableMachines, deleteMachine,
  verifyAgentToken, registerMachine, machineAccess,
  createShareCode, redeemShareCode, revokeGrant, listGrants,
} from "./registry.js";

export { Circuit };

const MIN_TOKEN_LEN = 24;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p === "/mcp") return handleMcp(request, env);
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp" ||
        p === "/.well-known/oauth-authorization-server" || p.startsWith("/oauth/")) return handleOAuth(request, env);
    if (p === "/app-login" || p.startsWith("/app/") || p.startsWith("/api/v1/") || p === "/api/apps" || p.startsWith("/api/apps/")) return handleApp(request, env);

    if (p === "/ws") {
      return guardUpgrade(() => routeWebSocket(request, env, url), {
        role: url.searchParams.get("role"), machine: url.searchParams.get("machine"),
      });
    }
    if (p === "/healthz") return new Response("ok\n", { headers: { "content-type": "text/plain" } });

    // Every POST below that acts on, or sets, the session cookie. SameSite does
    // not separate sibling subdomains, so the browser's own Origin must.
    // (/api/nodes takes an agent token, never the cookie.)
    if (request.method === "POST" &&
        ((p.startsWith("/api/") && p !== "/api/nodes") || p === "/auth/session" || p === "/auth/logout")) {
      if (!sameOriginPost(request)) return json({ error: "invalid origin" }, 403);
      if (p !== "/auth/logout" && !isJson(request)) return json({ error: "content-type must be application/json" }, 415);
    }

    // ---- auth / session ----
    if (p === "/auth/login") return handleLogin(url);
    if (p === "/auth/session" && request.method === "POST") return handleSession(request, env);
    if (p === "/auth/dev-session") return handleDevSession(request, env);
    if (p === "/auth/logout" && request.method === "POST") return handleLogout();
    if (p === "/auth/me") {
      const s = await getSession(request, env);
      return json(s ? { id: s.id, login: s.login } : { login: null });
    }

    // ---- CLI-login handshake ----
    if (p === "/cli/start" && request.method === "POST") {
      const b = await readFields(request, ["state", "verifier_hash"]);
      if (b instanceof Response) return b;
      const login = await cliStart(env, b.state, b.verifier_hash, b.show_code === true);
      if (!login) return json({ error: "state already used" }, 409);
      return json(login.code ? { ok: true, code: login.code } : { ok: true });
    }
    if (p === "/cli-login" && request.method === "GET") return cliLoginPage(request, env, url);
    if (p === "/cli/complete" && request.method === "POST") return cliLoginAnswer(request, env);
    if (p === "/cli/poll") {
      const state = url.searchParams.get("state");
      const verifier = url.searchParams.get("verifier");
      if (!state || !verifier) return json({ error: "missing state/verifier" }, 400);
      return json(await cliPoll(env, state, verifier));
    }

    // ---- dashboard API ----
    if (p === "/api/machines") {
      const s = await getSession(request, env);
      if (!s) return json({ error: "not signed in" }, 401);
      return json({ machines: await listMachines(env, s.id) });
    }
    if (p === "/api/machines/delete" && request.method === "POST") {
      const s = await getSession(request, env);
      if (!s) return json({ error: "not signed in" }, 401);
      const b = await readFields(request, ["machine_id"]);
      if (b instanceof Response) return b;
      const grants = await listGrants(env, b.machine_id, s.id);
      const r = await deleteMachine(env, b.machine_id, s.id);
      if (r.ok) {
        // "Offline" is judged by heartbeat age, so a host that was only asleep
        // can still hold a live circuit with grantees attached to it.
        for (const grant of grants || []) await disconnectGrantedAccount(env, b.machine_id, grant.grantee_id);
        return json({ ok: true });
      }
      return r.reason === "online"
        ? json({ error: "machine is online" }, 409)
        : json({ error: "not found" }, 404);
    }
    if (p === "/api/machines/shared") {
      const s = await getSession(request, env);
      if (!s) return json({ error: "not signed in" }, 401);
      return json({ machines: await listSharedWithMe(env, s.id) });
    }
    if (p === "/api/machines/grants") {
      const s = await getSession(request, env);
      if (!s) return json({ error: "not signed in" }, 401);
      const machineId = url.searchParams.get("machine_id");
      if (!machineId) return json({ error: "missing machine_id" }, 400);
      const grants = await listGrants(env, machineId, s.id);
      return grants ? json({ grants }) : json({ error: "not found" }, 404);
    }
    if (p === "/api/share-codes" && request.method === "POST") {
      const s = await getSession(request, env);
      if (!s) return json({ error: "not signed in" }, 401);
      const b = await readFields(request, ["machine_id"]);
      if (b instanceof Response) return b;
      const r = await createShareCode(env, b.machine_id, s.id, b.expires_at ?? null);
      if (r.ok) return json({ ok: true, share: r.share }, 200, { "cache-control": "no-store" });
      if (r.reason === "bad-expiry") return json({ error: "expires_at must be a future timestamp" }, 400);
      return json({ error: "not found" }, 404);
    }
    if (p === "/api/share-codes/redeem" && request.method === "POST") {
      const s = await getSession(request, env);
      if (!s) return json({ error: "not signed in" }, 401);
      const b = await readFields(request, ["code"]);
      if (b instanceof Response) return b;
      const r = await redeemShareCode(env, b.code, { id: s.id, login: s.login });
      if (r.ok) {
        // Sockets carry the deadline they were admitted with; hand them the new one.
        await notifyCircuit(env, r.grant.machine_id, "__grant", s.id, r.grant.expires_at);
        return json({ ok: true, grant: r.grant });
      }
      if (r.reason === "self") return json({ error: "you already own this machine" }, 400);
      return json({ error: "invalid or expired code" }, 404);
    }
    if (p === "/api/machines/revoke" && request.method === "POST") {
      const s = await getSession(request, env);
      if (!s) return json({ error: "not signed in" }, 401);
      const b = await readFields(request, ["machine_id", "grantee_id"]);
      if (b instanceof Response) return b;
      const granteeId = b.grantee_id;
      const r = await revokeGrant(env, b.machine_id, granteeId, s.id);
      if (!r.ok) return json({ error: "not found" }, 404);
      // The database is authoritative for every future connection. Also close
      // this account's existing granted sockets so revoke means now, not after
      // their current terminal happens to disconnect.
      const disconnected = await disconnectGrantedAccount(env, b.machine_id, granteeId);
      return json({ ok: true, disconnected });
    }

    // ---- the CLI's view of the account ----
    // Same list as /api/machines, but authenticated with the agent token a
    // machine already holds instead of a browser session — this is how a host
    // discovers its siblings without a human at a keyboard. `online` is decided
    // here rather than by the caller: the relay's clock wrote last_seen, and a
    // machine comparing it against its own would fold in every bit of skew.
    if (p === "/api/nodes") {
      const account = await verifyAgentToken(env, request.headers.get("x-switchboard-agent"));
      if (!account) return json({ error: "invalid or missing agent token" }, 401);
      // `now` travels with the rows for the same reason: "last seen 3m ago" is
      // only true if it's measured against the clock that stamped last_seen.
      return json({ login: account.login, now: Date.now(), nodes: await listReachableMachines(env, account.id) });
    }

    // ---- static assets (frontend) ----
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response("not found\n", { status: 404 });
  },
};

async function notifyCircuit(env, machineId, action, accountId, expiresAt = null) {
  const headers = { "x-switchboard-account": accountId };
  if (expiresAt != null) headers["x-switchboard-expires"] = String(expiresAt);
  try {
    const stub = env.CIRCUIT.get(env.CIRCUIT.idFromName("m:" + machineId));
    const response = await stub.fetch(new Request("https://switchboard.internal/" + action, { method: "POST", headers }));
    if (response.ok) return await response.json();
  } catch {
    // D1 already holds the decision, so reconnects still get it right. A DO
    // delivery failure must not roll the durable decision back.
  }
  return null;
}

async function disconnectGrantedAccount(env, machineId, accountId) {
  return Number((await notifyCircuit(env, machineId, "__revoke", accountId))?.closed) || 0;
}

function withBrowserAccess(request, accountId, access, peer = false) {
  const r = new Request(request);
  if (peer) r.headers.set("x-switchboard-peer", "1");
  else r.headers.delete("x-switchboard-peer");
  r.headers.set("x-switchboard-account", accountId);
  r.headers.set("x-switchboard-access", access.via);
  if (access.expiresAt != null) r.headers.set("x-switchboard-expires", String(access.expiresAt));
  else r.headers.delete("x-switchboard-expires");
  return r;
}

async function routeWebSocket(request, env, url) {
  if (request.headers.get("Upgrade") !== "websocket") {
    return new Response("expected a WebSocket upgrade\n", { status: 426 });
  }
  const role = url.searchParams.get("role");
  if (role !== "daemon" && role !== "browser") {
    return new Response("role must be 'daemon' or 'browser'\n", { status: 400 });
  }

  const machineId = url.searchParams.get("machine");
  if (machineId) {
    // ---- bound (account) mode ----
    const agentToken = request.headers.get("x-switchboard-agent");
    if (role === "daemon") {
      const account = await verifyAgentToken(env, agentToken);
      if (!account) return new Response("invalid or missing agent token\n", { status: 401 });
      const ok = await registerMachine(
        env, machineId, account,
        url.searchParams.get("name") || "",
        url.searchParams.get("peer") === "1",
        url.searchParams.get("platform") || null,
        url.searchParams.get("arch") || null,
      );
      if (!ok) return new Response("machine is owned by another account\n", { status: 403 });
      request = withBrowserAccess(request, account.id, { via: "owner", expiresAt: null });
    } else {
      // A client is a signed-in browser or an account's agent token. Both may
      // use owned machines and explicit live grants. Software connections still
      // require the target daemon's peer opt-in; browser terminals do not.
      const peer = agentToken ? await verifyAgentToken(env, agentToken) : null;
      if (agentToken && !peer) return new Response("invalid agent token\n", { status: 401 });
      // A cookie rides along on any page's socket; an agent token does not.
      if (!peer && !sameOriginPost(request)) return new Response("invalid origin\n", { status: 403 });
      const s = peer || (await getSession(request, env));
      if (!s) return new Response("not signed in\n", { status: 401 });
      const target = await machineAccess(env, machineId, s.id);
      if (!target) return new Response("you don't have access to this machine\n", { status: 403 });
      if (peer && !target.peer) {
        return new Response(
          "that machine does not accept peer connections\n" +
            "(restart its daemon without SWITCHBOARD_PEER=0 to allow it)\n",
          { status: 403 },
        );
      }
      request = withBrowserAccess(request, s.id, target, !!peer);
    }
    return env.CIRCUIT.get(env.CIRCUIT.idFromName("m:" + machineId)).fetch(request);
  }

  // ---- anonymous (token) mode ----
  const token = url.searchParams.get("token") || "";
  if (token.length < MIN_TOKEN_LEN) {
    return new Response(`token must be at least ${MIN_TOKEN_LEN} characters\n`, { status: 400 });
  }
  return env.CIRCUIT.get(env.CIRCUIT.idFromName("t:" + token)).fetch(request);
}
