import { describe, it, expect, afterEach } from 'vitest';
import { ModelDef, getSection } from '@planestro/shared';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort } from '../src/engine/dryrun-ports.ts';
import type { TurnOptions, Ports, TurnResult } from '../src/engine/ports.ts';
import { admitMcpCall, settleMcpCall, mcpLost, MCP_FAIL_STREAK, type McpCount } from '../src/engine/mcpBudget.ts';
import { mcpResultHook } from '../src/engine/sessions/LiveClaudePort.ts';
import { makeFixture } from './helpers.ts';

// #598 (HH-981): 15 ElevenLabs calls refused inside the server over a missing folder spent an 18-call budget after 3 real
// generations. A call the server answered with an error is handed back to the cap, within bounds, and the worker is told.
const NOT_WRITEABLE = 'Directory (/work/audio/takes) is not writeable';
const empty: McpCount = { calls: {}, failed: {} };
/** One call from admission to its result, as a port drives it. */
function call(state: McpCount, cap: number | undefined, result: 'ok' | 'error' | 'lost' | 'none' = 'ok', error = NOT_WRITEABLE) {
  const admit = admitMcpCall(state, 'sounds', cap, 'the budget approved for this item (mcp_budget)');
  if (admit.deny || result === 'none') return { state: admit.state, deny: admit.deny, activity: admit.activity, note: undefined as string | undefined };
  const settled = settleMcpCall(admit.state, 'sounds', result === 'ok' ? { tool: 'mcp__sounds__make', ok: true } : { tool: 'mcp__sounds__make', ok: false, error, ...(result === 'lost' ? { lost: true } : {}) }, cap);
  return { state: settled.state, deny: undefined, activity: settled.activity ?? admit.activity, note: settled.note };
}

