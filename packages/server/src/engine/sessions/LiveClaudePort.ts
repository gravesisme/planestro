import * as sdk from '@anthropic-ai/claude-agent-sdk';
import { query, tool, createSdkMcpServer, type HookCallback, type CanUseTool, type McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { KNOWN_USAGE_LIMIT_PREFIXES, USAGE_ERROR_CODES, isUsageLimitText, resetTime, worseRateLimit, type RateLimitSnapshot, emptySplit, splitPlus, splitBudgetTokens, type TokenSplit } from '@planestro/shared';
import type { AccountCredentials, ClaudePort, TurnOptions, TurnResult, CustomTurnOptions, ResumeQuote, UndeliveredReport, ConnectionDrop, McpServerSpec } from '../ports.ts';
import { secretDenial, type SecretOptions } from '../secrets.ts';
import { gitDenial } from '../gitDenials.ts';

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
import { workerTools } from './workerTools.ts';
import { LONG_RUN_NOTE, PLANESTRO_TOOL_TIMEOUT_MS } from '../heavyRuns.ts';
import { itemEnv } from './itemEnv.ts';
import { mcpLost, mcpServerOf } from '../mcpBudget.ts';
import { loginEnded, RENEW_BEFORE_MS } from '../../mcpOAuth.ts';
/**
 * A worker's shell goes back to its worktree after every command (#96): without this a `cd` carries
 * over to the next call, and neither the policy nor the orchestrator can say where a command runs.
 */
const PINNED = { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' };
const PARK_MSG = 'Permission requires a decision; the request has been recorded by planestro. This is NOT a denial: do not retry it, work around it or call report_blocked — end this turn now, and you will be resumed with the decision.';
/** The SDK's list of usage-limit messages (alpha export) merged with our copy, so a rename cannot switch detection off. */
const USAGE_PREFIXES: readonly string[] = [...new Set([...(((sdk as Record<string, unknown>).USAGE_LIMIT_ERROR_PREFIXES as readonly string[] | undefined) ?? []), ...KNOWN_USAGE_LIMIT_PREFIXES])];

/**
 * One `query()` per turn (invariant 2): the process lives only while the model is working.
 * planestro's tools are an in-process MCP server; `canUseTool` routes ExitPlanMode,
 * AskUserQuestion and every other prompt to the engine's policy (see docs/notes/sdk-notes.md).
 */
/**
 * What would bill a Claude session somewhere other than the `claude` login: an API key, which outranks the login, and the
 * switches that send it to Bedrock or Vertex instead. One left in the shell planestro started from would do it silently.
 */
const NOT_THE_LOGIN = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'] as const;
/**
 * GitHub tokens (#340): a session's commands inherit its environment, and planestro does the GitHub work itself
 * (a worker may not `gh pr`). A `gh` a session does run falls back to its own stored login, as it would at a shell.
 */
const NOT_FOR_SESSIONS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'] as const;

/**
 * The environment a Claude session starts with (#242): planestro's own, on the `claude` CLI's login, without
 * `NOT_THE_LOGIN` or `NOT_FOR_SESSIONS`. A named account's `home` is the session's CLAUDE_CONFIG_DIR (a second subscription's login, and where
 * its transcripts live).
 */
export function claudeEnv(base: NodeJS.ProcessEnv, account?: AccountCredentials, home = homedir()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of [...NOT_THE_LOGIN, ...NOT_FOR_SESSIONS]) delete env[k];
  if (account?.home) env.CLAUDE_CONFIG_DIR = account.home === '~' ? home : account.home.startsWith('~/') ? join(home, account.home.slice(2)) : account.home;
  return env;
}

export class LiveClaudePort implements ClaudePort {
  /** `legacyMcp`: the named Claude Code predates MCP servers in the initialize request (SDK 0.3.333's default), so they go on its command line. */
  constructor(private readonly claudeBin?: string, private readonly legacyMcp = false) {}

  async runCustomTurn(o: CustomTurnOptions): Promise<TurnResult> {
    const result: TurnResult = { subtype: 'success', isError: false, costUsd: 0, numTurns: 0, text: '' };
    const server = createSdkMcpServer({
      name: 'planestro', version: '1',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      tools: o.mcpTools.map((t) => (tool as any)(t.name, t.description, t.schema, async (args: Record<string, unknown>) => text(await t.handler(args)))),
    });
    const abortController = new AbortController();
    o.signal?.addEventListener('abort', () => abortController.abort(), { once: true });
    const resumed = resumeWatch(o);
    const allow = splitAllowed(o.allowedTools);
    const input = new InputGate();
    const q = query({
      prompt: input.open(o.prompt, o.images),
      options: {
        cwd: o.cwd, model: o.model, permissionMode: o.permissionMode, resume: o.resume,
        ...(o.fallbackModel && o.fallbackModel !== o.model ? { fallbackModel: o.fallbackModel } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: o.systemAppend },
        ...resumed.options,
        hooks: { ...(resumed.options.hooks as object | undefined), PreToolUse: [{ hooks: [secretHook(o.cwd)] }] },
        mcpServers: { planestro: server }, strictMcpConfig: true, settingSources: ['project'],
        // dontAsk (the orchestrator) never consults canUseTool: a tool not listed here is refused outright, so its
        // bare names and its own MCP tools are listed whole (#153; #58's split left it unable to call anything).
        // Nor is the callback passed in that mode, so the SDK has nothing to warn is shadowed (#473).
        allowedTools: customAllowedTools(o),
        maxTurns: o.maxTurns, ...(o.maxBudgetUsd !== undefined ? { maxBudgetUsd: o.maxBudgetUsd } : {}), abortController,
        ...(this.claudeBin ? { pathToClaudeCodeExecutable: this.claudeBin, ...(this.legacyMcp ? { mcpServersDelivery: 'argv' as const } : {}) } : {}),
        env: claudeEnv(process.env, o.account),
        ...customCanUseTool(o.permissionMode, allow.whole),
      },
    });
    await consume(q, result, o.onOutput, abortController, resumed, input);
    return result;
  }

  async runTurn(o: TurnOptions): Promise<TurnResult> {
    const result: TurnResult = { subtype: 'success', isError: false, costUsd: 0, numTurns: 0, text: '' };
    const planestro = createSdkMcpServer({
      name: 'planestro', version: '1', timeout: PLANESTRO_TOOL_TIMEOUT_MS,
      tools: workerTools(o, result).map((t) => (tool as any)(t.name, t.description, t.schema, async (args: Record<string, unknown>) => text(await t.handler(args)))),
    });
    const abortController = new AbortController();
    o.signal?.addEventListener('abort', () => abortController.abort(), { once: true });
    const resumed = resumeWatch(o);
    const allow = splitAllowed(o.allowedTools);
    const gate = new InputGate();
    const reports = new ReportWatch((r) => { result.undelivered = r; o.onUndelivered?.(r); });
    const drops = new DropWatch((d) => { result.connectionDrop = d; o.onConnectionDrop?.(d); });
    const ran = new RanWatch(o.onCommandRan);
    // How each call to the model's own servers ended, for the engine's call cap (#598).
    const mcpEnded = o.onMcpResult && Object.keys(o.mcpServers ?? {}).length ? [mcpResultHook(o.onMcpResult, (id) => ran.wasRefused(id))] : [];
    // What a worker's tool call gets: planestro's tools and bare-named ones allowed, plans and questions recorded, the rest the engine's to judge.
    const decide = async (toolName: string, input: Record<string, unknown>): Promise<{ behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string }> => {
      // planestro's own tools, and a whole tool a rule names bare, are always fine (plan mode routes even allow-listed tools here).
      if (toolName.startsWith('mcp__planestro__') || allow.whole.has(toolName)) return { behavior: 'allow', updatedInput: input };
      if (toolName === 'ExitPlanMode') {
        const plan = String((input as any).plan ?? '');
        if (plan) { result.planSubmitted = plan; await o.tools.submit_plan(plan); }
        return { behavior: 'deny', message: `Plan recorded by planestro. Do not use ExitPlanMode; end your turn now.${plan ? backgroundNote(gate.park()) : ''}` };
      }
      if (toolName === 'AskUserQuestion') {
        await o.onQuestion(((input as any).questions ?? []) as unknown[]);
        result.parked = 'question';
        return { behavior: 'deny', message: `Questions recorded by planestro. End your turn now; you will be resumed with the answers.${backgroundNote(gate.park())}` };
      }
      // A call to a server that signs in (#526): its login is made current first, in code, before the call is judged or counted.
      const signedIn = mcpServerOf(toolName);
      if (signedIn && o.mcpLogins?.[signedIn]) { const ended = await keepLogin(signedIn); if (ended) return { behavior: 'deny', message: o.mcpRefusal?.(toolName) ?? ended }; }
      const decision = await o.onPermission({ tool: toolName, input });
      if (decision.action === 'allow') return { behavior: 'allow', updatedInput: input };
      if (decision.action === 'deny') return { behavior: 'deny', message: decision.message };
      result.parked = 'permission';
      return { behavior: 'deny', message: PARK_MSG + backgroundNote(gate.park()) };
    };
    const keepLogin = loginKeeper(o, (servers) => q.setMcpServers({ planestro, ...servers } as Record<string, McpServerConfig>));
    const q = query({
      prompt: gate.open(o.prompt),
      options: {
        cwd: o.cwd, model: o.model, permissionMode: o.permissionMode, resume: o.resume,
        ...(o.fallbackModel && o.fallbackModel !== o.model ? { fallbackModel: o.fallbackModel } : {}),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: o.systemAppend },
        ...resumed.options,
        // The secret-file deny list (#227) before anything else: allow rules and the CLI's own approvals never reach canUseTool.
        // What ran without a park is counted from the tool calls that ran (#203): the SDK's own approvals never reach canUseTool.
        hooks: { ...(resumed.options.hooks as object | undefined), PreToolUse: [{ hooks: [secretHook(o.cwd, { dirs: o.secretDirs, env: Object.keys(o.env ?? {}) }, (id) => ran.refused(id)), ...(o.mcpRefusal ? [endedLoginHook(o.mcpRefusal, (id, server) => { ran.refused(id); void keepLogin(server); })] : []), ran.started()] }], PostToolUse: [{ hooks: [ran.hook(), ...mcpEnded, ...(o.tools.run_heavy && o.phase !== 'plan' ? [longRunHook()] : [])] }], PostToolUseFailure: [{ hooks: [ran.hook(), ...mcpEnded] }] },
        // The model's own servers ride along; their tools are not allow-listed, so every call reaches canUseTool and the engine's count.
        mcpServers: { planestro, ...(o.mcpServers ?? {}) } as any, strictMcpConfig: true, settingSources: ['project'],
        allowedTools: allow.rules,
        additionalDirectories: o.extraDirs, maxBudgetUsd: o.maxBudgetUsd, abortController,
        ...(this.claudeBin ? { pathToClaudeCodeExecutable: this.claudeBin, ...(this.legacyMcp ? { mcpServersDelivery: 'argv' as const } : {}) } : {}),
        // secret_env's values (#501) on top of the login's environment; PINNED last, and the engine refuses the names planestro keeps.
        // PLANESTRO_ITEM (#544): a project's own tooling can tell a planestro worker's command from CI's or a person's.
        env: { ...claudeEnv(process.env, o.account), ...o.env, ...itemEnv(o.itemId), ...PINNED },
        canUseTool: async (toolName, input, { toolUseID }) => {
          const res = await decide(toolName, input);
          if (res.behavior !== 'allow') ran.refused(toolUseID);
          return res;
        },
      },
    });
    gate.stopTask = (taskId) => q.stopTask(taskId);
    gate.forceEnd = () => q.close();
    await consume(q, result, o.onOutput, abortController, resumed, gate, reports, drops);
    const list = ran.list();
    if (list.length) result.ran = list;
    return result;
  }
}

