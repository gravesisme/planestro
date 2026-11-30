import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort, DryRunClaudePort, DryRunCodexPort } from '../src/engine/dryrun-ports.ts';
import type { AgentPort, AgentTurnOptions, Ports, TurnOptions, TurnResult } from '../src/engine/ports.ts';
import { McpSignIns, mcpOAuthRoutes, FRESH_FOR_MS } from '../src/mcpOAuth.ts';
import { putMcpServer } from '../src/mcpServers.ts';
import { blockHelp } from '@planestro/shared';
import { makeFixture, sleep } from './helpers.ts';
import { fakeProvider, type FakeProvider } from './fakeOAuth.ts';

let store: DataStore | undefined; let engine: LiveEngine | undefined; let provider: FakeProvider | undefined;
afterEach(async () => { await engine?.stop(); store?.close(); await provider?.close(); store = undefined; engine = undefined; provider = undefined; });

const MODELS = `models:
  - { id: singer, label: Song worker, runner: claude, claude_model: x, mcp: [suno], mcp_calls_per_item: 5 }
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
async function signIn() {
  const app = new Hono();
  mcpOAuthRoutes(app, store!, new McpSignIns(store!), { host: '127.0.0.1', port: 4300 });
  const { url } = await (await app.request('/api/config/mcp-servers/suno/sign-in', { method: 'POST' })).json() as { url: string };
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
    const seen: { auth?: string; logins: string[]; resume?: string }[] = [];
    await setup('claude', async (o, inner) => {
      const spec = o.mcpServers?.suno as { headers?: Record<string, string> } | undefined;
      seen.push({ auth: spec?.headers?.Authorization, logins: Object.keys(o.mcpLogins ?? {}), resume: o.resume });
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
    // Signed in again and unblocked: it carries on, in the same conversation, with the new login.
    await signIn();
    await engine!.unblock(item.id, 'C major');
    await waitFor(() => seen.length === 2);
    expect(seen[1]).toMatchObject({ auth: `Bearer ${tokenOf()}`, resume: 'sess-1' });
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
});