describe('the MCP call count and failed calls (#598)', () => {
  it('counts a call that returned, and hands back one the server answered with an error', () => {
    let r = call(empty, 18);
    expect(r.state.calls).toEqual({ sounds: 1 });
    expect(r.note).toBeUndefined();
    r = call(r.state, 18, 'error');
    expect(r.state.calls).toEqual({ sounds: 1 });
    expect(r.state.failed.sounds).toMatchObject({ streak: 1, free: 1, error: NOT_WRITEABLE });
    expect(r.note).toContain('this sounds call failed, so it was not counted against the item\'s calls (17 of 18 left)');
    expect(r.note).toContain('fix what the error names before you call sounds again');
    expect(r.activity).toBe(`sounds: a call failed (${NOT_WRITEABLE}); not counted against the item's 18 calls`);
  });

  it('HH-981: fifteen calls into the same failure leave the budget for the real ones, and the worker is stopped in words', () => {
    let state = empty; const denied: string[] = []; const activity: string[] = []; let failed = 0;
    for (let i = 0; i < 3; i++) state = call(state, 18).state;
    for (let i = 0; i < 15; i++) {
      const r = call(state, 18, 'error'); state = r.state;
      if (r.deny) denied.push(r.deny); else failed++;
      if (r.activity) activity.push(r.activity);
    }
    expect(state.calls).toEqual({ sounds: 3 });
    // Three fail, the fourth is refused; from there each failed try is followed by one refusal.
    expect(failed).toBe(9); expect(denied).toHaveLength(6);
    expect(denied[0]).toContain(`the last ${MCP_FAIL_STREAK} sounds calls all failed, the last with: ${NOT_WRITEABLE}`);
    expect(denied[0]).toContain('This call was not made and not counted');
    expect(activity[0]).toContain('a call failed');
    expect(activity[1]).toBe(`sounds: 3 calls in a row failed (${NOT_WRITEABLE}); the next one was refused in words`);
    // The batch ended on a failure, so the next call is the one refused; the folder made, the other fifteen generations fit the budget of 18, and no more.
    { const r = call(state, 18, 'none'); expect(r.deny).toContain('Not allowed yet'); state = r.state; }
    for (let i = 0; i < 15; i++) { const r = call(state, 18); expect(r.deny).toBeUndefined(); state = r.state; }
    expect(state.calls).toEqual({ sounds: 18 });
    expect(state.failed.sounds).toMatchObject({ streak: 0, free: 9 });
    expect(call(state, 18).deny).toContain('has used its 18 sounds calls');
  });

  it('says how many failed in a row, and that the next is refused, beside the error', () => {
    let r = call(empty, 5, 'error');
    expect(r.note).not.toContain('in a row');
    r = call(r.state, 5, 'error');
    expect(r.note).toContain('That is 2 sounds calls in a row that failed.');
    r = call(r.state, 5, 'error');
    expect(r.note).toContain('Your next sounds call is refused once');
    r = call(r.state, 5, 'none');
    expect(r.deny).toContain('Not allowed yet');
    // Said once: the call after the refusal goes through, and a success ends the streak.
    r = call(r.state, 5);
    expect(r.deny).toBeUndefined();
    expect(r.state.failed.sounds).toEqual({ streak: 0, free: 3 });
    expect(call(r.state, 5, 'none').deny).toBeUndefined();
  });

  it('hands back at most as many failed calls as the cap, then counts them: a server that charges for its errors is bounded', () => {
    let state = empty; const activity: string[] = []; let made = 0; let last: ReturnType<typeof call> | undefined;
    for (let i = 0; i < 40; i++) { last = call(state, 2, 'error'); state = last.state; if (!last.deny) made++; if (last.activity) activity.push(last.activity); }
    // Two handed back, two counted, and the cap refuses the rest: four calls reached the server for a cap of two.
    expect(made).toBe(4);
    expect(state.failed.sounds).toMatchObject({ free: 2, counted: 2 });
    expect(last!.deny).toContain('has used its 2 sounds calls');
    expect(activity.filter((a) => a.includes('and is counted'))).toEqual([`sounds: a call failed (${NOT_WRITEABLE}) and is counted: 2 failed calls were already left uncounted, as many as the cap allows`]);
    expect(activity.filter((a) => a.includes('are spent'))).toHaveLength(1);
  });

  it('keeps a call with no answer counted: a timeout or a lost connection may have been charged', () => {
    const r = call(empty, 3, 'lost', 'MCP error -32001: Request timed out');
    expect(r.state.calls).toEqual({ sounds: 1 });
    expect(r.state.failed).toEqual({});
    expect(r.note).toContain('ended with no answer from the server');
    expect(r.note).toContain('counts against the item\'s calls (2 of 3 left)');
    for (const e of ['MCP error -32001: Request timed out', 'MCP error -32000: Connection closed', 'The operation was aborted', 'request timeout']) expect(mcpLost(e)).toBe(true);
    for (const e of [NOT_WRITEABLE, 'MCP error -32602: Invalid arguments for tool make', 'quota exceeded']) expect(mcpLost(e)).toBe(false);
  });

  it('a call handed back after the cap refused one comes off the cap, so the call it paid for can be made', () => {
    // Two in flight on a cap of two, a third refused (the count rests one past the cap), then one of the two fails.
    let state = admitMcpCall(admitMcpCall(empty, 'sounds', 2, 'cap').state, 'sounds', 2, 'cap').state;
    const third = admitMcpCall(state, 'sounds', 2, 'cap'); state = third.state;
    expect(third.deny).toBeDefined(); expect(state.calls).toEqual({ sounds: 3 });
    state = settleMcpCall(state, 'sounds', { tool: 'mcp__sounds__make', ok: false, error: NOT_WRITEABLE }, 2).state;
    expect(state.calls).toEqual({ sounds: 1 });
    expect(admitMcpCall(state, 'sounds', 2, 'cap').deny).toBeUndefined();
  });

  it('with no cap nothing is counted against anything, and the worker is still warned and stopped', () => {
    let r = call(empty, undefined, 'error');
    expect(r.note).toMatch(/^planestro: this sounds call failed\. A call made the same way/);
    expect(r.activity).toBe(`sounds: a call failed (${NOT_WRITEABLE})`);
    r = call(call(r.state, undefined, 'error').state, undefined, 'error');
    expect(call(r.state, undefined, 'none').deny).toContain('Not allowed yet');
  });
});