/**
 * The secret-file deny list (#227) as a PreToolUse hook. canUseTool never sees what the SDK approves by itself:
 * an allow-listed `Bash(tail *)`, a built-in read-only command (sdk-notes gotcha 3), a read inside the working
 * directory, an edit under acceptEdits. A hook runs before all of those, so the list holds whatever a rule says.
 * The git calls no rule may approve (`gitDenial`: --output, fetch refspecs) are judged here for the same reason.
 */
export function secretHook(cwd: string, o: SecretOptions = {}, onDeny?: (toolUseId: string) => void): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return { continue: true };
    const req = { tool: input.tool_name, input: (input.tool_input ?? {}) as Record<string, unknown> };
    const why = secretDenial(req, cwd, o) ?? (req.tool === 'Bash' ? gitDenial(String(req.input.command ?? '')) : null);
    if (why) onDeny?.(input.tool_use_id);
    return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Not allowed: ${why}` } } : { continue: true };
  };
}

/**
 * A foreground Bash call that ran past its timeout (the CLI's 10-minute cap) and was moved to the background (#502): the
 * worker is told, beside the result, to run a long harness through run_heavy instead of following it with Monitor.
 */
export function longRunHook(): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse' || input.tool_name !== 'Bash') return { continue: true };
    const r = input.tool_response as { timedOutAfterMs?: unknown } | undefined;
    if (typeof r?.timedOutAfterMs !== 'number') return { continue: true };
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: LONG_RUN_NOTE } };
  };
}

/**
 * A call to a server whose login ended under the turn is refused before the CLI reads a permission rule (#526): hooks
 * run for every call, so an allow rule that would skip `canUseTool` lets nothing through on a login the user signed
 * out. The judgment is the engine's (`mcpRefusal`: it says it in Activity once and counts nothing); `onDeny` is told the
 * call and its server, so the port can also take the server out of the live session.
 */
export function endedLoginHook(refusal: NonNullable<TurnOptions['mcpRefusal']>, onDeny?: (toolUseId: string, server: string) => void): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse' || !input.tool_name.startsWith('mcp__') || input.tool_name.startsWith('mcp__planestro__')) return { continue: true };
    const why = refusal(input.tool_name);
    if (!why) return { continue: true };
    onDeny?.(input.tool_use_id, mcpServerOf(input.tool_name) ?? '');
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } };
  };
}

/**
 * Keeps the logins of a turn's OAuth servers current while it runs (#526). The CLI holds each server's token as a fixed
 * `Authorization` header, so before a call to such a server: a token about to end is renewed (the engine's `McpLogin`,
 * never the model), and when the store's token is no longer the one the CLI was handed (this renewal, or another
 * turn's) the servers are handed over again with it (`setMcpServers`; planestro's own in-process server is the same
 * instance and stays connected). A server whose login is gone (signed out, lapsed) is taken out of the session, so the
 * CLI no longer holds its header; that is belt and braces, the refusal of its calls is the engine's. Answers undefined
 * when the call may go, else what to tell the worker: the login is over, or could not be handed over. One at a time,
 * so two calls never hand over twice. Read from the SDK's contract, not exercised against a live CLI: a hand-over
 * that does not take leaves the call to fail with the server's own 401.
 */
export function loginKeeper(o: Pick<TurnOptions, 'mcpServers' | 'mcpLogins'>, setServers: (servers: Record<string, McpServerSpec>) => Promise<{ errors?: Record<string, string> }>): (server: string) => Promise<string | undefined> {
  const specs: Record<string, McpServerSpec> = { ...(o.mcpServers ?? {}) };
  // What the session holds now: each server as it was last handed over; one taken out is absent.
  let live: Record<string, McpServerSpec> = { ...specs };
  const handed = (name: string) => { const s = live[name]; return s && s.type === 'http' ? s.headers?.Authorization : undefined; };
  let last: Promise<unknown> = Promise.resolve();
  const keep = async (name: string): Promise<string | undefined> => {
    const login = o.mcpLogins?.[name], spec = specs[name];
    if (!login || !spec || spec.type !== 'http') return undefined;
    if (login.authorization() && login.endsWithin(RENEW_BEFORE_MS)) { const ended = await login.renew(); if (ended && login.authorization()) return ended; }
    const now = login.authorization();
    if (!now) {
      if (name in live) { const { [name]: _gone, ...rest } = live; try { await setServers(rest); live = rest; } catch { /* the engine refuses its calls either way */ } }
      return loginEnded(name, 'it is not signed in');
    }
    if (now === handed(name)) return undefined;
    const next = { ...live, [name]: { ...spec, headers: { ...spec.headers, Authorization: now } } };
    try {
      const r = await setServers(next);
      if (r.errors?.[name]) return `planestro renewed ${name}'s login but the session could not reconnect to it (${r.errors[name].replace(/\s+/g, ' ').slice(0, 200)}). This call was not made and not counted. Try once more; if it says this again, end your turn: the next one starts with the renewed login.`;
      live = next;
      return undefined;
    } catch (e) { return `planestro renewed ${name}'s login but could not hand it to this session (${String((e as Error).message ?? e).replace(/\s+/g, ' ').slice(0, 200)}). This call was not made and not counted. End your turn: the next one starts with the renewed login.`; }
  };
  return (name) => { const run = last.then(() => keep(name)); last = run.catch(() => {}); return run; };
}

