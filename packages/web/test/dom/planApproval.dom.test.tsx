import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { Config } from '@planestro/shared';
import { ItemPage } from '../../src/pages/Item.tsx';
import { useStore } from '../../src/store.ts';
import { config, installSocket, item, mockApi, state } from './fixture.tsx';

/** A PLAN_READY item for a paid-tool model (#157: the user approves its plan and sets its MCP budget), on its page. */
function open(plan: string, fm: Record<string, unknown> = {}) {
  const paid = Config.parse({ ...config, models: [...config.models, { id: 'sfx', label: 'Sound worker', claude_model: 'x', mcp: ['ElevenLabs'], user_approves_plans: true }] });
  const it = item('TP-1', { status: 'PLAN_READY', awaiting: 'plan_approval', implementer: 'sfx', ...fm });
  it.sections.Plan = plan;
  installSocket(); mockApi({ '/api/items/TP-1/transitions': [] });
  useStore.setState({ state: { ...state([it]), config: paid }, lastOutput: {} });
  render(<MemoryRouter initialEntries={['/items/TP-1']}><Routes><Route path="/items/:id" element={<ItemPage />} /></Routes></MemoryRouter>);
  return { field: screen.getByLabelText('MCP calls this item may make') as HTMLInputElement, approve: screen.getByRole('button', { name: /Approve & implement/ }) as HTMLButtonElement };
}

describe("the plan approval's MCP budget field (#600)", () => {
  it('arrives filled from a budget the plan states as a heading, with Approve enabled (HH-985)', () => {
    const { field, approve } = open('## Steps\n\n1. Generate the takes.\n\n## MCP budget: 8 ElevenLabs calls in all\n\nFour sounds, two tries each.');
    expect(field.value).toBe('8');
    expect(approve.disabled).toBe(false);
    expect(screen.queryByText(/Suggested by the orchestrator/)).toBeNull();
  });

  it('is empty, and Approve waits for a number, when neither the plan nor the orchestrator names one', () => {
    const { field, approve } = open('Generate the takes: a handful of calls.');
    expect(field.value).toBe('');
    expect(approve.disabled).toBe(true);
  });

  it("offers the number the orchestrator's refused approve_plan named when the plan has no line, and says whose it is", () => {
    const { field, approve } = open('Generate the takes: eight calls in all.', { op_data: { mcp_budget_suggested: 8 } });
    expect(field.value).toBe('8');
    expect(approve.disabled).toBe(false);
    expect(screen.getByText(/Suggested by the orchestrator's review/)).toBeTruthy();
  });

  it("the plan's own line comes before the orchestrator's number", () => {
    expect(open('MCP budget: 6', { op_data: { mcp_budget_suggested: 8 } }).field.value).toBe('6');
  });
});
