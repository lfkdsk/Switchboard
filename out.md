# Fleet 7416 交付报告：Switchboard 远程 MCP + OAuth 2.1

## 结论

本任务已在 `fleet/task-7416` 工作树完成实现与本地验证，基线为
`origin/feat/app-grant-api` 的 `40fc3ff`。没有部署 Worker、没有访问远程 D1、
没有推送分支。

交付内容包括：

- `POST /mcp` 的无状态 Streamable HTTP MCP server；支持当前
  `2026-07-28` 请求格式，以及 hosted connector 仍在使用的
  `2025-11-25`、`2025-06-18`、`2025-03-26` initialize 流程。
- 同源 OAuth 2.1 authorization server：RFC 9728/8414 metadata、RFC 7591
  DCR、PKCE S256 authorization code、RFC 8707 resource indicator、refresh
  rotation、RFC 9207 `iss`、token revoke。
- scope + machine 双重授权、dashboard grant 列表/撤销、逐次审计，以及给不支持
  OAuth 的 connector 使用的 shown-once 手工 scoped token。
- 两条 D1 迁移路径、双语 connector 文档、单元测试，以及 Wrangler + local D1 +
  真实临时 CLI daemon 的端到端脚本和脱敏 transcript。

## 设计选择

### 为什么手写 OAuth，而不是 `@cloudflare/workers-oauth-provider`

采用了小型、D1-backed 的手写实现。7396 已经有 D1 中的 app grant、token hash、
dashboard revoke 和 audit 模型；直接扩展它可以让 OAuth grant 与旧 app/manual token
共享同一套机器授权和调用路径。`@cloudflare/workers-oauth-provider` 会引入 KV 和另一套
grant/token 生命周期，部署绑定、迁移和 dashboard 合并都会更复杂。

本实现没有新增 runtime dependency。旧的 `app_logins` / `client_tokens` 保持兼容；
OAuth client、authorization request 和可轮换 grant 分别进入 `oauth_clients`、
`oauth_authorizations`、`oauth_grants`。authorization code、access token、refresh token
和手工 connector token 在 D1 中均只保存 SHA-256 hash。

### MCP transport 与兼容性

`/mcp` 是无状态 JSON response transport，不创建 `Mcp-Session-Id`，也不提供
server-initiated SSE；因此 `GET /mcp` 明确返回 `405`。当前协议使用
`server/discover` 和逐请求 protocol/method/tool headers；旧 revision 保留
`initialize`、`notifications/initialized`、`tools/list`、`tools/call` 和 `ping`。

工具调用复用 7396 的 `/api/v1/nodes/*`、`machineAccess`、peer policy 和
`nodeRequest`，没有另建一条绕过既有授权的 relay 通道：

| Scope | MCP tools | 默认同意 |
| --- | --- | --- |
| `nodes:read` | `list_machines` | 是 |
| `fs:read` | `fs_list`, `fs_stat`, `fs_read`, `fs_search` | 是 |
| `fs:write` | `fs_write` | 否 |
| `exec` | `exec` | 否 |

`tools/list` 会过滤未授权工具，直接越权调用仍返回 `isError`。机器列表是授权时的
快照，但每次调用还会重新检查当前 ownership/share、share expiry/revoke、node peer
开关和 daemon capability。旧 daemon 会得到 `node_outdated`，不会降级绕过。

### OAuth 安全边界

- DCR 只接受 public client（`token_endpoint_auth_method=none`）。Redirect URI 必须是
  HTTPS；开发工具仅例外允许 `http://localhost` / `http://127.0.0.1`，并逐字精确匹配。
- `resource` 必须且只能是 `https://shell.lfkdsk.org/mcp`（本地测试对应显式 loopback
  origin）。Authorization code 有效 5 分钟、单次消费，并绑定 client、redirect URI、
  resource 和 PKCE verifier。
- Access token 有效 1 小时。Refresh token 每次使用都会原子轮换，旧 refresh 与旧
  access 同时失效；新 refresh 的有效期为 30 天。Dashboard revoke 会使整条 grant
  的 access/refresh 都失效。