/**
 * How a call to one of the model's own MCP servers ended (#598), for the engine's call cap. The CLI turns a result the
 * server marked `isError` into a failed tool call (PostToolUseFailure, its text as `error`; read from the 0.3.312 binary,
 * not exercised live), as it does a timeout or a lost connection: those are told apart by the error (`mcpLost`), and an
 * interrupted call got no answer either. A call planestro refused never ran and is not reported. What the engine
 * answers is put beside the result, so the worker reads it with the error.
 */
export function mcpResultHook(onResult: NonNullable<TurnOptions['onMcpResult']>, refused: (toolUseId: string) => boolean = () => false): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse' && input.hook_event_name !== 'PostToolUseFailure') return { continue: true };
    if (!input.tool_name.startsWith('mcp__') || input.tool_name.startsWith('mcp__planestro__') || refused(input.tool_use_id)) return { continue: true };
    const failed = input.hook_event_name === 'PostToolUseFailure';
    // A result that still carries the server's own error mark counts as its failure, should a CLI ever pass one through as a result.
    const marked = !failed && (input.tool_response as { isError?: unknown } | null | undefined)?.isError === true;
    let note: string | undefined;
    try {
      note = failed ? onResult({ tool: input.tool_name, ok: false, error: input.error, ...(input.is_interrupt || mcpLost(input.error) ? { lost: true } : {}) })
        : onResult({ tool: input.tool_name, ok: !marked, ...(marked ? { error: JSON.stringify(input.tool_response).slice(0, 400) } : {}) });
    } catch { /* a listener's failure is not the turn's */ }
    return note ? { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: note } } : { continue: true };
  };
}

const RAN_MAX = 300;
const RAN_COMMAND = 1000;

