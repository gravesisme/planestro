import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitWritableRoots } from './gitWritableRoots.ts';
export { gitWritableRoots } from './gitWritableRoots.ts';
import { budgetTokens, codexSplit, emptySplit, splitPlus } from '@planestro/shared';
import { CodexAppServerPort, codexEnv, secretEnvArgs } from './CodexAppServerPort.ts';
import { projectSkills, skillsInPrompt } from './projectSkills.ts';
import { IMAGE_TOOL_NOTE } from './imageToolNote.ts';
import { APPLY_PATCH_NOTE } from './patchNote.ts';
import { AUDITION_PARKED } from '../parks.ts';
import type { AccountCredentials, AgentPort, AgentTurnOptions, TurnOptions, CustomTurnOptions, TurnResult } from '../ports.ts';
import { itemEnv } from './itemEnv.ts';

/**
 * Worker turns on the Codex CLI (`codex exec`). Codex has no plan mode and no planestro tools, so it
 * only implements, and it reports through its final message instead of calling tools: the turn must
 * end with JSON matching FINAL_SCHEMA, which this port turns into report_done / report_blocked / a
 * parked question. Everything here was established by spikes/codex-spike.ts (docs/notes/codex-spike.md).
 *
 * Trust model: there is no per-command permission callback. The turn runs under Codex's
 * `workspace-write` sandbox — writes confined to the worktree and the git dirs its commits need
 * (gitWritableRoots), no network for its commands, only an allowlisted environment (codexEnv, #228) — and
 * planestro verifies the result afterwards like any other turn (clean tree, commits ahead).
 */
export const FINAL_SCHEMA = {
  type: 'object',
  properties: {
    outcome: { type: 'string', enum: ['done', 'blocked', 'question'] },
    summary: { type: 'string' },
    question: { type: ['string', 'null'] },
    hold: { type: ['string', 'null'] },
    parts: { type: ['array', 'null'], items: { type: 'object', properties: { name: { type: 'string' }, state: { type: 'string', enum: ['accepted', 'pending', 'rejected'] }, reason: { type: ['string', 'null'] } }, required: ['name', 'state', 'reason'], additionalProperties: false } },
    // What add_note and request_audition do for a session with tools (#491, LM-66): exec has none, so its final message carries them.
    attach: {
      type: ['object', 'null'],
      properties: { paths: { type: 'array', items: { type: 'string' } }, note: { type: 'string' } },
      required: ['paths', 'note'],
      additionalProperties: false,
    },
    audition: {
      type: ['object', 'null'],
      properties: {
        title: { type: 'string' },
        roles: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, where: { type: ['string', 'null'] }, prompt: { type: ['string', 'null'] }, pick: { type: ['integer', 'null'] }, kept: { type: ['array', 'null'], items: { type: 'string' } }, takes: { type: 'array', items: { type: 'string' } } }, required: ['id', 'name', 'where', 'prompt', 'pick', 'kept', 'takes'], additionalProperties: false } },
      },
      required: ['title', 'roles'],
      additionalProperties: false,
    },
    // What report_done's `ask` does for a session with tools (#624, #627): a choice put to the user, as cards.
    ask: {
      type: ['object', 'null'],
      properties: {
        question: { type: 'string' },
        why: { type: ['string', 'null'] },
        options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, detail: { type: ['string', 'null'] }, paths: { type: ['array', 'null'], items: { type: 'string' } }, recommended: { type: ['boolean', 'null'] } }, required: ['label', 'detail', 'paths', 'recommended'], additionalProperties: false } },
      },
      required: ['question', 'why', 'options'],
      additionalProperties: false,
    },
    hand_off: {
      type: ['object', 'null'],
      properties: { to: { type: 'string' }, paths: { type: 'array', items: { type: 'string' } }, note: { type: 'string' } },
      required: ['to', 'paths', 'note'],
      additionalProperties: false,
    },
  },
  required: ['outcome', 'summary', 'question', 'hold', 'parts', 'attach', 'audition', 'ask', 'hand_off'],
  additionalProperties: false,
} as const;

