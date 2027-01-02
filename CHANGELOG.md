# Changelog

## 1.5.0 — 2027-01-01

### Fixed

- A branch or item name that starts with `hold-` is no longer read as a merge hold the plan states (#631): the pull
  request was held for a hold nobody asked for.
- An answer to a worker's parked question can rebase its branch first (#639): `answer_question` takes `sync_first`, and
  the wake that follows your answer names it for a parked question instead of `unblock_item`, which refuses an item that
  is not blocked. The answer reaches the session whether or not the rebase went through.
- An evaluator warning now reaches someone before the merge (#634). A `warn` finding wakes the orchestrator once per
  check, as a `problem` does (`evaluator.wake_on_warn`, on by default; `info` never wakes). Warnings and problems still
  standing when a pull request merges are said in the item's Activity, journaled, handed to the orchestrator with the
  merge, and stay listed on the finished item. The evaluator no longer reports what a CI check decides, and a value, check
  or file the plan said stays that the diff changes or removes is a `problem`. Nothing waits for any of it: the evaluator
  is still advisory.
- A `claude_bin` older than Claude Code 2.1.326 keeps its MCP servers under the current Agent SDK (#646): planestro reads
  the binary's version and hands the servers over the way that version expects, and `planestro check --preflight` says
  so with the repair (update it, or set `claude_bin: bundled`).
- A board card for a blocked item the orchestrator turned into a decision is amber, not red (#626): red now means a stop
  nobody has turned into a question.

### Added

- A held pull request says what it asks of you (#623): a **Your review** card leads the quick view and the item page with
  the hold's reason, your last note, the worker's summary, the parts still open and the hand-off's pictures, with
  **Approve & merge** and **Send back** on it.
- A hand-off that asks you to choose carries the choice (#624): the worker's `report_done` takes `ask` (a question and 2
  to 6 options, each with the pictures that show it), shown as choice cards on the review. When a held hand-off reads as
  a choice with none filed, the orchestrator may file one from the item's attachments. Only you pick; the pick goes to
  the session as a message and the pull request stays held. A Codex exec worker files one in its final message (#627),
  and with `operator_mcp.allow_card_actions` a supervising session can relay your pick with `answer_review_choice`
  (#628).
- An allow rule the orchestrator keeps granting is offered to you once, as a question (#622): when a kind of command's
  worktree rule would have saved several permission parks, none of its kind was ever denied and it does not install,
  remove or edit, the question's **Add this rule** adds it from the machine running planestro. It is never added
  otherwise.
- Operator MCP: a supervising session can read and edit release pages (#640). `list_releases` and `get_release` read
  them; `edit_release` (with `operator_mcp.allow_writes`) replaces sections by name; marking one released or cancelled
  also needs `allow_decisions` and your word. The release page lists its recent changes and who made them.
- What planestro works with is said before you start (#636, #637): git, GitHub on github.com and GitHub Actions. The
  README has a "What it works with" section, `planestro init` and `planestro check --preflight` say when a project's
  remote is another host, and the host's name and addresses are built in one place for a later one to be added.

### Changed

- Dependencies (#614, #646): the Claude Agent SDK is 0.3.336, with Hono, `ws`, Vite, Vitest and Playwright at their
  current minor versions; this clears the `ws`, `@hono/node-server` and `cross-spawn` advisories.

## 1.4.0 — 2026-12-07

### Fixed

- A grep filter whose quoted pattern holds `.*` no longer parks a command the rules allow (#615):
  `godot --headless … | grep -vE "^WARNING: .*leaked" | tail -30` asked for a ruling every time under a
  `Bash(godot --headless*)@worktree` rule, because `.*` was read as a glob that could reach `..`. A word quoted whole is
  text; one a shell would glob, or one handed to another shell (`sh -c`, `xargs`, `find -exec`), is judged as before.
- `unblock_item` with `sync_first` and a message on an item in review rebases its branch before the session resumes
  (#617), pushed with a lease. When it cannot (a conflict, uncommitted changes), the session still gets the message, and
  both it and the orchestrator are told the branch was not rebased.
- The local CI gate (`ci.mode: github-or-local`) waits its turn in the heavy-run line when `heavy_runs` is on, and
  `rerun_ci` runs it again for a head it found red (#616): once per head from the orchestrator, as for a GitHub run.
- Settings → models can set "Only you approve its plans" (#612): the Add and Edit dialogs had no control for
  `user_approves_plans`, so a row made there for a paid MCP server let the orchestrator approve its plans with no budget
  of yours. A row's first MCP server now ticks it, the row shows "you approve its plans", and a row with a server but
  without it says that the orchestrator may approve its plans.
- The evaluator no longer reports your own later decisions as beyond scope (#610). It is now shown what the item's
  Activity recorded after the plan was approved (your decision-card answers, messages and audition picks, approval notes,
  and what the orchestrator told the worker when it unblocked it) and judges the diff against the latest of them; it
  still reports a diff that goes against one. While a message or a saved turn waits for the session it does not check,
  since that diff is about to change.
- MCP budget: a call the server answered with an error is no longer counted (#598): it is handed back, at most as many
  as the cap; a timeout or a lost connection stays counted. The worker is told beside the error, and after 3 failures in
  a row its next call is refused once, in words, so a batch is not sent into the same failure.
- Plan approval: the MCP budget field is filled when the plan states its budget as a heading or a numbered step (#600),
  the planner is told the exact line to write, and a number the orchestrator names for a plan that is yours to approve
  is offered in the field.
- A queued `run_heavy` says it is queued (#597): Activity and `runners_busy` show what it waits behind, its position and
  the wait so far; a Codex worker's other planestro tools answer while it is pending, and `report_blocked` is refused
  over the wait.
- A runner label is no longer called offline while jobs move on it (#596): a runner a job in progress names counts as
  online whatever GitHub's runners API lists, and "N of M runners for <label> are offline" is a note in `runner_status` /
  `runners_busy` and on the item's queue line, never a stall.
- A server listening on every interface answers the address the machine has now (#599): one that wakes on another
  network no longer returns 403 until restarted, and a name added to `allowed_hosts` applies to the next request.
- A held item whose rebase conflict the session resolved is pushed again (#594): the rebased head does not descend from
  the PR's, so the hold read it as diverged and the PR kept its old head, with no CI, until the hold was released.
  planestro now pushes its own finished rebase with a lease on the head it rebased from; a branch that moved by
  itself is still left alone.
- A merge call that fails or times out no longer blocks an item whose PR did merge (#582): planestro reads the PR and
  carries on as merged when GitHub reports it `MERGED` on the head it validated, and stops as before otherwise.
- A turn saved for a session under a usage pause is no longer read as a stalled review (#580): a rebase conflict and a
  first CI red were handed to their sessions while claude was paused for usage, the review watchdog woke the orchestrator
  for both, and the wake named tools that refuse an item that is not blocked. The item's Activity now says the turn is
  saved and what it waits for, the watchdog leaves it alone, a real stall's wake names only tools that take the item, and
  `message_session` answers whether it started the session's turn or queued the message.
- Files copied into the main checkout on merge (`worktrees.copy_to_checkout`) and files set aside in `.displaced/` keep
  their symbolic links (#581): a link is copied or moved as a link, never followed and never dropped. A Python virtual
  environment (any folder with a `pyvenv.cfg`) is no longer copied into the checkout, since it only runs where it was
  made; the Activity log names it, and it is still kept in `.displaced/`.

### Added

- An opt-in, advisory evaluator (#569, `evaluator.enabled`, off by default; an item's `evaluate` overrides it): while a
  pull request waits for CI, one capped, read-only session on a model of your choosing reads the item, its approved plan
  and the branch's diff and flags what the diff leaves undone or does beyond its scope. The findings are listed on the
  item above its review, as the evaluator's; they never touch approval, a hold or the merge, and no merge waits for the
  check. One check per diff (a rebase alone is not a new one); its cost is its own line on the Usage page and in the
  item's Efficiency panel. A `problem` finding wakes the orchestrator once to judge it (`evaluator.wake_on_problem`, on; nothing is held or
  blocked for it), and one check may cost at most `evaluator.budget_usd` ($1).
  The data dir's schema is now 10: a review flag may name no file and says who raised it.
- Worker MCP servers that sign in with OAuth (#526), such as Suno's: tick **Signs in with OAuth** on an HTTP server and
  **Sign in** on its card, on the machine running planestro. planestro finds the authorization server, registers itself
  (or uses a client id you enter), and keeps the login in `planestro.local.yml`, never shown back; it renews it before
  each turn and under a running one, for Claude and Codex app-server workers alike. A login that is missing or over
  stops the item as `mcp_auth` instead of starting a session without the server; that stop comes straight to you, and
  signing in unblocks the items it stopped. **Sign out** deletes the login, refuses a running turn's next call to the
  server and revokes the login at the provider, saying so when the provider cannot. **Test** says *needs sign-in* apart
  from *not reached*, and **Import** brings a server that asks for a login across as one to sign in.
- An item submitted too early can go back to Not yet submitted after work has started and before its pull request exists
  (#584): the board's **Move to BACKLOG**, the operator MCP's `move_item` and the orchestrator's new `return_to_backlog`
  stop its turn, drop its hold and block, keep its plan in Notes and leave its worktree and branch in place; with a pull
  request open it is refused and names Discard.
- A provider paused by its usage guard is shown on a banner under the top bar with its Retry button on it (#579). It says
  when its usage window has reset, counts in "Needs you" once only your retry restarts it, and is reported by the operator
  MCP's `get_state`; pressing Pause or Resume says it does not clear that pause. A reading taken less than 10 minutes
  before the window resets no longer trips the guard. A named account's guard can now be retried from the board.
- A permission request handed to the orchestrator says whether the worker's `run_heavy` would run that command as it
  stands or refuse it too, from the same check `run_heavy` makes, so a denial no longer sends a worker to a tool that turns
  the command away; `run_heavy`'s own refusal says what it would take (a `heavy_runs.patterns` entry or an allow rule,
  which only the user adds) (#583).
- Operator MCP: a supervising session can relay your word for more decisions (#577). With `operator_mcp.allow_models`,
  `create_item` and `edit_item` may set an item's planner and implementer. `list_questions` and `answer_question_card`
  answer one of the orchestrator's question cards (posted in its thread, or closed with the answer). With
  `operator_mcp.allow_card_actions` (off by default), `answer_decision` may pick a card option that carries an action,
  performed exactly as your tap would and given your words in `word`, which it records, and `answer_audition` records your
  audition picks. Each is recorded as `[operator]`; off, the refusal says where the setting is.

## 1.3.2 — 2026-11-18

### Fixed

- One CI run per pull request when several are ready on the same base (#560): five held PRs of one epic, released
  together, each ran CI, and every merge moved the base under the others, so each green run was thrown away and run
  again. An item whose sync would push a new head now waits while a same-base sibling's run is the one that will merge
  (said in Activity, nothing held), and goes once that sibling merged or left the wait. A green run the base moved past
  is said in Activity too.
- A failed setup hook runs once more before it blocks `hook_failed` (#561): a fresh worktree's first hook can lose a
  race on the machine (HH's `godot --headless --import` exiting 128 on a NUL read) and pass on a second run. A hook that
  timed out or could not start is not re-run.
- The installed iPhone app's top bar is no longer blurred on iOS 26 (#558). **If you added planestro to your Home Screen
  before this release, remove the icon and add it again**: an old icon keeps the old status-bar mode and shows a gap
  under the tab bar.
- Approving a plan through the operator MCP can set its MCP call budget (#568): `approve_plan` takes `mcp_budget`, as
  the board's approval does. A budget named only in the notes set nothing, so the worker's first paid call was refused
  and the item blocked for a second decision. A paid plan approved without a budget now says so in the answer, with the
  number the plan states.
- `python3 -` with nothing on its stdin is refused at once (#570), with what to do instead. A worker's shell has no
  stdin, so the command runs nothing; it used to park, and cost an orchestrator wake, every time.

### Added

- `epics.max_children` (default 24; Settings → Budgets & limits → Epics) replaces the hard-coded cap on an epic's
  breakdown (#559), and the planner is told the limit before it plans, so a large epic is planned to it the first time
  instead of rejected and regrouped.
- The operator MCP attaches screenshots (#555): `create_item` takes `attachments`, and `attach_file` adds files to an
  existing item (PNG, JPEG, WebP, GIF or PDF; with `operator_mcp.allow_writes`). The planner and the worker see them.
- An epic's child can wait for the epic to take in its own base (#571): the orchestrator's `resume_after` takes
  `epic_synced`. The child resumes, rebased, once the epic's pushed branch holds that base, and comes back to the
  orchestrator if the epic's sync stops, so a mechanical wait no longer lands on your list.

## 1.3.1 — 2026-11-11

### Changed

- A new project's Fable row is Fable 5.2 (`fable-5-2`, `claude-fable-5-2`), still falling back to Opus 5.5. `planestro init`
  wrote Fable 5.1, which costs more ($10 / $50 per million tokens against 5.2's $8 / $40). An existing project keeps its
  rows: to move one, change its Fable row's Claude model in Settings → Models (keeping the row's id keeps every item that
  names it valid).

## 1.3.0 — 2026-11-11

### Fixed

- A parked turn ends even with a background job running (#543): a worker that started a server in the background and
  then parked on a permission stayed `busy` with nothing running, so the orchestrator's allow, a supervisor message and
  a `--watch` drain all queued behind it until a restart (HH-671, twice). Once a turn parks, planestro stops its live
  background tasks and ends its input, closing the session 15 s later if it has not ended. The session is told its jobs
  will be stopped and to bundle server, command and stop in one script. Under a drain, a turn quiet for 20 minutes is
  stopped as `turn_quiet` even with `concurrency.turn_quiet_min` off. Claude workers only.

### Added

- A committed whole-file restore runs without a park (#537): `git checkout <ref> -- <paths>` in an implement or fix turn
  is allowed when every path is inside the worktree and git shows nothing changed, staged or untracked at or under any of
  them; the restore then lands as an ordinary new commit. A dirty path, a bare `git checkout -- <paths>`, a path outside,
  a glob or a chained command parks as before, and the orchestrator's rubric still denies a whole-file restore where the
  plan asks for hunk reverts.
- `PLANESTRO_ITEM` in every worker session's environment and its `run_heavy` commands (#544), so a project's own scripts
  can tell a planestro worker from CI or a person (HH's `run_checks.sh` uses it to refuse a worker the whole suite).
  `secret_env` cannot set it.

### Changed

- Re-validated against Claude Code 2.1.318 / Agent SDK 0.3.312 (#541): every SDK assumption passes; the startup
  "Claude Code changed" warning is gone.
- `minimatch` is overridden to `^11.0.1` for GHSA-g3hv-75wg-m249 (#546). Development dependencies only (eslint).

## 1.2.0 — 2026-11-04

### Fixed

- AUTOMATION PAUSED holds a running turn's heavy runs (#534): a `run_heavy` batch that has not started its command,
  whether it waits on the heavy-run lock, on CI or comes after the batch before it, waits until Resume and says
  `heavy run: held while automation is paused` once, where it used to start the moment its wait ended (HH-682 launched
  Godot over a paused board). A command already running finishes, a stopped turn stops waiting, and a worktree's setup
  hook not yet started waits the same way. Each pause and resume is one stamped line in serve.log naming its source:
  the user, the disk guard or a provider's usage guard.
- A CI run that was cancelled, or red on the infrastructure, on a head whose base has moved since it synced gets a new
  head, not a re-run (#533, #532): a re-run of a pull_request run reuses the old merge commit and workflow, so a fix that
  landed on the base (HH-678's checkout fix for HH-310) never reached it, and planestro's own re-run burned 40 more minutes.
  The CI wait ends and the merge pipeline syncs the item (a worker branch rebases and is pushed with a lease, an epic's
  integration branch merges its base), so the new head runs the fixed workflow. On a base that has not moved, the re-run
  once then `ci_cancelled` stands. **Sync with base** (`sync_with_base`) now takes such an item in review, blocked
  `ci_cancelled` / `ci_infra` or still in its CI wait, and `rerun_ci` refuses it in words, naming `sync_with_base`.
- An epic's children wait for the epic's own dependencies (#525): approving a breakdown early queues them, but neither
  cuts `feature/<slug>` nor starts a child until what the epic depends on has merged. The branch is then cut from a base
  that contains it, and the board's "waits on" names the inherited dependency.
- A command behind an assignment whose value is a variable (`for s in 1 3 7; do HH_SEED=$s ./tools/run_checks.sh x; done`)
  is judged as the command it runs, as `HH_SEED=3 ./tools/…` always was: it no longer parks under a rule that covers it
  (HH-625 parked seven times in half an hour), and it no longer hides a denied command (`X=$y gh pr create`) or a heavy
  run from the `run_heavy` redirect (#515).
- A heavy-run pattern, deny, redirect or allow rule can meet a flag anywhere in a command: a ` * ` between words stands
  for any words, so `./tools/run_checks.sh * --repeat` sends `./tools/run_checks.sh mine_cart --repeat 20` to
  `run_heavy`, where a pattern used to meet only a command's start (#517).
- A busy runner whose jobs move is a queue, not a stall (#519): a label is stalled only when its runners are offline,
  or all busy with no job started or finished on it for `ci.timeout_min`. Two online, busy Macs draining a queue no
  longer raise the "stalled or offline" banner or wake the orchestrator; the banner, Activity, block reason and wake
  say which it is.
- The New release dialog opens instead of crashing the page with React #185 ("Maximum update depth exceeded") (#524).
- A park is counted under the command that parked, not the first word on its line (#512): the efficiency audit, the
  Console's park counts and the "allow rule" hint read `grep … | awk …` as the awk that parked, not as grep.

### Added

- The operator MCP offers `set_hold` and `release_hold` with `operator_mcp.allow_decisions` (#528): the board's Hold and
  Release hold, recorded as `[operator]`. A hold can go on in any status before the merge, a plan still in progress
  included, so an auto-approved item's PR opens as a draft and waits for the user. Release hold also drops a hold before
  planning ends, and says "is not held" for an item that isn't.
- The operator MCP endpoint offers `submit_item` and `move_item` behind a new opt-in,
  `operator_mcp.allow_submit`: your own Claude Code or Codex session can queue an item, plan an
  epic's breakdown, park an item that has not started in the Icebox or bring one back, and reorder
  a column, each as the board does it and recorded as `[operator]`. While an opt-in is off, the
  endpoint's instructions name it, so a session says which setting would offer a tool instead of
  calling planestro's HTTP API, where its change would read as yours.

### Changed

- Dependencies: the Agent SDK 0.3.306 → 0.3.312, the MCP SDK 1.32.2, hono 4.13.14, react-router 8.5.1, zustand 5.0.16,
  vite 8.3.5 and dev tooling (#523); `npm audit fix` for body-parser, qs, fast-uri and ip-address under the MCP SDK (#531).

## 1.1.0 — 2026-10-28

### Fixed

- A worker could read any file on the machine with `git diff --no-index <path>`, and write outside its
  worktree with an abbreviated `git diff --outp=<path>`: both slipped past the deny under the built-in
  `git diff` / `git log` / `git show` rules. `--no-index` and `--output` are now denied in every form, and a
  rule check can no longer allow a command the git deny refuses (#508, #503).
- `unblock_item` with a message on an epic past its breakdown no longer reports "the session resumes"
  while dropping the message: it is refused in words, the stop is kept, and the reply says what works
  (a fix child for a red epic in review, `rerun_ci` for a flake). Your own **Unblock** refuses the same way,
  in plain words. A fix child filed for a red epic takes it back in progress and clears its CI stop, so the
  reused PR is driven again (#505, #500).
- Read-only work inside a worker's own worktree no longer parks for a permission ruling: the Read, Grep
  and Glob tools there and in scratch folders (symlinks followed), `sed` / `awk` whose script only prints,
  and git readers (`status`, `diff`, `show`, `log`, `ls-files`, `ls-tree`, `blame`, `cat-file`, …).
  Secrets and every deny still come first; writes, `xargs`, `python3 -c` and paths outside the worktree
  still ask (#508, #503).
- A harness that runs longer than the CLI's 10-minute foreground Bash cap has a home: `run_heavy` is offered
  in every work turn, holds one run of any length (up to `heavy_runs.timeout_min`), and is not stopped by
  the quiet-turn watchdog. A Bash call that hits the cap is pointed at it, and the orchestrator counts either
  `run_heavy` or one background harness followed with Monitor as a single foreground run (#507, #502).

### Added

- `secret_env` in planestro.local.yml hands a worker a value from a secret file by name, never the file:
  `ELEVENLABS_API_KEY: { file: .env.local }` puts that one key in the environment of implement and fix
  turns and their `run_heavy` commands (never a planner's or the orchestrator's). It is hand-edited only,
  values never reach a prompt, the journal, Activity or an item file, and command output is redacted. A
  refused secret read names the variables the session already has, and a plan that names a secret file is
  flagged when it is handed in (#506, #501).
- Feedback notes carry a title of at most 72 characters, like a commit subject. The Console shows it in
  bold above the note, held to two lines until clicked, and a filed issue takes it as its title. Older
  notes read their first sentence (#504).

### Changed

- `planestro.local.yml` and `~/.planestro/policy.yml` are on the secret-file deny list: no worker reads or
  writes them by any tool or ruling, so nothing a model calls can sanction itself a secret (#506).
- `heavy_runs.enabled` now only turns on turn-taking (one heavy run at a time, waiting on CI for shared
  runners); `run_heavy` itself is always there (#507).

## 1.0.2 — 2026-10-27

### Fixed

- The Claude Code plugin's MCP server reaches the session's own project, not whatever server holds port
  4300: a small stdio bridge finds the project's data dir and its running server, and refuses a server
  that serves another project. `PLANESTRO_URL` still overrides (#497).
- `serve --watch` no longer restarts under a live turn when one status poll goes unanswered; it waits,
  and restarts anyway only after two minutes of silence. A "lost connection" left by an earlier turn
  clears at the next turn's first planestro call that answers (#493, #494).
- Two `--watch` servers on one checkout no longer lose the web UI when both rebuild it after a pull; a
  server that started without a UI serves it once a build lands (#490).
- A worker's `report_blocked` is refused while messages from you wait for its session: they go as its next
  turn instead of being left unread under a block (#495, #491).
- A rebase a session resolved is checked against the base tip it was rebased onto, so a base that moved
  meanwhile no longer reads as a failed rebase (#488, #485).
- `unblock_item` with `sync_first` and a message delivers the message to an in-review session (#487, #486).
- The "needs you" button reads "1 item needs you" to a screen reader, not "1 items need you".

### Added

- The operator MCP endpoint offers `list_notes`, `edit_item` and `mark_note` (with `allow_writes`),
  `file_note` (with `allow_actions`), and, behind a new opt-in `operator_mcp.allow_decisions`,
  `approve_plan`, `reject_plan`, `discard_item` and `close_as_done`, each recorded as `[operator]` (#496).
- Codex exec workers can attach pictures and request an audition through their final message (#495, #491).
- Settings → Orchestrator lists every daily efficiency audit run, and an audit whose biggest waste was
  already filed or handled records "nothing new" instead of filing the note again (#489).
- When your GitHub login maintains planestro, "File notes as issues in" offers its tracker in one
  click (#492).
- A browser test suite (`npm run e2e`, Playwright, run in CI): the board, the item page and an item
  driven from queue through plan approval to merged in Chromium against the sample, and both pages at
  phone width (#483).

## 1.0.1 — 2026-10-21

### Fixed

- Continuing a rebase after a session resolved its conflict no longer fails when the branch
  deletes files: those paths were named to `git add` and the item blocked `engine_error` (#477).
- A Claude worker may write scratch files with Write/Edit where Bash already could (`/tmp`,
  `$TMPDIR`), so drafting a commit message there is no longer denied (#475).
- A Claude orchestrator wake no longer prints `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` to the server log (#473).
- Usage page: a range with no dollars opens on Tokens; "turns and wakes" is worded the same in the
  header and the day line; sub-headings are spaced; heaviest starting context gives each item's
  session count (#476).

### Changed

- Claude Code 2.1.306 with `@anthropic-ai/claude-agent-sdk` 0.3.306 is the validated pair (#474); a start
  with 2.1.306 no longer warns that the CLI drifted.

## 1.0.0 — 2026-10-21

The first public release. planestro is used daily to build
[Hurricane Harrison](https://hurricaneharrison.com), a game on the App Store.

### What it does

- **A backlog that ships itself, with you at the decision points.** Write an item in markdown
  and queue it. An agent proposes a plan; you approve it. The agent implements it on its own
  branch and worktree; planestro opens the pull request, waits for CI, rebases when the base
  moves, merges and cleans up.
- **Claude Code or Codex, per item.** Either can plan, implement and orchestrate, on the CLI
  logins you already have. A mixed fleet (say Codex for art, Claude for code) works too.
- **Nothing waits on a human.** A plan to approve, a question or a permission request is
  saved and the session parks. Answer whenever, even after a restart.
- **Git mechanics belong in code.** Branches, CI polling, the merge queue and cleanup are
  deterministic. Cleanup needs evidence the work landed; anything unexpected is kept.
- **Epics** split a feature into child items that merge through an integration branch.
- **Your data stays local.** Items, plans and activity are files in a git-versioned
  planning folder. [What leaves your machine](docs/what-planestro-sends.md) is listed.
- **A sample to try first:** `npm run sample` runs the whole lifecycle with simulated
  agents, git and GitHub. No repository, GitHub or agent login needed.

### Supported

- macOS (used daily). Linux runs the test suite in CI. Windows is untested.
- Node 24, git, the GitHub CLI, and GitHub with CI.
- Claude Code 2.1.305 or later with `@anthropic-ai/claude-agent-sdk` 0.3.305, and/or
  the Codex CLI 0.154.0 (app-server transport for planning and orchestration).
- One user, one project per server process, on this machine. Other devices on a network
  you trust must be paired first (`planestro pair`).
- Data dirs are upgraded by `planestro migrate`; a newer data dir opens read-only in an
  older planestro.

### Known limitations

- A Claude worker asks before any command your permission rules don't cover, so the first
  test run waits for you unless you allow it (see [Getting started](docs/getting-started.md)).
- Codex reports tokens, not dollars, so its spend is budgeted in tokens and turns.
- planestro warns at startup when the installed Claude Code is newer than the version
  bundled with the Agent SDK it was validated against.
- The web package has no browser test suite; the UI is checked by hand.

### Verified for this release

Live acceptance runs on the release candidate, one Claude-only and one Codex-only (app-server),
in a throwaway repository with real pull requests and CI: plan approval with a review hold,
implementation, CI, release of the hold, merge and cleanup; a pending decision across a server
restart; pause and resume; a red CI run fixed by the worker; refusal to delete unexpected
files in a worktree; and an epic merging through its integration branch.
