import { Hono } from 'hono';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { STATUSES, PRIORITIES, KINDS, decisionOf, laneOf, findModel, canPlan, getSection, mcpBudgetOf, getQuestionSection, parseThread, charCount, RELEASE_STATUSES, DATE_RE, type DecisionAction, type ReleaseSectionDef } from '@planestro/shared';
import { actingAs, type DataStore, type StoredItem, type StoredQuestion, type StoredRelease, type ItemOp } from '../store/DataStore.ts';
import { notesWithLinks, fileNote, markNotes } from '../engine/feedback.ts';
import type { GhPort } from '../engine/ports.ts';
import type { Engine } from '../engine/Engine.ts';
import { TOOL_VERSION } from '../config.ts';
import { listInstances, readInstance, pgidOf, uptime, type Instance } from '../instances.ts';
import { itemView, providerGuardsView, releaseView } from './views.ts';
import { itemModelSwitchOps } from '../providerSwitch.ts';
import { allowedHosts, hostnameOf, fromThisMachine } from '../guard.ts';
import { McpAttachments, readMcpAttachments, type McpAttachmentInput } from './mcpAttachments.ts';

// ---- the operator MCP endpoint (#175, step 2) ----
// `/mcp` on the running server: the backlog for whoever operates planestro from an MCP client
// (Claude Code, Codex, Cursor), registered at user scope. Read-only, unless the project sets
// `operator_mcp.allow_writes`: then `create_item` too, which files to NOT_YET_SUBMITTED and nothing
// more (#232): submitting stays the user's word (#73). `operator_mcp.allow_actions`, a separate opt-in,
// adds the item actions a supervising session needs (#365), each through the same engine call as the
// board's route and written to Activity as `[operator]`, not `[user]`; plan approval, merges and
// discards stay on the board unless `operator_mcp.allow_decisions`, a third opt-in, offers them too (approve or send back
// a plan, discard, close as done). Submitting an item and moving it in or out of the Icebox or along its column is a fourth,
// `operator_mcp.allow_submit`: the developer's own session at the keyboard does what they ask without going around the
// endpoint to the board's HTTP routes, where it would read as `[user]`. Item edits and the feedback notes ride the first two; an item's planner and
// implementer are a fifth, `operator_mcp.allow_models` (#577), on `create_item` and `edit_item`; the two taps that are the user's own (a card option that
// carries an action, #73, and an audition's picks, #207) are a sixth, `operator_mcp.allow_card_actions` (#577). It is a different thing from
// the in-process `planestro` server each worker and the orchestrator get (submit_plan, report_done,
// …), and must never reach them: workers never touch planning state (invariant 1). They run with
// strictMcpConfig (Claude) or --ignore-user-config (Codex), so a user-scope registration is not
// inherited, and a project's own MCP servers may not point at an operator endpoint (operatorMcpUrl).

/** The tools this endpoint always offers. */
export const OPERATOR_READ_TOOLS = ['list_items', 'get_item', 'get_state', 'list_notes', 'list_questions', 'list_releases', 'get_release'] as const;
/** Listed only with `operator_mcp.allow_writes` (#232); off, they are unknown tools. Files only: nothing starts work. */
export const OPERATOR_WRITE_TOOLS = ['create_item', 'edit_item', 'attach_file', 'mark_note', 'edit_release'] as const;
/** Listed only with `operator_mcp.allow_actions` (#365); off, they are unknown tools. */
export const OPERATOR_ACTION_TOOLS = ['unblock_item', 'send_message', 'answer_question', 'answer_question_card', 'answer_decision', 'answer_audition', 'answer_review_choice', 'decide_permission', 'sync_item', 'rerun_ci', 'file_note'] as const;
/** Listed only with `operator_mcp.allow_decisions`: the board's decisions about an item's run, for a supervising session the user directs. */
export const OPERATOR_DECISION_TOOLS = ['approve_plan', 'reject_plan', 'discard_item', 'close_as_done', 'set_hold', 'release_hold'] as const;
/** Listed only with `operator_mcp.allow_submit`: submit an item, move it in or out of the Icebox or along its column, as the board does. */
export const OPERATOR_SUBMIT_TOOLS = ['submit_item', 'move_item'] as const;
/** Every tool this endpoint can offer; operatorMcp.test.ts pins that a worker session gets none of them. */
export const OPERATOR_TOOLS = [...OPERATOR_READ_TOOLS, ...OPERATOR_WRITE_TOOLS, ...OPERATOR_ACTION_TOOLS, ...OPERATOR_DECISION_TOOLS, ...OPERATOR_SUBMIT_TOOLS] as const;

/** Each opt-in, what it adds: named in the endpoint's instructions while it is off, so a session says which setting would offer a tool instead of going around the endpoint. */
const OPT_INS = [
  ['allow_writes', 'create_item, edit_item, attach_file, mark_note, edit_release'],
  ['allow_actions', 'unblock_item, send_message, answer_question, answer_question_card, answer_decision, answer_audition, answer_review_choice, decide_permission, sync_item, rerun_ci, file_note'],
  ['allow_decisions', 'approve_plan, reject_plan, discard_item, close_as_done, set_hold, release_hold, and a release marked released or cancelled, on edit_release'],
  ['allow_submit', 'submit_item, move_item'],
  ['allow_models', "an item's planner and implementer, on create_item and edit_item"],
  ['allow_card_actions', "a decision-card option that carries an action, on answer_decision, an audition's picks, on answer_audition, and the pick on a review's choice cards, on answer_review_choice"],
] as const;

/** Where the opt-ins are, said in every refusal that names one (#577): a session relays it to a user who is away from the board. */
const SETTINGS_PLACE = 'Settings → Project → "Your own MCP clients"';
const MODELS_OFF = `setting an item's planner or implementer needs operator_mcp.allow_models; it is off (${SETTINGS_PLACE} → "May set an item's models"), so nothing was changed: the user sets it on the board, or turns that on`;

const CARD_ACTIONS_SWITCH = `operator_mcp.allow_card_actions; it is off (${SETTINGS_PLACE} → "May take card actions and answer auditions")`;
const CHOICE_OFF = `picking between a review's options is the user's own call: relaying it from here needs ${CARD_ACTIONS_SWITCH}, so nothing was picked: the user picks on the item's page, or turns that on; there is no other path from here`;
/** The choice a held hand-off still asks of the user (#624), if one stands unpicked. */
const openChoiceOf = (store: DataStore, itemId: string) => { const fm = store.getItem(itemId)?.file.frontmatter; const ask = fm?.status === 'IN_REVIEW' ? fm.review_handoff?.ask : undefined; return ask && !ask.picked ? ask : undefined; };
const AUDITION_OFF = `picking an audition's takes is the user's own call: relaying it from here needs ${CARD_ACTIONS_SWITCH}, so nothing was picked: the user picks on the item's page, or turns that on; there is no other path from here`;

/**
 * Why this session may not pick a card option that carries an action, or null (#577). The action is the user's own tap (#73):
 * it is taken from here only with `allow_card_actions`, read per call. One that discards or closes an item needs the opt-in
 * that offers those here too, and a remote branch's deletion never leaves the board. What the tap itself refuses
 * (`actionRefusal`) is the engine's to say, as on the board.
 */
function cardActionRefusal(store: DataStore, label: string, action: DecisionAction): string | null {
  const cfg = store.config.operator_mcp;
  if (!cfg.allow_card_actions) return `"${label}" carries an action (${action.tool}), which is the user's own tap: picking it from here needs ${CARD_ACTIONS_SWITCH}, so nothing was done: the user picks it on the board, or turns that on; from here, an option with no action, or an answer in words where the card takes one, is the only other path`;
  if ((action.tool === 'discard_item' || action.tool === 'close_as_done') && !cfg.allow_decisions) return `"${label}" carries ${action.tool}, which also needs operator_mcp.allow_decisions; it is off (${SETTINGS_PLACE} → "May make decisions on items"), so nothing was done: the user picks it on the board, or turns that on`;
  if (action.tool === 'discard_item' && action.args.delete_branch === true) return `"${label}" deletes a remote branch, which stays the user's tick on the board: nothing was done`;
  return null;
}

