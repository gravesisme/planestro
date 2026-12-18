# planestro

Local-first backlog planning and agent orchestration for a solo developer.
Markdown files with YAML frontmatter are the source of truth (one item per file,
a prompt library, a journal), deterministic code runs the git / GitHub / CI
mechanics, and model sessions are consulted only for judgment. TypeScript,
Node 24, npm workspaces: `packages/shared` (schema + file codecs + pure logic),
`packages/server` (store, engine, Hono API, CLI), `packages/web` (React + Vite).
`npm test` (vitest), `npm run typecheck`, `npm run build`, `npm run e2e`
(Playwright, after build: the board and item page in Chromium against the sample), `npm run dev` /
`npm run dev:web` (Vite on :5173 proxies to the server on :4300). `AGENTS.md`
is a byte-identical copy of this file for Codex, held together by a test: edit
one, then copy it over the other.

## Design invariants

Evaluate every change against these; they are the architecture.

1. **planestro owns state; models propose changes to state.** While planestro
   runs it is the only writer of a data dir. Workers and the orchestrator talk
   to it through MCP tools (`submit_plan`, `add_note`, `append_activity`,
   `report_done`, `report_blocked`); they never edit item files. Humans may
   hand-edit files when planestro is not running (committed as `manual: …` at
   startup) or via "Reload from disk".
2. **No process ever waits on a human.** Any operation that needs asynchronous
   human input parks the session immediately: persist the request, deny the
   tool call with "recorded by planestro — end this turn", let the turn end,
   let the process exit, set `awaiting`, resume later with the decision as the
   next message. No timeouts, no held promises.
3. **A model is never the sole holder of anything needed to recover.** Every
   turn and every orchestrator wake is rendered from persisted state; the
   orchestrator session is rotated freely because the files are its memory.
4. **Don't ask an LLM what a state machine can know.** Git, worktrees, GitHub,
   CI polling, state transitions, persistence, cleanup, scheduling = code.
   Plan review, merge-order judgment, ambiguous failures, worker instruction,
   escalation = the orchestrator model.
5. **Project-neutral.** planestro manages a *Project* (`{name, id_prefix,
   code_repo, data_dir}`). Nothing in config, storage or prompts is specific
   to one repo; project rules come from that repo's own CLAUDE.md/AGENTS.md.
   What it works with is named once (`shared/src/codeHost.ts`: git, GitHub on github.com, GitHub Actions) and said by
   `init` and `check --preflight` (`code_host`) before an item is spent finding out. Its addresses are built there too
   (`codeHostUrl`, `GITHUB_HOST`): no other source file spells the host, and a test greps for it. A new code host or CI service
   changes that list, the README's "What it works with", Getting started and planestro.com in the same change; a test
   holds the two pages to the list.
6. **Dry-run and the big red lever.** `engine.mode: live | dry-run` (ports log
   `Would …` instead of acting) and a global AUTOMATION PAUSED toggle that
   stops admissions, merge-queue jobs, orchestrator wakes and auto-sends after
   the current safe operation, persisted across restarts.
