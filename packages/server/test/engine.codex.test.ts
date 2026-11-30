import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort, DryRunClaudePort, DryRunCodexPort } from '../src/engine/dryrun-ports.ts';
import type { AgentPort, AgentTurnOptions, Ports, TurnResult } from '../src/engine/ports.ts';
import { makeFixture, sleep } from './helpers.ts';

let store: DataStore | undefined; let engine: LiveEngine | undefined;
afterEach(async () => { await engine?.stop(); store?.close(); store = undefined; engine = undefined; });

const MODELS = `models:
  - { id: codex-art, label: Codex Art, runner: codex, hold_for_review: true, description: "all raster art" }
  - { id: codex-free, label: Codex (no hold), runner: codex }
`;

async function setup(opts: { claude?: (world: FakeWorld) => AgentPort; codex?: (world: FakeWorld) => AgentPort<AgentTurnOptions>; noCodex?: boolean; config?: (yml: string) => string } = {}) {
  const { dataDir, codeRepo } = makeFixture();
  mkdirSync(join(codeRepo, '.git', 'info'), { recursive: true });
  const cfg = join(dataDir, 'planestro.yml');
  let yml = readFileSync(cfg, 'utf8').replace(/^code_repo:\n/m, 'code_repo:\n  github: acme/repo\n').replace('models:\n', MODELS);
  if (opts.config) yml = opts.config(yml);
  writeFileSync(cfg, yml);
  delete process.env.PLANESTRO_DRYRUN_CI;
  store = await DataStore.open(dataDir);
  const world = new FakeWorld(() => {}, { 'origin/trunk': 'f'.repeat(40) });
  const ports: Ports = { mode: 'dry-run', git: new DryRunGitPort(world), gh: new DryRunGhPort(world), proc: new DryRunProcPort(world), agents: { claude: opts.claude ? opts.claude(world) : new DryRunClaudePort(world), ...(opts.noCodex ? {} : { codex: opts.codex ? opts.codex(world) : new DryRunCodexPort(world) }) } };
  engine = new LiveEngine(store, ports, () => {}, { sleep: async () => {}, tickMs: 50 });
  return { store, engine, world };
}
async function waitFor(pred: () => boolean, ms = 6000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting: ${pred.toString().slice(0, 120)} :: ${store?.listItems().map((i) => `${i.id} ${i.file.frontmatter.status} ${i.file.frontmatter.awaiting ?? ''} ${i.file.frontmatter.blocked_reason ?? ''} ${i.file.frontmatter.blocked ? i.file.sections.find((x) => x.title === 'Activity')!.body.split('\n').slice(-1)[0].slice(0, 220) : ''}`).join(' | ')}`); await sleep(20); } }
const fmOf = (s: DataStore, id: string) => s.getItem(id)!.file.frontmatter;
const activityOf = (s: DataStore, id: string) => s.getItem(id)!.file.sections.find((x) => x.title === 'Activity')!.body;

describe('mixed runners (dry-run ports)', () => {
  it('Claude plans, Codex implements, the PR is held for review, and releasing the hold merges it', async () => {
    const { store, engine, world } = await setup();
    const item = store.createItem({ title: 'Frost wand icon', description: 'a 512px icon', implementer: 'codex-art' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    const planSession = fmOf(store, item.id).session_id!;
    expect(planSession).toMatch(/^dryrun-/);
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).awaiting === 'review');
    await sleep(300); // long enough for an un-held item to have merged
    let fm = fmOf(store, item.id);
    expect(fm.status).toBe('IN_REVIEW');
    expect(world.prs.get(fm.pr!)!.isDraft).toBe(true);             // held: opened as a draft (f6)
    expect(world.ciPolledWhileDraft).toBe(0);                      // the review comes first; CI is not waited on
    expect(fm.ci_result).toBe('pending');
    expect(fm.review_hold).toBe(true);
    expect(store.derived(store.getItem(item.id)!).needs_you).toBe(true);
    expect(fm.session_id).toBe(planSession);                       // the Claude conversation is untouched
    expect(fm.agent_sessions?.codex?.session_id).toMatch(/^dryrun-codex-/);    // Codex has its own thread
    expect(fm.agent_turns).toBe(1);
    expect(fm.tokens).toBe(1500);
    expect(activityOf(store, item.id)).toContain('waiting for your review before merging');
    await expect(engine.releaseHold('TP-999')).rejects.toThrow();
    await engine.releaseHold(item.id, 'looks right at 1x');
    await waitFor(() => fmOf(store, item.id).status === 'FINISHED');
    expect(world.prs.get(fm.pr!)!.isDraft).toBe(false);            // marked ready after the sync: one CI run, on the merged head
    expect(activityOf(store, item.id)).toContain('as a draft: it is held, so a CI workflow that skips drafts waits until the hold is released');
    fm = fmOf(store, item.id);
    expect(fm.merged_at).toBeDefined();
    expect(fm.review_hold).toBeUndefined();
    expect(activityOf(store, item.id)).toContain('approved for merge: looks right at 1x');
  });

  it('a Codex question parks the item and the answer resumes the same thread; "blocked" blocks with the reason', async () => {
    const seen: (string | undefined)[] = [];
    const asking = (world: FakeWorld) => ({
      inner: new DryRunCodexPort(world),
      async runTurn(o: AgentTurnOptions): Promise<TurnResult> {
        seen.push(o.resume);
        if (seen.length === 1) { await o.onQuestion([{ question: 'Pixel art or painted?', header: 'Codex asks', options: [] }]); return { sessionId: 'thread-7', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', parked: 'question' }; }
        if (/STUCK/.test(o.prompt)) { await o.tools.report_blocked('no reference image was attached'); return { sessionId: 'thread-7', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: 'no reference image was attached' }; }
        return this.inner.runTurn(o);
      },
    });
    const { store, engine } = await setup({ codex: asking });
    const item = store.createItem({ title: 'Splash art', description: 'x', implementer: 'codex-free' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).awaiting === 'question' && fmOf(store, item.id).agent_sessions !== undefined);
    expect(fmOf(store, item.id).agent_sessions).toMatchObject({ codex: { session_id: 'thread-7', transport: 'exec' } });
    expect(store.derived(store.getItem(item.id)!).needs_you).toBe(true);
    await engine.respond(item.id, { kind: 'question', answers: { 'Pixel art or painted?': 'Painted, like the potion' } });
    await waitFor(() => fmOf(store, item.id).status === 'FINISHED', 8000);
    expect(seen).toEqual([undefined, 'thread-7']);
    expect(fmOf(store, item.id).review_hold).toBeUndefined();      // codex-free has no hold

    const stuck = store.createItem({ title: 'STUCK art', description: 'STUCK', implementer: 'codex-free' });
    seen.length = 1; // skip the question branch
    store.transition(stuck.id, 'QUEUED', 'user'); engine.poke();
    await waitFor(() => fmOf(store, stuck.id).status === 'PLAN_READY');
    await engine.approvePlan(stuck.id, 'STUCK');
    await waitFor(() => fmOf(store, stuck.id).blocked === true);
    expect(fmOf(store, stuck.id).blocked_reason).toBe('agent_blocked');
  });

  it('guards: a Codex model cannot plan, a missing runner and a spent turn budget block with reasons, and failures keep their names', async () => {
    const failing = () => ({ async runTurn(): Promise<TurnResult> { return { subtype: 'auth_required', isError: true, costUsd: 0, numTurns: 1, text: '', error: 'Codex is not logged in (run `codex login`)' }; } });
    const { store, engine } = await setup({ codex: failing, config: (y) => `${y}\nbudget_turns_per_item: 1\n` });
    const bad = store.createItem({ title: 'Planned by codex', description: 'x', planner: 'codex-art' });
    const auth = store.createItem({ title: 'Needs login', description: 'x', implementer: 'codex-free' });
    for (const i of [bad, auth]) store.transition(i.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, bad.id).blocked === true);
    expect(fmOf(store, bad.id).blocked_reason).toBe('planner_cannot_plan');
    await waitFor(() => fmOf(store, auth.id).status === 'PLAN_READY');
    await engine.approvePlan(auth.id);
    await waitFor(() => fmOf(store, auth.id).blocked === true);
    expect(fmOf(store, auth.id).blocked_reason).toBe('auth_required');
    expect(activityOf(store, auth.id)).toContain('codex login');
    // one turn was spent; with budget_turns_per_item: 1 the retry is refused before it starts
    expect(fmOf(store, auth.id).agent_turns).toBe(1);
    await engine.unblock(auth.id, 'try again');
    await waitFor(() => fmOf(store, auth.id).blocked_reason === 'turn_budget');
    // the token budget is the other half: an item that has spent its tokens does not get another turn
    store.mutateItem(auth.id, [{ set: { agent_turns: 0, tokens: 600_000 } }], 'engine');
    await engine.unblock(auth.id, 'and again');
    await waitFor(() => fmOf(store, auth.id).blocked_reason === 'token_budget');
  });

  it('review: the branch\'s images come from git, changes go back to the same thread and return for review, approval merges', async () => {
    const { store, engine } = await setup();
    const item = store.createItem({ title: 'Tide chart icon', description: 'x', implementer: 'codex-art' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).awaiting === 'review');
    const images = await engine.reviewImages(item.id);
    expect(images).toEqual([{ path: `assets/${item.id.toLowerCase()}.png`, change: 'added', kind: 'image', bytes: expect.any(Number), width: 96, height: 96 }]);
    const first = (await engine.reviewImage(item.id, images[0].path, 'after'))!;
    expect(first.subarray(1, 4).toString()).toBe('PNG');
    expect(await engine.reviewImage(item.id, images[0].path, 'before')).toBeNull();      // it is new
    expect(await engine.reviewImage(item.id, '../../etc/passwd', 'after')).toBeNull();     // only what the branch changed
    await expect(engine.requestReviewChanges(item.id, '  ')).rejects.toThrow(/what should change/);
    const thread = fmOf(store, item.id).agent_sessions!.codex.session_id;
    await engine.requestReviewChanges(item.id, 'warmer colours');
    await waitFor(() => fmOf(store, item.id).awaiting === 'review' && fmOf(store, item.id).agent_turns === 2);
    expect(fmOf(store, item.id).agent_sessions!.codex.session_id).toBe(thread);
    expect(fmOf(store, item.id).review_hold).toBe(true);
    const second = (await engine.reviewImage(item.id, images[0].path, 'after'))!;
    expect(second.equals(first)).toBe(false);                                            // a new picture, same path
    expect(activityOf(store, item.id)).toContain('review: changes requested: warmer colours');
    await engine.releaseHold(item.id);
    await waitFor(() => fmOf(store, item.id).status === 'FINISHED');
    expect(await engine.reviewImages(item.id)).toEqual([]);
  });

  it('a file over review.max_file_bytes blocks the item before any pull request exists', async () => {
    const { store, engine } = await setup({ config: (y) => `${y}\nreview:\n  max_file_bytes: 100\n` });
    const item = store.createItem({ title: 'Huge splash', description: 'x', implementer: 'codex-free' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).blocked === true);
    expect(fmOf(store, item.id)).toMatchObject({ status: 'IN_PROGRESS', blocked_reason: 'asset_too_large' });
    expect(fmOf(store, item.id).pr).toBeUndefined();
  });

  it('a per-extension limit replaces max_file_bytes for its files, both ways, and the block names the limit that applied (p22)', async () => {
    const run = async (review: string) => {
      const ctx = await setup({ config: (y) => `${y}\nreview:\n${review}` });
      const item = ctx.store.createItem({ title: 'Splash', description: 'x', implementer: 'codex-free' });
      ctx.store.transition(item.id, 'QUEUED', 'user');
      await ctx.engine.start();
      await waitFor(() => fmOf(ctx.store, item.id).status === 'PLAN_READY');
      await ctx.engine.approvePlan(item.id);
      await waitFor(() => fmOf(ctx.store, item.id).blocked === true || fmOf(ctx.store, item.id).status === 'FINISHED');
      const out = { fm: fmOf(ctx.store, item.id), activity: activityOf(ctx.store, item.id) };
      await ctx.engine.stop(); ctx.store.close();
      return out;
    };
    const roomy = await run('  max_file_bytes: 100\n  max_file_bytes_by_ext:\n    .png: 10000000\n');
    expect(roomy.fm.status).toBe('FINISHED');                 // PNGs have their own, larger limit
    const tight = await run('  max_file_bytes: 10000000\n  max_file_bytes_by_ext:\n    png: 100\n');
    expect(tight.fm.blocked_reason).toBe('asset_too_large');
    expect(tight.activity).toContain('exceeds review.max_file_bytes_by_ext["png"]');
  });

  it('epic: the planner proposes children, a bad list goes back to the planner, the user edits and approves, the children exist as routed', async () => {
    let attempts = 0;
    const planner = (world: FakeWorld) => ({
      inner: new DryRunClaudePort(world),
      async runTurn(o: any): Promise<TurnResult> {
        if (/## Break this epic down/.test(o.prompt) && attempts++ === 0) {
          const bad = await o.tools.submit_breakdown('p', [{ title: 'A', description: 'a description that is long enough', implementer: 'codex-art', depends_on: [1] }, { title: 'B', description: 'a description that is long enough', implementer: 'opus-5', depends_on: [0] }]);
          expect(bad).toMatch(/^Rejected: the dependencies form a cycle/);
        }
        return this.inner.runTurn(o);
      },
    });
    const { store, engine, world } = await setup({ claude: planner });
    const epic = store.createItem({ title: 'Tide chart view', description: 'A chart of the day\'s tide with its own icon and header art.', kind: 'epic', category: 'Game' });
    await engine.start();
    await expect(engine.planEpic('TP-404')).rejects.toThrow();
    await engine.planEpic(epic.id);
    await waitFor(() => fmOf(store, epic.id).awaiting === 'breakdown_approval');
    expect(fmOf(store, epic.id).status).toBe('PLAN_READY');
    expect(store.derived(store.getItem(epic.id)!).needs_you).toBe(true);
    expect(activityOf(store, epic.id)).toContain('breakdown rejected back to the planner: the dependencies form a cycle');
    const proposed = fmOf(store, epic.id).awaiting_data!.children as any[];
    expect(proposed.map((c) => c.implementer)).toEqual(['codex-art', 'codex-art', 'fable-5', 'fable-5']);  // art to the art model, code to a Claude model
    expect(world.worktrees.size).toBe(1);                                   // the read-only planning checkout
    // the user retitles one child and drops the docs child before approving
    const edited = proposed.slice(0, 3).map((c, i) => i === 0 ? { ...c, title: 'Chart icon (retitled)' } : c);
    await expect(engine.approveBreakdown(epic.id, [{ ...edited[0], implementer: 'nobody' }])).rejects.toThrow(/not one of/);
    const created = await engine.approveBreakdown(epic.id, edited, { queue: false });
    expect(created).toHaveLength(3);
    const kids = created.map((id) => fmOf(store, id));
    expect(kids.map((k) => k.title)).toEqual(['Chart icon (retitled)', 'Tide chart view: illustration', 'Tide chart view: implementation']);
    expect(kids.every((k) => k.parent === epic.id && k.category === 'Game' && k.status === 'NOT_YET_SUBMITTED')).toBe(true);
    expect(kids[2].depends_on).toEqual([created[0], created[1]]);
    expect(kids[2].implementer).toBe('fable-5');
    await waitFor(() => fmOf(store, epic.id).branch !== undefined && world.worktrees.size === 0);
    expect(fmOf(store, epic.id)).toMatchObject({ status: 'IN_PROGRESS', branch: 'feature/tide-chart-view' });
    expect(fmOf(store, epic.id).worktree).toBeUndefined();
    expect(fmOf(store, epic.id).awaiting).toBeUndefined();
    expect(store.derived(store.getItem(epic.id)!).children).toEqual(created);
  });

  it('#559: the planner is told epics.max_children up front, and a longer list goes back to it or is refused at approval', async () => {
    let prompt = ''; let tooMany = '';
    const long = (n: number) => Array.from({ length: n }, (_x, i) => ({ title: `Part ${i}`, description: 'a description that is long enough', implementer: 'opus-5' }));
    const planner = (world: FakeWorld) => ({
      inner: new DryRunClaudePort(world),
      async runTurn(o: any): Promise<TurnResult> {
        if (/## Break this epic down/.test(o.prompt) && !prompt) { prompt = o.prompt; tooMany = await o.tools.submit_breakdown('p', long(5)); }
        return this.inner.runTurn(o);
      },
    });
    const { store, engine } = await setup({ claude: planner, config: (y) => `${y}\nepics:\n  max_children: 4\n` });
    const epic = store.createItem({ title: 'Tide chart view', description: 'A chart of the day\'s tide with its own icon and header art.', kind: 'epic', category: 'Game' });
    await engine.start();
    await engine.planEpic(epic.id);
    await waitFor(() => fmOf(store, epic.id).awaiting === 'breakdown_approval');
    expect(prompt).toContain('Propose at most 4 children');
    expect(prompt).toContain('(at most 4 children, known implementers');
    expect(tooMany).toMatch(/^Rejected: a breakdown of 5 children is too large to review; group the work into at most 4 \(epics\.max_children\)/);
    expect(fmOf(store, epic.id).awaiting_data!.children as unknown[]).toHaveLength(4);  // the dry run's own list fits
    await expect(engine.approveBreakdown(epic.id, long(5))).rejects.toThrow(/at most 4/);
  });

  it('THE DEMO: one epic, planned once — Codex art, reviewed by eye, blocks Claude logic, which is told what was delivered — lands as one PR', async () => {
    const turns: { item: string; runner: string; phase: string; prompt: string }[] = [];
    const spy = (runner: string, make: (w: FakeWorld) => any) => (world: FakeWorld) => { const inner = make(world); return { async runTurn(o: any): Promise<TurnResult> { turns.push({ item: o.itemId, runner, phase: o.phase, prompt: o.prompt }); return inner.runTurn(o); }, runCustomTurn: inner.runCustomTurn?.bind(inner) }; };
    const { store, engine } = await setup({ claude: spy('claude', (w) => new DryRunClaudePort(w)), codex: spy('codex', (w) => new DryRunCodexPort(w)) });
    const epic = store.createItem({ title: 'Frost wand', description: 'Add a Frost Wand: icon, header art, and the weapon itself.', kind: 'epic', category: 'Game' });
    await engine.start();

    await engine.planEpic(epic.id);                                                  // 1. I queue it
    await waitFor(() => fmOf(store, epic.id).awaiting === 'breakdown_approval');
    const proposal = fmOf(store, epic.id).awaiting_data!.children as any[];
    const [icon, art, code, docs] = await engine.approveBreakdown(epic.id, proposal.map((c, i) => i === 0 ? { ...c, title: 'Frost wand icon' } : c)); // 2. I fix one title and approve
    const finished = (id: string) => fmOf(store, id).status === 'FINISHED';

    // each child is still planned and its plan approved: the Claude planner turns the brief into a precise spec for the artist
    await waitFor(() => fmOf(store, icon).status === 'PLAN_READY' && fmOf(store, art).status === 'PLAN_READY', 12000);
    expect(turns.filter((t) => t.phase === 'plan' && (t.item === icon || t.item === art)).every((t) => t.runner === 'claude')).toBe(true);
    await engine.approvePlan(icon); await engine.approvePlan(art);
    // Codex draws both in their own worktrees; each parks with something to look at
    await waitFor(() => fmOf(store, icon).awaiting === 'review' && fmOf(store, art).awaiting === 'review', 12000);
    expect((await engine.reviewImages(icon))[0]).toMatchObject({ change: 'added', width: 96 });
    // …while nothing that waits on them has so much as a worktree
    for (const id of [code, docs]) expect(fmOf(store, id)).toMatchObject({ status: 'QUEUED' });
    expect(turns.filter((t) => t.item === code || t.item === docs)).toEqual([]);

    await engine.requestReviewChanges(art, 'colder palette');                        // 3. I send one back with a note
    await waitFor(() => fmOf(store, art).awaiting === 'review' && fmOf(store, art).agent_turns === 2);
    await engine.releaseHold(icon); await engine.releaseHold(art);                   // 4. I approve both
    await waitFor(() => finished(icon) && finished(art), 12000);
    expect(fmOf(store, icon).delivered).toEqual([{ path: `assets/${icon.toLowerCase()}.png`, change: 'added', bytes: expect.any(Number), width: 96, height: 96 }]);

    // only then do the Claude items start — told which files their dependencies delivered
    await waitFor(() => fmOf(store, code).status === 'PLAN_READY', 12000);
    const planning = turns.find((t) => t.item === code && t.phase === 'plan')!;
    expect(planning.runner).toBe('claude');
    expect(planning.prompt).toContain(`${icon} — "Frost wand icon" (merged into your base branch)`);
    expect(planning.prompt).toContain(`added \`assets/${icon.toLowerCase()}.png\` (96×96`);
    expect(planning.prompt).toContain(`added \`assets/${art.toLowerCase()}.png\``);
    expect(fmOf(store, docs).status).toBe('QUEUED');                                 // still waiting on the code
    await engine.approvePlan(code);
    await waitFor(() => finished(code), 12000);
    await waitFor(() => fmOf(store, docs).status === 'PLAN_READY', 12000);
    await engine.approvePlan(docs);

    // they land, the epic PR opens, CI is green, it merges
    await waitFor(() => finished(docs) && finished(epic.id), 20000);
    const order = turns.map((t) => `${t.runner}:${t.item}:${t.phase}`);
    const firstLogic = order.findIndex((o) => o.startsWith(`claude:${code}`));
    const lastArt = Math.max(...order.map((o, i) => o.startsWith('codex:') ? i : -1));
    expect(firstLogic).toBeGreaterThan(lastArt);                                     // no logic turn before the last art turn
    expect(new Set(turns.filter((t) => t.runner === 'codex').map((t) => t.item))).toEqual(new Set([icon, art]));
    expect(fmOf(store, epic.id).pr).toBeDefined();
    expect(activityOf(store, epic.id)).toMatch(/merged PR #/);
  }, 60000);

  it('engine_commits: work left uncommitted after done is committed with the summary, and a git-refusal block is committed and resumed (p11)', async () => {
    const prompts: string[] = [];
    const sandboxed = (world: FakeWorld) => ({
      async runTurn(o: AgentTurnOptions): Promise<TurnResult> {
        prompts.push(o.prompt);
        const sessionId = o.resume ?? `thread-${o.itemId}`;
        if (/LOCKED/.test(o.prompt) && prompts.length === 1) {
          world.dirty.add(o.cwd);
          const why = "git add failed: fatal: Unable to create '/repo/.git/worktrees/x/index.lock': Operation not permitted";
          await o.tools.report_blocked(why);
          return { sessionId, subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: why };
        }
        if (!/committed now/.test(o.prompt)) world.dirty.add(o.cwd);  // generated the art, could not commit it
        await o.tools.report_done('Frost wand icon, 512px');
        return { sessionId, subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', done: 'Frost wand icon, 512px' };
      },
    });
    const { store, engine, world } = await setup({ codex: sandboxed, config: (y) => y.replace('id: codex-free, label: Codex (no hold), runner: codex', 'id: codex-free, label: Codex (no hold), runner: codex, engine_commits: true') });
    const item = store.createItem({ title: 'Wand icon', description: 'x', implementer: 'codex-free' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).status === 'FINISHED', 8000);
    expect(prompts).toHaveLength(1);                                // no commit-dirty-tree reminder turn
    expect(activityOf(store, item.id)).toMatch(/committed the session's work for it \([0-9a-f]{7}, 1 file\)/);
    expect(world.dirty.size).toBe(0);

    prompts.length = 0;
    const locked = store.createItem({ title: 'LOCKED art', description: 'x', implementer: 'codex-free' });
    store.transition(locked.id, 'QUEUED', 'user'); engine.poke();
    await waitFor(() => fmOf(store, locked.id).status === 'PLAN_READY');
    await engine.approvePlan(locked.id, 'LOCKED');
    await waitFor(() => fmOf(store, locked.id).status === 'FINISHED', 8000);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/Your work is committed now \([0-9a-f]{7}\)/);
    expect(activityOf(store, locked.id)).toMatch(/blocked on committing its work; planestro committed it/);
    expect(fmOf(store, locked.id).blocked).toBeUndefined();
  });

  it('engine_commits: a block that only asks planestro to commit is committed and resumed; any other block keeps its stop with the work committed (#55)', async () => {
    const prompts: string[] = [];
    const sandboxed = (world: FakeWorld) => ({
      async runTurn(o: AgentTurnOptions): Promise<TurnResult> {
        prompts.push(o.prompt);
        const sessionId = o.resume ?? `thread-${o.itemId}`;
        const first = !/committed now|Resuming|resum/i.test(o.prompt);
        if (first && /(ASKS|QUESTION)/.test(o.prompt)) {
          world.dirty.add(o.cwd);
          const why = /ASKS/.test(o.prompt)
            ? 'Updated the deliverables doc. Planestro needs to commit this documentation update; I did not retry Git, as instructed.'
            : 'The City reference image is not readable from the sandbox; which world capture should stand in for it?';
          await o.tools.report_blocked(why);
          return { sessionId, subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: why };
        }
        await o.tools.report_done('Deliverables doc updated');
        return { sessionId, subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', done: 'Deliverables doc updated' };
      },
    });
    const { store, engine, world } = await setup({ codex: sandboxed, config: (y) => y.replace('id: codex-free, label: Codex (no hold), runner: codex', 'id: codex-free, label: Codex (no hold), runner: codex, engine_commits: true') });
    const asks = store.createItem({ title: 'Doc update', description: 'x', implementer: 'codex-free' });
    store.transition(asks.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, asks.id).status === 'PLAN_READY');
    await engine.approvePlan(asks.id, 'ASKS');
    await waitFor(() => fmOf(store, asks.id).status === 'FINISHED', 8000);
    expect(prompts[1]).toMatch(/Your work is committed now \([0-9a-f]{7}\)/);
    expect(activityOf(store, asks.id)).toMatch(/blocked on committing its work; planestro committed it/);

    prompts.length = 0;
    const question = store.createItem({ title: 'City thumb', description: 'x', implementer: 'codex-free' });
    store.transition(question.id, 'QUEUED', 'user'); engine.poke();
    await waitFor(() => fmOf(store, question.id).status === 'PLAN_READY');
    await engine.approvePlan(question.id, 'QUESTION');
    await waitFor(() => fmOf(store, question.id).blocked === true);
    await waitFor(() => /before its block/.test(activityOf(store, question.id)));
    await sleep(200);
    expect(fmOf(store, question.id).blocked_reason).toBe('agent_blocked');   // a real question still waits for its answer
    expect(prompts).toHaveLength(1);
    expect(world.dirty.size).toBe(0);                                       // …with the work already committed
  });

  it('engine_commits: finish from here commits a dirty tree first instead of refusing it (#55)', async () => {
    const sandboxed = (world: FakeWorld) => ({
      async runTurn(o: AgentTurnOptions): Promise<TurnResult> {
        world.dirty.add(o.cwd);
        const why = 'Which of the two palettes should the icons use?';
        await o.tools.report_blocked(why);
        return { sessionId: `thread-${o.itemId}`, subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: why };
      },
    });
    const { store, engine, world } = await setup({ codex: sandboxed, config: (y) => y.replace('id: codex-free, label: Codex (no hold), runner: codex', 'id: codex-free, label: Codex (no hold), runner: codex, engine_commits: true') });
    const item = store.createItem({ title: 'Icons', description: 'x', implementer: 'codex-free' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => /before its block/.test(activityOf(store, item.id)));
    const cwd = [...world.worktrees.keys()][0];
    world.dirty.add(cwd);                                                   // more left in the tree after the block
    expect(await engine.finishFromWorktree(item.id)).toMatch(/^finishing/);
    await waitFor(() => fmOf(store, item.id).status === 'FINISHED', 8000);
    expect(activityOf(store, item.id)).toMatch(/finish from here: committed the session's work first/);
  });

  it('without engine_commits a dirty done turn is still asked to commit, and a git-refusal block stays blocked', async () => {
    const prompts: string[] = [];
    const sandboxed = (world: FakeWorld) => ({
      async runTurn(o: AgentTurnOptions): Promise<TurnResult> {
        prompts.push(o.prompt);
        world.dirty.add(o.cwd);
        const why = "fatal: Unable to create '/repo/.git/worktrees/x/index.lock': Operation not permitted";
        await o.tools.report_blocked(why);
        return { sessionId: 'thread-1', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: why };
      },
    });
    const { store, engine } = await setup({ codex: sandboxed });
    const item = store.createItem({ title: 'Wand icon', description: 'x', implementer: 'codex-free' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).blocked === true);
    await sleep(200);
    expect(fmOf(store, item.id).blocked_reason).toBe('agent_blocked');
    expect(prompts).toHaveLength(1);
  });

  it('an engine without the Codex runner says so instead of failing obscurely', async () => {
    const { store, engine } = await setup({ noCodex: true });
    const item = store.createItem({ title: 'No runner', description: 'x', implementer: 'codex-art' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).blocked === true);
    expect(fmOf(store, item.id).blocked_reason).toBe('runner_unavailable');
  });
});

describe('a turn queued for its runner slot (p9)', () => {
  it('shows as queued, not as a running agent, until the slot frees', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const codex = (world: FakeWorld) => { const inner = new DryRunCodexPort(world); return { async runTurn(o: any): Promise<TurnResult> { await gate; return inner.runTurn(o); } }; };
    const { store, engine } = await setup({ codex });
    const a = store.createItem({ title: 'Icon A', description: 'a 512px icon', implementer: 'codex-art' });
    const b = store.createItem({ title: 'Icon B', description: 'a 512px icon', implementer: 'codex-art' });
    for (const it of [a, b]) store.transition(it.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, a.id).status === 'PLAN_READY' && fmOf(store, b.id).status === 'PLAN_READY');
    await engine.approvePlan(a.id); await engine.approvePlan(b.id);
    await waitFor(() => engine.sessions().length === 2);
    const views = engine.sessions();
    expect(views.filter((v) => v.busy)).toHaveLength(1);
    expect(views.find((v) => !v.busy)!.op).toBe('implement: waiting for a codex slot');
    release();
    await waitFor(() => fmOf(store, a.id).awaiting === 'review' && fmOf(store, b.id).awaiting === 'review', 10000); // both ran, one after the other
  });
});