/**
 * The tool calls a turn ran (#203), for drift over the allow rules: Bash by command (as run, with a count), any other
 * tool by name, planestro's own tools left out. Counted when a call has run (PostToolUse, or PostToolUseFailure for a
 * command that failed), never when the deny list, the policy or a park refused it, nor when it was interrupted.
 */
export class RanWatch {
  private readonly denied = new Set<string>();
  private readonly seen = new Map<string, { tool: string; command?: string; n: number }>();
  private readonly starts = new Map<string, number>();
  /** `onCommand` hears each Bash command that ran, as it ends, with its exit (PostToolUseFailure: non-zero) and wall time (#347). */
  constructor(private readonly onCommand?: (run: { command: string; ok: boolean; ms: number }) => void) {}
  refused(toolUseId: string | undefined): void { if (toolUseId) this.denied.add(toolUseId); }
  wasRefused(toolUseId: string): boolean { return this.denied.has(toolUseId); }
  /** When each Bash call was let through to run: the hook after the deny list, so a refused one is never timed. */
  started(): HookCallback {
    return async (input) => {
      if (input.hook_event_name === 'PreToolUse' && input.tool_name === 'Bash' && this.onCommand) this.starts.set(input.tool_use_id, Date.now());
      return { continue: true };
    };
  }
  hook(): HookCallback {
    return async (input) => {
      if (input.hook_event_name !== 'PostToolUse' && input.hook_event_name !== 'PostToolUseFailure') return { continue: true };
      if ((input.hook_event_name === 'PostToolUseFailure' && input.is_interrupt) || this.denied.has(input.tool_use_id) || input.tool_name.startsWith('mcp__planestro__')) return { continue: true };
      const command = input.tool_name === 'Bash' ? String((input.tool_input as { command?: unknown } | undefined)?.command ?? '').trim().slice(0, RAN_COMMAND) : undefined;
      if (command === '') return { continue: true };
      const t0 = this.starts.get(input.tool_use_id); this.starts.delete(input.tool_use_id);
      if (command !== undefined && this.onCommand) { try { this.onCommand({ command, ok: input.hook_event_name === 'PostToolUse', ms: t0 === undefined ? 0 : Date.now() - t0 }); } catch { /* a listener's failure is not the turn's */ } }
      const key = `${input.tool_name}\0${command ?? ''}`;
      const e = this.seen.get(key);
      if (e) e.n++;
      else if (this.seen.size < RAN_MAX) this.seen.set(key, { tool: input.tool_name, ...(command !== undefined ? { command } : {}), n: 1 });
      return { continue: true };
    };
  }
  list(): { tool: string; command?: string; n: number }[] { return [...this.seen.values()]; }
}

/**
 * The prompt as a stream that stays open until the session is really over (#167, sdk-notes gotcha 11). Given a
 * string, the SDK closes the CLI's stdin at the first `result`; a background agent or task that is still running
 * then has no channel left for its in-process MCP calls and permission requests ("Stream closed", "interrupted
 * before a result was received"; the handler never runs), and a background Bash's follow-up turn never happens.
 * Here the input ends at a `result` only when no background task is live (`background_tasks_changed`), or once the
 * last one has ended and no follow-up turn began within `graceMs`. A CLI that reports no tasks ends where it always did.
 */
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
/** One entry of `background_tasks_changed`'s list, as far as the gate reads it. */
type BackgroundTask = { task_id?: string; task_type?: string; description?: string; ambient?: boolean } | null | undefined;
export class InputGate {
  private live = 0;
  private tasks: { id: string; description: string }[] = [];
  private between = false;
  private parked = false;
  private grace?: NodeJS.Timeout;
  private backstop?: NodeJS.Timeout;
  private release!: () => void;
  private readonly ended = new Promise<void>((r) => { this.release = r; });
  closed = false;
  /** The turn was ended on purpose after a park (#543): what the stream does as the query closes is not a failure. */
  forced = false;
  /** Stops one background task (`Query.stopTask`) and ends the query outright (`Query.close`): set once the query exists. */
  stopTask?: (taskId: string) => Promise<unknown>;
  forceEnd?: () => void;
  constructor(private readonly graceMs = 30_000, private readonly stopMs = 15_000) {}

  /** `images` (absolute paths) ride in the first message as image content (#288): the model sees them without a Read. */
  async *open(prompt: string, images: string[] = []): AsyncGenerator<any> {
    const content = images.length ? [{ type: 'text', text: prompt }, ...images.map((p) => ({ type: 'image', source: { type: 'base64', media_type: IMAGE_TYPES[extname(p).slice(1).toLowerCase()] ?? 'image/png', data: readFileSync(p).toString('base64') } }))] : prompt;
    yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '' };
    await this.ended;
  }

  /**
   * The turn has parked (a permission, a question, a plan handed in): planestro resumes it later with the answer, so
   * this run is over at its `result` (#543). A background job it started (a dev server) never ends by itself, and with
   * one live the CLI stays up even with its input closed: the turn stayed "running", the decision queued behind it
   * and a `--watch` drain waited on it for good. So at that `result` its live tasks are stopped, and the query is
   * closed if the stream has still not ended `stopMs` later. Returns what is running now, for the session to be told.
   */
  park(): string[] {
    this.parked = true;
    return this.tasks.map((t) => t.description);
  }

  /** Feed one SDK message. */
  see(m: any): void {
    if (this.closed) return;
    if (m?.type === 'system' && m.subtype === 'background_tasks_changed' && Array.isArray(m.tasks)) {
      this.tasks = (m.tasks as BackgroundTask[]).filter((t) => !t?.ambient).map((t) => ({ id: String(t?.task_id ?? ''), description: String(t?.description ?? t?.task_type ?? 'a background task') }));
      this.live = this.tasks.length;
      if (this.live === 0 && this.between) { if (this.parked) this.close(); else this.arm(); }
    } else if (m?.type === 'result') {
      this.between = true;
      if (this.live === 0) this.close();
      else if (this.parked) this.stopLive();
      else this.disarm();
    } else if (m?.type === 'assistant' || (m?.type === 'system' && m.subtype === 'init')) { this.between = false; this.disarm(); }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.disarm();
    if (this.backstop) clearTimeout(this.backstop);
    this.release();
  }

  private stopLive(): void {
    this.disarm();
    for (const t of this.tasks) if (t.id) void Promise.resolve(this.stopTask?.(t.id)).catch(() => undefined);
    if (this.backstop) return;
    this.backstop = setTimeout(() => { if (this.closed) return; this.forced = true; this.close(); this.forceEnd?.(); }, this.stopMs);
    this.backstop.unref?.();
  }

  private arm(): void { this.disarm(); this.grace = setTimeout(() => this.close(), this.graceMs); this.grace.unref?.(); }
  private disarm(): void { if (this.grace) clearTimeout(this.grace); this.grace = undefined; }
}