export interface CodexFinal { outcome: 'done' | 'blocked' | 'question'; summary: string; question: string | null; /** Done, but the pull request must not merge yet: what it waits for (#97). */ hold?: string | null; hand_off?: { to: string; paths: string[]; note: string } | null; parts?: unknown[] | null; /** Pictures for the user, as add_note's `attach`. */ attach?: { paths: string[]; note: string }; /** Takes to pick from, as request_audition's argument. */ audition?: unknown; /** A choice for the user at hand-off, as report_done's `ask`. */ ask?: unknown }

/** An audition as request_audition takes it: the schema's nulls (strict output has no optional keys) left out. */
const withoutNulls = (v: unknown): unknown => (Array.isArray(v) ? v.map(withoutNulls) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, withoutNulls(x)])) : v);

/** A lenient read of the final message: the schema is enforced by Codex, but a crash can leave anything. */
export function parseFinal(text: string | undefined): CodexFinal | undefined {
  if (!text?.trim()) return undefined;
  try {
    const v = JSON.parse(text) as Partial<CodexFinal>;
    if (v && (v.outcome === 'done' || v.outcome === 'blocked' || v.outcome === 'question') && typeof v.summary === 'string') {
      const h = v.hand_off;
      const hand_off = h && typeof h === 'object' && typeof h.to === 'string' && Array.isArray(h.paths) && h.paths.every((p) => typeof p === 'string') ? { to: h.to, paths: h.paths, note: typeof h.note === 'string' ? h.note : '' } : null;
      const a = v.attach;
      const attach = a && typeof a === 'object' && Array.isArray(a.paths) && a.paths.length && a.paths.every((p) => typeof p === 'string') ? { paths: a.paths, note: typeof a.note === 'string' ? a.note : '' } : undefined;
      return { outcome: v.outcome, summary: v.summary, question: typeof v.question === 'string' ? v.question : null, ...(typeof v.hold === 'string' && v.hold.trim() ? { hold: v.hold.trim() } : {}), hand_off, ...(Array.isArray(v.parts) && v.parts.length ? { parts: v.parts } : {}), ...(attach ? { attach } : {}), ...(v.audition && typeof v.audition === 'object' ? { audition: withoutNulls(v.audition) } : {}), ...(v.ask && typeof v.ask === 'object' ? { ask: withoutNulls(v.ask) } : {}) };
    }
  } catch { /* not JSON */ }
  return undefined;
}

/** One console line per event a person would care about; unknown events are skipped, never fatal. */
export function describeEvent(e: any): string | undefined {
  const item = e?.item;
  if (e?.type === 'item.completed' && item?.type === 'agent_message' && item.text) return String(item.text).trim();
  if (e?.type === 'item.started' && item?.type === 'command_execution') return `→ ${String(item.command ?? '').replace(/^\/bin\/(ba|z)?sh -lc /, '').split('\n')[0].slice(0, 180)}`;
  if (e?.type === 'item.completed' && item?.type === 'command_execution' && item.exit_code) return `  exit ${item.exit_code}: ${String(item.aggregated_output ?? '').trim().split('\n').slice(-1)[0]?.slice(0, 160) ?? ''}`;
  if (e?.type === 'item.completed' && item?.type && !['agent_message', 'command_execution', 'reasoning'].includes(item.type)) return `→ ${item.type}${item.path ? ` ${item.path}` : ''}`;
  if (e?.type === 'error' || e?.type === 'turn.failed') return `error: ${String(e.message ?? e.error?.message ?? JSON.stringify(e)).slice(0, 300)}`;
  return undefined;
}

