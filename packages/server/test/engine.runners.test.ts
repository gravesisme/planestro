import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort, DryRunClaudePort } from '../src/engine/dryrun-ports.ts';
import { workerTools } from '../src/engine/sessions/workerTools.ts';
import { stateView } from '../src/routes/views.ts';
import type { CiStatus, Ports, TurnOptions, TurnResult, CustomTurnOptions, RunnerReport } from '../src/engine/ports.ts';
import { LabelProgress, stallOf, recovered, runnerStatusText, capacityNotes } from '../src/engine/runners.ts';
import { ciOnSharedHost } from '../src/engine/heavyRuns.ts';
import { makeFixture, sleep } from './helpers.ts';

// #216: nobody in planestro could see the CI runners, so a sleeping self-hosted runner, a busy queue and a billing
// block looked the same; and HH-323/326/328 timed out on one sleeping Mac in the same minute, each with its own triage.

let store: DataStore | undefined; let engine: LiveEngine | undefined;
afterEach(async () => { await engine?.stop(); store?.close(); store = undefined; engine = undefined; });

async function setup(report: RunnerReport, agents: Partial<Ports['agents']['claude']> = {}) {
  const { dataDir } = makeFixture();
  const cfg = join(dataDir, 'planestro.yml');
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(/^code_repo:\n/m, 'code_repo:\n  github: acme/repo\n'));
  delete process.env.PLANESTRO_DRYRUN_CI;
  store = await DataStore.open(dataDir, { emit: () => {} });
  const world = new FakeWorld(() => {}, { 'origin/trunk': 'f'.repeat(40) });
  world.runnerReport = report;
  const dry = new DryRunClaudePort(world);
  const claude = { runTurn: (o: TurnOptions) => dry.runTurn(o), runCustomTurn: (o: CustomTurnOptions) => dry.runCustomTurn(o), ...agents } as Ports['agents']['claude'];
  const ports: Ports = { mode: 'dry-run', git: new DryRunGitPort(world), gh: new DryRunGhPort(world), proc: new DryRunProcPort(world), agents: { claude } };
  engine = new LiveEngine(store, ports, () => {}, { sleep: async () => {}, tickMs: 50 });
  mkdirSync(join(store.codeRepoPath(), '.git', 'info'), { recursive: true });
  return { store, engine, world };
}

async function waitFor(pred: () => boolean, ms = 15_000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error('timeout waiting'); await sleep(20); } }
const fmOf = (s: DataStore, id: string) => s.getItem(id)!.file.frontmatter;
const activityOf = (s: DataStore, id: string) => s.getItem(id)!.file.sections.find((x) => x.title === 'Activity')!.body;
const wakes = (s: DataStore, type: string) => s.journal.read({ type: 'orchestrator.wake' }).filter((w) => w.data?.event === type);

const MAC = ['self-hosted', 'macOS', 'hh-mac'];
const FIXTURE: RunnerReport = {
  runners: [
    { name: 'mac-mini', online: false, busy: false, labels: MAC },
    { name: 'builder-1', online: true, busy: true, labels: ['self-hosted', 'Linux', 'builder'] },
    { name: 'builder-2', online: true, busy: false, labels: ['self-hosted', 'Linux', 'builder'] },
  ],
  jobs: [
    { runId: 11, status: 'queued', labels: ['self-hosted', 'hh-mac'] },
    { runId: 12, status: 'queued', labels: ['self-hosted', 'hh-mac'] },
    { runId: 13, status: 'in_progress', labels: ['self-hosted', 'builder'], runner: 'builder-1' },
    { runId: 14, status: 'queued', labels: ['ubuntu-latest'] },
  ],
};

