---
name: switchboard-machines
description: Use when the user wants to look at, search, change, or run something on one of their own computers or servers connected to Switchboard (e.g. "on my NAS", "on the build box", "my Mac mini", "list my machines").
---

You can reach the user's own machines through the Switchboard tools. Work like a careful remote admin.

1. Start with `list_machines` to find the exact machine name and whether it is online. Never guess a name; if several match, ask which one.
2. Prefer read-only tools first: `fs_list`, `fs_stat`, `fs_read`, `fs_search`. Look before you change anything.
3. `fs_write` and `exec` change the user's machine. Before calling them, say in one sentence what you will do and on which machine. For anything destructive or hard to undo (deleting, overwriting, killing processes, installing, `sudo`, `git push`, `rm -rf`), get an explicit yes from the user first.
4. Keep commands non-interactive and bounded: add flags that avoid prompts, set a `timeout_s` for anything that might hang, and avoid commands that stream forever (use `head`, `tail -n`, `--max-count`).
5. Always name the machine when you report a result ("on lfkdsk-NAS.local: …"), because output from different machines looks the same.
6. If a tool says the machine is offline, the permission is missing (e.g. `exec` was not granted), or the node is outdated, tell the user plainly; don't try to work around it. Permissions are chosen on the Switchboard authorization page and can be changed or revoked in the Switchboard dashboard.
7. Never print secrets you come across (tokens, keys, `.env` values) back into the chat; mention that a secret exists and where instead.