/** stderr → a reason a person can act on. Patterns come from real failures; unknown text falls through. */
export function classifyFailure(stderr: string): { subtype: string; error: string } {
  const tail = stderr.split('\n').filter((l) => l.trim() && !/rmcp::transport|Reading additional input from stdin/.test(l)).slice(-4).join(' ').slice(0, 400);
  if (/no rollout found for thread id|thread\/resume failed/i.test(stderr)) return { subtype: 'session_lost', error: `the Codex thread could not be resumed: ${tail}` };
  if (/not logged in|login required|401|unauthorized|invalid_token|token (has )?expired/i.test(stderr)) return { subtype: 'auth_required', error: `Codex is not logged in (run \`codex login\`): ${tail}` };
  if (/rate limit|429|usage limit|quota/i.test(stderr)) return { subtype: 'rate_limited', error: `Codex hit a usage or rate limit: ${tail}` };
  return { subtype: 'error_during_execution', error: tail || 'codex exited with an error and no message' };
}

/** The image tool's own staging (HH-274), told on every exec turn; shared with app-server rows that set `native_images`. */
export { IMAGE_TOOL_NOTE };


/** The CODEX_HOME an exec turn runs with: a named account's own (#242), else planestro's. */
export function codexHomeOf(account: AccountCredentials | undefined): string | undefined {
  if (!account?.home) return process.env.CODEX_HOME;
  return account.home.startsWith('~/') ? join(homedir(), account.home.slice(2)) : account.home;
}

export class LiveCodexPort implements AgentPort {
  private lastError?: string;
  /** `passthrough` reads the project's codex_env_passthrough at each turn, so a settings change needs no restart. */
  constructor(private readonly codexBin = 'codex', private readonly extraArgs: string[] = [], private readonly passthrough: () => readonly string[] = () => []) {}
  private appServer() { return new CodexAppServerPort(this.codexBin, undefined, undefined, this.passthrough); }

  async runCustomTurn(o: CustomTurnOptions): Promise<TurnResult> { return this.appServer().runCustomTurn(o); }

