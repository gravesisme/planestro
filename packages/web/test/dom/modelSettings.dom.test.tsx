import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Config } from '@planestro/shared';
import { ModelsCtl } from '../../src/pages/Settings.tsx';
import { config, state } from './fixture.tsx';

/** Settings → models with a `suno` server on this machine; every write to the API is kept. */
function open(models: Record<string, unknown>[] = []) {
  const cfg = Config.parse({ ...config, models: [...config.models, ...models] });
  const sent: { method: string; path: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ method: init?.method ?? 'GET', path: new URL(String(input), 'http://localhost').pathname, body: init?.body ? JSON.parse(String(init.body)) : {} });
    return new Response(JSON.stringify({ config: cfg }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  const s = state([]);
  render(<ModelsCtl state={{ ...s, config: cfg, local: { ...s.local, mcp_servers: { suno: { url: 'https://mcp.example/suno' } } } } as never} />);
  return sent;
}
const box = (name: RegExp) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
const type = (label: RegExp, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("a model row's plan approval in Settings (#612)", () => {
  it('a new row that takes an MCP server is saved with user_approves_plans', async () => {
    const sent = open();
    fireEvent.click(screen.getByRole('button', { name: 'Add a model' }));
    type(/^Label/, 'Music'); type(/^Id/, 'music'); type(/^Claude model/, 'claude-opus-5-5');
    expect(box(/Only you approve its plans/).checked).toBe(false);
    fireEvent.click(box(/^suno$/));
    expect(box(/Only you approve its plans/).checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ method: 'PUT', path: '/api/config/models/music', body: { id: 'music', mcp: ['suno'], user_approves_plans: true } });
  });

  it('an existing row with a server says the orchestrator may approve, and Edit turns it on', async () => {
    const sent = open([{ id: 'music', label: 'Music', claude_model: 'x', mcp: ['suno'], mcp_calls_per_item: 40 }]);
    expect(screen.getByText(/the orchestrator may approve its plans/)).toBeTruthy();
    expect(screen.queryByText('you approve its plans')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[1]);
    expect(box(/Only you approve its plans/).checked).toBe(false);
    fireEvent.click(box(/Only you approve its plans/));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].body).toMatchObject({ id: 'music', mcp: ['suno'], mcp_calls_per_item: 40, user_approves_plans: true });
  });

  it('a row that has it shows the chip, and a choice to turn it off is not undone by ticking a server', () => {
    open([{ id: 'music', label: 'Music', claude_model: 'x', mcp: ['suno'], user_approves_plans: true }]);
    expect(screen.getByText('you approve its plans')).toBeTruthy();
    expect(screen.queryByText(/the orchestrator may approve its plans/)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[1]);
    fireEvent.click(box(/Only you approve its plans/));
    fireEvent.click(box(/^suno$/)); fireEvent.click(box(/^suno$/));
    expect(box(/Only you approve its plans/).checked).toBe(false);
  });
});
