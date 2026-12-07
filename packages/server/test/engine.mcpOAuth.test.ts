import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort, DryRunClaudePort, DryRunCodexPort } from '../src/engine/dryrun-ports.ts';
import type { AgentPort, AgentTurnOptions, Ports, TurnOptions, TurnResult } from '../src/engine/ports.ts';
import { McpSignIns, mcpOAuthRoutes, signOut, FRESH_FOR_MS } from '../src/mcpOAuth.ts';
import { externalTools } from '../src/engine/sessions/externalTools.ts';
import { putMcpServer } from '../src/mcpServers.ts';
import { blockHelp } from '@planestro/shared';
import { makeFixture, sleep } from './helpers.ts';
import { fakeProvider, type FakeProvider } from './fakeOAuth.ts';

let store: DataStore | undefined; let engine: LiveEngine | undefined; let provider: FakeProvider | undefined;
afterEach(async () => { await engine?.stop(); store?.close(); await provider?.close(); store = undefined; engine = undefined; provider = undefined; });

const MODELS = `models:
  - { id: singer, label: Song worker, runner: claude, claude_model: x, mcp: [suno], mcp_calls_per_item: 5 }
  - { id: duo, label: Duet worker, runner: claude, claude_model: x, mcp: [suno, other], mcp_calls_per_item: 5 }
  - { id: codex-singer, label: Codex song worker, runner: codex, codex_transport: app-server, mcp: [suno], mcp_calls_per_item: 5 }
`;

