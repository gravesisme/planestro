import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DataStore } from '../src/store/DataStore.ts';
import { LiveEngine } from '../src/engine/LiveEngine.ts';
import { FakeWorld, DryRunGitPort, DryRunGhPort, DryRunProcPort, DryRunClaudePort } from '../src/engine/dryrun-ports.ts';
import { operatorServer } from '../src/routes/mcp.ts';
import { releaseChanges } from '../src/routes/views.ts';
import type { Ports } from '../src/engine/ports.ts';
import { makeFixture } from './helpers.ts';

// #640: an operator session reads and edits release pages through the endpoint, not the HTTP API or the files: reads
// always, edits with allow_writes, a release marked released or cancelled only with allow_decisions and the user's word.

let store: DataStore | undefined; let engine: LiveEngine | undefined; let client: Client | undefined;
afterEach(async () => { await client?.close(); await engine?.stop(); store?.close(); store = undefined; engine = undefined; client = undefined; });

const SECTIONS = [{ title: 'Notes' }, { title: 'Subtitle', max_chars: 30, carry: true }, { title: 'Keywords', max_chars: 20, carry: true, hint: 'Comma separated' }];
async function setup(opts: { writes?: boolean; decisions?: boolean } = {}) {
  const { dataDir } = makeFixture();
  store = await DataStore.open(dataDir, { emit: () => {} });
  const world = new FakeWorld(() => {}, { 'origin/trunk': 'f'.repeat(40) });
  const ports: Ports = { mode: 'dry-run', git: new DryRunGitPort(world), gh: new DryRunGhPort(world), proc: new DryRunProcPort(world), agents: { claude: new DryRunClaudePort(world) } };
  engine = new LiveEngine(store, ports, () => {}, { sleep: async () => {}, tickMs: 50 });
  mkdirSync(join(store.codeRepoPath(), '.git', 'info'), { recursive: true });
  store.updateConfig((d) => { d.setIn(['releases', 'sections'], SECTIONS); if (opts.writes) d.setIn(['operator_mcp', 'allow_writes'], true); if (opts.decisions) d.setIn(['operator_mcp', 'allow_decisions'], true); });
  store.createRelease({ version: '1.7.0', title: 'Caves' });
  store.editRelease('1.7.0', { sections: { Subtitle: 'Dig deeper', Keywords: 'caves, digging' } });
  store.createRelease({ version: '1.8.0' }); // Subtitle and Keywords start as 1.7.0's
  const [a, b] = InMemoryTransport.createLinkedPair();
  await operatorServer(store, engine).connect(a);
  client = new Client({ name: 'operator-test', version: '1' });
  await client.connect(b);
  return { store, c: client };
}
const text = (r: any) => JSON.parse(r.content[0].text);
const call = async (c: Client, name: string, args: Record<string, unknown>) => { const r: any = await c.callTool({ name, arguments: args }); return { ...text(r), failed: r.isError === true }; };
const section = (s: DataStore, v: string, title: string) => s.requireRelease(v).file.sections.find((x) => x.title === title)?.body ?? '';

