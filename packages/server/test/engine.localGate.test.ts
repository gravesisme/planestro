import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort, DryRunClaudePort } from '../src/engine/dryrun-ports.ts';
import type { Ports, CiStatus } from '../src/engine/ports.ts';
import { getSection } from '@planestro/shared';
import { makeFixture, sleep } from './helpers.ts';

/**
 * The local CI gate under contention (#616, HH-1016): with GitHub Actions blocked the gate ran beside three workers'
 * run_heavy batches, went red twice on rc=137 timeouts in checks the change could not reach, and rerun_ci refused it
 * because there was no GitHub run on record. The gate takes its place in the heavy-run line, and rerun_ci runs it again.
 */
let store: DataStore | undefined; let engine: LiveEngine | undefined;
afterEach(async () => { await engine?.stop(); store?.close(); store = undefined; engine = undefined; });

async function setup(opts: { heavy?: boolean } = {}) {
  const { dataDir, codeRepo } = makeFixture();
  mkdirSync(join(codeRepo, '.git', 'info'), { recursive: true });
  const cfg = join(dataDir, 'planestro.yml');
  const yml = parse(readFileSync(cfg, 'utf8'));
  yml.code_repo.github = 'acme/repo';
  yml.ci = { ...(yml.ci ?? {}), mode: 'github-or-local', local_check_command: './checks.sh --smoke' };
  if (opts.heavy) yml.heavy_runs = { ...(yml.heavy_runs ?? {}), enabled: true };
  writeFileSync(cfg, stringify(yml));
  delete process.env.PLANESTRO_DRYRUN_CI;
  store = await DataStore.open(dataDir, { emit: () => {} });
  const world = new FakeWorld(() => {}, { 'origin/trunk': 'f'.repeat(40) });
  const gh = new DryRunGhPort(world);
  // Actions is billing-blocked: every head's run "fails" at once without running anything.
  gh.ciForSha = async (_r: string, _b: string, sha: string): Promise<CiStatus> => ({ state: 'failure', runId: 7, sha, url: 'u7', attempt: 1 });
  gh.isBillingBlocked = async () => true;
  const proc = new DryRunProcPort(world);
  const gate = { runs: 0, codes: [137] as number[], hold: undefined as Promise<void> | undefined };
  proc.run = async (command: string) => {
    if (command !== './checks.sh --smoke') return { code: 0, stdout: '', stderr: '' };
    gate.runs += 1;
    await gate.hold;
    return { code: gate.codes.shift() ?? 0, stdout: 'FAIL shop_signpost (rc=137)', stderr: '' };
  };
  const ports: Ports = { mode: 'dry-run', git: new DryRunGitPort(world), gh, proc, agents: { claude: new DryRunClaudePort(world) } };
  engine = new LiveEngine(store, ports, () => {}, { sleep: async () => {}, tickMs: 50 });
  const s = store; const e = engine;
  /** An item in review, pushed and on the base tip, waiting for CI on its head; `redOnce`: its first red is already counted. */
  const waiting = (o: { redOnce?: boolean } = {}) => {
    const it = s.createItem({ title: 'Fallback store defaults', description: 'x' });
    const rel = '.claude/worktrees/store'; const branch = 'tp/store'; const tip = world.sha();
    const cwd = (e as any).absWorktree(rel) as string;
    world.worktrees.set(cwd, { path: cwd, head: tip, branch }); world.localBranches.add(branch); world.remoteBranches.set(branch, tip); world.behind.set(cwd, 0);
    world.prs.set(300, { number: 300, url: 'u', state: 'OPEN', headRefOid: tip, headRefName: branch, baseRefName: 'trunk', polls: 0, failOnce: false });
    s.mutateItem(it.id, [{ set: { status: 'IN_REVIEW', worktree: rel, branch, pr: 300, ci_result: 'pending', ci_head_sha: tip, op: 'awaiting_ci', ...(o.redOnce ? { ci_failed_count: 1 } : {}) } }], 'engine');
    return { id: it.id, tip };
  };
  return { store: s, engine: e, world, gate, waiting };
}
const fm = (id: string) => store!.requireItem(id).file.frontmatter;
const activity = (id: string) => getSection(store!.requireItem(id).file, 'Activity');
async function until(pred: () => boolean, ms = 8000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(20); } }

describe('the local gate under contention (#616)', () => {
  it('a head the local gate found red is re-run by rerun_ci: once from the orchestrator, and green merges', async () => {
    const { engine, gate, waiting } = await setup();
    const h = waiting({ redOnce: true });
    await engine.start();
    await until(() => fm(h.id).blocked_reason === 'ci_red_twice');
    expect(gate.runs).toBe(1);
    expect(fm(h.id).op_data?.last_red).toEqual({ sha: h.tip, local: true });
    expect(activity(h.id)).toContain('CI red (local, attempt 2)');
    expect((engine as any).ciWatch.rerunRefusal(h.id)).toBeNull();
    gate.codes = [137];
    expect(await engine.rerunCi(h.id, 'orchestrator')).toMatch(/^re-running the local gate \(`\.\/checks\.sh --smoke`\) for \w{7}/);
    await until(() => fm(h.id).blocked_reason === 'ci_red_twice' && gate.runs === 2);
    expect(activity(h.id)).toContain('re-running the local gate for');
    // Its one re-run for this head is spent; the user's is not, and a green gate goes on to merge.
    expect(await engine.rerunCi(h.id, 'orchestrator')).toMatch(/^not possible: you already re-ran the local gate once for \w{7}/);
    expect(await engine.rerunCi(h.id, 'user')).toMatch(/^re-running the local gate/);
    await until(() => activity(h.id).includes('local checks passed (used as the CI gate)'));
    expect(gate.runs).toBe(3);
    expect(fm(h.id).blocked).toBeFalsy();
  });

  it('with heavy_runs on, the gate waits for the heavy run ahead of it and says so; a run_heavy called meanwhile waits for the gate', async () => {
    const { engine, gate, waiting } = await setup({ heavy: true });
    const lock = (engine as any).heavyLock as { acquire(owner: string): Promise<(() => void) | undefined>; holder?: string };
    const release = await lock.acquire('T-99');
    gate.codes = [0];
    const h = waiting();
    await engine.start();
    await until(() => activity(h.id).includes("local gate: queued behind T-99's heavy run"));
    await sleep(150);
    expect(gate.runs).toBe(0);
    let free!: () => void; gate.hold = new Promise<void>((r) => { free = r; });
    release!();
    await until(() => gate.runs === 1);
    expect(lock.holder).toBe(h.id);
    expect(activity(h.id)).toMatch(/local gate: waited .* for T-99's heavy run/);
    free();
    await until(() => activity(h.id).includes('local checks passed (used as the CI gate)'));
    await until(() => lock.holder === undefined);
  });

  it('with heavy_runs off, it runs at once as before', async () => {
    const { engine, gate, waiting } = await setup();
    const release = await ((engine as any).heavyLock as { acquire(owner: string): Promise<(() => void) | undefined> }).acquire('T-99');
    gate.codes = [0];
    const h = waiting();
    await engine.start();
    await until(() => activity(h.id).includes('local checks passed (used as the CI gate)'));
    expect(activity(h.id)).not.toContain('local gate: queued');
    release!();
  });
});
