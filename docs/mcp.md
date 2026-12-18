# Switchboard remote MCP / Switchboard 远程 MCP

Switchboard exposes the machines selected by a signed-in user as one remote MCP
server:

```text
https://shell.lfkdsk.org/mcp
```

It uses MCP Streamable HTTP and OAuth 2.1. The server is stateless: it does not
open a GET/SSE stream and does not require `Mcp-Session-Id`. It supports the
current `2026-07-28` stateless request format (`server/discover`, per-request
metadata and routing headers) and the initialization-based `2025-11-25`,
`2025-06-18`, and `2025-03-26` revisions used by existing hosted connectors.

## 中文快速配置

先在目标机器执行 `npx @switch-board/cli login`，保持 daemon 运行并允许 peer 访问。以下示例使用托管服务。自建部署请替换域名。Meta Muse 的实验性方案走 [HTTP API](muse.md)。

<a id="claudeai-自定义连接器"></a>

### Claude

1. 在 Claude 网页版、Desktop 或 Cowork 打开 **Customize → Connectors → Add → Custom → Web**，填入
   `https://shell.lfkdsk.org/mcp`。
2. 选择 OAuth 和 **Register automatically (DCR)**。Switchboard 会自动被发现、
   动态注册并打开 GitHub 登录/授权页。
3. 核对授权页上的连接器名称和回调域名；`nodes:read`、`fs:read` 默认勾选，
   `fs:write`、`exec` 必须手工勾选。再选择允许访问的机器。

Anthropic 当前文档给 hosted Claude 的固定回调 URI 是：

```text
https://claude.ai/api/mcp/auth_callback
```

Switchboard 的 DCR 接口接受这个 HTTPS URI。Claude Code 使用
`http://localhost:<port>/callback` 一类 loopback URI，也在允许范围内。

### Claude Code

在项目目录执行以下命令，然后在 Claude Code 里输入 `/mcp`，选择 Switchboard 完成授权。

```sh
claude mcp add --transport http switchboard https://shell.lfkdsk.org/mcp
```

首次测试只选一台机器，保留 `nodes:read`，取消 `fs:read`。请 Claude 调用
`list_machines`，核对返回的名称和在线状态。需要文件读取时再重新授权。

<a id="chatgpt-自定义连接器"></a>

### ChatGPT

也可以使用仓库里的 [ChatGPT 插件包](../integrations/chatgpt-plugin/README.md)。

1. 在 ChatGPT 的 connector/developer 设置中添加 MCP server URL
   `https://shell.lfkdsk.org/mcp`，选择 OAuth 自动发现/注册。
2. 完成 Switchboard 的 GitHub 登录与 scope/机器授权。
3. ChatGPT 管理页面显示的 redirect URI 始终是最终依据。Switchboard 实现了
   RFC 9207：metadata 中声明 `authorization_response_iss_parameter_supported`，
   且成功/拒绝回调都返回完全匹配的 `iss`。因此当前 ChatGPT 文档对应的稳定
   回调是：

```text
https://chatgpt.com/connector_platform_oauth_redirect
```

如果授权服务器不满足 RFC 9207，ChatGPT 会改用每个连接独立的
`https://chatgpt.com/connector/oauth/{callback_id}`。Switchboard 满足 RFC 9207，
同时 DCR 对任意合法 HTTPS callback 做精确登记，因此两种 URI 都能安全处理，
不会使用通配符匹配。

<a id="豆包-pioneer先锋版"></a>

### Pioneer

截至 2026-12-07，Pioneer 当前 Web 前端能配置 **Streamable HTTP**、
**Custom Headers** 和 **JWT Auth**，但没有发现 OAuth/DCR 流程；该结论来自当前
前端协议静态核对，尚未对真实 Pioneer 账号创建 connector 做写入验证。

使用 dashboard 的 **Create token for a connector**：

1. 填写连接器名，选择 scopes 和机器；读权限默认选中，写文件和执行命令默认关闭。
2. 创建后立即复制只显示一次的 opaque token。
3. 在 Pioneer 中选 **Streamable HTTP**，URL 填
   `https://shell.lfkdsk.org/mcp`，用 **Custom Headers** 增加：

   ```text
   Authorization: Bearer <shown-once-token>
   ```

不要选 JWT Auth：Switchboard 的手工 connector token 是高熵 opaque bearer token，
不是 JWT。Pioneer 会保存并代发这个 header；应把它视为敏感凭证，只给必要 scope
和机器，并在不用时立刻撤销。

## 权限、安全与撤销

| Scope | MCP tools | 默认选择 |
| --- | --- | --- |
| `nodes:read` | `list_machines` | 是 |
| `fs:read` | `fs_list`, `fs_stat`, `fs_read`, `fs_search` | 是 |
| `fs:write` | `fs_write` | 否 |
| `exec` | `exec` | 否 |

- `tools/list` 只返回 token scopes 覆盖的工具；直接调用未授权工具也会得到
  `isError` 的 `insufficient_scope`，不会绕过列表过滤。
- 授权记录保存机器 ID 快照。新增机器不会自动授权；删除、share 过期/撤销、
  host 的 peer 开关都会在每次调用时重新检查。