7. **Destructive operations require positive evidence.** Never delete a
   worktree, local branch, remote branch or session resource because state
   says it should be safe. Cleanup needs a fresh fetch, the PR reported
   `MERGED`, and `git merge-base --is-ancestor <tip> origin/<base>`.
   Ambiguity → `blocked` with a reason, never deletion. (Untracked files that
   collide with ones the base now tracks are moved aside to `.displaced/`,
   not deleted: `clearForSync`. Untracked files the project names in
   `worktrees.byproducts` are never dirt: cleanup sets them aside the same way.
   A folder git no longer lists as a worktree, holding no `.git`, is a leftover:
   cleanup moves its files there too and goes on to the branches (#356).
   A sync git refuses over local changes is not a conflict: untracked files it
   names are set aside and it runs once more, else `dirty_tree`. An epic's own
   `merge-<id>` worktree is cleared before merging: tips logged, its changes
   moved or copied to `.displaced/`, then reset to its own HEAD. A symbolic link is copied or set
   aside as the link it is, never followed or written through; `worktrees.copy_to_checkout` leaves
   out a folder holding a `pyvenv.cfg`, said in Activity and still set aside (`treeCopy.ts`, #581).)
8. **No lifecycle code contains the literal default branch name.** Everything
   operates on the item's resolved `base_branch`; a test greps `engine/` for it.

**Worker branches rebase. Integration branches merge.** An epic's
`feature/<slug>` branch is synced by merging its base into it (after taking in
`origin/feature/<slug>`, which moves whenever a child merges) and is never
rewritten or force-pushed; worker branches rebase with `--force-with-lease`.
Sync only when behind: a branch already on the base tip is neither rebased nor
re-pushed, and the CI run for its head is reused. Right after a push GitHub still
reports the old head for a few seconds; `waitForCi` reads that as propagation lag,
never as a moved head (the `head_moved` storm re-ran every open PR per merge).
Between turns the same sync runs on demand (`Engine.syncWithBase`: the item's
"Sync with base", the orchestrator's `sync_with_base` / `unblock_item` with
`sync_first`, `resume_after`, and plan approval before the implement turn
starts unless `sync_first: false`, #217): never while a turn or op is live, pushed
only if the branch is already on the remote, and a conflict goes to the session.
In review, `unblock_item` with `sync_first` and a message rebases first when it can (`syncBeforeTurn`, #617); a conflict there is
aborted and the session resumes with the message either way, told whether its branch was rebased.
`answer_question` with `sync_first` does the same for an item waiting on its worker's question (`syncBeforeTurn`, #639): the answer reaches the session either way.
A worker's rebase conflict is never the worker's integration step (HH-532): planestro leaves the rebase stopped at it
(`op_data.rebase_continue`), the session edits only the conflicted files, and planestro continues the rebase, checks it
(finished, clean, contains `origin/<base>`) and pushes it, or aborts it back to the old head and blocks `sync_conflict`;
the same conflict at the same base tip is not handed to that session again without guidance (`rebase_declined`).
An epic's child may wait on the epic's own sync (`resume_after.base_synced`, the orchestrator's `epic_synced`, #571): it resumes,
rebased, once `origin/<epic branch>` holds the base tip recorded when it parked, and is handed back if the epic blocks.
The serial merge chain only syncs and merges; no CI wait ever runs inside it. A head
that is not green yet leaves the chain (`op: awaiting_ci`), is polled beside it
(`watchCi`) and comes back once green, so one item's CI never delays another's merge.
Releasing a hold keeps a green run whose head is unchanged and still on the base tip.
While a same-base sibling waits for CI on a head synced onto the base tip and would merge on green, an item whose sync would
push a new head waits for it (`op_data.sibling_ci`, said in Activity; no step, promise or slot held) and goes once that sibling
merged or left the wait (red, held, blocked, taken over); only an item not in CI waits, on one that is, so no two wait on each other.
A green run the base moved past is said in Activity (`green run for <sha> discarded`) (#560).
A red head the session changed nothing for is re-run once (`onSameRedRun`), then blocks `ci_red_parked`:
nothing waits on a run that is not coming, and an item in review that nothing moves for `ci.stall_wake_min`
wakes the orchestrator once (`review_stalled`, #201).
A turn saved for the session that starts by itself (a usage pause, the automation pause) is something coming, never a stall,
and its deferral is said once in Activity (`pending_turn.waits`); the wake names only tools that take an item that is not
blocked, and `message_session` answers whether it started the turn (#580).
A merge call that fails leaves the outcome unknown: the PR is read, and only GitHub reporting it `MERGED` on the head just
validated carries on as merged; anything else stops as the failed call did (#582).
A red epic whose failed log names files its base changed since it last synced, and none of its own, is not blocked:
`op_data.base_wait` waits for the base to move, merges it in and lets CI run once more (`driveBaseWaits`, #204).
A red run whose failed log matches `ci.infra_patterns` (or a built-in: disk full, runner lost) is the runner's: re-run once
under the same per-head `flake_rerun`, no fix turn, not counted; matched again it blocks `ci_infra`, naming the pattern (#219).
A cancelled or infra-red run on a head whose base has moved since it synced (`origin/<base>` not its ancestor) is never re-run:
the wait ends (`stale_base`, `op_data.ci_resync`, once per head) and the chain syncs it for a new head; `sync_with_base` takes
such an item in review, blocked or waiting, and `rerun_ci` refuses it naming `sync_with_base` (#533, #532).
The local gate (`ci.mode: github-or-local`) runs in the heavy-run line when `heavy_runs` is on (`withHeavyLine`: the `HeavyLock`, said in
Activity), and a head it found red (`last_red.local`) is re-run by `rerun_ci` through the same CI wait, once per head from the orchestrator (#616).
A CI wait on a runner label that looks stalled or offline (`runners.ts`, read by the gh port's `runners`, cached 30 s; the
orchestrator's `runner_status`, a worker's `runners_busy`) is said once per label: one banner and one `runner_stalled` wake for
every item on it, never a triage each (`op_data.runner_stall`), and a runner taking a job again sends them back to CI (#216).
A label is stalled when its runners are offline, or all busy with no job started or finished on it for `ci.timeout_min`
(`LabelProgress`, in memory); a busy label whose jobs move is a queue, never a stall (#519).
The runners API's `offline` is weighed against the jobs (#596): a runner a job in progress names is online (`runnerUp`), and a label a job
was seen to start on inside `ci.timeout_min` is not offline (`startedMin`: a start, never a first reading or an API flip). Some of a label's
runners offline while another works is a capacity note (`capacityNotes`: runner_status / runners_busy, the item's queue line), never a stall.
A worker's heavy local run goes through `run_heavy` (`heavy_runs`, #218; matching Bash is redirected to it): one at a time
(`HeavyLock`, in memory), each batch after any CI job on a `shared_labels` runner has ended, read from that same report.
A batch or setup hook not yet started waits while paused (#534), in the same wait, abortable by the turn; a drain does not hold it.
Setup hooks of all worktrees share `concurrency.max_local_jobs` (1 by default: never two at once); a failed one runs once more,
queued again and said in Activity, before it blocks `hook_failed`, unless it timed out or could not start (`setupHookRetries`, #561).
run_heavy is offered even with `heavy_runs` off, then with no lock or CI wait: the one run of any length past the CLI's 10-minute
foreground cap (#502); a Bash call that hit the cap is told so, and the orchestrator counts either as one foreground harness run.
A run_heavy call says where it stands while planestro holds it (#597, `HeavyCall`, in memory): Activity as it queues or starts to wait for CI,
and runners_busy / runner_status list the held runs (who runs, who waits, behind what, how long); the app-server port answers a `held` call
beside its one-at-a-time chain, and `report_blocked` is refused in words while the worker's own run_heavy is queued or running.
What run_heavy runs is one judgment (`heavyVerdict`: nothing a deny refuses, only what the allow rules or, when on, the heavy
patterns cover); a delegated Bash permission request carries its answer in one line, so a denial never points a worker at
run_heavy for a command it refuses, and the refusal itself says what it would take (#583).
A held item (`skip_merge`) skips only the merge: its new commits are pushed and its
CI is polled from the tick, outside the merge chain (`driveHeld`).
A rebase planestro finished for a held item in review (`op_data.rebased_from`) is pushed there too, leased to the head it rebased from (#594).
Ref-updating git (fetch, push, worktree add) runs one at a time (`refLocked` in
`live-ports.ts`: worktrees share the ref store); transient git/gh errors are retried there.

## Data model notes

- Statuses are the lifecycle only: `NOT_YET_SUBMITTED, QUEUED, PLAN_IN_PROGRESS,
  PLAN_READY, IN_PROGRESS, IN_REVIEW, MERGED, FINISHED, ICEBOX`. `blocked` /
  `blocked_reason`, `awaiting` / `awaiting_data` and `op` / `op_data` are
  orthogonal, so an item never loses its phase when it needs a human. A stop
  goes to the orchestrator first (`triage`, not "needs you"): it resolves it with
  its tools or leaves one plain decision card (`awaiting_data.decision`); a wake
  that ends without either, or `orchestrator.triage_timeout_min`, hands it back.
- The orchestrator adds and starts work on the user's word only (#73). A card option may carry
  an `action` (`create_item`, `submit_item`) that the engine performs as the user when it is
  picked: `actionRefusal` checks it when the card is filed and again at the tap (a refusal
  leaves the card as it was), and once the first write is made nothing throws. Where the user
  is talking to it (`user_message`, `question_message`) `submit_item` on an epic plans its
  breakdown; an epic is never QUEUED. Anywhere else both are refused in words, never thrown, and so is
  `submit_item` on an item imported from an issue (`source.github_issue`: a stranger's text, #339).
- FINISHED has two ways in: the engine after a merged PR, and the user's
  **close as done** (`Engine.closeAsDone`) for work that landed some other way.
  The second is user-only, stops at IN_REVIEW (a PR decides from there), and
  removes the worktree/branch only when they are clean with nothing ahead of
  the base — otherwise it leaves them and says so in the Activity log.
- **Discard** (`Engine.discard`, #135) is the user's way out for work no longer wanted, QUEUED through
  IN_REVIEW (and an iceboxed epic child): the turn stops, the PR is closed with the reason, the item
  leaves its epic (`parent` unset, so the epic finishes without it) and goes to ICEBOX. Its remote
  branch is deleted only when the user ticks it, leased to the tip they were shown, with the tips
  logged first; otherwise local cleanup needs a clean tree whose HEAD the remote holds. An iceboxed
  child still holds its epic open, and the epic says so. IN_REVIEW → ICEBOX goes only through it.
- **Back to the backlog** (`Engine.returnToBacklog`, #584) is the undo of a submit, PLAN_IN_PROGRESS through IN_PROGRESS while
  no pull request exists and the branch is not on the remote (read before anything is stopped): the turn stops, what was queued
  for it, a block, a card and a hold are dropped, and the item goes to NOT_YET_SUBMITTED. Nothing is deleted: the worktree,
  branch and conversation stay for the next submit, and the plan (or an epic's proposed children) moves to Notes, where the
  next planner reads it. An epic goes back only while its breakdown is planned; a child stays its epic's child. It starts
  nothing, so the orchestrator's `return_to_backlog` may do it in any wake (#73); past a pull request it is refused in words,
  naming Discard. The routes send started work to it, never the bare transition.
- The operator MCP may make the user's own taps only on the user's word and only with `operator_mcp.allow_card_actions`
  (#577, off by default, read per call, written by no tool): `answer_decision` picks an option that carries an action through
  `Triage.answerDecision` itself, only with the user's `word` (its own field, written to Activity and the journal, never part
  of the answer; `actionRefusal` at the tap; a discard or close also needs `allow_decisions`, a remote branch's deletion stays
  on the board), and `answer_audition` relays the picks through `Engine.respond`; `answer_review_choice` (#628) relays the pick on a review's
  choice cards through `Engine.pickReviewChoice`, with the user's `word`, and the hold stays. `answer_question_card` (with `allow_actions`)
  posts the user's answer in a `Q-<n>` thread as a `user` line that says it was relayed, waking `question_message`, or
  resolves it with `close`. Release pages are read with `list_releases` / `get_release` and edited with `edit_release` (#640,
  `allow_writes`): sections by name, whole, refused over `max_chars`; `released` / `cancelled` need `allow_decisions` and the
  user's `word`. `release.updated` carries who (`operator`), and the page lists it (`releaseChanges`, Recent changes). `allow_models` lets `create_item` / `edit_item` set an item's planner and implementer.
- **Undo last turn** (#234): each worker implement/fix turn is bracketed by checkpoints of its worktree, read through a
  temporary index (the index's tree, every file git does not ignore, HEAD and the index kept as parents) under
  `refs/planestro/checkpoints/<item>/<n>/{before,after}`; refs are only added. The user's Undo (never an orchestrator tool)
  shows the files, patch and commits it discards, then restores `before` only on positive evidence: nothing live on the item,
  the worktree exactly `after`, and a fresh fetch showing nothing of the turn's on the remote. `<n>/undone` records what it
  discards first, and the next turn is told (`op_data.turn_undone`). The refs go at FINISHED in `cleanup`, tips logged first.
- `kind` (item | epic) changes only through `Engine.convertKind` (the page's **Convert to
  epic / to item**, the orchestrator's `convert_item`), while nothing has run for
  implementation (`kindConversionRefusal`): the plan moves to Notes, the planning worktree
  goes only on positive evidence. A plain item's plan that reads as an epic (`submit_breakdown`
  on an item, or `epicShapeOf` on the text) is flagged in `op_data.looks_like_epic`, and
  approval refuses it for everyone but a user approving it as one item on purpose (#69).
- A worker's `request_audition` (#207) parks the item on takes for the user to hear or see (`awaiting: audition`,
  worktree paths, ignored folders included). Only the listed takes are served (`auditionFile`), only while it waits;
  it never goes to triage, and only the user's picks resume the worker. A role needs `pick` takes (#318): the user keeps
  up to that many and regenerates the rest (note optional); the worker re-auditions with them in `kept` (locked, still
  served) until every role is filled. The #207 shape (`{take}` / `{regenerate}`, `allow_regenerate`) still reads.
  A Codex exec worker (no planestro tools) carries `attach` and `audition` in its final message, applied through the same tools (#491),
  and a hand-off's `ask` the same way (#627).
- A worker's hand-off for review (#355, #372) is `review_handoff` (operational): at `report_done`, the managed
  pictures attached since the previous one (`attached`) and its advisory `flags` (`{path, cell?, reason, severity?}`,
  also added by `add_note`). The item page shows them first (flagged first, compare pairs grouped by name); flags never
  touch approval, holds or the merge. A picture may be `attachments.image_max_bytes` (`managedLimit`).
- A held pull request says what it asks on the **review brief** (`reviewBriefOf`, the quick view and the item page): the hold's
  reason, the user's last note, the worker's summary, the open parts, the hand-off's pictures. A hand-off that asks the user to
  choose carries the choice (#624, `review_handoff.ask`): `report_done`'s `ask` (a question, 2 to 6 options, each with the worktree
  pictures that show it, attached with the report), shown as choice cards. A held hand-off that reads as a choice with none filed
  (`unfiledChoiceOf`: code) is shown to the orchestrator once (`pr_opened`, `handoff_choice`), whose `ask_review_choice` files one
  from the item's attachments (`by: orchestrator`, no actions, never over the worker's own). A pick is the user's only
  (`Engine.pickReviewChoice`; no worker or orchestrator tool makes it): delivered to the session as a message, then recorded (`ask.picked`); the hold stays.
- The advisory evaluator (#569, `evaluator`, off by default; an item's authoritative `evaluate` overrides it) reads an item
  in review's Description, Plan and `origin/<base>...<branch>` diff while CI is awaited and files `by: evaluator` flags
  (`path` optional) on `review_handoff`, kept across the worker's next report. Advisory only: nothing it writes is read by
  approval, a hold or the merge, and it never blocks, holds or reopens. It is no turn of the item's: a side task off the tick
  (`engine/evaluator.ts`, as the audit), one at a time, no slot, no job, awaited by nothing, so the merge chain never sees it;
  a look whose item merged, was taken over or discarded, or whose session started a turn, is ended and what stood is put back.
  `evaluation` (operational) is its memory: the intent (`running`) is persisted before the model is asked, a restart asks once
  more and never a third time, a quiet failure is retried once (#241), and `patch` (the diff's added and removed lines, hashed)
  makes a rebase-only head no new look; `max_per_item` diffs per item. Beside the Plan it is given what Activity recorded after
  `plan_approved_at` (`decidedSince`, #610: the user's and the orchestrator's decisions, messages, answers and unblock
  instructions, newest kept), and a later decision replaces the plan; while a message or `pending_turn` waits it does not look. One capped custom turn on `evaluator.model` (else the
  orchestrator's), Read/Grep/Glob and `report_evaluation` only, no `secret_env`; journaled `evaluation` and one `usage.turn`
  (role `evaluator`, stage `evaluation`), never the item's totals. `wake_on_problem` and `wake_on_warn` (both on by default) wake `evaluation_flagged` once per look, never for `info` (#634);
  warnings and problems standing at a merge are said in Activity, journaled (`evaluation.standing`) and handed over with `pr_merged`.
- An item that returns to QUEUED after an icebox/backlog round-trip reuses the
  worktree it already has; setup hooks are not re-run.
- A hold (`skip_merge`) carries its reason in `hold_reason`, which lasts exactly as long as the
  hold (`DataStore.mutateItem` drops it) and ends with the item's run (`applyTransition`). Every
  hold is built by `holdOps`: the user's **Approve and hold the PR**, the orchestrator's
  `skip_merge` / `approve_plan`, the worker's `report_done` `hold`. A plan that states a merge
  hold is found by `holdShapeOf`, read from the Plan as it stands and never persisted; a hold the
  user released or left out is not put back by the worker (`op_data.hold_waived`) (#97).
  `hold_waits_on` says who a hold waits on (#195): a `person`'s (the user, `review.hold_into`, a loop's
  review, a review hold) is drafted under `ci.draft_while_held`; an `agent`'s (the orchestrator, the worker,
  a scope check; unset reads so) holds the merge only, its PR kept ready so CI runs. A run in flight is never
  cancelled by drafting. Only the user releases a `person`'s hold: `unskip_merge` refuses it in words (#339).
- **Loop until green** (#171) is the orthogonal, authoritative `loop: {max_iterations, goal?}`, not a
  `kind`. The worker's `report_iteration` tallies each pass into `loop_state` and Activity and counts
  it against `max_iterations`; the pass that spends it unless green blocks `loop_cap` (tally + diff).
  A turn that ends mid-loop is carried on once per new iteration, else `loop_stalled`. `report_done`
  is refused until green, and the first one carries `review` (REVIEW.md): filed in Notes and as an
  attachment, and the PR held by `holdOps` (`loop review: …`) unless `hold_waived`.
- `taken_over` (**take over** / **hand back**, `Engine.takeOver` / `handBack`) is also
  orthogonal: a person finishes the item by hand. It aborts the live turn, drops what
  was queued for it, and every drive path (turns, wakes, triage, stalls, fix turns,
  merge, cleanup) skips the item until it is handed back; CI is still read. Hand-back
  resumes from persisted state. A manual move into IN_REVIEW also stops the session.
- Cost is per turn (#64): a resumed conversation reports its running total, so the port takes
  what that rose by (`settleCost`; the baseline is the transcript's last `cost-state`, else
  `session_context.total_usd`). `session_context` also holds the conversation's window and the
  price the CLI quoted for reloading it; every turn goes one of three ways on that estimate
  (`chooseTurnPath`): resume, a **fresh session** with a brief rendered from the item file and
  git (`fresh-brief`; the resume is unaffordable, above `budget_usd_fresh_above` or its window above
  `fresh_above_context_tokens` (#464), only for a
  prompt that stands on its own; explicit provider handoffs may plan or answer a persisted question when both the original question and answer are carried), or
  `over_budget` before anything is spent. The fresh session replaces `session_id`; its intent is
  persisted first (`op_data.fresh_brief`). `commit_paths` commits named dirty files with no turn.
  Every turn and wake that ran journals one `usage.turn` as it ends (provider, model, role, dollars or tokens as
  the runner reports them); the Usage page (`GET /usage`, #236) reads only those, never item totals (pre-#107 ones are inflated).
  Each keeps the turn's token split (#345: `input`, `cache_read`, `cache_write` with `cache_ttl_s`, `output`, `context` at
  its end), summed from the stream once per response, never from the result's running totals; `tokens` is the work paid in
  full (input + cache write + output). The per-item efficiency report (#346: the item's **Efficiency** panel,
  `GET /items/:id/efficiency`, the Usage page's 7-day ranking, `GET /usage/items`) reads the same entries: each carries its
  `stage` (planning, implementation, fix once the PR is open, conflict), `resumed` and `start_context` (the first response's
  window: a new conversation's startup weight), and a wake its `items`, which share its cost. A worker command matching
  `test_runs.patterns` (Bash on Claude, or a run_heavy batch) journals one `test.run` with the worktree's tree as it ended (#347);
  whole-suite runs and repeats on a tree unchanged since that command's green run are the report's wasted runs, never refused.
  The daily efficiency audit (#348, `efficiency_audit`, off by default) builds its digest of these in code (`auditDigest`) and
  spends one capped wake on the orchestrator's model whose only tool files one planestro feedback note (or a line on that key's
  note while it stands unacted; a key already filed as an issue or handled is `nothing_new`, no note); `efficiency.audit` and
  the slot's `op.begin` are its memory, so a slot never runs twice. Settings → Orchestrator lists every run (`GET /efficiency/audits`).
- A report (`submit_plan`, `submit_breakdown`, `report_done`, `report_blocked`) whose call never reached planestro is applied
  from the turn's record (#167): the port keeps the session's last lost report with its arguments, the engine
  persists it in `op_data.outbox` and applies it through the same tool when the turn ends (or at the next start),
  and those tools are idempotent. Rejected/invalid reports are retained as `op_data.rejected_report`
  for inspection, removed from the replay outbox, and active work blocks `connection_lost`; they do not retry forever
  (a `report_done` refused for debug markers resumes the session with the refusal instead). `report_done` is refused
  in words while the branch adds a `planestro:debug-begin`/`-end` line (the `debug` template, #240; `addedLinesWith`). The prompt goes to the SDK as a stream held open while background work runs, so
  stdin is not closed under it (sdk-notes gotcha 11). A drop is shown on the item within the turn (`DropWatch` →
  `op_data.mcp_drop`, the card's **lost connection**, cleared once the next turn's first planestro call answers); a work turn
  that ends after one with no report landed or applied blocks `connection_lost`, with the session's last message for the
  orchestrator to recover the report from.
- An instruction waiting for a slot, pause, drain or provider guard is persisted in `op_data.pending_turn`;
  `active_turn` preserves the instruction during execution for restart recovery. Answers include their exact
  question/ruling. Ending a turn cannot erase a newer queued answer; a takeover/discard clears both intents.
  Deferred work holds no process or slot, and a pending fix prevents its PR from merging over the instruction.
  Saved turns use the item's permitted model fallback, without bypassing provider guards. The board shows
  “waiting: saved instruction” and explains admission waits, including an incompatible phase or missing model.
  Restart recovery replays the saved instruction in the compatible session, preserving its answer/ruling
  rather than substituting a generic carry-on prompt.
  `report_blocked` is refused in words while user messages wait for the session (#491): they go as its next turn, never under a block.
- A session slot is held only while something drives the item (a turn, an engine step,
  an op), never by an epic. An active item that nothing drives for
  `concurrency.stall_after_min` is carried on once (`driveStalls`), then blocked `stalled`.
- A turn or orchestrator wake that failed before it did anything (`quietTransientFailure`: no message, tool call,
  file change or report; never auth, quota or a cap) is retried once after `concurrency.transient_retry_after_s` (#241):
  the stop is recorded with `op_data.transient_retry.due_at` (no triage, not needs-you) and `driveTimedRetries`
  runs `retryOp` from the tick; a wake is queued again with `retry.not_before`. A second failure stops as before.
  A Codex turn ended by apply_patch's "multiple operations target <file>" (#344, `patchRejected`) is retried the same way, told why.
  A `usage_exhausted` stop waits out its recorded reset the same way (#296: the orchestrator's `retry_at_reset`, the
  card's **Wait for the reset**): `op_data.usage_retry.due_at` (reset + 60 s, not needs-you), retried once; a second stops as before.
- The concurrency control (#330, `concurrency.ts`) changes `max_sessions` / `runner_limits` through the Settings write
  path, journaled `concurrency.changed` (who, why, from → to), so the last change rolls back in one step. Its guard,
  `concurrencyAdvice`, reads the `ci.result` entries the engine journals once per run attempt (a check killed at its
  timeout: rc=137, a job past its limit) and host load; a raise above it needs a confirm. Runner limits share the
  session slots and never do. `concurrency.guard.auto_step_down` (opt-in) rolls a raise back on the tick. A raised
  limit wakes the turns waiting for a slot.
- `priority` (#194: `high | medium | low`, optional, authoritative) orders before `rank` wherever items are
  listed (`sortByRank` → `DataStore.listItems`): each column, admission, the orchestrator's lists. A rank orders
  an item within its band; a move beside another band snaps to its own band's edge. Unset sorts last, as before.
- Frontmatter keys are classified authoritative / operational / derived in
  `packages/shared/src/schema.ts`; derived values (`base_branch`, `lane`,
  `needs_you`, …) are never persisted. Dependencies unblock on MERGED.
- Permission rules merge three layers (#229): `~/.planestro/policy.yml` (machine, hand-edited, read-only in the UI),
  the project's `permissions`, then `planestro.local.yml`'s; lists are unioned (`DataStore.permissionRules`, each rule
  with its sources), a deny from any layer wins (`sdkRules` keeps a touched allow off the SDK's list), secrets first. Suggestions,
  redirects and drift read the merged rules.
- The secret-file deny list (#227) is never overridden. A value a step needs from such a file is handed over by name (#501):
  `secret_env` in planestro.local.yml (hand-edited only: no Settings field, API or tool writes it) maps an env var to a dotenv
  planestro reads as each implement or fix turn starts, into that session's environment and its `run_heavy` commands (never a
  planner's or the orchestrator's). Values never reach a prompt, the journal, Activity or an item file; output is redacted. A
  refused read names the variables the session has; a plan naming a secret file is warned about at hand-in (`secretsNamedIn`).
  `planestro.local.yml` and `~/.planestro/policy.yml` are themselves on the list, so no ruling lets a worker sanction itself.
  Every worker session and its `run_heavy` commands also get `PLANESTRO_ITEM` (#544), never a secret: a project's own
  scripts can tell a planestro worker from CI or a person.
- Allow rules are suggested from the ruling history, never applied (`allowSuggest.ts`, #169: `planestro
  permissions suggest`, `GET /permissions/suggest`, the Console). Rulings come from Activity
  (`permission allow (reason): Bash(…)`) and, whole, from `permission.answered` (`tool`, `command`,
  `reason`); only safe classes get a `…@worktree` rule, and one that the replay finds would have let any
  past denial through, alone or with the others, is refused (zero false allows on the history).
  `permissions.redirect` (`{rule, message}`, #203) is a deny with a reason, merged across layers like #229's
  and judged in `makePolicy` after every deny: a match is refused up front, never parked. Suggest offers
  redirect candidates with the snippet that installs one, never installs it, and skips what one covers.
  The same report (#203) offers redirects (a kind of command denied every time from several items, its reason, never
  one a past approval would have hit) and drift over the journal's `tools.ran` (one per Claude worker turn: what ran
  without a park): allow rules nothing matched, approvals rising. Neither is applied. A delegated permission request
  carries the earlier rulings on its kind of command and the `permission-rubric` partial.
  One rule is offered to the user by itself (#622, `ruleOffer.ts`): when the orchestrator allows a Bash request and that kind of
  command's worktree rule would have saved `RULE_OFFER_AFTER` parks, with no request of its kind ever denied and never for what
  installs, removes or edits, planestro asks once in a question (`permission.rule_offered` is the memory; no item, no wake).
  The page's **Add this rule** is the user's Settings write, from this machine only; it is never applied otherwise.
  Beside them stand planestro's own built-in readers (`BASE_ALLOWED`, after every deny): what only reads, every path it
  names in the worktree or a scratch folder. That covers Read/Grep/Glob there (symlinks followed, the main checkout still
  asks) and a `sed` or `awk` whose script only prints (`filterAt`: no `w`/`e`/`r`, no `system`/`getline`/`|`/`print >`) (#503).
  `git checkout <ref> -- <paths>` alone is allowed when git shows nothing uncommitted at or under any path, all inside
  the worktree (`restoreFromRef`, #537): the restore lands as a new commit; a dirty path or a bare `checkout --` parks.
  A word quoted whole is text, so `.*` in a grep pattern is no glob (#615), unless the segment hands it to another shell (`RESHELLS`).
- Semantic git commits only (`HH-143: approve plan`), scoped to the paths the
  mutation touched; telemetry is checkpointed (`planestro: checkpoint <ts>`).
- Releases (`releases/<version>.md`) are a second file type beside items: status
  `planned | submitted | released | cancelled`, the item ids they shipped, and
  sections named by the project's `releases.sections` (with `max_chars` / `carry`).
  They never drive the engine; which finished items belong to one is date
  arithmetic (`releaseCandidates`), offered to the user, never applied. An item may
  be planned for one ahead (#375: `release`, authoritative, planning data the engine
  never reads); new items take `releases.default` (a version or `next`, open releases
  only), an epic's children the epic's. A planned item is no date hint; the page
  offers its landed ones when it ships, and a rename, cancel or delete asks before
  moving or clearing them (`retargetItems`).
- Orchestrator questions (`questions/Q-<n>.md`, schema 3) are a third file type: status
  `open | resolved | withdrawn`, an optional `item`, and `# Summary`, `# Details`,
  `# Recommendation`, `# Thread` (`- <ts> [user|orchestrator|app] text`). `ask_user` creates
  one; a post in its thread wakes `question_message`, "Still relevant?" wakes `question_review`
  (which ends in `resolve_question` / `update_question`, or planestro notes "reviewed, no
  change"). An item reaching FINISHED or ICEBOX resolves its open questions in the store
  (`settleQuestions`), never by asking the model.
- Schedules (`schedules/<name>.md`, schema 7, #247) are a fourth file type: cron, `tz`, an item title and
  `# Description` template (`{{date}}`, `{{slot}}`, `{{schedule}}`). `driveSchedules` (tick, after the pause check)
  files one item per slot keyed `scheduled_from: <name>:<slot>`; that key and the schedule's `last_slot` / `armed_at`
  mean a restart never files twice, a sleep files the latest missed slot once. `skip_if_open` skips while the last
  one is open. `submit` is honoured only with `created_by: user` and set only by the user (#73).
- Issues of `code_repo.github` become items through `importIssues` (`planestro import issues`, the board's **Import
  issues**, #231): the ones picked, or every open one with `issues.import_label`. `source: {github_issue}` is the evidence
  an issue is in (never filed twice); nothing is submitted (#73); the PR says `Closes #N` only with `source.closes`.
- Provider switches in either direction keep item state, worktrees, PRs and decisions, using the existing fresh-brief intent. `agent_sessions` (schema 4) stores a session id, role and tool contract per runner; an app-server thread also records the MCP servers it started with (`mcp`), since a resumed thread keeps those tools, and a different set starts a fresh brief (#366). A model row's MCP servers reach implement and fix turns on Claude and app-server rows (Codex through planestro's bridge, `externalTools`), never a planner. Provider usage guards are machine-local and independent of the global user/disk pause. Orchestrator model changes apply next wake without a restart; its queue remains in memory, including when a wake hits its token cap.
  Sessions run on the CLIs' own logins, never a model API key (`claudeEnv` drops `ANTHROPIC_API_KEY` and the Bedrock /
  Vertex switches; a local file's old key is dropped at load). A second login for the same runner is a named account (#242: `accounts` in planestro.local.yml,
  a `home` config dir, never a credential): a model row or the item (`account`) picks it, a missing one blocks
  `account_missing` rather than bill the default login, and guards / `model_unavailable` are keyed per account. Out of usage
  with another account free, the engine files the card itself (`continue_on_account`, `wait_for_reset`; no triage); a
  conversation resumes only from the same store (`sameSessionStore`), else a fresh brief.
- A provider guard is said on the banner under the top bar with its Retry (`guardSays`), and once its window has reset with
  nothing to resume it (`guardNeedsYou`: `auto_resume` off or no `resume_at`) it is counted beside the items in "Needs you",
  never as an item's `needs_you`; `get_state` lists `engine.provider_guards`; a threshold or warning reading under
  `USAGE_GUARD_RESET_MARGIN_MS` (10 min) from its reset does not trip, a `rejected` one always does (#579).
- A wait on a person (an item whose `needs_you` turns true, an open orchestrator question) is announced once
  (#224): `NeedsYouWatch` (`engine/needsYou.ts`) sees every store event, journals one `notification`
  (`on_needs_you`, with an absolute link) per wait key and runs `notifications.on_needs_you`. It holds back while a
  client's input heartbeat (`client.active` on the WebSocket) is under `notifications.idle_after_min` old; its memory
  across restarts is the journal.
- A request from this machine (`fromThisMachine`: a loopback peer with no proxy's forwarding header) needs no token; any other must carry a paired device's (#403:
  `pairingGuard`, after `requestGuard`): the `planestro_token` cookie or `Authorization: Bearer`, else 401 (a page load
  goes to `/pair`). `planestro pair` asks the running server, from this machine only, for a one-time code (in memory,
  10 min) with `/pair?code=` links for the addresses a device can reach (`pairLinks`: none on a loopback bind) and a QR of
  the first (Settings → Access); the link carries the code, never a token, and `/pair` only fills it in. `/pair` trades
  it for a token whose sha256 alone lands in `paired_devices` (planestro.local.yml), read on
  every request so a revocation applies to the next one. The page never sees a hash (`publicLocal`).
- The guard's host list follows the machine (#599, `liveHosts`): on a wildcard bind the interface addresses and hostname are read again on a Host
  miss (at most every `HOSTS_MISS_REREAD_MS`) and on a hit against a reading older than `HOSTS_MAX_AGE_MS`; `allowed_hosts` and the declared
  Origins are read from `store.local` per request. The Host is only looked up, never added.
- An item's MCP call cap (`mcp_budget`, else the row's `mcp_calls_per_item`) is counted as each call is let through (`op_data.mcp_calls`) and settled when
  its result arrives (#598, `mcpBudget.ts`, `onMcpResult` from both ports): a call the server answered with an error is handed back, at most as many as the
  cap itself; one with no answer (timeout, lost connection, interrupt) stays counted. The worker is told beside the error, and after 3 failures in a row its
  next call is refused once, in words (`op_data.mcp_failed`).
- A paid implementer's plan states its calls on a line `MCP budget: <n>` (`mcpBudgetOf`: a heading, bullet, numbered step or bold reads too, a list's `1.` under it never, #600).
  The approval form offers `mcp_budget`, else that line, else `op_data.mcp_budget_suggested`: the number the orchestrator's refused `approve_plan` (`mcp_budget`) named,
  kept only while PLAN_READY (`DataStore.mutateItem` drops it), never a budget; only the user's approval sets one (#157).
- An HTTP MCP server may sign in with OAuth (#526, `mcpOAuth.ts`, on the MCP SDK's `client/auth.js` helpers): `oauth` beside the server in planestro.local.yml
  holds what the user set (`client_id`, `client_secret`, `scope`), the client planestro registered (bound to its issuer and redirect) and the login (bound to the
  url); all keys, `(set)` in `publicLocal`, never logged, journaled or prompted with. Sign-in is the user's, from this machine only (`McpSignIns`, in memory):
  discovery from the 401 (RFC 9728 / 8414), https endpoints only, issuer and PKCE (S256) checked, `state`, `resource`, and a callback at `OAUTH_CALLBACK_PATH`,
  the guard's one cross-site exception (`oauthCallbackNavigation`: that GET as a top-level navigation; single-use `state`, ten minutes, `iss` checked).
  No turn waits on a sign-in: `mcpTurnAuth` renews the login in code as an implement or fix turn starts and a login that is missing or refused blocks `mcp_auth`
  (never triaged: no tool signs in), its turn kept in `pending_turn`, never a session without the server. A finished sign-in is the evidence: `Engine.mcpSignedIn`
  unblocks every item stopped on that server, but for one whose model names another that is still signed out (a new `BLOCKED (mcp_auth)` line says which). Claude gets the token as the server's `Authorization` header and a renewed one before the
  call that needs it (`loginKeeper` → `setMcpServers`); the app-server bridge sends it itself (`McpLogin.fetch`, renewing on a 401). One renewal per server at a
  time; a refused one ends the login (`lapsed`), an unreachable authorization server does not. `agent_sessions.mcp` holds names, so a renewed token moves nothing.
  Sign-out deletes the login first, then asks the provider to revoke it (RFC 7009, best effort, the outcome said and kept in `lapsed`). A call on a login that
  ended under a turn (signed out, lapsed, the server edited) is refused by the engine before it is made or counted (`mcpRefusal`: `onPermission`, and Claude's
  PreToolUse `endedLoginHook`, so no allow rule passes it), said once in Activity; the turn goes on, and `loginKeeper` takes the server out of a Claude session.
  Test answers `needs_sign_in` apart from unreachable; Import asks a header-less HTTP server once and marks one that answers 401.
- Schema changes go through `packages/server/src/migrations` and bump
  `SCHEMA_VERSION`; a newer data dir opens read-only.
- `planestro sample` (`packages/server/src/sample.ts`) is the no-credentials demo
  the README leads with; it writes through the DataStore and `sample.test.ts`
  drives an item from it to FINISHED, so a schema or lifecycle change that would
  break the demo fails the suite.
- SDK behaviour the engine relies on is recorded in `docs/notes/sdk-notes.md`
  (validated versions in `packages/server/src/compat.ts`).
