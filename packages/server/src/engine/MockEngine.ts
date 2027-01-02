import { isoLocal, kindConversionRefusal, type ServerEvent } from '@planestro/shared';
import type { DataStore } from '../store/DataStore.ts';
import type { Engine, SessionView } from './Engine.ts';

/** No sessions, no git: only the user-driven transitions. Lets the UI be built before the real engine exists. */
export class MockEngine implements Engine {
  readonly mode = 'dry-run' as const;
  log: ServerEvent[] = [];
  private _paused: boolean;
  constructor(private readonly store: DataStore, private readonly emit: (e: ServerEvent) => void) { this._paused = store.local.engine.paused; }
  get paused(): boolean { return this._paused; }
  async start(): Promise<void> { this.note('info', 'mock engine: no sessions will run'); }
  async stop(): Promise<void> {}
  pause(): void { this._paused = true; this.store.updateLocal({ engine: { ...this.store.local.engine, paused: true } }); this.emit({ type: 'engine.paused', paused: true }); }
  resume(): void { this._paused = false; this.store.updateLocal({ engine: { ...this.store.local.engine, paused: false } }); this.emit({ type: 'engine.paused', paused: false }); }
  poke(): void {}
  async approvePlan(id: string, notes?: string, _by?: 'user' | 'orchestrator', { hold, mcpBudget }: { asItem?: boolean; hold?: string; mcpBudget?: number; syncFirst?: boolean } = {}): Promise<void> {
    this.store.mutateItem(id, [{ transition: { to: 'IN_PROGRESS', actor: 'user' } }, ...(mcpBudget !== undefined ? [{ set: { mcp_budget: mcpBudget } }, { activity: { actor: 'user' as const, text: `MCP budget approved: ${mcpBudget} call${mcpBudget === 1 ? '' : 's'}` } }] : []), ...(notes ? [{ activity: { actor: 'user' as const, text: `approval notes: ${notes}` } }] : []), ...(hold?.trim() ? [{ set: { skip_merge: true, hold_reason: hold.trim() } }, { activity: { actor: 'user' as const, text: `held out of the merge queue: ${hold.trim()}` } }] : [])], 'user', { commit: `${id}: approve plan` });
  }
  async rejectPlan(id: string, message: string): Promise<void> {
    this.store.mutateItem(id, [{ transition: { to: 'PLAN_IN_PROGRESS', actor: 'user' } }, { activity: { actor: 'user', text: `plan changes requested: ${message}` } }], 'user', { commit: `${id}: request plan changes` });
  }
  async message(id: string, text: string): Promise<void> { this.store.mutateItem(id, [{ activity: { actor: 'user', text: `message (no engine): ${text}` } }], 'user'); }
  async respond(): Promise<void> { throw new Error('no engine is running'); }
  async planEpic(): Promise<void> { throw new Error('no engine is running'); }
  /** Without an engine a worker item can still be queued; an epic's breakdown needs a planner. */
  async submitItem(id: string, why: string): Promise<'queued' | 'planning'> {
    const fm = this.store.requireItem(id).file.frontmatter;
    if (fm.status !== 'NOT_YET_SUBMITTED') throw new Error(`${id} is ${fm.status}; only an item that is not submitted yet can be submitted`);
    if (fm.kind === 'epic') throw new Error('no engine is running');
    this.store.mutateItem(id, [{ transition: { to: 'QUEUED', actor: 'user' } }, { activity: { actor: 'app', text: `queued for planning: ${why}` } }], 'user', { commit: `${id}: queued` });
    return 'queued';
  }
  /** Without an engine only the bookkeeping half exists: a kind that never started planning (no checkout to judge) changes; anything else needs the engine. */
  async convertKind(id: string, to: 'item' | 'epic', by: 'user' | 'orchestrator' = 'user', why?: string): Promise<string> {
    const item = this.store.requireItem(id); const fm = item.file.frontmatter;
    const refused = kindConversionRefusal(fm, to, this.store.derived(item).children.length);
    if (refused) throw new Error(`not converted: ${refused}`);
    if (fm.worktree || !['NOT_YET_SUBMITTED', 'ICEBOX'].includes(fm.status)) throw new Error('no engine is running');
    this.store.mutateItem(id, [{ set: { kind: to } }, { activity: { actor: by, text: `converted to ${to === 'epic' ? 'an epic' : 'an item'}${why?.trim() ? `: ${why.trim()}` : ''}` } }], by, { commit: `${id}: convert to ${to}` });
    return `${id} converted to ${to === 'epic' ? 'an epic' : 'an item'}`;
  }
  async approveBreakdown(): Promise<string[]> { throw new Error('no engine is running'); }
  async addChildren(): Promise<string[]> { throw new Error('no engine is running'); }
  async reviewImages(): Promise<[]> { return []; }
  async reviewImage(): Promise<null> { return null; }
  async reviewDiff(): Promise<null> { return null; }
  async requestReviewChanges(): Promise<void> { throw new Error('no engine is running'); }
  async pickReviewChoice(): Promise<void> { throw new Error('no engine is running'); }
  async holdItem(id: string, reason: string): Promise<void> { this.store.mutateItem(id, [{ set: { skip_merge: true, hold_reason: reason.trim(), hold_waits_on: 'person' } }, { activity: { actor: 'user', text: `held out of the merge queue: ${reason.trim()}` } }], 'user', { commit: `${id}: hold` }); }
  async releaseHold(id: string): Promise<void> { const fm = this.store.requireItem(id).file.frontmatter; if (!fm.review_hold && !fm.skip_merge) throw new Error(`${id} is not held`); this.store.mutateItem(id, [{ unset: ['review_hold', 'skip_merge'] }], 'user', { commit: `${id}: release hold` }); }
  async closeAsDone(id: string, reason?: string): Promise<void> {
    this.store.mutateItem(id, [{ transition: { to: 'FINISHED', actor: 'user' } }, { activity: { actor: 'user', text: `closed as done without a pull request${reason?.trim() ? `: ${reason.trim()}` : ''}` } }], 'user', { commit: `${id}: close as done` });
  }
  async discardPreview(id: string) { return { refusal: 'no engine is running', ...(this.store.requireItem(id).file.frontmatter.branch ? { branch: this.store.requireItem(id).file.frontmatter.branch } : {}), remote_sha: null }; }
  async discard(): Promise<string> { throw new Error('no engine is running'); }
  /** Without an engine nothing runs, so there is nothing to stop: only the moves the board already made (from the Icebox, or Queued). */
  async returnToBacklog(id: string): Promise<string> {
    const fm = this.store.requireItem(id).file.frontmatter;
    if (fm.status !== 'ICEBOX' && fm.status !== 'QUEUED') throw new Error('no engine is running');
    this.store.move(id, 'backlog');
    return `${id} is back in Not yet submitted`;
  }
  async undoTurnPreview() { return { refusal: 'no engine is running' }; }
  async undoTurn(): Promise<string> { throw new Error('no engine is running'); }
  async rerunCi(): Promise<string> { return 'not possible: no engine is running'; }
  async reopenPr(): Promise<string> { return 'not possible: no engine is running'; }
  reviewPlanAgain(): string { return 'not possible: no engine is running'; }
  async takeOver(id: string, note?: string): Promise<void> {
    this.store.mutateItem(id, [{ set: { taken_over: { since: isoLocal(), ...(note?.trim() ? { note: note.trim() } : {}) } } }, { activity: { actor: 'user', text: `took this item over by hand${note?.trim() ? `: ${note.trim()}` : ''}` } }], 'user', { commit: `${id}: take over` });
  }
  async handBack(id: string, note?: string): Promise<void> {
    this.store.mutateItem(id, [{ unset: ['taken_over'] }, { activity: { actor: 'user', text: `handed back to planestro${note?.trim() ? `: ${note.trim()}` : ''}` } }], 'user', { commit: `${id}: hand back` });
  }
  sessions(): SessionView[] { return []; }
  private note(level: 'info' | 'warn' | 'error', message: string): void { const e: ServerEvent = { type: 'engine.log', level, message }; this.log.push(e); this.emit(e); }
}