- OAuth access token 有效期 1 小时；refresh token 每次使用都会轮换，新 token
  有效 30 天。手工 connector token 有效 30 天且不能刷新。授权 code、access、
  refresh 和手工 token 在 D1 中都只保存 SHA-256 hash。
- `fs_*` 只能访问 daemon operator 配置的 roots，读取每次最多 1 MiB，写入最多
  5 MiB。`exec` 不是文件系统 sandbox；它以 daemon OS 用户权限运行，最长 600 秒，
  stdout/stderr 合计最多保留 1 MiB。
- 每个 `tools/call` 都写入现有审计表：时间、连接器自报名称、机器、操作、截断后的
  path/command、结果和耗时；不记录文件 body 或命令输出。
- 在 dashboard 的 **Authorized applications** 点 **Revoke** 会立即使该 grant 的
  access/refresh token 失效。已经通过鉴权并在目标机运行的请求不会被回溯取消。
  Claude/ChatGPT 侧断开 connector 不应替代 Switchboard 侧撤销。
- OAuth client 名称是 client 自报信息。授权页同时显示 callback host，并明确提示
  用户核对。Redirect URI 使用逐字精确匹配；DCR 只接受 HTTPS，开发工具例外允许
  `http://localhost` 和 `http://127.0.0.1`（任意端口）。注册按来源限流。

## Troubleshooting

| 现象 / Symptom | 检查步骤 |
| --- | --- |
| 浏览器打开地址返回 405 | 浏览器发出 GET。请用 MCP 客户端向 `/mcp` 发送 POST。 |
| 401 或授权过期 | 重新完成 OAuth 授权，或在客户端的凭证存储中替换已过期的手工 token。 |
| 机器列表为空 / Empty list | 检查 GitHub 账号、已选机器、共享有效期和主机的 peer 设置。新增的机器需要重新授权。 |
| 工具缺失或 403 | 对照[权限表](#权限安全与撤销)检查 scope。遇到 `peer_denied` 或 `node_forbidden` 时检查主机设置和机器授权。 |
| `node_offline` / `node_outdated` | 离线时启动目标 daemon。版本过旧时更新目标机上的 CLI 并重启 daemon。 |
| `path_forbidden` | 使用主机允许的根目录内的路径。相对路径从第一个根目录开始解析。 |

在 Dashboard 展开 **Recent application operations** 查看最近 100 条应用操作。
[审计说明](app-api.md#dashboard-and-audit)介绍了哪些请求会被记录，以及如何判断命令是否成功。

## 协议与端点

| Endpoint | Purpose |
| --- | --- |
| `POST /mcp` | JSON-RPC MCP requests; `GET /mcp` is `405` |
| `GET /.well-known/oauth-protected-resource` | RFC 9728 protected resource metadata |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 authorization server metadata |
| `POST /oauth/register` | RFC 7591 public-client DCR |
| `GET, POST /oauth/authorize` | Authorization code + PKCE S256 and consent |
| `POST /oauth/token` | Single-use code exchange and refresh rotation |
| `POST /oauth/revoke` | RFC 7009-style bearer credential revocation |

An unauthenticated MCP request returns `401` with:

```http
WWW-Authenticate: Bearer resource_metadata="https://shell.lfkdsk.org/.well-known/oauth-protected-resource", scope="nodes:read fs:read fs:write exec"
```

The authorization request must carry exactly
`resource=https://shell.lfkdsk.org/mcp`; code exchange requires the registered
`client_id`, exact `redirect_uri`, and the PKCE verifier. Authorization codes
expire after five minutes and are consumed atomically.

## English quick guide

- **Claude.ai:** add `https://shell.lfkdsk.org/mcp`, choose OAuth with automatic
  registration, then approve scopes and machines. Hosted Claude's documented
  callback is `https://claude.ai/api/mcp/auth_callback`.
- **Claude Code:** run the [setup command](#claude-code), then open `/mcp` to authenticate.
- **ChatGPT:** add the same MCP URL and use OAuth discovery/DCR. Switchboard
  supports RFC 9207 issuer identification, so the documented stable callback is
  `https://chatgpt.com/connector_platform_oauth_redirect`. ChatGPT's management
  UI remains the source of truth; its fallback form is
  `https://chatgpt.com/connector/oauth/{callback_id}`.
- **Doubao Pioneer:** OAuth support was not found in the current connector UI.
  Mint a dashboard connector token and configure Streamable HTTP plus the custom
  header `Authorization: Bearer <token>`. Use Custom Headers, not JWT Auth.
- Revoke any grant under **Authorized applications**. OAuth credentials are
  short-lived/rotated; stored secrets are hashes only; every tool call is audited.

## Sources checked

Claude setup checked on 2026-12-19. Other references checked on 2026-12-07.

- [Claude Code: connect to MCP servers](https://code.claude.com/docs/en/mcp)

- [Anthropic: Build an MCP server for Claude](https://claude.com/docs/connectors/building/index)
- [Claude Help: custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- [OpenAI: Authentication for plugin MCP servers](https://developers.openai.com/plugins/build/auth)
- MCP specification revision `2026-07-28`, plus the legacy revisions listed above.

Pioneer details are based on the connector fields in its current Web frontend
(`transport_type`, `headers`, `auth_types`; UI labels Streamable HTTP, Custom
Headers, and JWT Auth). They are marked separately because no public Pioneer
OAuth/callback documentation or live connector write verification was found.
