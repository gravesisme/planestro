import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReviewBrief } from '../../src/components/ReviewBrief.tsx';
import { reviewBriefOf } from '../../src/reviewBrief.ts';
import { useStore } from '../../src/store.ts';
import { item, mockApi, state } from './fixture.tsx';

const att = (name: string) => ({ path: `attachments/TP-1/${name}`, kind: 'managed', added_at: '2026-10-20T10:00:00Z' });
const held = (fm: Record<string, unknown> = {}, activity: { at: string; actor: string; text: string }[] = []) => ({
  ...item('TP-1', {
    status: 'IN_REVIEW', skip_merge: true, hold_waits_on: 'person', hold_reason: 'art review: the lamp and the sky', pr: 7, pr_created_at: '2026-10-20T08:00:00Z',
    attachments: [att('lamp.png')], review_handoff: { at: '2026-10-20T10:00:00Z', attached: ['attachments/TP-1/lamp.png'] },
    op_data: { done_summary: 'Redrew the lamp with a softer halo.', pr_draft: true },
    parts: [{ name: 'lamp', state: 'pending', reason: 'redrawn' }, { name: 'sky', state: 'accepted' }],
    ...fm,
  }, { needs_you: true }),
  activity,
});

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/**
 * A held pull request said only "held: art review": what the worker handed back was in the Activity log, the pictures
 * under the item's settings, and the quick view had neither. The brief gathers them from the item, in both views.
 */
describe('the review brief', () => {
  it('gathers the question, the hand-off, the last note and the open parts from the item', () => {
    const brief = reviewBriefOf(held({}, [
      { at: '2026-10-20T07:00:00Z', actor: 'user', text: 'message: before the pull request, not this round' },
      { at: '2026-10-20T09:00:00Z', actor: 'user', text: 'message: an older note' },
      { at: '2026-10-20T09:30:00Z', actor: 'operator', text: 'unblocked: soften the halo' },
      { at: '2026-10-20T09:40:00Z', actor: 'app', text: 'message: not a person' },
      { at: '2026-10-20T11:00:00Z', actor: 'user', text: 'message: sent after the hand-off' },
    ]))!;
    expect(brief).toMatchObject({ kind: 'hold', asked: 'art review: the lamp and the sky', summary: 'Redrew the lamp with a softer halo.', accepted: ['sky'], answerable: true, revising: false });
    expect(brief.lastNote).toEqual({ at: '2026-10-20T09:30:00Z', actor: 'operator', text: 'soften the halo' });
    expect(brief.open.map((p) => p.name)).toEqual(['lamp']);
  });

  it('is for a held or review-waiting pull request only, and gives no answer while a card asks or the worker revises', () => {
    expect(reviewBriefOf(held({ skip_merge: false, hold_reason: undefined }))).toBeUndefined();
    expect(reviewBriefOf(held({ status: 'IN_PROGRESS' }))).toBeUndefined();
    expect(reviewBriefOf(held({ skip_merge: false, hold_reason: undefined, awaiting: 'review' }))?.kind).toBe('review');
    expect(reviewBriefOf(held({ op: 'implement_turn' }))).toMatchObject({ revising: true, answerable: false });
    expect(reviewBriefOf(held({ awaiting: 'user', awaiting_data: { decision: { question: 'Which lamp?', options: [{ id: 'a', label: 'A' }] } } }))?.answerable).toBe(false);
  });

  it('shows what is asked with the pictures, and sends a note back to the session', async () => {
    const api = mockApi({ '/api/items/TP-1/message': { ok: true } });
    const it1 = held();
    useStore.setState({ state: state([it1]) });
    const { container } = render(<ReviewBrief item={it1} compact />);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('art review: the lamp and the sky');
    expect(screen.getByText('Redrew the lamp with a softer halo.')).toBeTruthy();
    expect(container.querySelector('.review-gallery img')?.getAttribute('src')).toBe('/attachments/TP-1/lamp.png');
    expect(container.querySelector('#hold[data-wait]')).toBeTruthy();
    const send = screen.getByRole('button', { name: 'Send back' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('What should change'), { target: { value: 'warmer light' } });
    fireEvent.click(send);
    await waitFor(() => expect(api.count('/api/items/TP-1/message')).toBe(1));
  });

  it('leaves the answer to the decision card when one is open', () => {
    const it1 = held({ awaiting: 'user', awaiting_data: { decision: { question: 'Which lamp?', options: [{ id: 'a', label: 'A' }] } } });
    useStore.setState({ state: state([it1]) });
    render(<ReviewBrief item={it1} />);
    expect(screen.queryByRole('button', { name: 'Send back' })).toBeNull();
    expect(screen.getByAltText('attachments/TP-1/lamp.png')).toBeTruthy();
  });
});