/** A refused answer says where the answer belongs instead: the item's audition, or an open question card about it (#577). */
function answerElsewhere(store: DataStore, tool: string, itemId: string, message: string): string {
  if (tool !== 'answer_question' && tool !== 'answer_decision') return message;
  const cards = store.listQuestions({ status: 'open', item: itemId }).map((q) => q.id);
  return `${message}${store.getItem(itemId)?.file.frontmatter.awaiting === 'audition' ? '; it waits on an audition: answer_audition' : ''}${openChoiceOf(store, itemId) ? '; its review asks the user to choose between options: answer_review_choice' : ''}${cards.length ? `; ${cards.join(', ')} ${cards.length === 1 ? 'is an open question card' : 'are open question cards'} about it: answer_question_card` : ''}`;
}

/** A model named for a role must be a row the project defines, and a planner one that can plan: the board's own check. */
function requireModels(store: DataStore, fields: { planner?: string; implementer?: string }): void {
  for (const [role, ref] of Object.entries(fields)) {
    if (ref === undefined) continue;
    const m = findModel(store.config, ref);
    if (!m || (role === 'planner' && !canPlan(m))) throw new Error(`Model ${ref} cannot serve as ${role} (${store.config.models.map((x) => x.id).join(', ')})`);
  }
}

/** Whether a URL is some planestro server's operator endpoint: `/mcp` on a host and port a recorded instance serves, or any loopback `/mcp` on a known port. */
export function operatorMcpUrl(url: string, instances: (Pick<Instance, 'port'> & Partial<Pick<Instance, 'host' | 'url'>>)[] = [], aliases: readonly string[] = []): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.pathname.replace(/\/+$/, '') !== '/mcp') return false;
  const knownHosts = allowedHosts('0.0.0.0', aliases);
  // Wildcard bind addresses can also route to the local server. They are not UI
  // Host-header allowances, but must never be exposed as worker MCP endpoints.
  knownHosts.add('0.0.0.0'); knownHosts.add('::');
  for (const i of instances) {
    if (i.host) knownHosts.add(hostnameOf(i.host));
    if (i.url) { try { knownHosts.add(hostnameOf(new URL(i.url).hostname)); } catch { /* invalid stale record */ } }
  }
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return knownHosts.has(hostnameOf(u.hostname)) && instances.some((i) => i.port === port);
}

/** One line per item, enough to triage from: the rest is in get_item. */
function itemSummary(store: DataStore, item: StoredItem) {
  const fm = item.file.frontmatter;
  const d = store.derived(item);
  return {
    id: fm.id, title: fm.title, kind: fm.kind, status: fm.status, category: fm.category, ...(fm.priority ? { priority: fm.priority } : {}),
    ...(fm.parent ? { epic: fm.parent } : {}),
    ...(fm.blocked ? { blocked: fm.blocked_reason ?? true } : {}),
    ...(fm.awaiting ? { awaiting: fm.awaiting } : {}),
    ...(d.needs_you ? { needs_you: true } : {}),
    ...(fm.op ? { op: fm.op } : {}),
    ...(fm.pr ? { pr: fm.pr, ci: fm.ci_result } : {}),
    ...(fm.skip_merge ? { held: fm.hold_reason ?? true } : {}),
    ...(fm.taken_over ? { taken_over: true } : {}),
    updated_at: fm.updated_at,
  };
}

/** This server's own `planestro start` record, when it was started that way; the other live instances on the machine. */
function instancesView(dataDir: string) {
  const own = readInstance(dataDir);
  // This process, or the --watch supervisor that leads its group: a record left by an earlier run is not us.
  const self = own && (own.pid === process.pid || own.pgid === pgidOf(process.pid)) ? own : undefined;
  const others = listInstances({ prune: false }).live.filter((i) => i.data_dir !== dataDir);
  const show = (i: Instance) => ({ data_dir: i.data_dir, url: i.url, mcp: `${i.url}/mcp`, pid: i.pid, pgid: i.pgid, watch: i.watch, up: uptime(i.started_at), log: i.log });
  return { this: self ? show(self) : null, others: others.map(show) };
}

function stateSummary(store: DataStore, engine: Engine) {
  const items = store.listItems();
  const count = (pick: (i: StoredItem) => boolean) => items.filter(pick).map((i) => i.id);
  const byStatus = Object.fromEntries(STATUSES.map((s) => [s, items.filter((i) => i.file.frontmatter.status === s).length]).filter(([, n]) => n));
  const fm = (i: StoredItem) => i.file.frontmatter;
  return {
    project: { name: store.config.project.name, id_prefix: store.config.project.id_prefix, data_dir: store.dataDir, code_repo: store.codeRepoPath() },
    planestro: TOOL_VERSION,
    // `paused` is the global lever only: a provider's usage guard stops that provider's new turns beside it (#579).
    engine: { mode: engine.mode, paused: engine.paused, provider_guards: providerGuardsView(store), read_only: store.readOnly, sessions: engine.sessions() },
    counts: byStatus,
    running: count((i) => ['PLAN_IN_PROGRESS', 'IN_PROGRESS'].includes(fm(i).status) && !fm(i).blocked),
    queued: count((i) => fm(i).status === 'QUEUED'),
    blocked: items.filter((i) => fm(i).blocked).map((i) => ({ id: i.id, reason: fm(i).blocked_reason })),
    needs_you: count((i) => Boolean(store.derived(i).needs_you)),
    awaiting_review: count((i) => fm(i).status === 'PLAN_READY' || (fm(i).status === 'IN_REVIEW' && Boolean(fm(i).skip_merge))),
    open_prs: items.filter((i) => fm(i).pr && fm(i).status === 'IN_REVIEW').map((i) => ({ id: i.id, pr: fm(i).pr, ci: fm(i).ci_result })),
    invalid_files: store.invalid.length,
    instances: instancesView(store.dataDir),
  };
}