/** What a parked session is told about the background jobs it leaves running (#543): they do not outlive the turn. */
export function backgroundNote(running: string[]): string {
  if (!running.length) return '';
  return ` Your background ${running.length === 1 ? 'job' : 'jobs'} (${running.map((d) => d.slice(0, 80)).join('; ')}) will be stopped when this turn ends and will not be running when you are resumed: start ${running.length === 1 ? 'it' : 'them'} again then, or put the server, the command that needs it and the server's stop in one script so a single approval covers all three.`;
}

const REPORTS: Record<string, UndeliveredReport['tool']> = { mcp__planestro__submit_plan: 'submit_plan', mcp__planestro__submit_breakdown: 'submit_breakdown', mcp__planestro__report_done: 'report_done', mcp__planestro__report_blocked: 'report_blocked', ExitPlanMode: 'submit_plan' };

/**
 * The session's reports as they stream (#167): a report call whose result is an error never reached its handler (a
 * planestro handler always answers with text), and one with no result at all when the stream ended may not have. The
 * last report call decides: one that landed clears an earlier loss. ExitPlanMode is planestro's plan hand-in too, and
 * is always answered with an error; only one without planestro's answer was lost. Exported for tests.
 */
export class ReportWatch {
  private readonly calls = new Map<string, { tool: UndeliveredReport['tool']; args: Record<string, unknown> }>();
  private lastId?: string;
  private lost?: UndeliveredReport;
  constructor(private readonly onChange: (r: UndeliveredReport | undefined) => void) {}

  see(m: any): void {
    if (m?.type === 'assistant') {
      for (const c of (m.message?.content ?? []) as any[]) {
        const tool = c?.type === 'tool_use' ? REPORTS[String(c.name)] : undefined;
        if (!tool) continue;
        const args = { ...(c.input ?? {}) } as Record<string, unknown>;
        if (tool === 'submit_plan' && typeof args.plan !== 'string') continue;
        this.calls.set(c.id, { tool, args }); this.lastId = c.id;
      }
    } else if (m?.type === 'user' && Array.isArray(m.message?.content)) {
      for (const c of m.message.content as any[]) {
        const call = c?.type === 'tool_result' ? this.calls.get(c.tool_use_id) : undefined;
        if (!call) continue;
        this.calls.delete(c.tool_use_id);
        if (c.tool_use_id !== this.lastId) continue;          // an earlier call answered late: the last one decides
        const body = typeof c.content === 'string' ? c.content : (Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? '').join(' ') : '');
        const landed = !c.is_error || /recorded by planestro/i.test(body);
        this.set(landed ? undefined : { ...call, error: body.trim().slice(0, 300) || 'error' });
      }
    }
  }

  /** The stream is over: a last report call that never got its answer may not have landed. */
  end(): void {
    const open = this.lastId ? this.calls.get(this.lastId) : undefined;
    if (open) this.set({ ...open, error: 'the session ended before the call was answered' });
  }

  private set(r: UndeliveredReport | undefined): void {
    if (r === undefined && this.lost === undefined) return;
    this.lost = r;
    this.onChange(r);
  }
}

/** What a planestro tool's error says when the call died in transport: its handler never answers with an error of its own. */
const DROP_TEXT = /Stream closed|AbortError|interrupted before a result was received|Connection closed|not connected/i;
/** A permission request that died in transport, as the CLI answers the tool it was for (any tool, so only the CLI's own wording). */
const PERMISSION_DROP = /^(?:Error:\s*)?(?:Tool permission request failed|The tool call was interrupted before a result was received|(?:AbortError:\s*)?Stream closed)/i;
/** An MCP server status that means planestro's tools are not there for the session. */
const DOWN = new Set(['failed', 'disconnected', 'needs-auth']);

/**
 * The first sign in a turn that the session lost its connection to planestro (#167, HH-377): a planestro tool call or a
 * permission request that died in transport, or planestro's server down or its tools missing when the session starts. Said
 * once, as soon as it is seen, so the item shows it within the turn. Exported for tests.
 */
export class DropWatch {
  private readonly tools = new Map<string, string>();
  drop?: ConnectionDrop;
  constructor(private readonly onDrop: (d: ConnectionDrop) => void, private readonly now: () => string = () => new Date().toISOString()) {}

  see(m: any): void {
    if (this.drop) return;
    if (m?.type === 'system' && m.subtype === 'init') {
      const server = Array.isArray(m.mcp_servers) ? m.mcp_servers.find((x: any) => x?.name === 'planestro') : undefined;
      if (server && DOWN.has(String(server.status))) this.flag(`planestro's MCP server status was ${server.status} when the session started`);
      else if (Array.isArray(m.tools) && m.tools.length > 0 && !m.tools.some((t: unknown) => String(t).startsWith('mcp__planestro__'))) this.flag("planestro's tools were missing from the session's tool list");
    } else if (m?.type === 'assistant') {
      for (const c of (m.message?.content ?? []) as any[]) if (c?.type === 'tool_use') this.tools.set(c.id, String(c.name));
    } else if (m?.type === 'user' && Array.isArray(m.message?.content)) {
      for (const c of m.message.content as any[]) {
        if (c?.type !== 'tool_result' || !c.is_error) continue;
        const name = this.tools.get(c.tool_use_id);
        const body = (typeof c.content === 'string' ? c.content : (Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? '').join(' ') : '')).trim();
        const planestro = name?.startsWith('mcp__planestro__');
        if ((planestro && DROP_TEXT.test(body)) || PERMISSION_DROP.test(body)) { this.flag(body.slice(0, 300) || 'error', planestro ? name!.slice('mcp__planestro__'.length) : name); return; }
      }
    }
  }

  private flag(error: string, tool?: string): void {
    this.drop = { error, at: this.now(), ...(tool ? { tool } : {}) };
    this.onDrop(this.drop);
  }
}