/** A live engine (so logins are renewed over the network) on the dry-run ports, with the given runner's turns in the test's hands. */
async function setup(runner: 'claude' | 'codex', runTurn: (o: TurnOptions, inner: AgentPort) => Promise<TurnResult>) {
  const { dataDir, codeRepo } = makeFixture();
  mkdirSync(join(codeRepo, '.git', 'info'), { recursive: true });
  const cfg = join(dataDir, 'planestro.yml');
  writeFileSync(cfg, readFileSync(cfg, 'utf8').replace(/^code_repo:\n/m, 'code_repo:\n  github: acme/repo\n').replace('models:\n', MODELS));
  delete process.env.PLANESTRO_DRYRUN_CI;
  store = await DataStore.open(dataDir);
  provider = await fakeProvider();
  const world = new FakeWorld(() => {}, { 'origin/trunk': 'f'.repeat(40) });
  const wrap = (inner: AgentPort): AgentPort => ({ runTurn: (o: AgentTurnOptions | TurnOptions) => (o.phase === 'plan' ? inner.runTurn(o as never) : runTurn(o as TurnOptions, inner)), runCustomTurn: inner.runCustomTurn?.bind(inner) } as AgentPort);
  const claude = new DryRunClaudePort(world), codex = new DryRunCodexPort(world);
  const ports: Ports = { mode: 'live', git: new DryRunGitPort(world), gh: new DryRunGhPort(world), proc: new DryRunProcPort(world), agents: { claude: runner === 'claude' ? wrap(claude) : claude, codex: runner === 'codex' ? wrap(codex) as never : codex } };
  engine = new LiveEngine(store, ports, () => {}, { sleep: async () => {}, tickMs: 50 });
  putMcpServer(store, 'suno', { url: provider.mcp, oauth: true });
  return { store, engine, provider };
}
async function signIn(name = 'suno') {
  const app = new Hono();
  mcpOAuthRoutes(app, store!, new McpSignIns(store!), { host: '127.0.0.1', port: 4300 }, undefined, { onSignedIn: (n) => engine!.mcpSignedIn(n) });
  const { url } = await (await app.request(`/api/config/mcp-servers/${name}/sign-in`, { method: 'POST' })).json() as { url: string };
  const back = provider!.approve(url);
  expect((await app.request(back.pathname + back.search)).status).toBe(200);
}
const age = (ms: number) => { const s = store!.local.mcp_servers.suno; store!.updateLocal({ mcp_servers: { suno: { ...s, oauth: { ...s.oauth, tokens: { ...s.oauth!.tokens!, obtained_at: new Date(Date.now() - ms).toISOString() } } } } }); };
async function waitFor(pred: () => boolean, ms = 8000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting: ${pred.toString().slice(0, 140)} :: ${store?.listItems().map((i) => `${i.id} ${i.file.frontmatter.status} ${i.file.frontmatter.blocked_reason ?? ''} ${i.file.frontmatter.awaiting ?? ''}`).join(', ')}`); await sleep(20); } }
const fmOf = (id: string) => store!.getItem(id)!.file.frontmatter;
const activityOf = (id: string) => store!.getItem(id)!.file.sections.find((x) => x.title === 'Activity')!.body;
const tokenOf = () => store!.local.mcp_servers.suno.oauth!.tokens!.access_token;

describe('a turn and a server that signs in (#526)', () => {
  it('never signed in: the item blocks mcp_auth with the place to go, and no session is started without the server', async () => {
    let turns = 0;
    await setup('claude', async (o, inner) => { turns++; return inner.runTurn(o as never); });
    const item = store!.createItem({ title: 'Title song', description: 'x', implementer: 'singer' });
    store!.transition(item.id, 'QUEUED', 'user');
    await engine!.start();
    await waitFor(() => fmOf(item.id).status === 'PLAN_READY');
    await engine!.approvePlan(item.id);
    await waitFor(() => fmOf(item.id).blocked === true);
    expect(fmOf(item.id).blocked_reason).toBe('mcp_auth');
    expect(activityOf(item.id)).toContain('suno needs signing in: Settings → MCP servers (it has not been signed in yet). Song worker names it, so no session was started without it.');
    expect(turns).toBe(0);
    expect(blockHelp('mcp_auth')!.todo).toContain('Sign in');
  });

  it('signed in: Claude gets the token as the Authorization header, renewed before the turn; a login the provider ended blocks the next one', async () => {
    const seen: { auth?: string; logins: string[]; resume?: string; prompt: string }[] = [];
    await setup('claude', async (o, inner) => {
      const spec = o.mcpServers?.suno as { headers?: Record<string, string> } | undefined;
      seen.push({ auth: spec?.headers?.Authorization, logins: Object.keys(o.mcpLogins ?? {}), resume: o.resume, prompt: o.prompt });
      if (seen.length === 1) { await o.tools.report_blocked('which key should the song be in?'); return { sessionId: 'sess-1', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: 'which key should the song be in?' }; }
      return inner.runTurn(o as never);
    });
    await signIn();
    const first = tokenOf();
    age(FRESH_FOR_MS + 1000);
    const item = store!.createItem({ title: 'Title song', description: 'x', implementer: 'singer' });
    store!.transition(item.id, 'QUEUED', 'user');
    await engine!.start();
    await waitFor(() => fmOf(item.id).status === 'PLAN_READY');
    await engine!.approvePlan(item.id);
    await waitFor(() => seen.length === 1 && fmOf(item.id).blocked === true);
    // Renewed in code before the turn: the header is the new token, never the one that was on disk.
    const second = tokenOf();
    expect(second).not.toBe(first);
    expect(seen[0]).toMatchObject({ auth: `Bearer ${second}`, logins: ['suno'] });
    // Nothing of the login reaches the item file.
    const file = readFileSync(store!.getItem(item.id)!.path, 'utf8');
    for (const secret of [first, second, store!.local.mcp_servers.suno.oauth!.tokens!.refresh_token!]) expect(file).not.toContain(secret);
    // The provider ends the login; the next turn is not started on it.
    provider!.revoke(true);
    age(FRESH_FOR_MS + 1000);
    await engine!.unblock(item.id, 'C major');
    await waitFor(() => fmOf(item.id).blocked_reason === 'mcp_auth');
    expect(seen.length).toBe(1);
    expect(activityOf(item.id)).toContain('suno needs signing in again: Settings → MCP servers (its authorization server refused to renew the login (invalid_grant))');
    // The stop went straight to the user: no tool of the orchestrator's signs in, so it was never asked (the worker's own stop was).
    expect(fmOf(item.id).triage).toBeUndefined();
    expect(fmOf(item.id).awaiting).toBe('user');
    expect(activityOf(item.id)).not.toContain('triaging this (mcp_auth)');
    expect(activityOf(item.id)).toContain('triaging this (agent_blocked)');
    // Signed in again: that is the evidence the stop waited for. It carries on by itself, in the same conversation, with the
    // turn that was stopped (the user's answer) and the new login.
    await signIn();
    await waitFor(() => seen.length === 2);
    expect(seen[1]).toMatchObject({ auth: `Bearer ${tokenOf()}`, resume: 'sess-1' });
    expect(seen[1].prompt).toContain('C major');
    expect(activityOf(item.id)).toContain('unblocked (its MCP server is signed in): the turn that was stopped starts by itself');
  });

  it('a renewed token is not a different set of servers: a resumed app-server thread keeps its conversation (#366)', async () => {
    const seen: { auth?: string; resume?: string }[] = [];
    await setup('codex', async (o, inner) => {
      seen.push({ auth: (o.mcpServers?.suno as { headers?: Record<string, string> } | undefined)?.headers?.Authorization, resume: o.resume });
      if (seen.length === 1) { await o.tools.report_blocked('which key?'); return { sessionId: 'thread-9', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: 'which key?', tokens: 10 }; }
      return inner.runTurn(o as never);
    });
    await signIn();
    const item = store!.createItem({ title: 'Title song', description: 'x', implementer: 'codex-singer' });
    store!.transition(item.id, 'QUEUED', 'user');
    await engine!.start();
    await waitFor(() => fmOf(item.id).status === 'PLAN_READY');
    await engine!.approvePlan(item.id);
    await waitFor(() => seen.length === 1 && fmOf(item.id).blocked === true);
    expect(fmOf(item.id).agent_sessions?.codex).toMatchObject({ session_id: 'thread-9', mcp: ['suno'] });
    const first = tokenOf();
    age(FRESH_FOR_MS + 1000);
    await engine!.unblock(item.id, 'C major');
    await waitFor(() => seen.length === 2);
    expect(tokenOf()).not.toBe(first);
    expect(seen[1]).toEqual({ auth: `Bearer ${tokenOf()}`, resume: 'thread-9' });
    expect(activityOf(item.id)).not.toContain('starting a fresh');
  });

  it('signing in sends the stopped items on: not under a pause, not one a person has, not while another server is still signed out', async () => {
    const ran: string[] = [];
    await setup('claude', async (o, inner) => { ran.push(o.itemId); return inner.runTurn(o as never); });
    putMcpServer(store!, 'other', { url: provider!.mcp, oauth: true });
    const make = (title: string, implementer: string) => { const i = store!.createItem({ title, description: 'x', implementer }); store!.transition(i.id, 'QUEUED', 'user'); return i.id; };
    const [paused, taken, duet] = [make('Paused song', 'singer'), make('Taken song', 'singer'), make('Duet', 'duo')];
    await engine!.start();
    for (const id of [paused, taken, duet]) { await waitFor(() => fmOf(id).status === 'PLAN_READY'); await engine!.approvePlan(id); }
    await waitFor(() => [paused, taken, duet].every((id) => fmOf(id).blocked_reason === 'mcp_auth'));
    expect(activityOf(duet)).toContain('BLOCKED (mcp_auth): other needs signing in');
    await engine!.takeOver(taken);
    engine!.pause();
    await signIn('suno');
    // Under the pause the stop is cleared and the turn stays saved; nothing starts.
    await waitFor(() => !fmOf(paused).blocked);
    expect(activityOf(paused)).toContain('unblocked (its MCP server is signed in): the turn that was stopped starts by itself once automation is resumed');
    expect(fmOf(paused).op_data?.pending_turn).toBeDefined();
    // A person has this one (taking it over dropped its stop and its saved turn): the sign-in starts nothing for it.
    expect(fmOf(taken).taken_over).toBeTruthy();
    expect(fmOf(taken).op_data?.pending_turn).toBeUndefined();
    // Its model names another server that is still signed out: it stays stopped, and says which.
    expect(fmOf(duet).blocked_reason).toBe('mcp_auth');
    expect(activityOf(duet).split('\n').reverse().find((l) => l.includes('BLOCKED ('))).toContain('BLOCKED (mcp_auth): other needs signing in: Settings → MCP servers (it has not been signed in yet). suno is signed in now');
    await sleep(300);
    expect(ran).toEqual([]);
    engine!.resume();
    await waitFor(() => ran.includes(paused));
    await signIn('other');
    await waitFor(() => ran.includes(duet));
    expect(ran).not.toContain(taken);
  });

  it('signed out under a running Claude turn: its next call is refused in words, uncounted, said once; the turn goes on and the next one stops', async () => {
    const said: string[] = [];
    await setup('claude', async (o) => {
      const call = async () => { const d = await o.onPermission({ tool: 'mcp__suno__make_song', input: {} }); return d.action === 'deny' ? d.message : d.action; };
      said.push(await call());
      const was = tokenOf();
      await signOut(store!, 'suno');
      said.push(await call(), await call(), String(o.mcpRefusal?.('mcp__suno__make_song')), String(o.mcpRefusal?.('mcp__planestro__report_done')));
      // The provider no longer takes what the CLI still holds.
      said.push(String((await fetch(provider!.mcp, { method: 'POST', headers: { authorization: `Bearer ${was}`, 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' })).status));
      // An edit drops a login the same way: signed in again, then its url changed under the turn.
      await signIn();
      said.push(await call());
      putMcpServer(store!, 'suno', { oauth: false });
      said.push(await call());
      await o.tools.report_blocked('the rest needs suno');
      return { sessionId: 'sess-2', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: 'the rest needs suno' };
    });
    await signIn();
    const item = store!.createItem({ title: 'Title song', description: 'x', implementer: 'singer' });
    store!.transition(item.id, 'QUEUED', 'user');
    await engine!.start();
    await waitFor(() => fmOf(item.id).status === 'PLAN_READY');
    await engine!.approvePlan(item.id);
    await waitFor(() => said.length === 8);
    const ended = /^suno's login ended during this turn \(it was signed out \(and revoked at .*\)\)\. It needs signing in again \(Settings → MCP servers\), which only the user can do\. Do not call suno again: finish the work that does not need it, or report_blocked/;
    expect(said[0]).toBe('allow');
    expect(said[1]).toMatch(ended); expect(said[2]).toMatch(ended); expect(said[3]).toMatch(ended);
    expect(said[4]).toBe('undefined');
    expect(said[5]).toBe('401');
    expect(said[6]).toBe('allow');
    expect(said[7]).toContain('it no longer signs in with OAuth');
    // Two calls were made and counted; the refused ones were not. Said once in Activity.
    expect((fmOf(item.id).op_data as { mcp_calls?: Record<string, number> }).mcp_calls).toEqual({ suno: 2 });
    expect(activityOf(item.id).split('suno: its login ended while this turn ran').length - 1).toBe(1);
    expect(activityOf(item.id)).toContain('its calls are refused and not counted, the turn goes on without it');
  });

  it('signed out under a running Codex turn: the bridge makes no request with the old token', async () => {
    const out: string[] = []; let after = -1;
    await setup('codex', async (o) => {
      const bridge = await externalTools(o);
      try {
        out.push(String(await bridge.tools[0].handler({ prompt: 'one' })));
        const was = tokenOf();
        await signOut(store!, 'suno');
        const before = provider!.hits.mcp.length;
        out.push(String(await bridge.tools[0].handler({ prompt: 'two' })), was);
        after = provider!.hits.mcp.length - before;
      } finally { await bridge.close(); }
      await o.tools.report_blocked('the rest needs suno');
      return { sessionId: 'thread-3', subtype: 'success', isError: false, costUsd: 0, numTurns: 1, text: '', blocked: 'the rest needs suno', tokens: 10 };
    });
    await signIn();
    const item = store!.createItem({ title: 'Title song', description: 'x', implementer: 'codex-singer' });
    store!.transition(item.id, 'QUEUED', 'user');
    await engine!.start();
    await waitFor(() => fmOf(item.id).status === 'PLAN_READY');
    await engine!.approvePlan(item.id);
    await waitFor(() => out.length === 3);
    expect(out[0]).toContain('a song, sung with Bearer');
    expect(out[1]).toMatch(/^suno's login ended during this turn \(it was signed out/);
    // Nothing went to the MCP server for the refused call, and nothing at all carries the old token after the revocation.
    expect(after).toBe(0);
    const revokedAt = provider!.hits.mcp.length - after;
    expect(provider!.hits.mcp.slice(revokedAt).filter((h) => h.auth === `Bearer ${out[2]}`)).toEqual([]);
    expect(provider!.hits.calls).toBe(1);
    expect((fmOf(item.id).op_data as { mcp_calls?: Record<string, number> }).mcp_calls).toEqual({ suno: 1 });
  });
});