- Consent 同时显示 self-declared `client_name` 和 redirect host；页面明确提示名称
  不代表已验证身份。读 scope 默认勾选，写/执行必须显式选择。
- DCR 按 Cloudflare 来源 IP bucket 限流。`MCP_PUBLIC_ORIGIN` 只接受 HTTPS，或本地
  loopback HTTP；错误的非 loopback HTTP 配置会回退到生产 HTTPS origin。
- 本地 GitHub 替代登录只有在 `DEV_SESSION_BYPASS=1` 且 Worker 看到的 request host
  是 loopback 时才存在；缺任一条件均返回 404。Wrangler 本地运行还需显式
  `--host localhost`，避免生产 custom-domain route 改写 request URL。

## 端点

| Endpoint | 功能 |
| --- | --- |
| `POST /mcp` | MCP JSON-RPC；未认证时返回带 RFC 9728 metadata URL 的 Bearer challenge |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 resource metadata |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 authorization-server metadata |
| `POST /oauth/register` | RFC 7591 public-client DCR |
| `GET, POST /oauth/authorize` | GitHub session、consent、PKCE code、allow/deny |
| `POST /oauth/token` | authorization-code exchange 或 refresh rotation |
| `POST /oauth/revoke` | 按 access/refresh credential 撤销整条 OAuth grant |
| `POST /api/apps/manual` | dashboard 创建 shown-once 手工 connector token |
| `GET /api/apps` | 合并显示 legacy/manual 与 OAuth grants |
| `POST /api/apps/revoke` | 当前用户撤销 grant |
| `GET /api/apps/audit` | 最近 100 条应用/MCP 操作 |

## Connector 配置

### Claude.ai

在 **Customize → Connectors → Add custom connector** 中填写：

```text
https://shell.lfkdsk.org/mcp
```

选择 OAuth + automatic registration，随后核对 consent 上的名称、回调 host、scope
和机器。Anthropic 当前文档中的 hosted Claude callback 是：

```text
https://claude.ai/api/mcp/auth_callback
```

Claude Code 的 `http://localhost:<port>/callback` loopback redirect 也被允许。

### ChatGPT

在 connector/developer 设置中使用相同 MCP URL，并让客户端做 OAuth discovery + DCR。
Switchboard 声明并实际返回 RFC 9207 issuer identification，因此当前 OpenAI 文档对应
的稳定 callback 是：

```text
https://chatgpt.com/connector_platform_oauth_redirect
```

没有 RFC 9207 时 ChatGPT 使用：

```text
https://chatgpt.com/connector/oauth/{callback_id}
```

DCR 会精确登记客户端实际提交的合法 HTTPS URI，两种形式都不需要通配符。ChatGPT
管理页实际显示的 redirect URI 应始终作为最终依据。

### 豆包 Pioneer（先锋版）

截至 2026-12-07，当前前端协议能看到 **Streamable HTTP**、**Custom Headers**、
**JWT Auth**，但没有找到 OAuth/DCR；也没有使用真实 Pioneer 账号创建 connector，
因此此结论保持限定，不把“未发现”写成“明确不支持”。

在 Switchboard dashboard 点击 **Create token for a connector**，选择最小 scope 和
机器并复制只显示一次的 token。Pioneer 选择 Streamable HTTP，URL 使用
`https://shell.lfkdsk.org/mcp`，Custom Headers 添加：

```text
Authorization: Bearer <shown-once-token>
```

不要选择 JWT Auth；该 token 是 opaque bearer token，不是 JWT。不用时在
Switchboard 的 **Authorized applications** 中撤销。

## 验证结果

### 自动化测试

安装依赖后运行：

```bash
npm ci
npm ci --prefix cli
npm test
```

最终完整结果见提交前验证记录：154 tests、154 pass、0 fail。新增覆盖包括 metadata、
DCR redirect/rate limit、PKCE、code 并发单次消费、refresh rotation/replay、三种 revoke
路径、hash-only persistence、consent、dev bypass 双门禁、WWW-Authenticate、协议协商、
scope-filtered tools、annotations、offline/outdated/error、audit 和未知工具审计。