/**
 * allowedTools as the SDK should see it (#58). A bare entry (`Read`, `mcp__planestro__report_done`) approves the
 * whole tool before canUseTool is consulted, and the SDK warns of it on every start
 * (CLAUDE_SDK_CAN_USE_TOOL_SHADOWED). Only rules with a pattern (`Bash(git log*)`) go to the SDK; bare names are
 * approved by the callback, first thing, so what is allowed is unchanged and every call is visible to it.
 */
/** allowedTools for a custom turn: in dontAsk mode (canUseTool is never called) every tool it may use, by name (#153). */
export function customAllowedTools(o: Pick<CustomTurnOptions, 'permissionMode' | 'allowedTools' | 'mcpTools'>): string[] {
  const allow = splitAllowed(o.allowedTools);
  return o.permissionMode === 'dontAsk' ? [...new Set([...allow.rules, ...allow.whole, ...o.mcpTools.map((t) => `mcp__planestro__${t.name}`)])] : allow.rules;
}

/**
 * canUseTool for a custom turn. In dontAsk mode the CLI turns every "ask" into a deny before any host is asked, so
 * the callback is never called; passing it anyway only makes the SDK print CLAUDE_SDK_CAN_USE_TOOL_SHADOWED for the
 * bare names `customAllowedTools` lists (#473). What is allowed is the allow list either way.
 */
export function customCanUseTool(mode: CustomTurnOptions['permissionMode'], whole: ReadonlySet<string>): { canUseTool?: CanUseTool } {
  if (mode === 'dontAsk') return {};
  return {
    canUseTool: async (toolName, input) => {
      if (toolName.startsWith('mcp__planestro__') || whole.has(toolName)) return { behavior: 'allow', updatedInput: input };
      return { behavior: 'deny', message: `${toolName} is not available in this role; use the planestro tools.` };
    },
  };
}

export function splitAllowed(list: readonly string[]): { rules: string[]; whole: Set<string> } {
  const rules: string[] = []; const whole = new Set<string>();
  for (const r of list.map((x) => x.trim()).filter(Boolean)) { if (r.includes('(')) rules.push(r); else whole.add(r); }
  return { rules, whole };
}

/**
 * What a resumed conversation is measured against (#64). The CLI restores a conversation's cost when
 * it resumes it, so `total_cost_usd` is the conversation's running total, not the turn's: HH-181's
 * turns read 1.41, 3.10, 4.35 … 30.27 and every one was added to the item. The baseline is what the
 * total stood at when this turn began.
 */
export interface ResumeWatch {
  resumed: boolean;
  /** The running total before this turn: the transcript's own record, else what the caller recorded. */
  baseline?: number;
  quote?: ResumeQuote;
  declined?: boolean;
  /** SDK options that make the CLI hand over its quote and ask before the first request. */
  options: Record<string, unknown>;
  cleanup(): void;
}

const DECLINED = 'planestro: this resume was declined before it started';

/**
 * The SDK's own SessionStart callback never fires on a resume (sdk-notes (k)), but a command hook
 * does, and its input carries the quote: it is written to a file that the UserPromptSubmit callback,
 * which does fire and runs before the first request, reads. Blocking the prompt there ends the turn
 * with nothing spent (sdk-notes (l)).
 */
export function resumeWatch(o: { resume?: string; resumeTotalUsd?: number; onResumeQuote?(q: ResumeQuote): 'go' | 'stop' }): ResumeWatch {
  const w: ResumeWatch = { resumed: Boolean(o.resume), baseline: o.resumeTotalUsd, options: {}, cleanup: () => {} };
  if (!o.resume) return w;
  const file = join(tmpdir(), `planestro-quote-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.json`);
  w.cleanup = () => { try { rmSync(file, { force: true }); } catch { /* a temp file */ } };
  let asked = false;
  w.options = {
    settings: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `cat > '${file}'` }] }] } },
    hooks: { UserPromptSubmit: [{ hooks: [async (input: { transcript_path?: string }) => {
      if (asked) return { continue: true };
      asked = true;
      w.baseline = lastCostState(input?.transcript_path) ?? w.baseline;
      try { w.quote = existsSync(file) ? resumeQuoteOf(JSON.parse(readFileSync(file, 'utf8'))) : undefined; } catch { w.quote = undefined; }
      if (w.quote && o.onResumeQuote?.(w.quote) === 'stop') { w.declined = true; return { decision: 'block', reason: DECLINED }; }
      return { continue: true };
    }] }] },
  };
  return w;
}

/** The quote in a SessionStart hook's input, when it is a resume's and says what it costs. Exported for tests. */
export function resumeQuoteOf(input: any): ResumeQuote | undefined {
  if (input?.source !== 'resume' && input?.source !== 'fork') return undefined;
  const tokens = Number(input.context_tokens), usd = Number(input.estimated_cache_write_usd);
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(usd) || usd <= 0) return undefined;
  return {
    contextTokens: tokens, cacheWriteUsd: usd,
    ...(typeof input.prompt_cache_likely_expired === 'boolean' ? { cacheExpired: input.prompt_cache_likely_expired } : {}),
    ...(Number.isFinite(Number(input.seconds_since_last_response)) ? { secondsSinceLast: Number(input.seconds_since_last_response) } : {}),
  };
}

/**
 * The running total a conversation's transcript last recorded (its newest `cost-state` line): what
 * the CLI restores when it resumes it. Read from the file's tail; undefined when there is none, or
 * the format has moved on, and the caller's own record stands in. Exported for tests.
 */
export function lastCostState(path: string | undefined, tailBytes = 512 * 1024): number | undefined {
  if (!path) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, tailBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].includes('"cost-state"')) continue;
      try { const e = JSON.parse(lines[i]); if (e?.type === 'cost-state' && Number.isFinite(Number(e.totalCostUSD))) return Number(e.totalCostUSD); } catch { /* a line cut by the tail */ }
    }
  } catch { /* no transcript to read */ } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } }
  return undefined;
}

/** What the next resume of this conversation reloads, from the responses as they stream. */
export interface ContextSeen { tokens?: number; ttlS?: number; start?: number }

/**
 * Feed one SDK message to the context reading. Exported for tests. Only the conversation's own
 * responses count: a subagent's window is not what a resume sends again.
 */
