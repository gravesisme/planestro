import { decisionOf, heldReasonOf, type Part, type ReviewFlag } from '@planestro/shared/view';
import type { ItemView } from './api.ts';

/**
 * What a held or review-waiting pull request asks a person to look at, gathered from the item as persisted: nothing here
 * asks a model. The hold's reason is the question; the worker's `report_done` summary is what it handed over; the last
 * thing the user sent it says what this round was meant to change; the parts still open and the flags say where to look.
 */
export interface ReviewBrief {
  /** `hold`: the pull request is held (`skip_merge`); `review`: it waits for the user's review (`awaiting: review`). */
  kind: 'hold' | 'review';
  /** What the review is of, in the words the hold was placed with. */
  asked?: string;
  /** The worker's own account of what it handed over (its last `report_done`). */
  summary?: string;
  /** When it handed over. */
  at?: string;
  /** What the user last sent the worker before this hand-off, once a pull request was open: what this round answers. */
  lastNote?: { at: string; actor: string; text: string };
  /** Parts the worker has not had accepted: what is left to look at. */
  open: Part[];
  /** Parts already accepted, by name. */
  accepted: string[];
  /** The advisory evaluator's findings. */
  findings: ReviewFlag[];
  /** The worker is in a turn on it now: what is shown is the hand-off it is revising. */
  revising: boolean;
  /** Whether the answer is given here: not while a decision card asks something else, or the worker is revising. */
  answerable: boolean;
}

/** A line of the Activity log that is the user's word to the worker, and the word itself. */
const NOTE = /^(?:review: changes requested: |message(?: queued)?: |unblocked: )([\s\S]+)$/;
const RANK = { problem: 0, warn: 1, info: 2 } as const;

export function reviewBriefOf(item: Pick<ItemView, 'frontmatter' | 'activity'>): ReviewBrief | undefined {
  const fm = item.frontmatter;
  if (fm.status !== 'IN_REVIEW' || fm.taken_over) return undefined;
  const kind = fm.awaiting === 'review' ? 'review' : fm.skip_merge ? 'hold' : undefined;
  if (!kind) return undefined;
  const at = fm.review_handoff?.at;
  const summary = String(fm.op_data?.done_summary ?? '').trim() || undefined;
  // The newest word from a person between the pull request opening and this hand-off: the round being answered.
  const from = fm.pr_created_at ? Date.parse(fm.pr_created_at) : Number.POSITIVE_INFINITY;
  const until = at ? Date.parse(at) : Number.POSITIVE_INFINITY;
  let lastNote: ReviewBrief['lastNote'];
  for (const e of item.activity) {
    if (e.actor !== 'user' && e.actor !== 'operator') continue;
    const t = Date.parse(e.at);
    const said = NOTE.exec(e.text)?.[1]?.trim();
    if (!said || !(t >= from) || t > until) continue;
    if (!lastNote || t >= Date.parse(lastNote.at)) lastNote = { at: e.at, actor: e.actor, text: said };
  }
  const parts = fm.parts ?? [];
  const revising = fm.op === 'implement_turn';
  return {
    kind,
    ...(heldReasonOf(fm) ? { asked: heldReasonOf(fm) } : {}),
    ...(summary ? { summary } : {}),
    ...(at ? { at } : {}),
    ...(lastNote ? { lastNote } : {}),
    open: parts.filter((p) => p.state !== 'accepted'),
    accepted: parts.filter((p) => p.state === 'accepted').map((p) => p.name),
    findings: (fm.review_handoff?.flags ?? []).filter((f) => f.by === 'evaluator').sort((a, b) => RANK[a.severity ?? 'warn'] - RANK[b.severity ?? 'warn']),
    revising,
    answerable: !revising && !decisionOf(fm),
  };
}