### 本地真实链路

运行：

```bash
SWITCHBOARD_LOCAL_E2E=1 node tests/e2e/mcp-oauth-local.mjs
```

脚本使用全新 local D1、`wrangler dev --host localhost`、临时 HOME 和真实
`cli/index.js login`/daemon，完成：

1. local schema → 显式 loopback dev session → CLI login handshake；
2. daemon 以 peer-enabled throwaway node 上线；
3. DCR → consent（`nodes:read fs:read exec` + 单台临时 node）→ PKCE token；
4. code replay 拒绝、legacy initialize、current `server/discover`、scope-filtered
   `tools/list`；
5. `list_machines`、`fs_list ~`、真实 daemon 执行 `echo ok`；
6. audit 带 connector 名称；refresh rotation 后旧 refresh 拒绝；
7. dashboard list + revoke；新 access 返回 `401` + RFC 9728 challenge，refresh 返回
   `invalid_grant`。

命令退出 0。Transcript 已脱敏，位于
`artifacts/task-7416/e2e-run/transcript.txt`。临时 D1、HOME、agent credential 和 daemon
状态均在 `/tmp` 中清理，没有使用用户现有的 Switchboard 登录或 daemon。

另外直接抓取当前 Claude/OpenAI 文档，确认 Claude callback、三个 legacy MCP revision、
ChatGPT stable/fallback callback 和 RFC 9207 条件仍与 `docs/mcp.md` 一致。

## 上线步骤（本任务未执行）

1. Review 本分支并合并；在干净的 Node 22 环境重新执行 `npm ci`、
   `npm ci --prefix cli`、`npm test`。
2. **先迁移、后部署。** 当前生产使用 Wrangler migration ledger：

   ```bash
   npx wrangler d1 migrations apply switchboard_db --remote
   ```

   这会应用 `deploy-migrations/0004_mcp_oauth.sql`。只有不使用 Wrangler ledger 的旧安装
   才手工执行 `migrations/0008_mcp_oauth.sql`；两条路径不要重复使用。建议先备份/导出
   D1 并确认 migration list。
3. 部署 Worker + assets：

   ```bash
   npx wrangler deploy
   curl --fail --silent --show-error https://shell.lfkdsk.org/healthz
   ```

   仓库现有 `worker-deploy.yml` 会在 push `main` 后按相同顺序自动测试、迁移、部署、
   health check。确认 production Environment 的 Cloudflare secrets 可用；生产默认 origin
   已是 `https://shell.lfkdsk.org`，不要把 `MCP_PUBLIC_ORIGIN` 设成非 HTTPS 地址。
4. 发布包含 `fs-v1`、`exec-timeout-v1` 和 600 秒 deadline 的 CLI 版本，并在每台参与
   node 升级、重启：

   ```bash
   npm install -g @switch-board/cli@<released-version>
   systemctl --user restart switchboard.service   # Linux service 安装
   ```

   交互式 daemon、macOS/Windows app 需要按各自发布流程更新并重启。只部署 Worker 而
   不升级 node 会对这些工具调用返回 `node_outdated`。
5. 上线 smoke：依次检查两份 well-known metadata、无 token 的 `/mcp` 401 challenge、
   Claude/ChatGPT DCR + consent、只读调用、显式 exec、dashboard audit/revoke 和 revoke
   后 401。Pioneer 首次应由真实账号手工验证 Custom Headers 保存/发送行为。

## 已知边界

- revoke/expiry 阻止后续认证，但不会倒退取消已经通过鉴权并在 node 上执行的命令。
- `exec` 以 daemon OS 用户身份执行，不是 filesystem sandbox；只应授予受信 connector。
- OAuth client、authorization tombstone、revoked grant 和 audit 当前没有自动 retention job。
- MCP transport 不提供 server-initiated notification/SSE；本任务需求中的 hosted connector
  调用不依赖它。
- Pioneer 仅完成当前前端协议静态核对和 Switchboard 手工 token 端到端验证，尚缺真实
  Pioneer 账号的 connector 写入验证。