describe('the Claude port reports how an MCP call ended (#598)', () => {
  const sig = { signal: new AbortController().signal };
  const fire = (h: ReturnType<typeof mcpResultHook>, input: Record<string, unknown>) => h({ tool_input: {}, tool_use_id: 't1', ...input } as any, 't1', sig);
  it('a failed call is reported with its error, and what the engine answers is put beside the result', async () => {
    const heard: unknown[] = [];
    const h = mcpResultHook((r) => { heard.push(r); return r.ok ? undefined : 'planestro: not counted'; });
    expect(await fire(h, { hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__sounds__make', error: NOT_WRITEABLE })).toEqual({ hookSpecificOutput: { hookEventName: 'PostToolUseFailure', additionalContext: 'planestro: not counted' } });
    expect(await fire(h, { hook_event_name: 'PostToolUse', tool_name: 'mcp__sounds__make', tool_response: [{ type: 'text', text: 'saved' }] })).toEqual({ continue: true });
    await fire(h, { hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__sounds__make', error: 'MCP error -32001: Request timed out' });
    await fire(h, { hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__sounds__make', error: 'stopped', is_interrupt: true });
    await fire(h, { hook_event_name: 'PostToolUse', tool_name: 'mcp__sounds__make', tool_response: { isError: true, content: [{ type: 'text', text: 'no' }] } });
    expect(heard).toEqual([
      { tool: 'mcp__sounds__make', ok: false, error: NOT_WRITEABLE },
      { tool: 'mcp__sounds__make', ok: true },
      { tool: 'mcp__sounds__make', ok: false, error: 'MCP error -32001: Request timed out', lost: true },
      { tool: 'mcp__sounds__make', ok: false, error: 'stopped', lost: true },
      { tool: 'mcp__sounds__make', ok: false, error: '{"isError":true,"content":[{"type":"text","text":"no"}]}' },
    ]);
  });
  it("leaves out planestro's own tools, other tools, and a call planestro refused", async () => {
    const heard: unknown[] = [];
    const h = mcpResultHook((r) => { heard.push(r); return undefined; }, (id) => id === 'refused');
    await fire(h, { hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__planestro__report_done', error: 'x' });
    await fire(h, { hook_event_name: 'PostToolUseFailure', tool_name: 'Bash', error: 'x' });
    await fire(h, { hook_event_name: 'PostToolUseFailure', tool_name: 'mcp__sounds__make', error: 'x', tool_use_id: 'refused' });
    await fire(h, { hook_event_name: 'PreToolUse', tool_name: 'mcp__sounds__make' });
    expect(heard).toEqual([]);
  });
});

describe('an item whose MCP calls fail before the API (#598)', () => {
  let store: DataStore; let engine: LiveEngine;
  afterEach(async () => { await engine?.stop(); store?.close(); });
  it('keeps its budget for the calls that are made: failures are handed back on the item, said in Activity, and survive in op_data', async () => {
    const fixture = makeFixture(); store = await DataStore.open(fixture.dataDir);
    store.updateConfig((d) => d.set('models', [...store.config.models, ModelDef.parse({ id: 'sfx', label: 'Sound worker', runner: 'claude', claude_model: 'x', mcp: ['sounds'], user_approves_plans: true })]), 'config: test models');
    store.updateLocal({ mcp_servers: { sounds: { command: 'uvx', args: ['sounds-mcp'] } } } as any);
    const world = new FakeWorld(() => {}, { 'origin/trunk': 'f'.repeat(40) });
    const seen: string[] = []; const notes: (string | undefined)[] = [];
    const tool = 'mcp__sounds__text_to_sound_effects';
    const make = async (o: TurnOptions, result: { ok: boolean; error?: string; lost?: boolean }) => {
      const d = await o.onPermission({ tool, input: { text: 'a door' } });
      seen.push(d.action);
      if (d.action === 'allow') notes.push(o.onMcpResult?.({ tool, ...result }));
    };
    const agent = { runTurn: async (o: TurnOptions): Promise<TurnResult> => {
      for (let i = 0; i < 4; i++) await make(o, { ok: false, error: NOT_WRITEABLE });
      for (let i = 0; i < 3; i++) await make(o, { ok: true });
      await make(o, { ok: false, lost: true, error: 'MCP error -32001: Request timed out' });
      await o.onQuestion([{ question: 'Which take?' }]);
      return { sessionId: 's1', subtype: 'success', isError: false, parked: 'question', costUsd: 0, numTurns: 1, text: '' };
    } };
    const ports: Ports = { mode: 'dry-run', git: new DryRunGitPort(world), gh: new DryRunGhPort(world), proc: new DryRunProcPort(world), agents: { claude: agent, codex: agent } };
    engine = new LiveEngine(store, ports, () => {});
    const item = store.createItem({ title: 'Door sounds', implementer: 'sfx' });
    store.mutateItem(item.id, [{ set: { status: 'IN_PROGRESS', worktree: fixture.codeRepo, branch: 'work/sounds', mcp_budget: 4 } }], 'user');
    await (engine as any).runTurnFor(item.id, 'implement', 'Generate the takes');
    // Three failures and one refusal in words, none counted; then three real calls and one with no answer: 4 of 4 counted.
    expect(seen).toEqual(['allow', 'allow', 'allow', 'deny', 'allow', 'allow', 'allow', 'allow']);
    const data = store.requireItem(item.id).file.frontmatter.op_data as any;
    expect(data.mcp_calls).toEqual({ sounds: 4 });
    expect(data.mcp_failed).toEqual({ sounds: { streak: 0, free: 3 } });
    expect(notes[0]).toContain('not counted against the item\'s calls (4 of 4 left)');
    expect(notes.at(-1)).toContain('ended with no answer from the server');
    const activity = getSection(store.requireItem(item.id).file, 'Activity');
    expect(activity).toContain(`sounds: a call failed (${NOT_WRITEABLE}); not counted against the item's 4 calls`);
    expect(activity).toContain('sounds: 3 calls in a row failed');
    expect(activity).not.toContain('are spent');
  });
});
