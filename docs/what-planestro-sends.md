# What planestro sends

planestro has no telemetry, no analytics and no crash reporting. It has no server of its own to send
anything to. A build from source sends nothing that you did not configure.

Everything that leaves your machine goes through a tool you installed and logged in to yourself:

| What | When | Where it goes |
| --- | --- | --- |
| `git` | fetch, push and worktree work in your code repository; `git.auto_push` for the planning repository | the remotes you configured |
| `gh` | pull requests, CI runs, runners, issues you import | GitHub, as your `gh` login |
| `claude` / the Claude Agent SDK | each turn and orchestrator wake: the prompt, the item's text, the files the agent reads | Anthropic, as your Claude Code login |
| `codex` | each turn routed to Codex | OpenAI, as your Codex login |
| MCP servers | the tool calls an agent makes to a server you added; for one that signs in with OAuth, also the sign-in itself (metadata lookups, a client registration naming `planestro` and its loopback redirect, the code and refresh-token exchanges) | that server and the authorization server it names (https only) |
| Notification commands | `notifications.on_merge`, `on_needs_you`, `on_usage_pause` | whatever the command you wrote does |
| Other planestro servers | the Projects page reads `/api/state` from the other instances on this machine | `127.0.0.1` |
| Feedback issues | only with `feedback.issue_repo` set (off by default), when you press **File as issue** on one of the orchestrator's notes about planestro in the Console: `gh` searches that repo's recent issues for the note, then files the note's text as an issue there, with its item id, the project's name and a hidden marker | GitHub, the repo you named, as your `gh` login |
| Self-update | only with `update.channel: main-green` (off by default): `git fetch` of the planestro checkout and `gh` reads of its CI | GitHub |

Your items, prompts, questions and attachments stay in your planning repository, and the journal
stays on disk beside it (it is not versioned). They reach a provider only as part of a turn's
prompt, and reach a remote only if you push the planning repository somewhere.

The web UI loads nothing from the internet: no fonts, scripts or images from elsewhere, and its
Content-Security-Policy refuses them. A Markdown image that points off the machine is shown as a
link, not loaded. See [SECURITY.md](../SECURITY.md) for who can reach the UI itself.