describe('runner status (#216)', () => {
  it('the orchestrator and a worker read online/busy/queued per label through planestro, with no permission park', async () => {
    const seen: { orchestrator?: string; worker?: string; workerTools?: string[] } = {};
    const { store, engine } = await setup(FIXTURE, {
      async runCustomTurn(o: CustomTurnOptions): Promise<TurnResult> {
        const t = o.mcpTools.find((x) => x.name === 'runner_status');
        if (t) seen.orchestrator = await t.handler({});
        await o.mcpTools.find((x) => x.name === 'done_with_wake')!.handler({ summary: 'read the runners' });
        return { sessionId: 'orch', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '' };
      },
      async runTurn(o: TurnOptions): Promise<TurnResult> {
        const result: TurnResult = { sessionId: 'w', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '' };
        seen.workerTools = workerTools(o, result).map((t) => t.name);
        seen.worker = await workerTools(o, result).find((t) => t.name === 'runners_busy')!.handler({});
        await o.tools.submit_plan('# plan');
        return { ...result, planSubmitted: '# plan' };
      },
    });
    const item = store.createItem({ title: 'Checks the runners', description: 'x' });
    store.transition(item.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, item.id).status === 'PLAN_READY');
    (engine as any).wakeOrchestrator('user_message', undefined, { message: 'is the mac runner up?' });
    await waitFor(() => seen.orchestrator !== undefined);
    expect(seen.workerTools).toContain('runners_busy');
    expect(['permission', 'question']).not.toContain(fmOf(store, item.id).awaiting);   // it went on to its plan (awaiting plan_approval): nothing parked
    for (const text of [seen.orchestrator!, seen.worker!]) {
      expect(text).toContain('CI runners for acme/repo');
      expect(text).toMatch(/hh-mac: 1 runner, 0 online \(1 offline\), 0 busy, 0 idle; 2 jobs queued, 0 running — OFFLINE/);
      expect(text).toMatch(/builder: 2 runners, 2 online, 1 busy, 1 idle; 0 jobs queued, 1 running/);
      expect(text).toMatch(/ubuntu-latest: GitHub-hosted .*1 job queued/);
    }
  });

  it('three items timing out on one offline runner label raise one wake and one banner, not three triages; a runner back sends them to CI again', async () => {
    const report: RunnerReport = { runners: [{ name: 'mac-mini', online: false, busy: false, labels: MAC }], jobs: [] };
    const { store, engine } = await setup(report);
    store.updateConfig((doc) => { doc.setIn(['ci', 'queue_timeout_min'], 100); }, 'config: short queue timeout');
    engine.runnerStallGatherMs = 1e12;   // gather until all three have stopped
    // Each CI look moves a shared fake clock 7 min; every head's run is queued on hh-mac, with a run id of its own.
    let clock = 0; let green = false; const runs = new Map<string, number>();
    (engine as any).ciNow = () => clock;
    (engine as any).ports.gh.ciForSha = async (_r: string, branch: string, sha: string): Promise<CiStatus> => {
      clock += 7 * 60_000;
      if (!runs.has(branch)) { runs.set(branch, 100 + runs.size); report.jobs.push({ runId: runs.get(branch)!, status: 'queued', labels: ['self-hosted', 'hh-mac'] }); (engine as any).runnersAt = 0; }
      const runId = runs.get(branch)!;
      return green ? { state: 'success', runId, sha, url: `https://example/run/${runId}` } : { state: 'pending', queued: true, runId, sha, url: `https://example/run/${runId}` };
    };
    const ids = ['HH-323', 'HH-326', 'HH-328'].map((t) => { const it = store.createItem({ title: t, description: 'x' }); store.transition(it.id, 'QUEUED', 'user'); return it.id; });
    await engine.start();
    const approved = new Set<string>();
    await waitFor(() => {
      for (const id of ids) if (fmOf(store, id).status === 'PLAN_READY' && !approved.has(id)) { approved.add(id); void engine.approvePlan(id); }
      return ids.every((id) => fmOf(store, id).blocked === true);
    }, 60_000);
    for (const id of ids) {
      expect(fmOf(store, id).blocked_reason).toBe('ci_timeout');
      expect(fmOf(store, id).triage).toBeUndefined();
      expect(activityOf(store, id)).toMatch(/runner hh-mac is offline/);
    }
    expect(wakes(store, 'blocked_ci_timeout')).toHaveLength(0);
    expect(engine.runnerStalls().map((g) => ({ label: g.label, items: [...g.items].sort() }))).toEqual([{ label: 'hh-mac', items: [...ids].sort() }]);
    expect((stateView(store, engine, null).engine as any).runner_stalls).toEqual([expect.objectContaining({ label: 'hh-mac', items: expect.arrayContaining(ids) })]);

    engine.runnerStallGatherMs = 0;
    await waitFor(() => wakes(store, 'runner_stalled').length > 0);
    await sleep(400);
    expect(wakes(store, 'runner_stalled')).toHaveLength(1);
    expect(wakes(store, 'blocked_ci_timeout')).toHaveLength(0);

    // The Mac wakes up and takes the queue: the three wait for CI again by themselves, and the banner goes.
    report.runners[0].online = true; report.jobs = []; green = true; (engine as any).runnersAt = 0;
    await waitFor(() => ids.every((id) => !fmOf(store, id).blocked));
    expect(engine.runnerStalls()).toEqual([]);
    for (const id of ids) expect(activityOf(store, id)).toMatch(/a runner for hh-mac is taking jobs again/);
    await waitFor(() => ids.every((id) => fmOf(store, id).status === 'FINISHED'), 60_000);
  }, 180_000);

  it('a timeout on a runner that is online and idle is triaged as before', async () => {
    const { store, engine } = await setup({ runners: [{ name: 'mac-mini', online: true, busy: false, labels: MAC }], jobs: [{ runId: 1, status: 'queued', labels: MAC }] });
    store.updateConfig((doc) => { doc.setIn(['ci', 'queue_timeout_min'], 100); }, 'config: short queue timeout');
    let clock = 0;
    (engine as any).ciNow = () => clock;
    (engine as any).ports.gh.ciForSha = async (_r: string, _b: string, sha: string): Promise<CiStatus> => { clock += 7 * 60_000; return { state: 'pending', queued: true, runId: 1, sha }; };
    const it = store.createItem({ title: 'Plain queue', description: 'x' });
    store.transition(it.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, it.id).status === 'PLAN_READY');
    await engine.approvePlan(it.id);
    await waitFor(() => wakes(store, 'blocked_ci_timeout').length > 0);
    expect(fmOf(store, it.id).op_data?.runner_stall).toBeUndefined();
    expect(engine.runnerStalls()).toEqual([]);
  });

  // #519: hh-mac's two runners were online and busy all afternoon with a queue that drained (two PRs merged), and the
  // banner said "stalled or offline" and woke the orchestrator three times.
  it('every runner busy is a queue while jobs start and finish, and a stall only once nothing has moved for ci.timeout_min', () => {
    const busy = (running: number[]): RunnerReport => ({
      runners: [{ name: 'mac-1', online: true, busy: true, labels: MAC }, { name: 'mac-2', online: true, busy: true, labels: MAC }],
      jobs: [{ runId: 1, status: 'queued', labels: MAC }, ...running.map((runId, i) => ({ runId, status: 'in_progress' as const, labels: MAC, runner: `mac-${i + 1}` }))],
    });
    const progress = new LabelProgress(); const min = 60_000;
    const quiet = (now: number) => ({ quietMin: (l: string) => progress.quietMin(l, now), windowMin: 45 });
    progress.observe(busy([7, 8]), 0);
    progress.observe(busy([8, 9]), 30 * min);   // job 7 finished, job 9 started
    expect(stallOf(busy([8, 9]), 1, quiet(70 * min))).toBeUndefined();
    expect(stallOf(busy([8, 9]), 1)).toBeUndefined();   // with no watch at all, busy is never a stall
    progress.observe(busy([8, 9]), 70 * min);
    const stall = stallOf(busy([8, 9]), 1, quiet(76 * min))!;
    expect(stall).toEqual(expect.objectContaining({ label: 'hh-mac', why: 'quiet', quiet_min: 46 }));
    expect(recovered(busy([8, 9]), [stall], quiet(77 * min))).toBe(false);
    // One finishes: the label moved, so the stall is over.
    progress.observe(busy([9, 10]), 80 * min);
    expect(recovered(busy([9, 10]), [stall], quiet(80 * min))).toBe(true);
    // Offline is a stall at once, with no window.
    const off: RunnerReport = { runners: [{ name: 'mac-1', online: false, busy: false, labels: MAC }], jobs: [{ runId: 1, status: 'queued', labels: MAC }] };
    expect(stallOf(off, 1, quiet(0))).toEqual(expect.objectContaining({ why: 'offline' }));
  });

  it('items queued behind busy runners whose jobs move raise no banner and no runner_stalled wake', async () => {
    const report: RunnerReport = { runners: [{ name: 'mac-1', online: true, busy: true, labels: MAC }, { name: 'mac-2', online: true, busy: true, labels: MAC }], jobs: [] };
    const { store, engine } = await setup(report);
    store.updateConfig((doc) => { doc.setIn(['ci', 'queue_timeout_min'], 100); }, 'config: short queue timeout');
    engine.runnerStallGatherMs = 0;
    // Each CI look moves the clock 7 min, and another job on hh-mac starts: the queue drains, slowly.
    let clock = 0; let n = 0;
    (engine as any).ciNow = () => clock;
    (engine as any).ports.gh.ciForSha = async (_r: string, _b: string, sha: string): Promise<CiStatus> => {
      clock += 7 * 60_000; n++;
      report.jobs = [{ runId: 1, status: 'queued', labels: MAC }, { runId: 500 + n, status: 'in_progress', labels: MAC, runner: 'mac-1' }];
      (engine as any).runnersAt = 0;
      return { state: 'pending', queued: true, runId: 1, sha };
    };
    const it = store.createItem({ title: 'Behind a busy queue', description: 'x' });
    store.transition(it.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, it.id).status === 'PLAN_READY');
    await engine.approvePlan(it.id);
    await waitFor(() => wakes(store, 'blocked_ci_timeout').length > 0, 60_000);
    expect(fmOf(store, it.id).op_data?.runner_stall).toBeUndefined();
    expect(engine.runnerStalls()).toEqual([]);
    expect(wakes(store, 'runner_stalled')).toHaveLength(0);
    expect(activityOf(store, it.id)).not.toMatch(/looks stalled|is offline/);
  }, 120_000);
});

