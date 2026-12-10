/**
 * A hand-off that reads as a choice put to the user, with no options filed (#624). Code decides whether the orchestrator
 * is shown it (invariant 4); what the options are is the orchestrator's reading. The check is loose on purpose: a miss
 * leaves the user reading prose, and a false hit costs one wake that files nothing.
 */
const CHOICE = /\b(?:choice|choices|choose|chooses|pick (?:one|between|from|which)|which (?:one|of)\b|options? (?:for|to|sheet)|either\b.{1,60}\bor\b|versus|vs\.?)(?=\W|$)/i;
const sentencesOf = (text: string) => text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);

/** The sentence of a hand-off that says the user is to choose, or undefined. */
export function choiceShapeOf(text: string): string | undefined {
  const hit = sentencesOf(text).find((s) => CHOICE.test(s));
  return hit ? (hit.length > 300 ? `${hit.slice(0, 300)}…` : hit) : undefined;
}

interface Handed {
  status?: string; skip_merge?: boolean; awaiting?: string; hold_reason?: string; taken_over?: unknown;
  op_data?: Record<string, unknown>; awaiting_data?: Record<string, unknown>;
  parts?: { name: string; state: string; reason?: string }[];
  review_handoff?: { ask?: { picked?: unknown } };
}

/**
 * What a held pull request's hand-off says of a choice when nobody has filed its options: the hold's reason, the
 * worker's summary and its open parts are read. Undefined when it is not held for review, a choice already stands (or a
 * decision card does), or nothing reads as one.
 */
export function unfiledChoiceOf(fm: Handed): string | undefined {
  if (fm.status !== 'IN_REVIEW' || fm.taken_over || !(fm.skip_merge || fm.awaiting === 'review')) return undefined;
  if (fm.review_handoff?.ask || fm.awaiting_data?.decision) return undefined;
  const open = (fm.parts ?? []).filter((p) => p.state !== 'accepted').map((p) => `${p.name}: ${p.reason ?? ''}`);
  return choiceShapeOf([fm.hold_reason ?? '', String(fm.op_data?.done_summary ?? ''), ...open].join('\n'));
}