  async runTurn(o: AgentTurnOptions | TurnOptions): Promise<TurnResult> {
    if (o.transport === 'app-server') return this.appServer().runTurn(o as TurnOptions);
    const result: TurnResult = { sessionId: o.resume, subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '' };
    const scratch = mkdtempSync(join(tmpdir(), 'planestro-codex-'));
    const schemaFile = join(scratch, 'final.schema.json');
    const lastFile = join(scratch, 'last.json');
    writeFileSync(schemaFile, JSON.stringify(FINAL_SCHEMA));
    // A resumed thread does NOT keep its sandbox: without the user's config it comes back read-only, and
    // `resume` has no `-s`. The config override works for both, so both get it. No `--add-dir`: that
    // grants WRITE access, and a worker must never be able to write the data dir (reads are unrestricted).
    // The git dirs a commit writes, by config rather than --add-dir, which `resume` does not take.
    const roots = gitWritableRoots(o.cwd);
    const shared = ['--json', '--ignore-user-config', '-c', 'sandbox_mode="workspace-write"', ...(roots.length ? ['-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`] : []), '--output-schema', schemaFile, '-o', lastFile, ...secretEnvArgs(o.env), ...this.extraArgs, ...(o.model ? ['-m', o.model] : []), ...(o.effort ? ['-c', `model_reasoning_effort="${o.effort}"`] : []), ...(o.serviceTier ? ['-c', `service_tier="${o.serviceTier}"`] : []), ...(o.images ?? []).flatMap((p) => ['-i', p])];
    const args = o.resume
      ? ['exec', 'resume', o.resume, ...shared]
      : ['exec', '-s', 'workspace-write', '-C', o.cwd, ...shared];
    // There is no system-prompt flag: the worker rules ride at the top of the prompt, every turn. The project's
    // skills (#238) ride once, with a new thread: a resumed one holds them already, and exec has no tool to ask with.
    const skills = o.skills && !o.resume ? skillsInPrompt(projectSkills(o.cwd)) : '';
    const prompt = `${o.systemAppend.trim()}\n\n${APPLY_PATCH_NOTE}\n\n${IMAGE_TOOL_NOTE}${skills ? `\n\n${skills}` : ''}\n\n---\n\n${o.prompt.trim()}\n\nEnd your turn with ONLY the JSON object described above: {"outcome": "done" | "blocked" | "question", "summary": "...", "parts": [...] or null, "question": "..." or null, "hold": null or "<what the pull request waits for>", "attach": null or {"paths": ["<images in your worktree, relative>"], "note": "<what they show>"}, "audition": null or {"title": "<what is auditioned>", "roles": [{"id": "<short id>", "name": "<what the role is>", "where": null or "<where it plays>", "prompt": null or "<what the takes were made from>", "pick": null or <how many to keep>, "kept": null or [<takes kept earlier>], "takes": ["<new candidate files, relative>"]}]}, "ask": null or {"question": "<the one choice the user makes>", "why": null or "<why it is theirs, and what you do with the pick>", "options": [{"label": "<short name>", "detail": null or "<one line saying what it is>", "paths": null or ["<the image, GIF or video in your worktree that shows it>"], "recommended": null or true}]}, "hand_off": null or {"to": "<item id that waits on this one>", "paths": ["<files in your worktree, relative>"], "note": "<what they are and how to use them>"}}. Use attach to show the user pictures you made (the whole set a request names, not a sample). Use audition when the user is to hear or see takes and pick before you build on one: give outcome "question" and a summary of what is auditioned, and planestro resumes you with the picks. Use ask only with "done", when this hand-off asks the user to choose between 2 to 6 options you prepared and you finish from their pick: planestro attaches each option's files, shows the options as cards, holds the pull request for the pick and resumes you with it. A choice left in your summary is prose the user has to dig for. Use hand_off only when another backlog item needs files you made before your branch merges. Use hold only with "done", and only when the pull request must not merge yet because the plan or the request says it waits for something ("until TD-12 has merged"): planestro then keeps it out of the merge queue until the user releases it.`;

    let killed = false;
    this.lastError = undefined;
    let stderr = '';
    const exit = await new Promise<{ code: number | null; spawnError?: string }>((resolve) => {
      // stdin MUST be ignored: given a pipe, `codex exec` waits on it forever. And `--` MUST end the
      // options: `-i` takes one or more files, so a prompt right after an image is read as another
      // image, and codex, finding no prompt, reads stdin — and gets nothing ("No prompt provided via stdin").
      const child = spawn(this.codexBin, [...args, '--', prompt], { cwd: o.cwd, env: { ...codexEnv(this.passthrough(), codexHomeOf(o.account), o.env), ...itemEnv(o.itemId) }, stdio: ['ignore', 'pipe', 'pipe'] });
      const onAbort = () => { killed = true; child.kill('SIGTERM'); };
      if (o.signal?.aborted) onAbort(); else o.signal?.addEventListener('abort', onAbort, { once: true });
      let buf = '';
      child.stdout.on('data', (d: Buffer) => {
        buf += d.toString();
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) { this.onLine(buf.slice(0, nl), result, o); buf = buf.slice(nl + 1); }
      });
      child.stderr.on('data', (d: Buffer) => { stderr = (stderr + d.toString()).slice(-8000); });
      child.once('error', (e) => resolve({ code: null, spawnError: e.message }));
      child.once('close', (code) => { if (buf.trim()) this.onLine(buf, result, o); o.signal?.removeEventListener('abort', onAbort); resolve({ code }); });
    });

    let finalText: string | undefined;
    try { finalText = readFileSync(lastFile, 'utf8'); } catch { /* no final message */ }
    rmSync(scratch, { recursive: true, force: true });

    if (exit.spawnError) return { ...result, subtype: 'spawn_error', isError: true, error: `could not start ${this.codexBin}: ${exit.spawnError}` };
    // SIGTERM makes Codex exit 0 with no final message, so "killed" is what we remember, not what it reports.
    // Exec publishes usage only once the turn has completed. Account for any overshoot,
    // but let its final report land; admission checks stop the next turn at the item cap.
    if (killed) return { ...result, subtype: 'killed', isError: false };
    // Codex reports most failures as an `error` / `turn.failed` event on stdout and only then exits non-zero.
    if (exit.code !== 0) return { ...result, ...classifyFailure(`${stderr}\n${this.lastError ?? ''}`), isError: true };

    const final = parseFinal(finalText) ?? parseFinal(result.text.trim().split('\n').slice(-1)[0]);
    if (!final) return { ...result, subtype: 'no_final_message', isError: true, error: 'the turn ended without the closing JSON (interrupted, or the agent ignored the schema); it can be resumed' };
    result.text = final.summary;
    if (final.hand_off && final.hand_off.to && final.hand_off.paths?.length) {
      const answer = await o.tools.hand_off(final.hand_off.to, final.hand_off.paths, final.hand_off.note ?? '');
      o.onOutput(`hand_off → ${final.hand_off.to}: ${answer}`);
    }
    if (final.attach) o.onOutput(`attach: ${await o.tools.add_note(final.attach.note || 'Pictures for review.', final.attach.paths)}`);
    if (final.audition) {
      const answer = await o.tools.request_audition(final.audition);
      o.onOutput(`audition: ${answer}`);
      if (answer.startsWith(AUDITION_PARKED)) { result.parked = 'audition'; return result; }
      // Refused (a missing take, a bad shape): the turn cannot try again, so it stops with the reason, not a question nobody can answer.
      if (final.outcome !== 'done') { const blocked = `the audition was refused: ${answer}`; if ((await o.tools.report_blocked(blocked, final.parts ?? undefined)).startsWith('Recorded')) result.blocked = blocked; return result; }
    }
    if (final.outcome === 'done') { const answer = await o.tools.report_done(final.summary, final.parts ?? undefined, final.hold ?? undefined, undefined, undefined, undefined, final.ask); if (final.ask) o.onOutput(`ask: ${answer}`); if (!answer.startsWith('Rejected')) result.done = final.summary; }
    else if (final.outcome === 'blocked') {
      // Refused in words (a park, or a user message it has not read, #491): no block stands, and afterTurn sends what waits.
      const answer = await o.tools.report_blocked(final.summary, final.parts ?? undefined);
      if (answer.startsWith('Recorded') || answer.startsWith('Already recorded')) result.blocked = final.summary;
      else o.onOutput(`report_blocked: ${answer}`);
    }
    else if (final.parts) await o.tools.report_progress(final.parts);
    else { await o.onQuestion([{ question: final.question ?? final.summary, header: 'Codex asks', options: [] }]); result.parked = 'question'; }
    return result;
  }

  private onLine(line: string, result: TurnResult, o: AgentTurnOptions): void {
    if (!line.trim()) return;
    let e: any;
    try { e = JSON.parse(line); } catch { return; }
    if (e.type === 'thread.started' && e.thread_id) result.sessionId = e.thread_id;
    if (e.type === 'turn.completed' && e.usage) {
      const u = e.usage;
      result.tokens = (result.tokens ?? 0) + budgetTokens(u);
      result.usage = splitPlus(result.usage ?? emptySplit(), codexSplit({ inputTokens: u.input_tokens, cachedInputTokens: u.cached_input_tokens, outputTokens: u.output_tokens }));
    }
    if (e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.text) result.text += `${e.item.text}\n`;
    if ((e.type === 'item.started' || e.type === 'item.completed') && e.item?.type && e.item.type !== 'reasoning') result.acted = true;
    if (e.type === 'error' || e.type === 'turn.failed') this.lastError = String(e.message ?? e.error?.message ?? JSON.stringify(e)).slice(0, 400);
    const said = describeEvent(e);
    if (said) o.onOutput(said);
  }
}