describe('operator MCP release pages (#640)', () => {
  it('reads are always offered: the list, and one release with each section, its count, limit and whether it carries forward', async () => {
    const { c } = await setup();
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['list_releases', 'get_release']));
    expect(names).not.toContain('edit_release');
    const list = text(await c.callTool({ name: 'list_releases', arguments: {} }));
    expect(list.map((r: any) => r.version).sort()).toEqual(['1.7.0', '1.8.0']);
    expect(list.find((r: any) => r.version === '1.7.0')).toMatchObject({ title: 'Caves', status: 'planned', items: 0, planned: 0 });
    const one = text(await c.callTool({ name: 'get_release', arguments: { version: '1.8.0' } }));
    expect(one.sections).toEqual([
      { name: 'Notes', text: '', chars: 0, carries_forward: false },
      { name: 'Subtitle', text: 'Dig deeper', chars: 10, max_chars: 30, carries_forward: true },
      { name: 'Keywords', text: 'caves, digging', chars: 14, max_chars: 20, carries_forward: true, hint: 'Comma separated' },
    ]);
    expect((await c.callTool({ name: 'get_release', arguments: { version: '9.9.9' } }) as any).isError).toBe(true);
    await expect(c.callTool({ name: 'edit_release', arguments: { version: '1.8.0', title: 'x' } })).resolves.toMatchObject({ isError: true });
  });

  it('edit_release replaces the sections it is given, leaves the rest, says what carries forward, and is recorded as the operator', async () => {
    const { store, c } = await setup({ writes: true });
    const r = await call(c, 'edit_release', { version: '1.8.0', title: 'Lava', date: '2027-01-15', sections: { Subtitle: 'Mind the lava', Notes: '- New lava caves' } });
    expect(r.failed).toBe(false);
    expect(r.said).toBe('changed title, date, "Subtitle" and "Notes"; "Subtitle" carries forward: the next release created starts with this text');
    expect(r.release).toMatchObject({ version: '1.8.0', title: 'Lava', date: '2027-01-15', status: 'planned' });
    expect(section(store, '1.8.0', 'Subtitle')).toBe('Mind the lava');
    expect(section(store, '1.8.0', 'Keywords')).toBe('caves, digging'); // not given, not touched
    expect(section(store, '1.7.0', 'Subtitle')).toBe('Dig deeper'); // an older release keeps its own text
    // The page's change list says who: the user's own edits before it, the operator's on top.
    const changes = releaseChanges(store, '1.8.0');
    expect(changes[0]).toMatchObject({ actor: 'operator', fields: ['title', 'date'], sections: ['Subtitle', 'Notes'] });
    expect(changes.at(-1)).toMatchObject({ actor: 'user', created: true });
    expect(store.journal.read({ type: 'operator_mcp.action' }).at(-1)!.data).toMatchObject({ tool: 'edit_release', version: '1.8.0', sections: ['Subtitle', 'Notes'] });
    // The same text again changes nothing and records nothing.
    const again = await call(c, 'edit_release', { version: '1.8.0', sections: { Subtitle: 'Mind the lava' } });
    expect(again.said).toMatch(/^nothing to change/);
    expect(releaseChanges(store, '1.8.0')).toHaveLength(changes.length);
  });

  it('a text over its section\'s limit, or a section the release does not have, is refused whole: nothing is changed', async () => {
    const { store, c } = await setup({ writes: true });
    const over = await call(c, 'edit_release', { version: '1.8.0', title: 'Lava', sections: { Notes: 'fine', Keywords: 'caves, digging, lava, heat' } });
    expect(over.failed).toBe(true);
    expect(over.error).toBe('"Keywords" is 26 characters, over its limit of 20: nothing was changed');
    expect(section(store, '1.8.0', 'Notes')).toBe('');
    expect(store.requireRelease('1.8.0').file.frontmatter.title).toBeUndefined();
    const unknown = await call(c, 'edit_release', { version: '1.8.0', sections: { keywords: 'caves' } });
    expect(unknown.error).toBe('1.8.0 has no section "keywords": its sections are "Notes", "Subtitle" and "Keywords" (names are exact); nothing was changed');
    expect(JSON.stringify(await call(c, 'edit_release', { version: '1.8.0', date: 'next week' }))).toContain('date: YYYY-MM-DD');
  });

  it('marking a release released or cancelled is the user\'s decision: allow_decisions and their word; submitted is a plain edit', async () => {
    const plain = await setup({ writes: true });
    expect((await call(plain.c, 'edit_release', { version: '1.8.0', status: 'submitted' })).release.status).toBe('submitted');
    const refused = await call(plain.c, 'edit_release', { version: '1.8.0', status: 'released', word: 'it is live' });
    expect(JSON.stringify(refused)).toMatch(/marking a release released is the user's decision: from here it needs operator_mcp\.allow_decisions; it is off/);
    expect(plain.store.requireRelease('1.8.0').file.frontmatter.status).toBe('submitted');
    await client?.close(); await engine?.stop(); plain.store.close();
    const { store, c } = await setup({ writes: true, decisions: true });
    expect(JSON.stringify(await call(c, 'edit_release', { version: '1.8.0', status: 'cancelled' }))).toMatch(/pass their own words as `word`; nothing was changed/);
    const done = await call(c, 'edit_release', { version: '1.8.0', status: 'released', word: '1.8.0 went live this morning' });
    expect(done.release.status).toBe('released');
    expect(done.release.date).toMatch(/^\d{4}-\d{2}-\d{2}$/); // the day it shipped, as the page sets it
    expect(store.journal.read({ type: 'operator_mcp.action' }).at(-1)!.data).toMatchObject({ tool: 'edit_release', fields: ['status'], word: '1.8.0 went live this morning' });
  });
});