describe('planners and holds in a breakdown (p3, p6, p7)', () => {
  it('a child can name its planner and a hold; otherwise it is planned by the epic\'s planner', async () => {
    const { store, engine } = await setup();
    const epic = store.createItem({ title: 'Tide chart view', description: 'A chart of the day\'s tide with its own icon and header art.', kind: 'epic', category: 'Game', planner: 'opus-5' });
    await engine.start();
    await engine.planEpic(epic.id);
    await waitFor(() => fmOf(store, epic.id).awaiting === 'breakdown_approval');
    const proposed = fmOf(store, epic.id).awaiting_data!.children as any[];
    await expect(engine.approveBreakdown(epic.id, [{ ...proposed[0], planner: 'codex-art' }])).rejects.toThrow(/not a model that can plan/);
    const created = await engine.approveBreakdown(epic.id, [{ ...proposed[0], hold_for_review: true, planner: 'fable-5', depends_on: [] }, { ...proposed[2], depends_on: [0] }], { queue: false });
    const [art, code] = created.map((id) => fmOf(store, id));
    expect(art.planner).toBe('fable-5');
    expect(art.review_hold).toBe(true);
    expect(code.planner).toBe('opus-5');      // the epic's planner, not the project default
    expect(code.review_hold).toBeUndefined();
  });

  it("a planner is told who implements the plan, and not to do a non-Claude runner's work itself", async () => {
    const prompts: Record<string, string> = {};
    const spy = (world: FakeWorld) => { const inner = new DryRunClaudePort(world); return { async runTurn(o: any): Promise<TurnResult> { if (o.phase === 'plan') prompts[o.itemId] = o.prompt; return inner.runTurn(o); }, runCustomTurn: inner.runCustomTurn.bind(inner) }; };
    const { store, engine } = await setup({ claude: spy });
    const art = store.createItem({ title: 'Icon', description: 'a 512px icon', implementer: 'codex-art' });
    const code = store.createItem({ title: 'Wire it', description: 'use the icon', implementer: 'opus-5' });
    store.transition(art.id, 'QUEUED', 'user'); store.transition(code.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => Boolean(prompts[art.id] && prompts[code.id]));
    expect(prompts[art.id]).toContain('## Who implements this plan');
    expect(prompts[art.id]).toContain('Codex Art (`codex-art`, codex runner) carries out the approved plan, not you. all raster art');
    expect(prompts[art.id]).toContain('do not plan to do its work yourself');
    expect(prompts[code.id]).toContain('(`opus-5`, claude runner)');
    expect(prompts[code.id]).not.toContain('do not plan to do its work yourself');
  });
});


