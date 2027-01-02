# planestro

[![CI](https://github.com/gravesisme/planestro/actions/workflows/ci.yml/badge.svg)](https://github.com/gravesisme/planestro/actions/workflows/ci.yml)

**Your backlog, shipped by agents — with you at the decision points.**
Local-first planning and agent orchestration for a solo developer: a web app,
an API, anything that lives in a git repository on GitHub with GitHub Actions
for CI ([what it works with](#what-it-works-with)). Write an item in
markdown; [Claude Code](https://claude.com/claude-code) or Codex plans it; Claude Code or
the [Codex CLI](https://developers.openai.com/codex/cli) implements it; planestro
does everything mechanical in between.

**Queue** an item and planestro turns it into a plan you approve, an
implementation on its own branch and worktree, a pull request, a CI wait, a
rebase when the base moves on, a merge and a cleanup. Models do the thinking;
deterministic code does git, GitHub and CI. When an agent needs you — a plan to
approve, a permission, a question — its session is parked and the item turns
red. Answer whenever, even after a restart, and the same conversation resumes.

![A bug fix waiting on plan approval: approve and implement, or say what should change](docs/img/item.png)

- **Parallel work without babysitting.** Several items in flight, each in its
  own worktree. A merge queue syncs each branch with the base and waits for
  green CI, so they land one after another on a base that stays green.
- **Pick the agent per item.** Claude or Codex can plan, implement, and orchestrate; Claude remains the default. An orchestrator session reviews plans, handles a second
  red CI run or a rebase conflict, and brings you only what needs you.
- **Nothing lives only in a conversation.** Items are markdown files in a
  git-versioned data dir, and every turn is rebuilt from them: kill the
  process, rotate the session, and nothing is lost.
- **Releases beside the backlog.** Each version's release notes, its store
  copy (counted against the store's limits) and the items it shipped.

**[Read the manual →](docs/README.md)**

It is used daily to build [Hurricane Harrison](https://hurricaneharrison.com),
a game on the App Store: several agents in parallel worktrees, every change
through a reviewed plan, a pull request and green CI — including
[features split across two agents](#features-split-across-two-agents), where
Codex draws the art and Claude writes the code that uses it.

## Run the sample — no repo, GitHub or agent login

```sh
git clone --branch main https://github.com/gravesisme/planestro && cd planestro
npm install && npm run build
npm run sample          # http://127.0.0.1:4310
```

On a fresh clone the install and build take a few minutes.

`sample` builds a fictional project (*tidepool*, a tide-times CLI) with a full
backlog — finished work with its history, a reviewed piece of art, a bug with
repro notes, two epics, an icebox, prompt templates for both agents — and
serves it with the engine in **dry-run**. Git, GitHub and both agents are the
in-memory fakes the test suite drives, so the whole lifecycle really runs:

1. Drag a card from **NOT YET SUBMITTED** to **QUEUED**. A worktree is
   "created" and a plan appears; the card turns red: it needs you.
2. Open it, read the plan, **Approve & implement**.
3. Watch it open a PR, wait for CI, merge, clean up and land in **Done**. The
   Console tab shows every `Would …` the real engine would have run.

4. For one feature split across two agents, open the **Tide chart view**
   epic → **plan the breakdown**, and follow
   [features split across two agents](#features-split-across-two-agents) below.

`npm run sample -- --reset` rebuilds it from scratch.

## Features split across two agents

Each model in `planestro.yml` carries a one-line description of what it is
for. Write one epic, and the selected planner proposes the children, routes each
to the model whose description fits, and wires which waits on which. Code
checks the list (known implementers, no cycles) before you ever see it; you
edit it and approve. The children land on the epic's integration branch and
ship as one pull request.

The sample shows the case this was built for, pictures *and* code: raster art
routed to a Codex model that can generate images, the code that uses it to
Claude, waiting for the art.

![One feature on the board: two art children drawn by Codex wait for a look, the code children wait for the art, the epic counts 0/4](docs/img/board.png)

![Six frames from the sample: the epic, its proposed breakdown, art waiting for review on the board, the review, the code child starting once the art merged, everything in Done](docs/img/walkthrough.gif)

![The proposed breakdown: two Codex art children, two Claude code children that wait on them](docs/img/breakdown.png)

Codex draws in its own worktree and commits. The pull request goes through sync
and CI like any other — then, instead of merging, it **parks for your eye**:
before/after thumbnails from git, approve, or send it back to the same Codex
thread with a note and a pasted screenshot.

![An art item waiting for review: the image the branch added, on a checkerboard](docs/img/review.png)

Only when the art has merged do the code children start — their worktrees cut
from a branch that already holds the PNGs, their prompts listing exactly which
files were delivered. Then the epic lands as one pull request.
[The walkthrough →](docs/mixed-agent-epics.md)

The two agents are trusted differently, and the tool says so: a Claude worker
asks before anything unusual (a per-command policy, parked permission requests);
a Codex worker runs in a sandbox that confines writes to its worktree and temp
and blocks network access. With app-server, a command needing approval parks
for your decision; an approval grants that exact command once.
[Agents →](docs/agents.md)

## Why it is built this way

The interesting part is not that an LLM writes code; it is everything around
it that has to be boring and correct. The rules the codebase is held to (the
full list, with reasons, is in [`CLAUDE.md`](CLAUDE.md)):

- **Files are the truth.** One markdown file per item (YAML frontmatter +
  `# Description`, `# Notes`, `# Plan`, `# Activity`), a prompt library,
  small attachments and an NDJSON journal, in a git-versioned *data dir* with
  meaningful commits (`TD-6: approve plan`). Readable, greppable and editable
  without the tool.
- **Don't ask an LLM what a state machine can know.** Git, worktrees, GitHub,
  CI polling, transitions, persistence, cleanup and scheduling are code.
  The models plan, implement and make judgment calls — they never poll.
- **No process ever waits on a human.** Plan approval, a permission prompt or
  an agent's question parks the session: the request is persisted, the turn
  ends, the process exits, and the UI shows **NEEDS YOU**. Your answer resumes
  the same conversation — after a restart, too.
- **Claude is never the sole holder of anything needed to recover.** Every
  turn is rendered from persisted state; a reconciler cross-checks that state
  against the real world at startup and converges crash leftovers.
- **Destructive operations require positive evidence.** Nothing is deleted
  because state says it should be safe: cleanup needs a fresh fetch, the PR
  reported merged, and the tip proven reachable from the base. Ambiguity
  blocks with a reason; it never deletes.
- **Dry-run and a big red lever.** `engine.mode: dry-run` logs `Would …`
  instead of acting, and **PAUSE AUTOMATION** stops everything new after the
  current safe operation, across restarts.
- **Project-neutral.** A project is `{code_repo, data_dir}`. The data dir can
  live anywhere — for example an orphan branch of the code repo checked out as
  a nested worktree, so planning history never touches the code's branches.

See [Switching providers](docs/switching-providers.md) for continuing paused work in either direction, preserved decisions, token budgets, and a Codex-only setup without Claude installed.

## Lifecycle

```
NOT_YET_SUBMITTED → QUEUED → PLAN_IN_PROGRESS → PLAN_READY → IN_PROGRESS → IN_REVIEW → MERGED → FINISHED
                                  (planner)     (you approve)  (implementer)   (rebase, CI, merge)  (cleanup)
```

`ICEBOX` holds ideas; `blocked` / `awaiting` are orthogonal flags, so an item
never loses its phase when it needs you. Epics own a `feature/<slug>`
integration branch for chained children; items driven by something else
(another agent, a colleague) are watched rather than run. **Close as done**
finishes an item whose work landed some other way, without a PR.

An orchestrator session (a separate, freely rotated Claude or Codex conversation) wakes
on the ambiguous events — a plan to review, a second red CI run, a conflict —
and can instruct workers or escalate to you; it never owns state.

## Using it on your own project

```sh
npm install && npm run build
npm run planestro -- init ../myproject-planning --repo ../myproject --name "My Project" --prefix MP
npm run planestro -- check ../myproject-planning --preflight
npm start -- ../myproject-planning --open     # http://127.0.0.1:4300
```

Pick the agent once: Claude by default, or add `--provider codex` to `init` and Codex plans,
implements and orchestrates, with no Claude installed
([Codex-only setup](docs/switching-providers.md#codex-only-setup)). Mixing both, item by item,
is set up later in Settings → Models.

### What it works with

| | Supported | Not supported |
|---|---|---|
| Version control | git | anything else |
| Code host | GitHub (github.com) | GitLab, Bitbucket, GitHub Enterprise Server |
| CI | GitHub Actions; a local check command stands in when Actions cannot run (`ci.mode: github-or-local`) | other CI services |
| Agents | Claude Code, the Codex CLI | other agent CLIs |

Your code has to be a repository on github.com: planestro opens, reads and merges
pull requests and reads CI runs there, through the GitHub CLI. Planning, the board
and the sample need none of it, but a real item stops before its pull request
anywhere else. `init` says so when your `origin` is on another host, and `check
--preflight` fails on it.

Requirements: Node 24, git (with a `user.name` and `user.email`), the GitHub CLI
(`gh`, authenticated), and an agent CLI for each runner your models use: Claude
Code (`claude`, logged in), the Codex CLI (`codex`, logged in), or both. `check
--preflight` above checks the ones the project uses on this machine, with no model
call, and prints the repair for anything missing. macOS is where planestro is used
day to day; Linux runs its CI; Windows is untried.

`init` makes the planning folder a git repository of its own when it is not one
already, and commits the seed files: that history is the audit trail. Keep any
remote you push it to private. If `origin/HEAD` is not set in your code repo, it
takes the branch checked out and says so; pass `--default-branch` to choose.

The engine starts in `dry-run`; once you have watched a dry run against your repo,
set `engine.mode` to `live` in Settings, then stop the server (Ctrl+C) and start it
again: the mode is read at startup. Work is real only once the header says **Live**,
not **Dry-run**.

planestro is MIT-licensed. `npm install` — even for the no-login sample — also installs
Anthropic's `@anthropic-ai/claude-agent-sdk`, which is not MIT: it is © Anthropic PBC under
Anthropic's own terms (see its README and
https://code.claude.com/docs/en/legal-and-compliance), and planestro does not redistribute it.
planestro runs the agents on your own Claude Code or Codex login.
Project rules come from your repo's own `CLAUDE.md` / `AGENTS.md`; planestro
adds nothing project-specific.

`serve --watch` is for working on planestro itself: web source changes rebuild
the UI and open pages reload; server changes restart it between agent turns
(automation is paused until running turns finish, then resumed).

### Running it in the background

`serve` runs in the foreground. For a server that should keep running after
the terminal (or the Claude Code session) that started it is gone, use `start`:

```sh
npm run planestro -- start ../myproject-planning --port 4300
npm run planestro -- status
npm run planestro -- stop ../myproject-planning
```

- **`start [data_dir] [--port N] [--host H] [--watch]`** runs `serve` in a
  session of its own, logging to `<data_dir>/.planestro/serve.log`. It returns
  once the server answers, after reconciling items against their branches and
  worktrees, and prints the URL, the log path and any corrections. A server
  started as a Claude Code background task is killed at that task's time cap,
  along with the worker turns it is driving. A server from `start` is not. If
  the data dir's own server is already up on that port, `start` prints it and
  exits 0, so a wrapper script can run it every time. It refuses (and says what
  holds it) the same data dir on another port, a data dir another planestro
  holds, and a port something else listens on. It never stops or takes over
  another server. A data-dir lock whose pid now runs something unrelated is stale,
  and `start` removes it.
- **`stop <data_dir> | --port N | --all`** sends SIGTERM to the server's whole
  process group (npm, tsx, the server, and a `--watch` supervisor with whatever
  child it last restarted), then SIGKILL after 15 s. With no argument it stops
  the data dir in the current directory, and refuses rather than guessing when
  there is none. A server started some other way is found by its port or its
  data-dir lock and stopped on its own, never by its group, which may be a shell's.
  Anything that is not `planestro serve` is left alone.
- **`status [data_dir]`** lists every running instance on the machine (data
  dir, URL, pid and process group, uptime, log) and drops records whose process
  has gone.

Each instance is recorded in its data dir (`.planestro/instance.json`), with a
pointer in `~/.planestro/instances/`, so several projects can run side by side
on different ports, and stopping one never reaches another. A `--watch` instance
restarts whenever planestro's own source changes, so **editing or pulling the
planestro checkout restarts every instance on the machine that was started from
it with `--watch`**. A restart stays in the same process group, so `stop` still
catches it.

A consumer repo's scripts can be one line each. From a repo whose backlog is its
`planning/` directory, with planestro checked out beside it:

```sh
npm --prefix ../planestro run -s planestro -- start "$PWD/planning" --port 4300
npm --prefix ../planestro run -s planestro -- stop "$PWD/planning"
```

### The backlog from any MCP client

A running server also serves the backlog over MCP at `/mcp` (streamable HTTP).
It has three read-only tools, and more that write only when the project opts
in:

- `get_state`: the project, engine mode and pause, counts by status, and what
  is running, queued, blocked, waiting for you, waiting for review and open as a
  PR. It also lists the planestro instances running on the machine, from
  `planestro start`'s records.
- `list_items`: one summary line per item, filtered by `status`, `epic` (its
  children), `queued` or text `q`.
- `get_item`: one item in full.
- `list_notes`: the orchestrator's notes about planestro (the Console's
  Planestro feedback) and what became of each; `open` for the ones nothing
  was done with.
- `list_questions`: the orchestrator's question cards for the user (`Q-<n>`),
  open ones by default, each with its summary, recommendation and thread.
- `list_releases` and `get_release`: the release pages; one in full lists every
  section with its text, its character count, its limit and whether it carries
  forward.
- `create_item`, `edit_item`, `attach_file` and `mark_note`: with `operator_mcp.allow_writes:
  true` in `planestro.yml` (off by default). `create_item` files a new item
  (title, description, kind, category, priority, attachments) to Not yet submitted, marked
  `created_by: operator_mcp`; `edit_item` changes an item's title, category,
  priority, release, epic, dependencies, Description or Notes; `attach_file`
  puts files on an existing item; `mark_note` records the issues a note became,
  or handled with none. None of them starts, holds or merges work.
  `edit_release`, under the same opt-in, sets a release's title, date, tag and the
  text of any section by name, each replaced whole; a text over its section's limit
  is refused. Marking a release released or cancelled also needs
  `operator_mcp.allow_decisions` and your own words.
  With `operator_mcp.allow_models: true` (its own opt-in, off by default),
  `create_item` and `edit_item` also take `planner` and `implementer`: a model
  the project defines, changed as the item's model picker does. Off, a call
  naming one is refused and says where the setting is.
  `attachments` (#555) is up to 8 `{path, name?}` (or `{data, name}`, base64):
  PNG, JPEG, WebP, GIF or PDF, checked by name and contents, within
  `attachments.image_max_bytes` (pictures) or `managed_max_bytes`; never a
  symlink or a path with `..`. Each is copied into the item's attachments, so it
  shows on the item page and its planner and worker see it. The plugin's bridge
  reads a path on the session's machine and sends the bytes, so it works against
  a server elsewhere; the server reads a `path` itself only for a request from
  its own machine.
- Item actions, with `operator_mcp.allow_actions: true` (a separate opt-in,
  off by default, so filing items never grants acting on them): `unblock_item` (id, message, fresh),
  `send_message`, `answer_question` (each question to its answer),
  `answer_question_card` (the user's answer to a question card `Q-<n>`: posted
  in its thread, which wakes the orchestrator, or with `close` recorded as its
  resolution), `answer_decision` (an option's label and/or words),
  `answer_audition` (the user's picks per role), `answer_review_choice` (the user's pick
  between the options a held review asks them to choose from), `decide_permission` (deny; allow once only with
  `operator_mcp.allow_permissions`, never an allow rule), `sync_item`,
  `rerun_ci` and `file_note` (a note filed as an issue in
  `feedback.issue_repo`). Each takes the engine path the board's button does,
  and its Activity line says `[operator]`, not `[user]`.
  A card option that carries an action (file an item, submit one), an
  audition's picks and the pick on a review's choice cards are the user's own taps: `answer_decision`,
  `answer_audition` and `answer_review_choice` take them only with `operator_mcp.allow_card_actions: true`
  (its own opt-in, off by default), for a session relaying the user's word, which each requires in `word`.
  planestro then performs the card's action exactly as the tap would, with the
  tap's refusals. Off, the refusal says where the setting is.
- Decisions, with `operator_mcp.allow_decisions: true` (a third opt-in, off by
  default): `approve_plan` (notes, hold), `reject_plan`, `discard_item`,
  `close_as_done`, `set_hold` and `release_hold`, each as the board makes it
  and recorded as `[operator]`.
  Approving an epic-shaped plan as one item and deleting a remote branch on a
  discard stay on the board, and merges are always planestro's.
- Submitting and moving, with `operator_mcp.allow_submit: true` (a fourth
  opt-in, off by default): `submit_item` (a worker item is queued for
  planning, an epic has its breakdown planned) and `move_item` (`icebox` for an
  item that has not started, `backlog` from the Icebox or Queued, `top`,
  `bottom`, `before`/`after` another), each as the board does it and recorded
  as `[operator]`. With `allow_writes` too, a session you ask to "file it and
  queue it" does exactly that, through the endpoint.

Register it once per project, at **user scope**, under a name of its own.
`planestro status` prints each instance's MCP URL:

```sh
claude mcp add --scope user --transport http planestro-myproject http://127.0.0.1:4300/mcp
codex mcp add planestro-myproject --url http://127.0.0.1:4300/mcp
```

This is for you and your own sessions, never for planestro's workers, which
never touch planning state. Claude workers and the orchestrator run with
`strictMcpConfig`, so they load no user-scope or `.mcp.json` servers, and Codex
workers run with `--ignore-user-config`. A model whose `mcp` list names a
server pointing at a running planestro's `/mcp` is stopped (`mcp_missing`)
rather than given it. Tests pin all three. Don't add the endpoint to a project's
checked-in `.mcp.json`: your own sessions in that repo would get it, and
`strictMcpConfig` is the only thing between it and a worker.

### The Claude Code plugin

This repository is also a Claude Code plugin marketplace. Its `planestro` plugin
adds the `/planestro` skill and registers the operator MCP server above:

```sh
claude plugin marketplace add gravesisme/planestro
claude plugin install planestro@planestro
```

Or, inside Claude Code, `/plugin marketplace add gravesisme/planestro` and then
`/plugin install planestro@planestro`.

- `/planestro` (or `/planestro status`) summarizes the current project's
  backlog: what needs you, what's blocked and why, what's waiting for review,
  running or queued, and open PRs with their CI. It also lists the other running
  instances. Outside a project it summarizes every running instance.
- `/planestro start [--port N --host H --watch]` and `/planestro stop` run in
  the foreground. Use your repo's `start-planestro.sh` / `stop-planestro.sh`
  when it has them, else `planestro start` / `stop` on its data dir. Without a
  wrapper, `start` needs a port and asks you for one rather than picking one.
- `/planestro item <ID>` shows one item, from whichever running instance has
  that id prefix.

The skill runs only when you type it (`disable-model-invocation`), so it costs
no context until then, and it never changes planestro's state. It finds the data
dir from the current directory (`planestro.yml`, or `planning/planestro.yml` in
the repo or its main checkout from a linked worktree), or from `PLANESTRO_DATA_DIR`.
It runs the CLI from `PLANESTRO_DIR`, else the checkout the plugin was installed
from, else `../planestro` beside the repo. That checkout needs `npm install`. The registered MCP
server is a small stdio bridge (`scripts/mcp-proxy.mjs`) to the operator endpoint of
the session's own project: it finds the data dir the same way and reads the URL
from `<data dir>/.planestro/instance.json`, and refuses a server on that port that
serves another project. So a session in each repo reaches its own backlog, whatever
port it runs on; `PLANESTRO_URL`, when set, overrides it. Install
the plugin at **user scope** (the default): workers load project settings, and a
project-scope install would put the skill in front of them too.

If a Claude Code session shows `plugin:planestro:planestro` as failed (planestro
was down when the session tried it), the tools stay gone for that session until
you run `/mcp reconnect plugin:planestro:planestro`. `serve --watch` keeps the
port open across its own restarts, so those no longer cause it.

> **The web UI has no login on this machine.** It binds to `127.0.0.1` by default and
> can start agents that edit and push code. Requests from other websites and
> DNS-rebinding tricks are refused. With `--host 0.0.0.0` (or `lan_access`) another
> device must be paired first (`planestro pair`, then `/pair` on the device), and
> pairing is plain HTTP: only do that on a network you trust. See [SECURITY.md](SECURITY.md).

### Authentication and billing

planestro is a tool for your own workstation, and it runs on the logins you
already have: Claude sessions use whatever `claude` is signed in as, Codex turns
whatever `codex` is. It has no login of its own and never takes a model API key;
`ANTHROPIC_API_KEY` and the Bedrock/Vertex switches in its environment are
dropped from every session, so usage always comes out of your plans. The dollars it counts are API-price estimates,
a yardstick for budgets, not charges. Access to the machine is the access
control: see [SECURITY.md](SECURITY.md). There is no telemetry; everything that
leaves the machine is listed in [What planestro sends](docs/what-planestro-sends.md).

### What agents may do

Claude workers run with a permission policy (`packages/server/src/engine/policy.ts`):
pushes, PR operations and anything touching the base or release branches are
denied outright — integration is planestro's job, not the agent's — an allow
list covers the routine, and everything else parks as a permission request you
answer in the UI. Codex workers run in the Codex sandbox instead, and cannot
push either. Per-item budgets cap spend (`budget_usd_per_item`, and turns and
tokens for Codex).

## Layout

```
packages/shared   schema, item/prompt/release file codecs, ranks, transitions, placeholders
packages/server   store (atomic writes, journal, semantic commits), engine (ports,
                  policy, lifecycle, reconciler, orchestrator, SDK session port),
                  Hono API + WebSocket, CLI, the sample project
packages/web      React + Vite UI: board, item, sessions, releases, prompts, console, settings
docs/             the manual (start at docs/README.md); spike records in docs/notes/
spikes/           the runnable Phase 0 spike
```

The engine talks to the world only through four ports (git, GitHub, processes,
agents — Claude and Codex behind one contract). Live ports shell out; dry-run ports are an in-memory world. That seam
is why `npm test` can drive the real lifecycle — CI red then fixed, a rebase
conflict handed to the session, parked questions and permissions, a restart in
the middle of a turn, crash markers left on disk — with no network. The full suite
takes about 4–6 minutes locally and about 7 on CI's hosted runner.

```sh
npm test            # vitest
npm run typecheck
```

## Data dir editing rules

Hand-edit freely while planestro is not running — it commits your edits as
`manual: …` at startup. While it runs, planestro is the only writer; worker
sessions never touch the files either: they use the `submit_plan`, `add_note`,
`append_activity`, `report_done` and `report_blocked` tools instead. Schema
changes ship as migrations (`planestro migrate <data_dir>`); an older dir
opens read-only until you run it, a newer one until you upgrade the tool.

## Status

A working tool built for one person's workflow, shared as-is. Developed and
used on macOS; Linux runs the test suite in CI; Windows is untried. One project
per server process. The Claude Code and Agent SDK versions it was validated
against are pinned in `packages/server/src/compat.ts`, and it warns when the
installed CLI has drifted.

## License

[MIT](LICENSE)