const json = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v, null, 2) }] });
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const FILES = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** An item action (#365): it may start a session, push a branch or re-run CI, so it reaches past the backlog's files. */
const ACTS = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
/** What the engine answers in words when it declines (`not now: …`), said back as an error. */
const DECLINED = /^(not now|not possible|refused|nothing to)/;

/** The engine calls the board's routes make that are not on every engine (MockEngine has none of them). */
type ActingEngine = Engine & {
  orchestrator?: { enabled: boolean; wake: (ev: { type: string; item?: string; data?: Record<string, unknown> }) => void };
  unblock?: (id: string, message?: string, by?: 'user', opts?: { fresh?: boolean }) => Promise<void>;
  syncWithBase?: (id: string, opts?: { by?: 'user' }) => Promise<string>;
  answerDecision?: (id: string, answer: { choice?: string; text?: string }) => Promise<void>;
};

/** Who is asking: `local` (a request from this machine, #403) may name a file by its path; any other caller sends its bytes (#555). */
export interface OperatorCaller { local?: boolean }

export function operatorServer(store: DataStore, engine: Engine, caller: OperatorCaller = {}): McpServer {
  // Read per request (the server is made per request), so turning the key off in Settings takes effect at once.
  const cfg = store.config.operator_mcp;
  const { allow_writes: writes, allow_actions: actions, allow_decisions: decisions, allow_submit: submits } = cfg;
  const models = cfg.allow_models;
  const modelField = (role: 'planner' | 'implementer') => z.string().trim().min(1).optional().describe(models ? `The model that ${role === 'planner' ? 'plans' : 'implements'} it, on the user's word: one of ${store.config.models.filter((m) => role === 'implementer' || canPlan(m)).map((m) => m.id).join(', ')}; omitted, ${store.config.defaults[role]}` : 'Refused: operator_mcp.allow_models is off, so models are set on the board');
  const offers = [writes && `create_item, which files a new item${submits ? '' : ' for the user to submit'} (screenshots attached), edit_item, attach_file, mark_note and edit_release (a release page's fields and sections)`, actions && 'item actions (unblock_item, send_message, answer_question, answer_question_card, answer_decision, answer_audition, decide_permission, sync_item, rerun_ci, file_note) that act as the board does, recorded in Activity as [operator]', decisions && 'decisions (approve_plan, reject_plan, discard_item, close_as_done, set_hold, release_hold) as the board makes them', submits && 'submit_item and move_item (Icebox, backlog, order), on the user\'s word'].filter(Boolean).join(', and ');
  const off = OPT_INS.filter(([key]) => !cfg[key]).map(([key, tools]) => `operator_mcp.${key} (${tools})`);
  // A session that wants what no tool offers must not reach for the board's HTTP routes or the item files: it would act as the user, unrecorded as [operator].
  const limits = `Change the backlog only through these tools: never through planestro's HTTP API or by editing its files.${off.length ? ` Off in this project's planestro.yml: ${off.join('; ')}. To do one of those, say which setting would offer it (Settings → Project → Your own MCP clients), or leave it to the user on the board.` : ''}`;
  const server = new McpServer({ name: 'planestro', version: TOOL_VERSION }, { instructions: `The backlog of ${store.config.project.name} (${store.dataDir}), ${offers ? `with ${offers}` : 'read-only'}. get_state for the overview, list_items to find items, get_item for one. ${limits}` });
  server.registerTool('list_items', {
    description: 'List backlog items, one summary line each (id, title, kind, status, priority, epic, blocked reason, awaiting, needs_you, PR and CI). Filters combine.',
    inputSchema: {
      status: z.enum(STATUSES).optional().describe('Only items in this status'),
      epic: z.string().optional().describe('Only the children of this epic id'),
      queued: z.boolean().optional().describe('true: only items waiting in the queue (QUEUED); false: everything else'),
      q: z.string().optional().describe('Text to search titles and bodies for'),
      priority: z.enum(PRIORITIES).optional().describe('Only items with this priority'),
    },
    annotations: READ_ONLY,
  }, async ({ status, epic, queued, q, priority }) => {
    let items = store.search(q ?? '', { ...(status ? { status } : {}), ...(priority ? { priority } : {}) });
    if (epic) items = items.filter((i) => i.file.frontmatter.parent === epic);
    if (queued !== undefined) items = items.filter((i) => (i.file.frontmatter.status === 'QUEUED') === queued);
    return json(items.map((i) => itemSummary(store, i)));
  });
  server.registerTool('get_item', {
    description: 'One backlog item in full: frontmatter, Description, Notes, Plan, Activity, and derived values (base branch, lane, needs_you).',
    inputSchema: { id: z.string().describe('The item id, e.g. HH-143') },
    annotations: READ_ONLY,
  }, async ({ id }) => {
    const item = store.getItem(id);
    if (!item) return { ...json({ error: `no item ${id}` }), isError: true };
    const { park_hint: _hint, ...view } = itemView(store, item);
    return json(view);
  });
  server.registerTool('get_state', {
    description: 'The backlog at a glance: project, engine mode and pause, any provider paused by its usage guard (engine.provider_guards: nothing new starts on that provider until the user presses its Retry on the board, even with paused false), counts by status, what is running, queued, blocked, needs you, awaiting review, open PRs, and the planestro instances running on this machine.',
    inputSchema: {},
    annotations: READ_ONLY,
  }, async () => json(stateSummary(store, engine)));
  if (writes) server.registerTool('create_item', {
    description: 'File a new backlog item (a follow-up, a bug seen in passing). It lands in Not yet submitted for the user to read, edit and submit: nothing starts work on it.',
    inputSchema: {
      title: z.string().trim().min(1).describe('A short title'),
      description: z.string().optional().describe('What is wanted and why, in Markdown: what the planner will read'),
      kind: z.enum(KINDS).optional().describe('item (default), or epic for work that breaks into several items'),
      category: z.string().optional().describe(`One of the project's categories (${store.config.categories.join(', ')}); omitted, ${store.config.defaults.category}`),
      priority: z.enum(PRIORITIES).optional().describe('high, medium or low; omitted, unset'),
      planner: modelField('planner'),
      implementer: modelField('implementer'),
      attachments: McpAttachments.optional(),
    },
    annotations: FILES,
  }, async ({ title, description, kind, category, priority, planner, implementer, attachments }) => {
    try {
      // Checked before anything is filed: a refused model files no item on the default one.
      if ((planner !== undefined || implementer !== undefined) && !store.config.operator_mcp.allow_models) throw new Error(MODELS_OFF);
      requireModels(store, { planner, implementer });
      // Every file checked and read first (#555): a refused screenshot files no item without it.
      const files = readMcpAttachments(attachments, { local: Boolean(caller.local), limits: store.config.attachments });
      // Never the user's word (#73): `created_by` says where it came from, and the actor is not the user.
      const item = store.createItem({ title, ...(description ? { description } : {}), ...(kind ? { kind } : {}), ...(category ? { category } : {}), ...(priority ? { priority } : {}), ...(planner ? { planner } : {}), ...(implementer ? { implementer } : {}), extra: { created_by: 'operator_mcp' }, created_line: 'created through the operator MCP' }, 'engine');
      const attached = await attachAll(store, item.id, files);
      return json({ ...itemSummary(store, store.requireItem(item.id)), ...(attached.length ? { attachments: attached } : {}) });
    } catch (e) { return { ...json({ error: (e as Error).message }), isError: true }; }
  });
  server.registerTool('list_notes', {
    description: "The orchestrator's notes about planestro itself (the Console's Planestro feedback), oldest first, each with what became of it: the issues it was filed as, handled with none, or open. `open` lists only those nothing was done with.",
    inputSchema: { open: z.boolean().optional().describe('true: only notes not yet filed or handled') },
    annotations: READ_ONLY,
  }, async ({ open }) => json(notesWithLinks(store).filter((n) => !open || !(n.links.handled || n.links.issues.length)).map((n) => ({ ts: n.ts, ...(n.item ? { item: n.item } : {}), text: n.data?.text, ...n.links }))));
  server.registerTool('list_questions', {
    description: "The orchestrator's question cards for the user (the Console's questions, each Q-<n> with its own page): status, the item it is about, headline, summary, recommendation, details and thread. Open ones, unless `status` says otherwise. Answering one is answer_question_card (with allow_actions).",
    inputSchema: { status: z.enum(['open', 'resolved', 'withdrawn', 'all']).optional().describe('open (default), resolved, withdrawn, or all'), item: z.string().optional().describe('Only the cards about this item id') },
    annotations: READ_ONLY,
  }, async ({ status, item }) => json(store.listQuestions({ ...(status === 'all' ? {} : { status: status ?? 'open' }), ...(item ? { item } : {}) }).map((q) => questionSummary(q))));
  server.registerTool('list_releases', {
    description: "The project's releases (the Releases page), one line each: version, title, status, the date it aims for or shipped on, tag, how many items it shipped and how many are planned for it. get_release for one in full.",
    inputSchema: { status: z.enum(RELEASE_STATUSES).optional().describe('Only releases in this status') },
    annotations: READ_ONLY,
  }, async ({ status }) => json(store.listReleases().filter((r) => !status || r.file.frontmatter.status === status).map((r) => releaseSummary(store, r))));
  server.registerTool('get_release', {
    description: "One release in full, as its page shows it: its fields, the items it shipped, the items planned for it, and every section the project defines with its text, its character count, its limit if it has one, and whether it carries forward (a new release starts with that text). Changing one is edit_release (with allow_writes).",
    inputSchema: { version: z.string().describe('The release version, e.g. 1.8.0') },
    annotations: READ_ONLY,
  }, async ({ version }) => { try { return json(releaseDetail(store, store.requireRelease(version))); } catch (e) { return opError(e); } });
  if (writes) registerWrites(server, store, engine, caller, modelField);
  if (actions) registerItemActions(server, store, engine as ActingEngine);
  if (decisions) registerDecisions(server, store, engine);
  if (submits) registerSubmit(server, store, engine);
  return server;
}

/** The project's sections first, in its order, then anything else the file holds: as the release page lists them. */
function releaseSectionDefs(store: DataStore, r: StoredRelease): ReleaseSectionDef[] {
  const defs = store.config.releases.sections;
  return [...defs, ...r.file.sections.filter((s) => s.title && !defs.some((d) => d.title === s.title)).map((s) => ({ title: s.title, carry: false }))];
}
function releaseSummary(store: DataStore, r: StoredRelease) {
  const v = releaseView(store, r); const fm = r.file.frontmatter;
  return { version: r.version, ...(fm.title ? { title: fm.title } : {}), status: fm.status, ...(fm.date ? { date: fm.date } : {}), ...(fm.tag ? { tag: fm.tag } : {}), items: fm.items.length, planned: v.planned.length };
}
/** A release as a session reads it (#640): every section with its count and limit, so an edit can be checked before it is sent. */
function releaseDetail(store: DataStore, r: StoredRelease) {
  const v = releaseView(store, r);
  const body = (title: string) => r.file.sections.find((s) => s.title === title)?.body ?? '';
  return {
    ...releaseSummary(store, r), items: r.file.frontmatter.items, planned: v.planned, landed_not_listed: v.landed, updated_at: r.file.frontmatter.updated_at,
    sections: releaseSectionDefs(store, r).map((d) => ({ name: d.title, text: body(d.title), chars: charCount(body(d.title)), ...(d.max_chars ? { max_chars: d.max_chars } : {}), carries_forward: Boolean(d.carry), ...(d.hint ? { hint: d.hint } : {}) })),
  };
}
const listed = (names: string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** A question card as a session reads it: what was asked, and what has been said since. */
function questionSummary(q: StoredQuestion) {
  const fm = q.file.frontmatter;
  const section = (title: 'Summary' | 'Details' | 'Recommendation') => { const body = getQuestionSection(q.file, title); return body ? { [title.toLowerCase()]: body } : {}; };
  return { id: fm.id, status: fm.status, ...(fm.item ? { item: fm.item } : {}), headline: fm.headline, asked_at: fm.asked_at, ...section('Summary'), ...section('Recommendation'), ...section('Details'), ...(fm.resolution ? { resolution: fm.resolution } : {}), thread: parseThread(q.file) };
}

const opError = (e: unknown) => ({ ...json({ error: (e as Error).message }), isError: true });

/** Copy checked files onto an item as managed attachments, as the board's attach does; Activity says `[operator]`. */
async function attachAll(store: DataStore, id: string, files: { name: string; data: Buffer }[]): Promise<string[]> {
  if (!files.length) return [];
  const paths = await actingAs('operator', async () => files.map((f) => store.addManagedAttachment(id, f.name, f.data).path));
  store.journal.append({ type: 'operator_mcp.action', item: id, actor: 'operator', data: { tool: 'attach_file', files: paths } });
  return paths;
}

/** Edits and note links (`allow_writes`): file changes that start, stop or merge nothing. */
function registerWrites(server: McpServer, store: DataStore, engine: Engine, caller: OperatorCaller, modelField: (role: 'planner' | 'implementer') => z.ZodOptional<z.ZodString>): void {
  const models = store.config.operator_mcp.allow_models;
  server.registerTool('edit_item', {
    description: `Edit an item's planning fields and its Description or Notes, as the board's edit does. Nothing here starts, stops or merges work: status, branch, PR${models ? '' : ', models'} and the Plan stay on the board, and holds are set_hold / release_hold (with allow_decisions). A null clears priority, release or parent.${models ? " `planner` / `implementer` change the item's model as the board's picker does, only on the user's word: refused while a turn or engine step runs on it, and a session already under way carries on from a fresh brief." : ' Setting planner or implementer needs operator_mcp.allow_models, which is off.'}`,
    inputSchema: {
      id: z.string().describe('The item id, e.g. HH-143'),
      title: z.string().trim().min(1).optional(),
      category: z.string().optional().describe(`One of ${store.config.categories.join(', ')}`),
      priority: z.enum(PRIORITIES).nullable().optional(),
      release: z.string().min(1).nullable().optional().describe('A release version, or null to clear'),
      parent: z.string().nullable().optional().describe('The epic it belongs to, or null to take it out'),
      depends_on: z.array(z.string()).optional().describe('Item ids it waits on (replaces the list)'),
      planner: modelField('planner'),
      implementer: modelField('implementer'),
      description: z.string().optional().describe('The new Description, whole, in Markdown'),
      notes: z.string().optional().describe('The new Notes, whole, in Markdown'),
    },
    annotations: FILES,
  }, async ({ id, description, notes, planner, implementer, ...fields }) => {
    try {
      const cur = store.requireItem(id);
      // Read per call, like allow_permissions: off, the refusal names the setting and where it is (#577).
      if ((planner !== undefined || implementer !== undefined) && !store.config.operator_mcp.allow_models) throw new Error(MODELS_OFF);
      // The board's own validator (a live turn, a model that cannot plan, the fresh-brief handoff); its Activity line says who.
      const modelOps = itemModelSwitchOps(store, engine, id, { planner, implementer }).map((op): ItemOp => ('activity' in op && op.activity ? { activity: { ...op.activity, actor: 'operator' } } : op));
      const modelFields = modelOps.length ? [planner !== undefined && 'planner', implementer !== undefined && 'implementer'].filter((k): k is string => Boolean(k)) : [];
      const set: Record<string, unknown> = {}; const unset: string[] = [];
      for (const [k, v] of Object.entries(fields)) { if (v === null) unset.push(k); else if (v !== undefined) set[k] = v; }
      if (set.category && !store.config.categories.includes(set.category as string)) throw new Error(`unknown category ${set.category}`);
      if (set.release) store.requireRelease(set.release as string);
      if (set.parent && store.requireItem(set.parent as string).file.frontmatter.kind !== 'epic') throw new Error(`${set.parent} is not an epic`);
      for (const d of (set.depends_on as string[] | undefined) ?? []) if (!store.getItem(d)) throw new Error(`no item ${d}`);
      const ops: ItemOp[] = [...modelOps, ...(Object.keys(set).length ? [{ set }] : []), ...(unset.length ? [{ unset }] : []), ...(description !== undefined ? [{ section: 'Description', body: description }] : []), ...(notes !== undefined ? [{ section: 'Notes', body: notes }] : [])];
      if (!ops.length) return json(itemSummary(store, cur));
      const edited = await actingAs('operator', async () => store.editItem(id, ops));
      store.journal.append({ type: 'operator_mcp.action', item: id, actor: 'operator', data: { tool: 'edit_item', fields: [...modelFields, ...Object.keys(set), ...unset, ...(description !== undefined ? ['Description'] : []), ...(notes !== undefined ? ['Notes'] : [])] } });
      return json(itemSummary(store, edited));
    } catch (e) { return opError(e); }
  });
  server.registerTool('edit_release', {
    description: "Edit a release page (#640), as the Releases page does: its title, the date it aims for, its tag, and the text of any section by name (get_release lists them). Each section given is replaced whole; the others are left alone. A text over its section's limit is refused, naming the section and the count, and then nothing is changed. `status` planned or submitted is a plain edit; released or cancelled is the user's decision: it needs operator_mcp.allow_decisions and the user's `word`. Nothing here creates, renames or deletes a release, or changes which items it shipped: those stay on the page.",
    inputSchema: {
      version: z.string().describe('The release version, e.g. 1.8.0'),
      title: z.string().nullable().optional().describe('The title, or null to clear'),
      date: z.string().nullable().optional().describe('YYYY-MM-DD: the date it aims for (or shipped on), or null to clear'),
      tag: z.string().nullable().optional().describe('The git tag, or null to clear'),
      status: z.enum(RELEASE_STATUSES).optional(),
      word: z.string().trim().min(1).optional().describe('What the user said, when status is released or cancelled, e.g. "1.8.0 went live this morning"'),
      sections: z.record(z.string().min(1), z.string()).optional().describe('Section name to its new text, whole, e.g. { "Keywords": "…" }'),
    },
    annotations: FILES,
  }, async ({ version, status, word, sections, ...fields }) => {
    try {
      const cur = store.requireRelease(version);
      const defs = releaseSectionDefs(store, cur);
      const given = Object.entries(sections ?? {});
      const unknown = given.map(([name]) => name).filter((name) => !defs.some((d) => d.title === name));
      if (unknown.length) throw new Error(`${version} has no section ${listed(unknown.map((n) => `"${n}"`))}: its sections are ${listed(defs.map((d) => `"${d.title}"`))} (names are exact); nothing was changed`);
      // The page shows a counter and lets the user go over on purpose; a session's text is checked, since nobody is watching the counter.
      const over = given.map(([name, text]) => ({ name, n: charCount(text), max: defs.find((d) => d.title === name)!.max_chars })).filter((x) => x.max !== undefined && x.n > x.max);
      if (over.length) throw new Error(`${over.map((x) => `"${x.name}" is ${x.n} characters, over its limit of ${x.max}`).join('; ')}: nothing was changed`);
      if (fields.date && !DATE_RE.test(fields.date)) throw new Error('date: YYYY-MM-DD');
      const moves = status !== undefined && status !== cur.file.frontmatter.status;
      if (moves && (status === 'released' || status === 'cancelled')) {
        if (!store.config.operator_mcp.allow_decisions) throw new Error(`marking a release ${status} is the user's decision: from here it needs operator_mcp.allow_decisions; it is off (${SETTINGS_PLACE} → "May make decisions on items"), so nothing was changed: the user sets it on the Releases page, or turns that on`);
        if (!word) throw new Error(`marking a release ${status} is the user's decision: pass their own words as \`word\`; nothing was changed`);
      }
      const set = Object.fromEntries(Object.entries({ ...fields, ...(moves ? { status } : {}) }).filter(([, v]) => v !== undefined));
      const changed = given.filter(([name, text]) => (cur.file.sections.find((s) => s.title === name)?.body ?? '') !== text.trim()).map(([name]) => name);
      if (!Object.keys(set).length && !changed.length) return json({ said: 'nothing to change: it already reads so', release: releaseDetail(store, cur) });
      const edited = await actingAs('operator', async () => store.editRelease(version, { fields: set, sections: Object.fromEntries(given.filter(([name]) => changed.includes(name))) }));
      store.journal.append({ type: 'operator_mcp.action', actor: 'operator', data: { tool: 'edit_release', version, fields: Object.keys(set), sections: changed, ...(moves && word ? { word } : {}) } });
      const carried = changed.filter((name) => defs.find((d) => d.title === name)?.carry);
      const said = [`changed ${listed([...Object.keys(set), ...changed.map((n) => `"${n}"`)])}`, carried.length ? `${listed(carried.map((n) => `"${n}"`))} ${carried.length === 1 ? 'carries' : 'carry'} forward: the next release created starts with this text` : ''].filter(Boolean).join('; ');
      return json({ said, release: releaseDetail(store, edited) });
    } catch (e) { return opError(e); }
  });
  server.registerTool('attach_file', {
    description: "Put files on an item (a bug's screenshot, a PDF), as the board's attach does: each is copied into the item's attachments, shown on its page, and given to its planner and worker. Nothing starts, stops or merges.",
    inputSchema: { id: z.string().describe('The item id, e.g. HH-143'), attachments: McpAttachments.min(1) },
    annotations: FILES,
  }, async ({ id, attachments }) => {
    try {
      store.requireItem(id);
      const files = readMcpAttachments(attachments as McpAttachmentInput[], { local: Boolean(caller.local), limits: store.config.attachments });
      const attached = await attachAll(store, id, files);
      return json({ ...itemSummary(store, store.requireItem(id)), attachments: attached });
    } catch (e) { return opError(e); }
  });
  server.registerTool('mark_note', {
    description: 'Record what became of an orchestrator note about planestro (list_notes): the issues it was filed as by hand, or handled with no issue. Creates nothing on GitHub.',
    inputSchema: { note: z.string().describe("The note's ts, as list_notes gives it"), issues: z.array(z.number().int().positive()).optional().describe('Issue numbers it became'), handled: z.boolean().optional().describe('true: dealt with, no issue'), comment: z.string().optional() },
    annotations: FILES,
  }, async ({ note, issues, handled, comment }) => {
    try { markNotes(store, [{ note, ...(issues ? { issues } : {}), ...(handled ? { handled } : {}), ...(comment ? { comment } : {}) }]); return json(notesWithLinks(store).find((n) => n.ts === note)!.links); }
    catch (e) { return opError(e); }
  });
}

/**
 * An approval that left a paid implementer with no MCP budget (#568, HH-727): its first call would be refused and the item
 * blocked, so the answer says so, with the number the plan states, while the operator can still set it.
 */
function unbudgeted(store: DataStore, itemId: string): string | undefined {
  const item = store.requireItem(itemId);
  const fm = item.file.frontmatter;
  const impl = findModel(store.config, fm.implementer);
  if (!impl?.user_approves_plans || !impl.mcp.length || fm.mcp_budget !== undefined) return undefined;
  const stated = mcpBudgetOf(getSection(item.file, 'Plan'));
  return `approved with no MCP budget: ${impl.label}'s calls to ${impl.mcp.join(', ')} are refused until the user sets one (mcp_budget on the item${stated !== undefined ? `; its plan states ${stated}` : ''}). It is set on the item's page, or by passing mcp_budget to approve_plan: tell the user.`;
}

/**
 * The board's decisions about an item's run (`allow_decisions`), each through the engine call its route makes, written to
 * Activity as `[operator]`. What the board keeps to a person's tick stays there: an epic's plan approved as one item, the
 * remote branch's deletion on a discard.
 */
function registerDecisions(server: McpServer, store: DataStore, engine: Engine): void {
  const id = z.string().describe('The item id, e.g. HH-143');
  const decide = async (tool: string, itemId: string, args: Record<string, unknown>, fn: () => Promise<string | void>) => {
    try {
      if (!store.getItem(itemId)) throw new Error(`no item ${itemId}`);
      const said = await actingAs('operator', fn);
      store.journal.append({ type: 'operator_mcp.action', item: itemId, actor: 'operator', data: { tool, ...args } });
      return json({ ...(said ? { said } : {}), item: itemSummary(store, store.requireItem(itemId)) });
    } catch (e) { return opError(e); }
  };
  server.registerTool('approve_plan', {
    description: "Approve an item's plan (PLAN_READY), as the board's Approve does: implementation starts. `notes` go to the implementer; `hold` keeps its PR out of the merge until the user releases it; `mcp_budget` sets the item's MCP call budget (calls per MCP server), as the board's approval does: pass the number the user approved, never one of your own (a budget named only in `notes` sets nothing, and the worker's first paid call is refused). A plan that reads as an epic is refused: approving it as one item stays on the board.",
    inputSchema: { id, notes: z.string().optional().describe('Approval notes for the implementer'), hold: z.string().trim().min(1).optional().describe('Why its PR must wait for the user'), mcp_budget: z.number().int().nonnegative().optional().describe("The MCP call budget the user approved for this item (calls per MCP server), e.g. 40 for 'including the 40-call budget'") },
    annotations: ACTS,
  }, ({ id: itemId, notes, hold, mcp_budget }) => decide('approve_plan', itemId, { ...(notes ? { notes } : {}), ...(hold ? { hold } : {}), ...(mcp_budget !== undefined ? { mcp_budget } : {}) }, async () => {
    await engine.approvePlan(itemId, notes, 'user', { ...(hold ? { hold } : {}), ...(mcp_budget !== undefined ? { mcpBudget: mcp_budget } : {}) });
    return unbudgeted(store, itemId);
  }));
  server.registerTool('reject_plan', {
    description: "Send an item's plan back to its planner with what to change, as the board's Request changes does.",
    inputSchema: { id, message: z.string().trim().min(1).describe('What the planner should change') },
    annotations: ACTS,
  }, ({ id: itemId, message }) => decide('reject_plan', itemId, { message }, () => engine.rejectPlan(itemId, message)));
  server.registerTool('discard_item', {
    description: "Discard work no longer wanted (QUEUED through IN_REVIEW), as the board's Discard does: the turn stops, its PR is closed with the reason, it leaves its epic and goes to the Icebox. Its remote branch is kept: deleting it is the user's tick on the board.",
    inputSchema: { id, reason: z.string().trim().min(1).describe('Why, for the PR and Activity') },
    annotations: { ...ACTS, destructiveHint: true },
  }, ({ id: itemId, reason }) => decide('discard_item', itemId, { reason }, () => engine.discard(itemId, reason, { deleteBranch: false })));
  server.registerTool('close_as_done', {
    description: "Close an item as done for work that landed some other way, as the board's Close as done does. Up to IN_REVIEW; its worktree and branch go only when clean with nothing ahead of the base.",
    inputSchema: { id, reason: z.string().optional().describe('Where the work landed') },
    annotations: { ...ACTS, destructiveHint: true },
  }, ({ id: itemId, reason }) => decide('close_as_done', itemId, { ...(reason ? { reason } : {}) }, () => engine.closeAsDone(itemId, reason)));
  server.registerTool('set_hold', {
    description: "Hold an item's PR out of the merge until the user releases it, as the board's Hold does (#528): any status before it merges, a plan still in progress included, so a hold put on early is honoured when the PR opens (as a draft). The reason is shown on the item. A hold that is already on is left as it is.",
    inputSchema: { id, reason: z.string().trim().min(1).describe('What the PR waits for, e.g. "the designer\'s in-game check"') },
    annotations: ACTS,
  }, ({ id: itemId, reason }) => decide('set_hold', itemId, { reason }, () => engine.holdItem(itemId, reason)));
  server.registerTool('release_hold', {
    description: "Release an item's hold, as the board's Release hold does: in review its PR goes back through the merge pipeline (and merges once green); before review the hold is dropped. Releasing is the user's decision: call it only on their explicit word for this item, never on your own judgement.",
    inputSchema: { id, note: z.string().optional().describe('The user\'s word, for Activity, e.g. "checked on device"') },
    annotations: ACTS,
  }, ({ id: itemId, note }) => decide('release_hold', itemId, { ...(note ? { note } : {}) }, () => engine.releaseHold(itemId, note)));
}

/**
 * Submitting and moving (`allow_submit`), for the developer's own session acting on what they ask: each the call the board's
 * Submit and drag make (`Engine.submitItem`, `DataStore.move`), journaled and written to Activity as `[operator]`. Taking
 * started work out of its column is a discard (`allow_decisions`), so the Icebox here takes only what has not started.
 * Back to the backlog is the undo of a submit (#584): while no pull request exists it also takes started work
 * (`Engine.returnToBacklog`, which stops the turn and deletes nothing).
 */
function registerSubmit(server: McpServer, store: DataStore, engine: Engine): void {
  const id = z.string().describe('The item id, e.g. HH-143');
  const run = async (tool: string, itemId: string, args: Record<string, unknown>, fn: () => Promise<string>) => {
    try {
      if (!store.getItem(itemId)) throw new Error(`no item ${itemId}`);
      const said = await actingAs('operator', fn);
      store.journal.append({ type: 'operator_mcp.action', item: itemId, actor: 'operator', data: { tool, ...args } });
      return json({ said, item: itemSummary(store, store.requireItem(itemId)) });
    } catch (e) { return opError(e); }
  };
  server.registerTool('submit_item', {
    description: "Submit a Not yet submitted item, as its page's Submit does, when the user asks for it: a worker item is queued for planning and the engine admits it when a slot is free; an epic is never queued, its breakdown is planned and the user approves the children. Refused, saying why, for an item already submitted, stopped, taken over, implemented outside planestro, waiting on unmerged dependencies, or an epic that already has children (submit those). An item in the Icebox: move_item it to backlog first. After create_item, this is how a new item starts.",
    inputSchema: { id },
    annotations: ACTS,
  }, ({ id: itemId }) => run('submit_item', itemId, {}, async () => {
    const item = store.requireItem(itemId); const fm = item.file.frontmatter; const d = store.derived(item);
    if (fm.status === 'ICEBOX') throw new Error(`${itemId} is in the Icebox: move_item it to backlog first, then submit it`);
    // The board's Submit refuses these too: a queued item that could never be admitted is worse than a refusal.
    if (fm.kind !== 'epic' && fm.status === 'NOT_YET_SUBMITTED' && !d.deps_satisfied) throw new Error(`${itemId} waits on ${d.waits_on.join(', ')}, not all merged yet: submit it once they are`);
    if (fm.kind !== 'epic' && d.base_branch_error) throw new Error(d.base_branch_error);
    const how = await engine.submitItem(itemId, 'submitted through the operator MCP');
    return how === 'planning' ? `epic ${itemId} is having its breakdown planned (it is not queued: the user approves the children it proposes)` : `${itemId} is queued for planning`;
  }));
  server.registerTool('move_item', {
    description: "Move an item as the board's drag and menu do. `icebox`: park an item that has not started (Not yet submitted or Queued); started work comes out through discard_item. `backlog`: back to Not yet submitted, from the Icebox, from Queued (cancelling the submit), or from work that has started and has no pull request yet (planning, a plan waiting for approval, or in progress with nothing pushed): that undoes a submit made too early. Its turn is stopped, what was queued for it, a block and a hold are dropped, its plan is kept in Notes, and its worktree and branch are left as they are for the next submit; an epic goes back only while its breakdown is being planned. Once a pull request exists it is refused: that is discard_item. `top` / `bottom` / `before` / `after` (with `ref`, an item in the same column): its order within its column and priority band; changing the band is edit_item's priority.",
    inputSchema: { id, to: z.enum(['icebox', 'backlog', 'top', 'bottom', 'before', 'after']).describe('Where it goes'), ref: z.string().optional().describe('For before/after: the item it goes beside') },
    annotations: FILES,
  }, ({ id: itemId, to, ref }) => run('move_item', itemId, { to, ...(ref ? { ref } : {}) }, async () => {
    const fm = store.requireItem(itemId).file.frontmatter;
    if (to === 'icebox' && !['NOT_YET_SUBMITTED', 'QUEUED'].includes(fm.status)) throw new Error(`${itemId} is ${fm.status}: work on it has started, so it leaves through discard_item (it stops the turn, closes any PR and says what became of the branch), or the user moves it on the board`);
    // Started work goes back through the engine (#584): it stops the turn, keeps the plan and says what it left in place, or refuses in words.
    if (to === 'backlog' && !['ICEBOX', 'QUEUED'].includes(fm.status)) return engine.returnToBacklog(itemId, { why: 'through the operator MCP' });
    if ((to === 'before' || to === 'after') && !ref) throw new Error(`${to} needs ref: the item it goes beside`);
    if (ref) { const r = store.requireItem(ref).file.frontmatter; if (laneOf(r.status) !== laneOf(fm.status)) throw new Error(`${ref} is in another column (${r.status}); before/after order items within one`); }
    const moved = store.move(itemId, to, ref, 'user').file.frontmatter;
    return to === 'icebox' ? `${itemId} is in the Icebox` : to === 'backlog' ? `${itemId} is back in Not yet submitted` : `${itemId} moved ${to}${ref ? ` ${ref}` : ''} in ${moved.status}`;
  }));
}

/**
 * The item actions (#365), each the engine call its board route makes, run as the user but written to Activity as `[operator]`
 * (actingAs) and journaled once (`operator_mcp.action`), so a supervising session's unblock never reads as the designer's click.
 */
function registerItemActions(server: McpServer, store: DataStore, engine: ActingEngine): void {
  const id = z.string().describe('The item id, e.g. HH-143');
  const act = async (tool: string, itemId: string, args: Record<string, unknown>, fn: () => Promise<string | void>) => {
    try {
      if (!store.getItem(itemId)) throw new Error(`no item ${itemId}`);
      const said = await actingAs('operator', fn);
      store.journal.append({ type: 'operator_mcp.action', item: itemId, actor: 'operator', data: { tool, ...args } });
      return json({ ...(said ? { said } : {}), item: itemSummary(store, store.requireItem(itemId)) });
    } catch (e) { return { ...json({ error: answerElsewhere(store, tool, itemId, (e as Error).message) }), isError: true }; }
  };
  const said = (r: string) => { if (DECLINED.test(r)) throw new Error(r); return r; };

  server.registerTool('unblock_item', {
    description: "Unblock an item, as the board's Unblock does. Without a message it carries on from where it stopped (opens the PR, re-enters the merge pipeline, resumes the session); with one, the message goes to its session as a decision. `fresh` gives the message to a new conversation.",
    inputSchema: { id, message: z.string().optional().describe('What the session should do now'), fresh: z.boolean().optional().describe('Start a fresh conversation for the message') },
    annotations: ACTS,
  }, ({ id: itemId, message, fresh }) => act('unblock_item', itemId, { ...(message ? { message } : {}), ...(fresh ? { fresh } : {}) }, async () => {
    if (engine.unblock) await engine.unblock(itemId, message, 'user', { fresh });
    else store.mutateItem(itemId, [{ unset: ['blocked', 'blocked_reason', 'awaiting', 'awaiting_data'] }, { activity: { actor: 'user', text: `unblocked${message ? `: ${message}` : ''}` } }], 'user', { commit: `${itemId}: unblock` });
  }));
  server.registerTool('send_message', {
    description: "Send a message to an item's session, as the board's message box does: it resumes the session, or is queued for it while a turn runs or it waits on a question.",
    inputSchema: { id, message: z.string().trim().min(1).describe('The message, in Markdown') },
    annotations: ACTS,
  }, ({ id: itemId, message }) => act('send_message', itemId, { message }, () => engine.message(itemId, message)));
  server.registerTool('answer_question', {
    description: "Answer the questions an item's session parked on (awaiting: question), each question's text to its answer, as the board's answer form does. The session resumes with them.",
    inputSchema: { id, answers: z.record(z.string(), z.string().min(1)).refine((a) => Object.keys(a).length > 0, 'at least one answer').describe('Each question, as asked, to its answer') },
    annotations: ACTS,
  }, ({ id: itemId, answers }) => act('answer_question', itemId, { answers }, () => engine.respond(itemId, { kind: 'question', answers })));
  server.registerTool('answer_question_card', {
    description: "Answer a question card (Q-<n>, from list_questions) that the orchestrator filed for the user, in the user's own words: never an answer of your own. The answer is posted in the card's thread, as the reply box on its page does, and the orchestrator is woken to carry it out and close the card. `close: true` instead records the answer and closes the card with no wake, as its page's Mark answered does: for an answer already carried out (say, relayed with unblock_item). An item's own parked question is answer_question; its decision card is answer_decision.",
    inputSchema: { question: z.string().regex(/^Q-\d+$/, 'a question card id, e.g. Q-7').describe('The question card id, e.g. Q-7'), answer: z.string().trim().min(1).describe("The user's answer, in their words"), close: z.boolean().optional().describe('true: record the answer and close the card, waking nobody') },
    annotations: ACTS,
  }, async ({ question, answer, close }) => {
    try {
      const fm = store.requireQuestion(question).file.frontmatter;
      // Said in the thread itself: a question file has no [operator], and the orchestrator should know who relayed it.
      const relayed = `${answer} (the user's word, relayed through the operator MCP)`;
      await actingAs('operator', async () => {
        if (close) {
          if (fm.status !== 'open') throw new Error(`${fm.id} is already ${fm.status}`);
          store.resolveQuestion(fm.id, 'resolved', relayed, 'user');
        } else {
          // The board's reply needs someone to read it; so does this one.
          if (!engine.orchestrator?.enabled) throw new Error('the orchestrator is not available with this engine, so nobody would read the answer: pass close: true to record it and close the card');
          store.postToQuestion(fm.id, 'user', relayed);
          engine.orchestrator.wake({ type: 'question_message', data: { question: fm.id, message: relayed } });
        }
        if (fm.item && store.getItem(fm.item)) store.mutateItem(fm.item, [{ activity: { actor: 'user', text: `answered ${fm.id} (${fm.headline.slice(0, 120)})${close ? ' and closed it' : ''}: ${answer.slice(0, 600)}` } }], 'user', { commit: `${fm.item}: ${fm.id} answered` });
      });
      store.journal.append({ type: 'operator_mcp.action', ...(fm.item ? { item: fm.item } : {}), actor: 'operator', data: { tool: 'answer_question_card', question: fm.id, answer, ...(close ? { close } : {}) } });
      return json({ said: close ? `${fm.id} is closed with that answer` : `posted in ${fm.id}'s thread; the orchestrator is woken to carry it out`, question: questionSummary(store.requireQuestion(fm.id)) });
    } catch (e) { return opError(e); }
  });
  const cardActions = store.config.operator_mcp.allow_card_actions;
  server.registerTool('answer_decision', {
    description: `Answer the decision card an item waits on: one of its option labels, your own words where it allows them, or both, as the board's card does. ${cardActions ? "An option that carries an action (filing or submitting an item, a re-run) is the user's own tap: pick it only on their explicit word for this card and give that word in `word` (required with such an option: without it the pick is refused and the card stands; it is recorded in Activity, and is not part of the answer), and planestro performs the action exactly as their tap would, with the same refusals. One that discards or closes an item also needs allow_decisions, and one that deletes a remote branch stays on the board." : "An option that carries an action (filing or submitting an item, a discard) is the user's to pick on the board: picking it here needs operator_mcp.allow_card_actions, which is off."}`,
    inputSchema: { id, choice: z.string().optional().describe('The label of the option picked, exactly'), text: z.string().optional().describe('Your answer in words'), word: z.string().trim().min(1).optional().describe('With an option that carries an action, required: what the user said, for Activity, e.g. "812 A". Not sent as part of the answer') },
    annotations: ACTS,
  }, ({ id: itemId, choice, text, word }) => {
    const args: Record<string, unknown> = { ...(choice ? { choice } : {}), ...(text ? { text } : {}) };
    return act('answer_decision', itemId, args, async () => {
      if (!engine.answerDecision) throw new Error('decisions need the live engine');
      // An option's action is performed as the user when it is picked (#73): from here only with the opt-in, read per call (#577).
      const option = decisionOf(store.requireItem(itemId).file.frontmatter)?.options.find((o) => o.label === choice?.trim());
      const refusal = option?.action ? cardActionRefusal(store, option.label, option.action) : null;
      if (refusal) throw new Error(refusal);
      // Whose word it was is part of the record (#577). Its own field: `text` joins the answer the orchestrator and the session read.
      if (option?.action && !word) throw new Error(`"${option.label}" carries an action (${option.action.tool}), taken from here only on the user's word: give what they said in \`word\`. Nothing was done and the card stands`);
      // The board's own tap: actionRefusal is asked again there, and a refusal leaves the card as it was.
      await engine.answerDecision(itemId, { choice, text });
      if (option?.action) {
        args.action = option.action.tool; args.word = word;
        store.mutateItem(itemId, [{ activity: { actor: 'user', text: `"${option.label}" (${option.action.tool}) picked on the user's word: ${word!.slice(0, 400)}` } }], 'user');
      }
    });
  });
  server.registerTool('answer_audition', {
    description: `Record the user's picks for the audition an item waits on (awaiting: audition; get_item shows its roles and takes), as the item page's audition does. ${cardActions ? "Listening and choosing is the user's own call: relay only what they said, never a choice of your own. Each role that still needs takes gets up to what it needs (`pick`, less its `kept`) from this round's takes; short of that, `regenerate` asks for new ones, with their note. The worker resumes with the picks." : 'It needs operator_mcp.allow_card_actions, which is off.'}`,
    inputSchema: {
      id,
      picks: z.record(z.string(), z.object({ takes: z.array(z.string()).max(30).default([]).describe('The takes kept for this role: paths exactly as the audition lists them; none to regenerate them all'), regenerate: z.string().max(2000).optional().describe("Regenerate what the role still needs, with the user's note for the new takes ('' for no note)") })).describe('Each role id to its answer; every role that still needs takes must have one'),
      word: z.string().trim().min(1).describe('What the user said, for Activity, e.g. "take B for the overworld loop"'),
    },
    annotations: ACTS,
  }, ({ id: itemId, picks, word }) => act('answer_audition', itemId, { picks, word }, async () => {
    // Read per call, like allow_permissions. Nobody answers an audition for the designer (#207): the session only relays.
    if (!store.config.operator_mcp.allow_card_actions) throw new Error(AUDITION_OFF);
    await engine.respond(itemId, { kind: 'audition', picks });
    store.mutateItem(itemId, [{ activity: { actor: 'user', text: `audition picks relayed on the user's word: ${word.slice(0, 400)}` } }], 'user');
  }));
  server.registerTool('answer_review_choice', {
    description: `Record the user's pick between the options a held review asks them to choose from (get_item shows them under review_handoff.ask: the question, each option's label, detail and pictures), as the item page's choice cards do. ${cardActions ? "Choosing is the user's own call: show them the options, relay only what they said, never a choice of your own. The pick goes to the item's session as a message, which builds on it and hands the result back; the pull request stays held (releasing it is release_hold, a separate decision)." : 'It needs operator_mcp.allow_card_actions, which is off.'}`,
    inputSchema: {
      id,
      choice: z.string().trim().min(1).describe('The label of the option the user picked, exactly as the choice lists it'),
      note: z.string().trim().max(2000).optional().describe("The user's own note for the worker with the pick, if they gave one"),
      word: z.string().trim().min(1).describe('What the user said, for Activity, e.g. "go with dance B, a touch slower"'),
    },
    annotations: ACTS,
  }, ({ id: itemId, choice, note, word }) => act('answer_review_choice', itemId, { choice, ...(note ? { note } : {}), word }, async () => {
    // Read per call, like answer_audition: only the user picks (#624); the session relays.
    if (!store.config.operator_mcp.allow_card_actions) throw new Error(CHOICE_OFF);
    await engine.pickReviewChoice(itemId, choice, note);
    store.mutateItem(itemId, [{ activity: { actor: 'user', text: `review choice relayed on the user's word: ${word.slice(0, 400)}` } }], 'user');
    return 'the pick went to the session; the pull request stays held';
  }));
  server.registerTool('decide_permission', {
    description: `Decide the permission request an item's session parked on: deny it (with a reason the session reads)${store.config.operator_mcp.allow_permissions ? ', or allow it once' : '. Allowing needs operator_mcp.allow_permissions, which is off'}. Never adds an allow rule: that stays on the board.`,
    inputSchema: { id, decision: z.enum(['allow', 'deny']).describe('allow: this request once; deny: refuse it'), reason: z.string().optional().describe('Why, for the session') },
    annotations: ACTS,
  }, ({ id: itemId, decision, reason }) => act('decide_permission', itemId, { decision, ...(reason ? { reason } : {}) }, async () => {
    // Read per call, like allow_writes: turning it off applies at once.
    if (decision === 'allow' && !store.config.operator_mcp.allow_permissions) throw new Error(`allowing a permission request needs operator_mcp.allow_permissions; it is off (${SETTINGS_PLACE} → "May allow a permission request once"), so the user allows it on the board or turns that on; from here, deny with a reason is the only other path`);
    await engine.respond(itemId, { kind: 'permission', decision, ...(reason ? { reason } : {}) });
  }));
  server.registerTool('sync_item', {
    description: "Bring an item's branch up to date with its base between turns, as the board's Sync with base does. A conflict goes to the session.",
    inputSchema: { id },
    annotations: ACTS,
  }, ({ id: itemId }) => act('sync_item', itemId, {}, async () => {
    if (!engine.syncWithBase) throw new Error('syncing a branch needs the live engine');
    return said(await engine.syncWithBase(itemId, { by: 'user' }));
  }));
  server.registerTool('file_note', {
    description: "File an orchestrator note about planestro (list_notes) as an issue in feedback.issue_repo, as the Console's File as issue does: an issue carrying the note's marker is linked instead, and a likely match is offered first (`candidates`) unless `force`.",
    inputSchema: { note: z.string().describe("The note's ts, as list_notes gives it"), force: z.boolean().optional().describe('File even though likely matches were offered') },
    annotations: ACTS,
  }, async ({ note, force }) => {
    try {
      const gh = (engine as Engine & { orchestrator?: { gh?: GhPort } }).orchestrator?.gh;
      if (!gh) throw new Error('filing issues needs the live engine');
      return json(await fileNote(store, gh, note, { ...(force ? { force } : {}) }));
    } catch (e) { return { ...json({ error: (e as Error).message }), isError: true }; }
  });
  server.registerTool('rerun_ci', {
    description: "Re-run the head's red or cancelled CI run, as the board's Re-run CI does; its new attempt is the verdict that counts.",
    inputSchema: { id },
    annotations: ACTS,
  }, ({ id: itemId }) => act('rerun_ci', itemId, {}, async () => said(await engine.rerunCi(itemId, 'user'))));
}

/** Streamable HTTP, stateless: a server and transport per request, JSON responses (nothing here streams). */
export function operatorMcpRoutes(store: DataStore, engine: Engine): Hono {
  const app = new Hono();
  app.all('/', async (c) => {
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = operatorServer(store, engine, { local: fromThisMachine(c) });
    await server.connect(transport);
    try { return await transport.handleRequest(c.req.raw); } finally { void server.close(); }
  });
  return app;
}