export function noteContext(m: any, c: ContextSeen): void {
  if (m?.type !== 'assistant' || m.parent_tool_use_id) return;
  const u = m.message?.usage;
  if (!u) return;
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const tokens = n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens) + n(u.output_tokens);
  if (tokens > 0) c.tokens = tokens;
  // The first response's input is what the session carried before it did anything (#346).
  const input = tokens - n(u.output_tokens);
  if (c.start === undefined && input > 0) c.start = input;
  if (n(u.cache_creation?.ephemeral_1h_input_tokens) > 0) c.ttlS = 3600;
  else if (n(u.cache_creation?.ephemeral_5m_input_tokens) > 0) c.ttlS = 300;
}

/** The turn's token split, built from the stream: one reading per request (#345). */
export interface TokensSeen { split: TokenSplit; ids: Set<string> }

/**
 * Feed one SDK message to the turn's token split. Exported for tests. A response streamed as several
 * messages repeats its usage under one id, so each id counts once; subagents' requests are spend too and
 * count. The result's own `usage` and `modelUsage` are not used: on a resume they are running totals (gotcha 14).
 */
export function noteTokens(m: any, t: TokensSeen): void {
  if (m?.type !== 'assistant') return;
  const u = m.message?.usage;
  if (!u) return;
  const id = typeof m.message?.id === 'string' ? m.message.id : undefined;
  if (id) { if (t.ids.has(id)) return; t.ids.add(id); }
  const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const ttl = n(u.cache_creation?.ephemeral_1h_input_tokens) > 0 ? 3600 : n(u.cache_creation?.ephemeral_5m_input_tokens) > 0 ? 300 : 0;
  t.split = splitPlus(t.split, { input: n(u.input_tokens), cache_read: n(u.cache_read_input_tokens), cache_write: n(u.cache_creation_input_tokens), output: n(u.output_tokens), ...(ttl ? { cache_ttl_s: ttl } : {}) });
}

/** Human-readable one-liner for a tool call — the console is read by a person, not a parser. */
function describeToolUse(name: string, input: Record<string, unknown>): string {
  const first = (v: unknown) => String(v ?? '').split('\n')[0].slice(0, 160);
  switch (name) {
    case 'Bash': return `Bash: ${first(input.command)}${String(input.command ?? '').includes('\n') ? ' …' : ''}`;
    case 'Read': return `Read ${first(input.file_path)}`;
    case 'Write': return `Write ${first(input.file_path)}`;
    case 'Edit': case 'MultiEdit': return `Edit ${first(input.file_path)}`;
    case 'Grep': return `Grep /${first(input.pattern)}/ ${first(input.path ?? '')}`;
    case 'Glob': return `Glob ${first(input.pattern)}`;
    default: {
      if (name.startsWith('mcp__planestro__')) {
        const arg = first(input.plan ?? input.summary ?? input.reason ?? input.text ?? input.markdown ?? '');
        return `${name.replace('mcp__planestro__', 'planestro.')}${arg ? `: ${arg}` : ''}`;
      }
      return `${name} ${JSON.stringify(input).slice(0, 120)}`;
    }
  }
}

/** A turn's whole answer is an API error the CLI printed instead of failing ("API Error: 400 …"). */
const API_ERROR_TEXT = /^API Error: \d{3}\b/;
/** The CLI is too old for the requested model; a newer `claude` (or claude_bin) fixes it, a retry does not. */
const CLI_TOO_OLD = /does not support this model|or newer is required/i;

/**
 * A result the SDK calls a success whose only text is an API error is a failure (dogfood p5): the
 * orchestrator logged "API Error: 400 …" as its summary and moved on, and a worker turn in that state
 * would have looked finished. Exported for tests.
 */
export function noteApiErrorText(m: any, result: TurnResult): void {
  if (m?.type !== 'result' || m.is_error || typeof m.result !== 'string') return;
  const text = m.result.trim();
  if (!API_ERROR_TEXT.test(text)) return;
  result.isError = true;
  result.subtype = CLI_TOO_OLD.test(text) ? 'cli_too_old' : 'api_error';
  result.error = text.slice(0, 400);
}

/**
 * Feed one SDK message to the planestro-tool failure detector. Exported for tests. A planestro
 * tool's handler always answers with text, so an errored result for one means the call never
 * reached it (the SDK's in-process transport, docs/notes/sdk-notes.md gotcha 11). The engine
 * reads these instead of trusting the model to notice and retry.
 */
export function noteToolFailures(m: any, calls: Map<string, string>, result: TurnResult): void {
  if (m?.type === 'assistant') {
    for (const c of (m.message?.content ?? []) as any[]) if (c?.type === 'tool_use' && String(c.name).startsWith('mcp__planestro__')) calls.set(c.id, c.name.slice('mcp__planestro__'.length));
  } else if (m?.type === 'user' && Array.isArray(m.message?.content)) {
    for (const c of m.message.content as any[]) {
      if (c?.type !== 'tool_result' || !c.is_error || !calls.has(c.tool_use_id)) continue;
      const body = typeof c.content === 'string' ? c.content : (Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? '').join(' ') : '');
      (result.toolFailures ??= []).push({ tool: calls.get(c.tool_use_id)!, error: body.trim().slice(0, 300) });
    }
  }
}

/**
 * Signs, collected while a turn streams, that its model is out of usage: a rejected rate-limit
 * event (with the reset time), an assistant error code, or the CLI's usage-limit message. Every
 * rate-limit event also feeds `rateLimit`, the most pressing reading, for the usage guard.
 */
export interface UsageSignals { rejected?: boolean; resetsAt?: Date; code?: string; message?: string; rateLimit?: RateLimitSnapshot }

const RATE_LIMIT_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);
/** One `rate_limit_info` as a snapshot, or undefined when it carries no status. Exported for tests. */
export function rateLimitSnapshot(info: any): RateLimitSnapshot | undefined {
  if (!RATE_LIMIT_STATUSES.has(info?.status)) return undefined;
  // The SDK does not document the unit: a reading above 1 is taken as a percentage, so 87 and 0.87 both mean 87%.
  const raw = typeof info.utilization === 'number' && Number.isFinite(info.utilization) ? info.utilization : undefined;
  const utilization = raw === undefined ? undefined : raw > 1 ? raw / 100 : raw;
  const resets = resetTime(info.resetsAt);
  return { status: info.status, window: typeof info.rateLimitType === 'string' ? info.rateLimitType : 'unknown', ...(utilization !== undefined ? { utilization } : {}), ...(resets ? { resetsAt: resets.toISOString() } : {}) };
}

