import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { fileOrchestratorAsk } from '../src/engine/workerTools.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort, DryRunClaudePort } from '../src/engine/dryrun-ports.ts';
import type { Ports } from '../src/engine/ports.ts';
import { getSection } from '@planestro/shared';
import { makeFixture } from './helpers.ts';

/**
 * A hand-off that asks the user to choose (#624). HH-1067's hold said "especially the look_up head choice" and the two
 * dances were GIFs somewhere in its attachments: the choice was prose. `report_done`'s `ask` files it with the pictures
 * that show each option; the orchestrator may file one the worker left in prose; only the user picks.
 */
let store: DataStore | undefined; let engine: LiveEngine | undefined;
afterEach(async () => { await engine?.stop(); store?.close(); store = undefined; engine = undefined; });

async function setup() {
  await engine?.stop(); store?.close();
  const { dataDir } = makeFixture();
  store = await DataStore.open(dataDir, { emit: () => {} });
  const world = new FakeWorld(() => {}, { 'origin/trunk': 'f'.repeat(40) });
  const ports: Ports = { mode: 'dry-run', git: new DryRunGitPort(world), gh: new DryRunGhPort(world), proc: new DryRunProcPort(world), agents: { claude: new DryRunClaudePort(world) } };
  engine = new LiveEngine(store, ports, () => {}, { sleep: async () => {}, tickMs: 50 });
  const it = store.createItem({ title: 'Dance', description: 'x' });
  store.mutateItem(it.id, [{ set: { status: 'IN_PROGRESS', worktree: '.claude/worktrees/dance', branch: 'lm/dance' } }], 'engine');
  const root = (engine as any).absWorktree('.claude/worktrees/dance') as string;
  mkdirSync(join(root, 'tmp'), { recursive: true });
  const shot = (name: string) => { writeFileSync(join(root, 'tmp', name), Buffer.alloc(4, 1)); return `tmp/${name}`; };
  return { id: it.id, tools: (engine as any).makeTools(it.id), shot };
}
const fm = (id: string) => store!.requireItem(id).file.frontmatter;
const activity = (id: string) => getSection(store!.requireItem(id).file, 'Activity');
const ASK = (a: string, b: string) => ({ question: 'Which dance?', why: 'I repaint from your pick.', options: [{ label: 'Dance A', detail: 'the bounce', paths: [a] }, { label: 'Dance B', detail: 'the side step', paths: [b], recommended: true }] });

