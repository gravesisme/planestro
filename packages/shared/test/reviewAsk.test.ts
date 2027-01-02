import { describe, expect, it } from 'vitest';
import { choiceShapeOf, unfiledChoiceOf } from '../src/reviewAsk.ts';

/** #624: code decides whether a held hand-off reads as a choice nobody filed; the orchestrator reads what the options are. */
describe('a hand-off that reads as a choice', () => {
  it('finds the sentence that puts a choice to the user', () => {
    expect(choiceShapeOf("The designer's art review (Codex Art PR), especially the look_up head choice and the 640×360 composite.")).toMatch(/look_up head choice/);
    expect(choiceShapeOf('Two looks are attached. Pick one: the silhouette or the empty window.')).toBe('Pick one: the silhouette or the empty window.');
    expect(choiceShapeOf('Look-up A versus B: both painted options attached.')).toMatch(/versus/);
    expect(choiceShapeOf('Redrew the lamp with a softer halo. All gates pass.')).toBeUndefined();
    expect(choiceShapeOf("Awaiting the designer's art review.")).toBeUndefined();
  });

  it('only on a pull request held for review with no choice or decision card standing', () => {
    const held = { status: 'IN_REVIEW', skip_merge: true, hold_reason: 'art review', op_data: { done_summary: 'Both options attached for the designer to choose.' } };
    expect(unfiledChoiceOf(held)).toMatch(/to choose/);
    expect(unfiledChoiceOf({ ...held, skip_merge: false })).toBeUndefined();
    expect(unfiledChoiceOf({ ...held, skip_merge: false, awaiting: 'review' })).toMatch(/to choose/);
    expect(unfiledChoiceOf({ ...held, status: 'IN_PROGRESS' })).toBeUndefined();
    expect(unfiledChoiceOf({ ...held, taken_over: {} })).toBeUndefined();
    expect(unfiledChoiceOf({ ...held, review_handoff: { ask: {} } })).toBeUndefined();
    expect(unfiledChoiceOf({ ...held, awaiting_data: { decision: {} } })).toBeUndefined();
    // the open parts are read too
    expect(unfiledChoiceOf({ status: 'IN_REVIEW', skip_merge: true, parts: [{ name: 'Look-up A versus B', state: 'pending' }] })).toMatch(/versus/);
    expect(unfiledChoiceOf({ status: 'IN_REVIEW', skip_merge: true, parts: [{ name: 'Look-up A versus B', state: 'accepted' }] })).toBeUndefined();
  });
});
