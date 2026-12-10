# Switchboard for ChatGPT

A ChatGPT plugin that connects ChatGPT to Switchboard's remote MCP server (`https://shell.lfkdsk.org/mcp`, OAuth 2.1 with dynamic client registration). ChatGPT can then list your machines, read and search files, and — only where you granted it on the authorization page — write files or run commands. Grants are per machine and per permission, every call is audited, and you revoke them under **Authorized applications** in the dashboard.

## Layout

| Path | What |
|---|---|
| `upload/plugin.json`, `upload/mcp.json` | Portable Agent Plugins manifests (root of the upload ZIP) |
| `desktop/.codex-plugin/plugin.json`, `desktop/.mcp.json` | ChatGPT desktop / Codex layout |
| `skills/switchboard-machines/SKILL.md` | How ChatGPT should use the tools (read before writing, confirm destructive commands, name the machine) |
| `assets/` | Icons rendered from `docs/logo.svg`; `icon-dialog.png` is the <10 KB icon for the manual "Add custom MCP server" dialog |

Keep both manifest sets in step — `node integrations/chatgpt-plugin/build.mjs` and `npm test` fail if name, version, description, display text, MCP URL or auth differ, or if anything looks like a secret.

## Build

```sh
node integrations/chatgpt-plugin/build.mjs      # -> integrations/chatgpt-plugin/dist/*.zip
integrations/chatgpt-plugin/render-icons.sh     # after changing docs/logo.svg
```

## Install

- **ChatGPT web, plugin ZIP upload** (where your account offers it): upload `switchboard-chatgpt-upload.zip`.
- **ChatGPT desktop**: install `switchboard-chatgpt-desktop.zip`.
- **No upload option**: ChatGPT → Plugins → + → *Add custom MCP server*: name `Switchboard`, server URL `https://shell.lfkdsk.org/mcp`, authentication OAuth (leave the advanced settings to auto-discovery), icon `assets/icon-dialog.png`, then *Create as a plugin*.

Either way ChatGPT then sends you through GitHub sign-in and Switchboard's consent page: check the redirect host is `chatgpt.com`, start with one machine and read-only scopes.

## 中文说明

这是把 ChatGPT 接到 Switchboard 远程 MCP 的插件包。改文案、图标或 skill 后运行 `build.mjs` 重新打包；网页能上传压缩包就传 `upload` 那个，桌面 App 用 `desktop` 那个，都不行就在「添加自定义 MCP 服务器」里手填地址，图标用 `assets/icon-dialog.png`。授权页先只勾一台机器、只读权限；随时可在 dashboard 的 Authorized applications 撤销。
