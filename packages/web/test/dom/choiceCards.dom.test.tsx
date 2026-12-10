import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReviewBrief } from '../../src/components/ReviewBrief.tsx';
import { layoutFor } from '../../src/components/ChoiceCards.tsx';
import { useStore } from '../../src/store.ts';
import { item, state } from './fixture.tsx';

const pic = (n: string) => `attachments/TP-1/20261020-100000-tmp-${n}`;
const option = (label: string, extra: Record<string, unknown> = {}) => ({ label, detail: `${label} in a line`, paths: [pic(`${label.toLowerCase().replace(/ /g, '_')}.gif`)], ...extra });
const held = (options: unknown[], ask: Record<string, unknown> = {}) => item('TP-1', {
  status: 'IN_REVIEW', skip_merge: true, hold_waits_on: 'person', hold_reason: 'art review',
  review_handoff: { at: '2026-10-20T10:00:00Z', attached: [], ask: { question: 'Which dance?', at: '2026-10-20T10:00:00Z', options, ...ask } },
}, { needs_you: true });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** #624: the options a hand-off asks the user to choose from, as cards with the picture that shows each. */
describe('choice cards on the review brief (#624)', () => {
  it('two options sit side by side on the page; any other number, and the quick view always, is a list', () => {
    expect(layoutFor({ options: [option('A'), option('B')] })).toBe('side');
    expect(layoutFor({ options: [option('A'), option('B'), option('C')] })).toBe('list');
    expect(layoutFor({ options: [option('A'), option('B')] }, true)).toBe('list');
  });

  it('shows each option with its picture, and a pick goes to the engine with the note', async () => {
    const posted: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { posted.push([new URL(String(input), 'http://localhost').pathname, JSON.parse(String(init?.body ?? 'null'))]); return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }); }));
    const it1 = held([option('Dance A'), option('Dance B', { recommended: true })]);
    useStore.setState({ state: state([it1]) });
    const { container } = render(<ReviewBrief item={it1} />);
    expect(container.querySelector('.choice-side .choice-question')?.textContent).toBe('Which dance?');
    expect([...container.querySelectorAll('.choice-card img')].map((i) => i.getAttribute('src'))).toEqual([`/${pic('dance_a.gif')}`, `/${pic('dance_b.gif')}`]);
    expect(container.querySelector('.choice-card.recommended')?.textContent).toContain("Worker's pick");
    fireEvent.change(screen.getByLabelText('A note with your pick'), { target: { value: 'slower' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pick Dance B' }));
    await waitFor(() => expect(posted[0]).toEqual(['/api/items/TP-1/review/pick', { label: 'Dance B', note: 'slower' }]));
    // the brief's own answers stay: none of them is still an answer
    expect(screen.getByRole('button', { name: 'Send back' })).toBeTruthy();
  });

  it('says who wrote it when the orchestrator did, and offers nothing once picked', () => {
    const it1 = held([option('A'), option('B'), option('C')], { by: 'orchestrator', picked: { label: 'B', at: '2026-10-20T11:00:00Z', note: 'warmer' } });
    useStore.setState({ state: state([it1]) });
    const { container } = render(<ReviewBrief item={it1} compact />);
    expect(container.querySelector('.choice-list .decision-kicker')?.textContent).toMatch(/You picked · 3 options · written by the orchestrator/);
    expect(container.querySelector('.choice-row.chosen')?.textContent).toContain('Your pick');
    expect(screen.queryByRole('button', { name: /^Pick/ })).toBeNull();
    expect(container.querySelector('.choice')?.textContent).toContain('warmer');
  });
});
