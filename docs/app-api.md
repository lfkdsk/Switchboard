# Switchboard application API

This adds a separate, revocable client credential for third-party applications. It
cannot register a daemon, authenticate `/ws`, call the agent `/api/nodes`, or
manage machine shares. Existing agent credentials and CLI login are unchanged.

## Authorization

1. The application server creates cryptographically random `state` and `verifier`
   (at least 24 characters; recommend 32 random bytes encoded as hex). Keep the
   verifier on that server. Compute its SHA-256 **lowercase hex** digest.
2. `POST /app/start` with JSON:

   ```json
   {"state":"<random 24–128 URL-safe characters>","verifier_hash":"<64 hex characters>","app":"fleet-web","return_to":"https://fleet.lfkdsk.org/chat/switchboard/callback","scopes":["nodes:read","fs:read","fs:write","exec"]}
   ```

   Returns `{ "login_url": "https://…/app-login?state=…" }`. State is unique,
   cannot be overwritten/reused, and expires in ten minutes. `app` is a display
   name supplied by the requester, not a verified application identity.
   `APP_RETURN_TO_ALLOWLIST` is a comma-separated list of **exact** callback URLs;
   the sole initial entry is the Fleet callback above. No wildcard, query, or
   subpath matching. No CORS is enabled; exchange is server-to-server.
3. Navigate the user's browser to `login_url`. Existing GitHub login returns to
   the consent page. Only requested `nodes:read` and `fs:read` are preselected;
   `fs:write` and `exec` require explicit selection. All currently owned/shared
   nodes are initially selected. The stored list is a snapshot: newly added
   nodes require a new authorization. Unchecking all machines grants no nodes.
4. The page POSTs `/app/complete` with a session-bound CSRF value and same-origin
   validation. Allow redirects with HTTP 302 to `return_to?state=…`; deny adds
   `&error=denied`. The caller must verify its expected state on the callback.
5. `POST /app/token {"state":"…","verifier":"…"}` returns:

   ```json
   {"access_token":"<opaque 64-character random hex>","token_type":"Bearer","expires_at":1234567890000,"scopes":["nodes:read","fs:read"],"nodes":["machine-id"]}
   ```

   Exchange is atomic and single-use, including concurrent exchanges. Only the
   token's SHA-256 hash is stored, in a table separate from agent credentials.
   Expiry is 30 days from exchange; timestamps are Unix milliseconds. There is
   no refresh token. Reauthorize to change scopes/machines or extend lifetime.

## API

Send `Authorization: Bearer <access_token>` on every request and JSON for POSTs.
All responses use `Cache-Control: no-store`. Token expiry/revocation, scope,
selected machines, live owner/share access, and node peer policy are checked on
**each** call. A share grants the existing Switchboard peer rights, narrowed by
this application's scopes and machine list. Share expiry/revocation cannot be
bypassed by an earlier application authorization.

| Route | Scope | Body / response |
| --- | --- | --- |
| `GET /api/v1/nodes` | `nodes:read` | `{nodes:[{id,name,online,os,shared}]}`; excludes peer-disabled nodes |
| `POST /api/v1/nodes/{id}/fs/list` | `fs:read` | `{path?,limit?}` → `{path,entries:[{name,type}],truncated}` |
| `POST /api/v1/nodes/{id}/fs/stat` | `fs:read` | `{path?}` → `{path,type,size,mtime_ms}` |
| `POST /api/v1/nodes/{id}/fs/read` | `fs:read` | `{path,offset?,length?}` → `{path,data,encoding:"base64",offset,bytes,size,eof}` |
| `POST /api/v1/nodes/{id}/fs/write` | `fs:write` | `{path,data,encoding?:"utf8"\|"base64"}` → `{path,bytes}`; replaces the file atomically |
| `POST /api/v1/nodes/{id}/fs/search` | `fs:read` | `{path?,glob?,content?,regex?,limit?}` → `{results:[{path}],truncated}` |
| `POST /api/v1/nodes/{id}/exec` | `exec` | `{cmd,cwd?,timeout?}` → `{stdout,stderr,exit_code,signal?,timed_out,truncated}` |
| `POST /api/v1/token/revoke` | any live token | `{}` → `{ok:true}`; revokes the calling token |

File operations use native Node filesystem APIs, never shell commands. Relative
paths and `~` resolve against the first configured filesystem root. By default,
the root is the daemon user's home. The **host operator** can set
`SWITCHBOARD_FS_ROOTS='["/srv/project","/home/user"]'` before starting the daemon.
Absolute paths must be within a root. Lexical `..`, NULs, out-of-root paths and
symlinks resolving outside roots are rejected. Search skips symlinks entirely.
There is no per-token root selector in this version. Host roots apply to file
operations; `exec` intentionally gives shell access with the daemon user's OS
permissions and is not a filesystem sandbox.

Limits:

- Read defaults to and is capped at 1 MiB per call; use `offset`/`length` to page.
  Only regular files can be read. Binary content is always base64.
- Write is capped at 5 MiB decoded. The parent must exist. A private temporary
  file is renamed into place; replacement mode is `0600`. No append or mkdir API.