describe('tools from outside: MCP servers per model (f5)', () => {
  const MCP = (yml: string) => yml.replace('  - { id: codex-free, label: Codex (no hold), runner: codex }\n', '  - { id: codex-free, label: Codex (no hold), runner: codex }\n  - { id: sfx, label: Sound worker, runner: claude, claude_model: x, mcp: [sounds], mcp_calls_per_item: 2, hold_for_review: true }\n  - { id: lonely, label: No server, runner: claude, claude_model: x, mcp: [nowhere] }\n');

  it("the model's servers ride along with the session, and calls to them are counted against the item's cap", async () => {
    const seen: string[] = []; let servers: Record<string, unknown> | undefined;
    const claude = (world: FakeWorld) => { const inner = new DryRunClaudePort(world); return { async runTurn(o: any): Promise<TurnResult> {
      if (o.phase === 'plan') return inner.runTurn(o);
      servers = o.mcpServers;
      for (let i = 0; i < 3; i++) seen.push((await o.onPermission({ tool: 'mcp__sounds__text_to_sound_effects', input: { text: 'a door' } })).action);
      seen.push((await o.onPermission({ tool: 'mcp__sounds__list_voices', input: {} })).action);
      return inner.runTurn(o);
    }, runCustomTurn: inner.runCustomTurn.bind(inner) }; };
    const { store, engine } = await setup({ claude, config: MCP });
    store.updateLocal({ mcp_servers: { sounds: { command: 'uvx', args: ['sounds-mcp'], env: { SOUNDS_KEY: 'k' } } } } as any);
    const item = store.createItem({ title: 'Door sound', description: 'x', implementer: 'sfx' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => seen.length === 4 && fmOf(store, item.id).awaiting === 'review');
    expect(servers).toEqual({ sounds: { command: 'uvx', args: ['sounds-mcp'], env: { SOUNDS_KEY: 'k' } } });
    expect(seen).toEqual(['allow', 'allow', 'deny', 'deny']);
    expect((fmOf(store, item.id).op_data as any).mcp_calls).toEqual({ sounds: 3 });
    expect(activityOf(store, item.id)).toContain("sounds: the item's 2 calls (mcp_calls_per_item on Sound worker) are spent; further calls are refused");
  });

  it('a paid-tool model (user_approves_plans): the orchestrator may not approve, the user sets the budget, and no budget means no calls (#157)', async () => {
    const PAID = (yml: string) => MCP(yml).replace('mcp: [sounds], mcp_calls_per_item: 2, hold_for_review: true }', 'mcp: [sounds], user_approves_plans: true, hold_for_review: true }');
    const seen: string[] = []; let prompt = '';
    const claude = (world: FakeWorld) => { const inner = new DryRunClaudePort(world); return { async runTurn(o: any): Promise<TurnResult> {
      if (o.phase === 'plan') { prompt = o.prompt; return inner.runTurn(o); }
      for (let i = 0; i < 4; i++) seen.push((await o.onPermission({ tool: 'mcp__sounds__text_to_sound_effects', input: { text: 'a siren' } })).action);
      return inner.runTurn(o);
    }, runCustomTurn: inner.runCustomTurn.bind(inner) }; };
    const { store, engine } = await setup({ claude, config: PAID });
    store.updateLocal({ mcp_servers: { sounds: { command: 'uvx', args: ['sounds-mcp'] } } } as any);
    const item = store.createItem({ title: 'Siren sound', description: 'x', implementer: 'sfx' });
    store.mutateItem(item.id, [{ set: { auto_approve_plan: true } }], 'user');
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    expect(fmOf(store, item.id).awaiting).toBe('plan_approval');                       // never delegated, whatever the item says
    expect(prompt).toContain('on a line of its own that reads exactly `MCP budget: <n>` (the number on that line; not a heading, not bold, no list marker');   // #600
    await expect(engine.approvePlan(item.id, undefined, 'orchestrator')).rejects.toThrow(/the user's to approve/);
    await engine.approvePlan(item.id, undefined, 'user', { mcpBudget: 3 });
    await waitFor(() => seen.length === 4);
    expect(seen).toEqual(['allow', 'allow', 'allow', 'deny']);
    expect(fmOf(store, item.id).mcp_budget).toBe(3);
    expect(activityOf(store, item.id)).toContain('MCP budget approved: 3 calls to sounds');
    expect(activityOf(store, item.id)).toContain("sounds: the item's 3 calls (the budget approved for this item (mcp_budget)) are spent");
  });

  it("the orchestrator's refused approve_plan carries the budget it named to the approval form, and sets none (#600)", async () => {
    const PAID = (yml: string) => MCP(yml).replace('mcp: [sounds], mcp_calls_per_item: 2, hold_for_review: true }', 'mcp: [sounds], user_approves_plans: true, hold_for_review: true }');
    const said: string[] = []; let packet = '';
    const claude = (world: FakeWorld) => { const inner = new DryRunClaudePort(world); return { runTurn: (o: any) => inner.runTurn(o), async runCustomTurn(o: any): Promise<TurnResult> {
      if (o.label.includes('plan_review')) {
        packet = o.prompt;
        const approve = o.mcpTools.find((t: any) => t.name === 'approve_plan');
        for (const mcp_budget of [undefined, -1, 1.5, 8, 8]) said.push(String(await approve.handler({ id: 'TP-1', ...(mcp_budget !== undefined ? { mcp_budget } : {}) })));
      }
      return { sessionId: 'orch-1', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '' };
    } }; };
    const { store, engine } = await setup({ claude, config: PAID });
    store.updateLocal({ mcp_servers: { sounds: { command: 'uvx' } } } as any);
    const item = store.createItem({ title: 'Siren', description: 'x', implementer: 'sfx' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => said.length === 5);
    // HH-985: the review knew the number and the field was empty. The packet says the form has none, and how to offer one.
    expect(packet).toMatch(/planestro reads no number on a `MCP budget:` line in this plan[\s\S]*call approve_plan with that number as mcp_budget/);
    for (const s of said.slice(0, 3)) expect(s).toBe('not permitted: the user approves this plan (add review notes with annotate_item instead)');
    for (const s of said.slice(3)) expect(s).toBe('not permitted: the user approves this plan (add review notes with annotate_item instead). Your 8 calls to sounds are recorded as a suggestion for their approval form; nothing was approved and no budget was set.');
    expect(fmOf(store, item.id)).toMatchObject({ status: 'PLAN_READY', awaiting: 'plan_approval', op_data: { mcp_budget_suggested: 8 } });
    expect(fmOf(store, item.id).mcp_budget).toBeUndefined();
    expect(activityOf(store, item.id).match(/suggests an MCP budget of 8 calls to sounds: offered in the approval form, yours to set/g)).toHaveLength(1);
    // It is for the plan awaiting approval: gone once the item leaves PLAN_READY, whichever way, and the approval sets what the user typed.
    await engine.approvePlan(item.id, undefined, 'user', { mcpBudget: 5 });
    expect(fmOf(store, item.id).mcp_budget).toBe(5);
    expect((fmOf(store, item.id).op_data as any).mcp_budget_suggested).toBeUndefined();
    const shelved = store.createItem({ title: 'Horn', description: 'x', implementer: 'sfx' });
    store.mutateItem(shelved.id, [{ set: { status: 'PLAN_READY', op_data: { mcp_budget_suggested: 3, kept: 1 } } }], 'engine');
    expect(fmOf(store, shelved.id).op_data).toEqual({ mcp_budget_suggested: 3, kept: 1 });
    store.mutateItem(shelved.id, [{ set: { status: 'PLAN_IN_PROGRESS' } }], 'engine');
    expect(fmOf(store, shelved.id).op_data).toEqual({ kept: 1 });
  });

  it('with no approved budget, a paid-tool model makes no call at all', async () => {
    const PAID = (yml: string) => MCP(yml).replace('mcp: [sounds], mcp_calls_per_item: 2, hold_for_review: true }', 'mcp: [sounds], user_approves_plans: true, hold_for_review: true }');
    const seen: { action: string; message?: string }[] = [];
    const claude = (world: FakeWorld) => { const inner = new DryRunClaudePort(world); return { async runTurn(o: any): Promise<TurnResult> {
      if (o.phase !== 'plan') seen.push(await o.onPermission({ tool: 'mcp__sounds__text_to_sound_effects', input: {} }));
      return inner.runTurn(o);
    }, runCustomTurn: inner.runCustomTurn.bind(inner) }; };
    const { store, engine } = await setup({ claude, config: PAID });
    store.updateLocal({ mcp_servers: { sounds: { command: 'uvx' } } } as any);
    const item = store.createItem({ title: 'Siren', description: 'x', implementer: 'sfx' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => seen.length === 1);
    expect(seen[0].action).toBe('deny');
    expect(seen[0].message).toMatch(/no sounds budget has been approved for this item/);
  });

  it("a card option sets the MCP budget on the user's tap, never the orchestrator's set_item_fields (#371)", async () => {
    const PAID = (yml: string) => MCP(yml).replace('mcp: [sounds], mcp_calls_per_item: 2, hold_for_review: true }', 'mcp: [sounds], user_approves_plans: true, hold_for_review: true }');
    const seen: string[] = [];
    const claude = (world: FakeWorld) => { const inner = new DryRunClaudePort(world); return { async runTurn(o: any): Promise<TurnResult> {
      if (o.phase === 'plan') return inner.runTurn(o);
      seen.push((await o.onPermission({ tool: 'mcp__sounds__text_to_sound_effects', input: {} })).action);
      if (seen.length === 1) { await o.tools.report_blocked('No sounds budget is set: the plan needs 3 calls'); return { sessionId: 's1', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: 'no budget' }; }
      return inner.runTurn(o);
    }, runCustomTurn: inner.runCustomTurn.bind(inner) }; };
    const { store, engine } = await setup({ claude, config: PAID });
    store.updateLocal({ mcp_servers: { sounds: { command: 'uvx' } } } as any);
    const item = store.createItem({ title: 'Siren', description: 'x', implementer: 'sfx' });
    const plain = store.createItem({ title: 'Plain', description: 'x' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).blocked === true && fmOf(store, item.id).op === undefined);
    expect(seen).toEqual(['deny']);
    expect((engine as any).orchestratorSetsFields(item.id, { mcp_budget: 3 })).toMatch(/not permitted: mcp_budget[\s\S]*set_mcp_budget/);
    const card = { question: 'Let the siren spend 3 sounds calls?', why: 'The approved plan states 3 calls and none are budgeted.', options: [{ label: 'Set 3 calls', description: 'As the plan says', recommended: true, set_mcp_budget: 3 }, { label: 'Stop', description: 'Leave it' }] };
    store.mutateItem(plain.id, [{ set: { blocked: true, blocked_reason: 'agent_blocked' } }], 'engine');
    expect((engine as any).askUserDecision(plain.id, card)).toMatch(/no MCP servers to spend it on/);
    expect((engine as any).askUserDecision(item.id, card)).toContain('recorded');
    expect(fmOf(store, item.id).mcp_budget).toBeUndefined();                         // filing the card spends nothing
    await engine.answerDecision(item.id, { choice: 'Set 3 calls' });
    expect(fmOf(store, item.id).mcp_budget).toBe(3);
    expect(activityOf(store, item.id)).toContain('MCP budget set to 3 calls to sounds (mcp_budget)');
    expect(store.journal.read({ type: 'orchestrator.decision_answered' }).at(-1)?.data?.mcp_budget).toBe(3);
    await engine.unblock(item.id, 'Your sounds budget is set: carry on.', 'orchestrator');
    await waitFor(() => seen.length === 2);
    expect(seen[1]).toBe('allow');
  });

  it('a model naming a server this machine does not define stops the item as mcp_missing', async () => {
    const { store, engine } = await setup({ config: MCP });
    const item = store.createItem({ title: 'Nowhere', description: 'x', implementer: 'lonely' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).blocked_reason === 'mcp_missing');
    expect(activityOf(store, item.id)).toContain('names the MCP server "nowhere", which planestro.local.yml on this machine does not define');
  });

  it('a server turned off in Settings stops the item as mcp_missing too, rather than running without its tools (#237)', async () => {
    const { store, engine } = await setup({ config: MCP });
    store.updateLocal({ mcp_servers: { sounds: { command: 'uvx', args: [], env: {}, headers: {}, enabled: false } } });
    const item = store.createItem({ title: 'Door', description: 'x', implementer: 'sfx' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    await engine.approvePlan(item.id);
    await waitFor(() => fmOf(store, item.id).blocked_reason === 'mcp_missing');
    expect(activityOf(store, item.id)).toContain('names the MCP server "sounds", which is turned off on this machine');
  });
});

it.each(['turn_budget', 'token_budget'] as const)('extends the exhausted %s and actually starts a fresh Codex session', async (reason) => {
  const seen: AgentTurnOptions[] = [];
  const { store, engine } = await setup({ claude: world => {
    const inner = new DryRunClaudePort(world);
    return { runTurn: o => inner.runTurn(o), async runCustomTurn(o) {
      if (o.label === 'decision_answered') {
        expect(o.prompt).toContain('Already applied:');
        expect(o.prompt).toContain('fresh: true');
        await o.mcpTools.find(t => t.name === 'unblock_item')!.handler({ id: 'TP-1', message: 'Finish the saved map work', fresh: true });
      }
      return { sessionId: 'orch', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '' };
    } };
  }, config: y => `${y}\nbudget_turns_per_item: 1\nbudget_tokens_per_item: 1000\n`, codex: world => ({
    async runTurn(o) {
      seen.push(o);
      if (seen.length === 1) {
        await o.tools.report_blocked('Need another pass');
        return { sessionId: 'old-thread', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, tokens: 1000, text: '', blocked: 'Need another pass' };
      }
      return new DryRunCodexPort(world).runTurn(o);
    },
  }) });
  const item = store.createItem({ title: 'Finish saved map work', description: 'Keep accepted art', implementer: 'codex-art' });
  store.transition(item.id, 'QUEUED', 'user');
  await engine.start();
  await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
  await engine.approvePlan(item.id);
  await waitFor(() => fmOf(store, item.id).agent_turns === 1 && fmOf(store, item.id).blocked === true);
  // Isolate the cap under test; usage above the configured cap still gets the full extension.
  store.mutateItem(item.id, [{ set: reason === 'turn_budget' ? { agent_turns: 2, budget_tokens: 10000 } : { tokens: 1500, budget_turns: 10 } }], 'engine');
  await engine.unblock(item.id, 'Finish saved work', 'user', { fresh: true });
  await waitFor(() => fmOf(store, item.id).blocked_reason === reason);
  expect(seen).toHaveLength(1);
  const card = (option: Record<string, unknown>) => ({ question: 'Finish the saved work?', why: 'The item reached its limit.', options: [{ label: 'Extend and finish fresh', description: 'Continue existing work', recommended: true, fresh: true, ...option }, { label: 'Stop', description: 'Leave stopped' }] });
  expect((engine as any).askUserDecision(item.id, card({ raise_budget_usd: 5 }))).toContain(reason === 'turn_budget' ? 'raise_budget_turns' : 'raise_budget_tokens');
  const option = reason === 'turn_budget' ? { raise_budget_turns: 10 } : { raise_budget_tokens: 5000 };
  expect((engine as any).askUserDecision(item.id, card(option))).toContain('recorded');
  const dollars = fmOf(store, item.id).budget_usd;
  await engine.answerDecision(item.id, { choice: 'Extend and finish fresh' });
  await waitFor(() => seen.length === 2);
  expect(seen[1].resume).toBeUndefined();
  expect(seen[1].prompt).toContain('Finish saved map work');
  const fm = fmOf(store, item.id);
  expect(fm.budget_usd).toBe(dollars);
  expect(reason === 'turn_budget' ? fm.budget_turns : fm.budget_tokens).toBe(reason === 'turn_budget' ? 12 : 6500);
  await waitFor(() => fmOf(store, item.id).awaiting === 'review');
  const journal = store.journal.read({ type: 'orchestrator.decision_answered' })[0].data;
  expect(reason === 'turn_budget' ? journal?.budget_turns_raised_to : journal?.budget_tokens_raised_to).toBe(reason === 'turn_budget' ? 12 : 6500);
});