describe('a hand-off that asks the user to choose (#624)', () => {
  it("report_done's ask is filed with each option's picture attached, once, and said in Activity", async () => {
    const { id, tools, shot } = await setup();
    const a = shot('dance_A.gif'); const b = shot('dance_B.gif');
    // B is attached by the worker itself; A only named by its option: both end up on the item, neither twice
    const said = await tools.report_done('Two dances.', undefined, 'the designer picks a dance', [b], undefined, undefined, ASK(a, b));
    expect(said).toMatch(/The user is shown your 2 options to pick from/);
    const ask = fm(id).review_handoff!.ask!;
    expect(ask).toMatchObject({ question: 'Which dance?', why: 'I repaint from your pick.' });
    expect(ask.by).toBeUndefined();
    expect(ask.options.map((o) => [o.label, o.recommended ?? false, o.paths?.length])).toEqual([['Dance A', false, 1], ['Dance B', true, 1]]);
    expect(ask.options[0].paths![0]).toMatch(/^attachments\/.+-tmp-dance_A\.gif$/);
    expect(fm(id).attachments.filter((x) => /dance_[AB]\.gif$/.test(x.path))).toHaveLength(2);
    expect(activity(id)).toMatch(/\[worker\] asked you to choose: Which dance\? \(Dance A \| Dance B\)/);
    expect(fm(id).skip_merge).toBe(true);
  });

  it('a choice with no hold named holds the pull request for the pick, as a hold only the user releases', async () => {
    const { id, tools, shot } = await setup();
    await tools.report_done('Two dances.', undefined, undefined, undefined, undefined, undefined, ASK(shot('dance_A.gif'), shot('dance_B.gif')));
    expect(fm(id)).toMatchObject({ skip_merge: true, hold_reason: 'your choice: Which dance?', hold_waits_on: 'person' });
  });

  it('an ask that fails the schema is left out and said; the report still lands, and the next hand-off drops a filed one', async () => {
    const { id, tools, shot } = await setup();
    const said = await tools.report_done('Done.', undefined, undefined, undefined, undefined, undefined, { question: 'Which?', options: [{ label: 'Only one' }] });
    expect(said).toMatch(/^Recorded\. Choice not recorded: options: /);
    expect(fm(id).op_data?.done_summary).toBe('Done.');
    expect(fm(id).review_handoff?.ask).toBeUndefined();
    expect(await tools.report_done('Same label twice.', undefined, undefined, undefined, undefined, undefined, { question: 'Which?', options: [{ label: 'A' }, { label: 'a' }] })).toMatch(/Choice not recorded: .*each option needs its own label/);

    store!.mutateItem(id, [{ set: { op_data: {} } }], 'engine');
    await tools.report_done('Two.', undefined, undefined, undefined, undefined, undefined, ASK(shot('a.gif'), shot('b.gif')));
    expect(fm(id).review_handoff?.ask).toBeDefined();
    store!.mutateItem(id, [{ set: { op_data: {} } }], 'engine');
    await tools.report_done('Repainted from the pick.');
    expect(fm(id).review_handoff?.ask).toBeUndefined();
  });

  it('the orchestrator files a choice only on a held review, from the item\'s own attachments, never over the worker\'s', async () => {
    const { id, tools, shot } = await setup();
    const input = (paths: string[]) => ({ question: 'Which dance?', options: [{ label: 'A', paths: [paths[0]] }, { label: 'B', paths: [paths[1]] }] });
    expect(fileOrchestratorAsk(store!, id, input(['x', 'y']))).toMatch(/^refused: .* is not a held pull request/);
    await tools.report_done('Two dances, for the designer to choose.', undefined, 'the designer picks', [shot('dance_A.gif'), shot('dance_B.gif')]);
    store!.mutateItem(id, [{ set: { status: 'IN_REVIEW' } }], 'engine');
    const [a, b] = fm(id).review_handoff!.attached;
    expect(fileOrchestratorAsk(store!, id, input([a, 'attachments/none.gif']))).toMatch(/^refused: not attached to .*attachments\/none\.gif/);
    expect(fileOrchestratorAsk(store!, id, input([a, b]))).toMatch(/^filed: the user sees 2 options/);
    expect(fm(id).review_handoff!.ask).toMatchObject({ by: 'orchestrator', options: [{ label: 'A', paths: [a] }, { label: 'B', paths: [b] }] });
    expect(fm(id).review_handoff!.attached).toEqual([a, b]); // the hand-off itself is as it was
    expect(activity(id)).toMatch(/\[orchestrator\] asked you to choose: Which dance\? \(A \| B\)/);

    // the worker's own, still waiting for a pick, is not replaced
    const { ask } = fm(id).review_handoff!;
    store!.mutateItem(id, [{ set: { review_handoff: { ...fm(id).review_handoff!, ask: { question: ask!.question, options: ask!.options, at: ask!.at } } } }], 'engine');
    expect(fileOrchestratorAsk(store!, id, input([a, b]))).toMatch(/^refused: .*worker already filed this choice/);
  });

  it('a pick is delivered to the session as a message and recorded; an unknown option or a second pick is refused', async () => {
    const { id, tools, shot } = await setup();
    await tools.report_done('Two dances.', undefined, 'the designer picks a dance', undefined, undefined, undefined, ASK(shot('dance_A.gif'), shot('dance_B.gif')));
    await expect(engine!.pickReviewChoice(id, 'Dance B')).rejects.toThrow(/asks no choice of you/); // not in review yet
    store!.mutateItem(id, [{ set: { status: 'IN_REVIEW' } }], 'engine');
    await expect(engine!.pickReviewChoice(id, 'Dance C')).rejects.toThrow(/no option "Dance C"/);
    expect(fm(id).review_handoff!.ask!.picked).toBeUndefined();
    await engine!.pickReviewChoice(id, 'Dance B', 'slower, please');
    const log = activity(id);
    expect(log).toMatch(/message(?: queued)?: You asked the user to choose: "Which dance\?"/);
    expect(log).toMatch(/They picked: Dance B \(the side step\)\./);
    expect(log).toMatch(/\[user\] picked "Dance B" for: Which dance\? \(slower, please\)/);
    expect(fm(id).skip_merge).toBe(true); // an answer, never a release
  });
});