- List defaults to 200 entries, maximum 1000. Ordering is filesystem order.
- Search is recursive; filename glob supports `*` and `?`, matching the basename.
  `content` is a UTF-8 substring, or a JavaScript regex when `regex:true`.
  Defaults: 100 matches; maximum 200, 10,000 visited entries, 1 MiB per searched
  file, 16 MiB total file bytes. Skipped oversized files mark `truncated`.
- File operations run in worker threads with a ten-second deadline, including
  regex evaluation; at most eight concurrent fs requests per daemon.
- Exec uses the existing non-PTY peer exec channel and configured shell, without
  login-shell mode. `cwd` defaults to the daemon user's home. `timeout` is in
  milliseconds, defaults to 30,000, maximum 600,000. Deadline kills the process
  group with SIGKILL on Unix; Windows uses `taskkill /T /F`. HTTP retains at most
  1 MiB combined stdout/stderr and reports `truncated`. Nonzero exit status is a
  normal result. This API cannot request detached jobs, stdin, or uploads.
- API JSON request size is capped at 7 MiB, including base64/JSON overhead.

Errors have `{error:"code"}`. Examples: `invalid_token` (401),
`insufficient_scope`, `node_forbidden`, `peer_denied` (403), `node_outdated` (426),
`path_forbidden`, `invalid_range`, `write_too_large`, `fs_timeout`, native OS
codes such as `ENOENT`, `node_offline`, `node_timeout`, `node_disconnected`.
Other node-operation errors currently return 400. An unavailable/old node that
cannot answer capability negotiation within five seconds returns `node_outdated`.
Upgrade and restart its CLI; filesystem operations require `fs-v1`, and exec
requires `exec-timeout-v1`; both require `account-sessions-v1`.

## Dashboard and audit

The dashboard shows authorized applications with expiry, scopes and Revoke, plus
the latest 100 operations. Use Refresh to reload these sections. The supporting
session-only endpoints are `GET /api/apps`, `GET /api/apps/audit`, and same-origin
`POST /api/apps/revoke {"id":"…"}`. A client token cannot use these endpoints.

Each `/api/v1/` request records timestamp, authenticated account/application (null
for failed authentication), machine, operation, a maximum 256-character
path/command summary, result, and elapsed milliseconds. File bodies and command
output are not logged. Command summaries may contain sensitive arguments; audit
is visible only to the calling account. The server records authentication failures
but does not show anonymous failures in a user's dashboard.

## Migrations and release steps (not executed by this task)

1. Review and merge the change using the repository release process. For local
   validation use `npm ci`, `npm ci --prefix cli`, and `npm test` (Node 22).
2. Apply `migrations/0007_add_app_tokens.sql`, then
   `migrations/0008_mcp_oauth.sql`, for installations managing historical SQL
   files manually. The corresponding Wrangler/CI ledger files are
   `deploy-migrations/0003_add_app_tokens.sql` and
   `deploy-migrations/0004_mcp_oauth.sql`. Use one migration path, not both.
   Fresh installations can use the synchronized `schema.sql`.
3. Existing production CI applies `deploy-migrations/` before publishing the
   Worker. An operator-approved release must apply this migration first, then
   publish the Worker/assets with `APP_RETURN_TO_ALLOWLIST` set appropriately.
   This task does not run deployment commands or modify a remote database.
4. Distribute the updated CLI and restart participating daemons; choose the host
   filesystem roots and keep peer enabled. Deploying only the Worker returns
   `node_outdated` for operations on old CLIs. Existing CLI/terminal clients remain
   compatible. Package publishing/version bump is a release-operator step.
5. Smoke-test browser consent, read, explicit write/exec selection, rejection,
   and revoke. Rollback can restore the previous Worker/CLI without dropping the
   additive tables. Keep client-token data private; do not copy it to agent tokens.

## Known limits and validation

- Revocation/expiry prevents subsequent authentication immediately. A client-token
  revoke does not cancel an operation that already passed authorization. Share
  revocation closes that account's existing relay sockets through existing logic.
- This legacy `/app/*` authorization flow still issues one 30-day access token
  without refresh. Remote MCP clients should use the OAuth 2.1 flow documented
  in `docs/mcp.md`; there is still no per-command approval UI or per-token root
  selector, so clients should confirm write/exec calls as appropriate.
- Root canonicalization and no-follow file opens reject ordinary traversal and
  symlink escapes. This is not an OS sandbox against a hostile local process
  concurrently replacing parent directories; isolate the daemon user at the OS
  level when that threat matters. Filesystem workers can leave a temporary file
  if terminated during a write; the target is replaced only by the rename.
- State tombstones, revoked credentials and audit records are retained. No
  automatic retention job is installed. Plan operator-managed retention; deleting
  state tombstones allows those old state strings to be registered again.
- Local tests exercise real SQL, atomic exchange, consent and policy failures,
  temporary-directory native fs, process-group timeout, output limits and a real
  Miniflare Worker/D1/Circuit round trip. That round trip uses a simulated daemon
  protocol endpoint with the actual filesystem handler. Windows tree-kill and a
  live browser OAuth round trip are not exercised on this Linux host.

The checked-in `docs/findings/app-api-test.tap` contains the final `npm test` result.