/** Feed one SDK message to the usage detector. Exported for tests. */
export function noteUsage(m: any, u: UsageSignals): void {
  if (m?.type === 'rate_limit_event') {
    const info = m.rate_limit_info ?? {};
    if (info.status === 'rejected') { u.rejected = true; u.resetsAt = resetTime(info.resetsAt) ?? u.resetsAt; }
    const snap = rateLimitSnapshot(info);
    if (snap) u.rateLimit = worseRateLimit(u.rateLimit, snap);
  } else if (m?.type === 'assistant') {
    if (m.error && USAGE_ERROR_CODES.includes(m.error)) u.code = m.error;
    for (const c of (m.message?.content ?? []) as any[]) if (c?.type === 'text' && isUsageLimitText(c.text, USAGE_PREFIXES)) u.message = String(c.text).trim().slice(0, 300);
  } else if (m?.type === 'result') {
    for (const t of [m.result, ...(Array.isArray(m.errors) ? m.errors : [m.errors])]) if (typeof t === 'string' && isUsageLimitText(t, USAGE_PREFIXES)) u.message = t.trim().slice(0, 300);
  }
}

/**
 * A failed turn whose model ran out of usage becomes `usage_exhausted`, so the engine can move to a
 * fallback. A rejected rate-limit event alone is not enough (the SDK may have recovered on its own
 * fallback): the turn must have failed, or ended on the usage message.
 */
export function classifyUsage(result: TurnResult, u: UsageSignals): void {
  const signal = u.message || u.code || u.rejected;
  if (!signal || result.subtype === 'killed') return;
  if (!(result.isError || u.message)) return;
  result.subtype = 'usage_exhausted';
  result.isError = true;
  result.usageLimit = { message: u.message ?? (u.code ? `assistant error: ${u.code}` : 'usage limit reached (rate limit rejected)'), ...(u.resetsAt ? { resetsAt: u.resetsAt.toISOString() } : {}) };
  result.error = result.usageLimit.message;
}

/** Drain a query into a TurnResult. Completion is "the iterator finished": a torn session's resume emits a zero-turn result first. */
async function consume(q: AsyncIterable<unknown>, result: TurnResult, onOutput: (t: string) => void, abortController: AbortController, resumed?: ResumeWatch, input?: InputGate, reports?: ReportWatch, drops?: DropWatch): Promise<void> {
  let sawResult = false;
  let total: number | undefined;
  const usage: UsageSignals = {};
  const context: ContextSeen = {};
  const tokens: TokensSeen = { split: emptySplit(), ids: new Set() };
  const calls = new Map<string, string>();
  try {
    for await (const m of q as AsyncIterable<any>) {
      input?.see(m);
      reports?.see(m);
      drops?.see(m);
      noteUsage(m, usage);
      noteToolFailures(m, calls, result);
      noteContext(m, context);
      noteTokens(m, tokens);
      if (m.type === 'system' && m.subtype === 'init') result.sessionId = m.session_id;
      else if (m.type === 'assistant') {
        const said: string[] = [];
        for (const c of (m.message?.content ?? []) as any[]) {
          // An API error the CLI prints as the assistant's text is not the model saying anything (#241).
          if (c.type === 'text' && c.text) { result.text += c.text + '\n'; said.push(c.text); onOutput(c.text); if (!m.error && !API_ERROR_TEXT.test(c.text.trim())) result.acted = true; }
          else if (c.type === 'tool_use') { onOutput(`→ ${describeToolUse(c.name, c.input ?? {})}`); result.acted = true; }
        }
        if (said.length) result.lastMessage = said.join('\n');
      } else if (m.type === 'result') {
        sawResult = true;
        result.sessionId = m.session_id ?? result.sessionId;
        result.subtype = m.subtype ?? 'success';
        result.isError = Boolean(m.is_error);
        // A running total, so the last one stands: a torn session's zero-turn result carries what was restored, and adding the two counted it twice.
        if (Number.isFinite(Number(m.total_cost_usd))) total = Number(m.total_cost_usd);
        result.numTurns += Number(m.num_turns ?? 0);
        if (m.is_error && m.errors) result.error = String(m.errors).slice(0, 400);
        noteApiErrorText(m, result);
      }
    }
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    if (input?.forced && sawResult) { /* a parked turn planestro ended on purpose (#543): its result stands */ }
    else if (abortController.signal.aborted || /exited with code 143/.test(msg)) { result.subtype = 'killed'; result.isError = false; }
    else if (sawResult && result.isError) { result.error = result.error ?? msg; }   // the SDK throws after an error result
    else { result.subtype = 'error_during_execution'; result.isError = true; result.error = msg; }
    if (isUsageLimitText(msg, USAGE_PREFIXES)) usage.message = usage.message ?? msg.trim().slice(0, 300);
  } finally { input?.close(); resumed?.cleanup(); }
  reports?.end();
  settleCost(result, total, resumed);
  if (context.tokens) result.contextTokens = context.tokens;
  if (context.start) result.startContextTokens = context.start;
  if (context.ttlS) result.cacheTtlS = context.ttlS;
  if (splitBudgetTokens(tokens.split) + tokens.split.cache_read > 0) result.usage = tokens.split;
  if (resumed?.quote) result.resumeQuote = resumed.quote;
  if (resumed?.declined) { result.subtype = 'resume_declined'; result.isError = false; result.error = undefined; result.costUsd = 0; result.text = ''; return; }
  if (usage.rateLimit) result.rateLimit = usage.rateLimit;
  classifyUsage(result, usage);
}

/**
 * This turn's share of what the runner reported. Exported for tests. A resumed conversation reports
 * its running total, so the turn is what that rose by; with no baseline to be found it is taken whole,
 * as it always was, rather than guessed at.
 */
export function settleCost(result: TurnResult, total: number | undefined, resumed?: Pick<ResumeWatch, 'resumed' | 'baseline'>): void {
  if (total === undefined) return;
  result.sessionTotalUsd = total;
  const spent = resumed?.resumed && resumed.baseline !== undefined ? Math.max(0, total - resumed.baseline) : total;
  result.costUsd = Math.round(spent * 1e6) / 1e6;
}