// #596: GitHub's runners API listed hh-mac and hh-mac-2 `offline`, `busy: false` while hh-mac ran check jobs back to back
// (and still did after hh-mac-2 came back and took one), and the banner said "Runner hh-mac is offline: HH-978 is waiting on it".
describe('a runner the API lists offline is weighed against the jobs (#596)', () => {
  const min = 60_000;
  const off = (...jobs: RunnerReport['jobs']): RunnerReport => ({
    runners: [{ name: 'hh-mac', online: false, busy: false, labels: MAC }, { name: 'hh-mac-2', online: false, busy: false, labels: MAC }],
    jobs: [{ runId: 1, status: 'queued', labels: MAC }, ...jobs],
  });
  const watch = () => { const progress = new LabelProgress(); return { progress, quiet: (now: number) => ({ quietMin: (l: string) => progress.quietMin(l, now), startedMin: (l: string) => progress.startedMin(l, now), windowMin: 45 }) }; };

  it('a job in progress naming one of the runners: no offline stall for a queued job on that label', () => {
    const report = off({ runId: 7, status: 'in_progress', labels: MAC, runner: 'hh-mac' });
    expect(stallOf(report, 1)).toBeUndefined();
    const { progress, quiet } = watch();
    progress.observe(report, 0);
    expect(stallOf(report, 1, quiet(10 * min))).toBeUndefined();
    // Wedged is still wedged (#519): the one runner that works is busy and nothing has moved for the window.
    expect(stallOf(report, 1, quiet(50 * min))).toEqual(expect.objectContaining({ why: 'quiet' }));
  });

  it('the label took a job inside the window, with no runner on the job: no offline stall', () => {
    const { progress, quiet } = watch();
    progress.observe(off(), 0);
    progress.observe(off({ runId: 7, status: 'in_progress', labels: MAC }), 10 * min);   // a job started
    progress.observe(off(), 20 * min);                                                    // and finished: between two jobs
    expect(stallOf(off(), 1, quiet(21 * min))).toBeUndefined();
    expect(stallOf(off(), 1, quiet(54 * min))).toBeUndefined();
    expect(stallOf(off(), 1, quiet(56 * min))).toEqual(expect.objectContaining({ label: 'hh-mac', why: 'offline', queued: true }));
  });

  it('every runner offline, no job in progress, nothing seen to start: offline as before, at once and past the window', () => {
    const { progress, quiet } = watch();
    expect(stallOf(off(), 1)).toEqual(expect.objectContaining({ why: 'offline' }));
    progress.observe(off(), 0);
    expect(stallOf(off(), 1, quiet(0))).toEqual(expect.objectContaining({ why: 'offline' }));   // a first reading is no start
    progress.observe(off(), 60 * min);
    expect(stallOf(off(), 1, quiet(60 * min))).toEqual(expect.objectContaining({ why: 'offline' }));
    // A runner the API flips to offline moves the label's signature, and is no job starting.
    const p2 = watch();
    const on: RunnerReport = { ...off(), runners: off().runners.map((r) => ({ ...r, online: true })) };
    p2.progress.observe(on, 0); p2.progress.observe(off(), 5 * min);
    expect(stallOf(off(), 1, p2.quiet(6 * min))).toEqual(expect.objectContaining({ why: 'offline' }));
  });

  it('a running job whose runner is listed offline is a stall only when nothing was seen to start on the label', () => {
    const report: RunnerReport = { runners: off().runners, jobs: [{ runId: 1, status: 'in_progress', labels: MAC, runner: 'hh-mac' }] };
    expect(stallOf(report, 1)).toEqual(expect.objectContaining({ why: 'offline', queued: false }));
    const { progress, quiet } = watch();
    progress.observe({ ...report, jobs: [] }, 0); progress.observe(report, 5 * min);
    expect(stallOf(report, 1, quiet(20 * min))).toBeUndefined();
    expect(stallOf(report, 1, quiet(51 * min))).toEqual(expect.objectContaining({ why: 'offline', queued: false }));
  });

  it('a label called offline is back once a job in progress names one of its runners, or one was seen to start on it', () => {
    const stall = stallOf(off(), 1)!;
    expect(recovered(off(), [stall])).toBe(false);
    expect(recovered(off({ runId: 7, status: 'in_progress', labels: MAC, runner: 'hh-mac-2' }), [stall])).toBe(true);
    const { progress, quiet } = watch();
    progress.observe(off(), 0);
    expect(recovered(off(), [stall], quiet(5 * min))).toBe(false);
    progress.observe(off({ runId: 7, status: 'in_progress', labels: MAC }), 6 * min); progress.observe(off(), 7 * min);
    expect(recovered(off(), [stall], quiet(8 * min))).toBe(true);
    // A wedged label (#519) is not back because the jobs it is wedged on still name their runners.
    const wedged = off({ runId: 7, status: 'in_progress', labels: MAC, runner: 'hh-mac' });
    const w = watch(); w.progress.observe(wedged, 0);
    const quietStall = stallOf(wedged, 1, w.quiet(50 * min))!;
    expect(recovered(wedged, [quietStall], w.quiet(51 * min))).toBe(false);
  });

  it('runner_status does not print OFFLINE for a label with a job in progress on one of its runners, and notes the capacity', () => {
    const report = off({ runId: 7, status: 'in_progress', labels: MAC, runner: 'hh-mac' });
    const text = runnerStatusText(report, 'acme/repo', 'now');
    expect(text).not.toMatch(/OFFLINE/);
    expect(text).toMatch(/hh-mac: 2 runners, 1 online \(1 offline\), 1 busy, 0 idle; 1 job queued, 1 running — no idle runner \(GitHub lists hh-mac offline, but a job in progress names it\)/);
    expect(text).toMatch(/note: 1 of 2 runners for hh-mac is offline \(hh-mac-2\): the rest take its jobs, so its queue is slower, not stalled/);
    expect(capacityNotes(report, 'builder')).toEqual([]);
    // Both working (the API still listed both offline after hh-mac-2 was restarted): nothing is offline, so no note.
    const both = off({ runId: 7, status: 'in_progress', labels: MAC, runner: 'hh-mac' }, { runId: 8, status: 'in_progress', labels: MAC, runner: 'hh-mac-2' });
    expect(capacityNotes(both)).toEqual([]);
    expect(runnerStatusText(both, 'acme/repo', 'now')).toMatch(/hh-mac: 2 runners, 2 online, 2 busy, 0 idle/);
    // Between two jobs, or a job that names no runner: not OFFLINE either; with no sign of work at all it still is.
    const { progress, quiet } = watch();
    progress.observe(off(), 0); progress.observe(off({ runId: 7, status: 'in_progress', labels: MAC }), 10 * min);
    expect(runnerStatusText(off({ runId: 7, status: 'in_progress', labels: MAC }), 'acme/repo', 'now')).toMatch(/0 online \(2 offline\).* — GitHub lists no runner online, yet a job is running on it: not offline/);
    progress.observe(off(), 12 * min);
    expect(runnerStatusText(off(), 'acme/repo', 'now', quiet(13 * min))).toMatch(/yet a job started on it 3 min ago: not offline/);
    expect(runnerStatusText(off(), 'acme/repo', 'now', quiet(60 * min))).toMatch(/0 online \(2 offline\), 0 busy, 0 idle; 1 job queued, 0 running — OFFLINE/);
    expect(capacityNotes(off())).toEqual([]);   // every runner offline is the stall's to say, not a capacity note
  });

  it('a heavy run yields to a job queued for a runner that is working though listed offline', () => {
    expect(ciOnSharedHost(off({ runId: 7, status: 'in_progress', labels: MAC, runner: 'hh-mac' }), ['hh-mac'])).toEqual(['run 1 queued', 'run 7 running on hh-mac']);
    expect(ciOnSharedHost(off(), ['hh-mac'])).toEqual([]);
  });

  it('an item queued behind one working runner the API lists offline raises no banner, and its queue line carries the capacity note', async () => {
    const report = off();
    const { store, engine } = await setup(report);
    store.updateConfig((doc) => { doc.setIn(['ci', 'queue_timeout_min'], 100); }, 'config: short queue timeout');
    engine.runnerStallGatherMs = 0;
    // Each CI look moves the clock 7 min and hh-mac has another job: both runners stay listed offline throughout.
    let clock = 0; let n = 0;
    (engine as any).ciNow = () => clock;
    (engine as any).ports.gh.ciForSha = async (_r: string, _b: string, sha: string): Promise<CiStatus> => {
      clock += 7 * 60_000; n++;
      report.jobs = [{ runId: 1, status: 'queued', labels: MAC }, { runId: 500 + n, status: 'in_progress', labels: MAC, runner: 'hh-mac' }];
      (engine as any).runnersAt = 0;
      return { state: 'pending', queued: true, runId: 1, sha };
    };
    const it = store.createItem({ title: 'Behind a runner listed offline', description: 'x' });
    store.transition(it.id, 'QUEUED', 'user');
    await engine.start();
    await waitFor(() => fmOf(store, it.id).status === 'PLAN_READY');
    await engine.approvePlan(it.id);
    await waitFor(() => wakes(store, 'blocked_ci_timeout').length > 0, 60_000);
    expect(fmOf(store, it.id).op_data?.runner_stall).toBeUndefined();
    expect(engine.runnerStalls()).toEqual([]);
    expect((stateView(store, engine, null).engine as any).runner_stalls).toBeUndefined();
    expect(wakes(store, 'runner_stalled')).toHaveLength(0);
    expect(activityOf(store, it.id)).not.toMatch(/looks stalled|is offline: |runner hh-mac is offline/);
    expect(activityOf(store, it.id)).toMatch(/has waited \d+ min for a runner.*it is queued, not failing; 1 of 2 runners for hh-mac is offline \(hh-mac-2\)/);
    expect(await engine.runnerStatus()).not.toMatch(/OFFLINE/);
  }, 120_000);
});
