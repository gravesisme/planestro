import { useState } from 'react';
import { api, type ItemView } from '../api.ts';
import { act } from '../store.ts';
import { reviewBriefOf } from '../reviewBrief.ts';
import { ActionButton, ActionGroup } from './ActionButton.tsx';
import { GalleryPictures, galleryImagesOf, reviewFlagsOf } from './ReviewImages.tsx';
import { promptReleaseHold } from './WaitShortcut.tsx';
import { ChoiceCards, askOf } from './ChoiceCards.tsx';

const stamp = (at: string) => at.slice(5, 16).replace('T', ' ');
/** Text longer than this is cut to its opening, with the rest one click away. */
const FOLD = 320;

/** A paragraph cut to its opening until asked for: the quick view folds the worker's account, both views a long note. */
function Folded({ text, fold }: { text: string; fold: boolean }) {
  const [whole, setWhole] = useState(false);
  if (!fold || whole || text.length <= FOLD) return <>{text}</>;
  return <>{text.slice(0, FOLD).trimEnd()}… <button type="button" className="link" onClick={() => setWhole(true)}>more</button></>;
}

/** Whether the item has a review brief: the page and the quick view then show it first, with the pictures in it. */
export const hasReviewBrief = (item: Pick<ItemView, 'frontmatter' | 'activity'>) => reviewBriefOf(item) !== undefined;

/**
 * What a held pull request (or one waiting for review) asks of you, in one card at the top of the item page and of the
 * quick view: the question (the hold's reason), what you last sent it, what the worker says it handed back, the parts
 * and findings still open, the hand-off's pictures, and the two answers (let it merge, or send it back with a note).
 * Everything is read from the item; `compact` is the quick view, which also lists the evaluator's findings itself.
 */
export function ReviewBrief({ item, compact = false }: { item: ItemView; compact?: boolean }) {
  const brief = reviewBriefOf(item);
  const [note, setNote] = useState('');
  if (!brief) return null;
  const fm = item.frontmatter;
  const { images, latest } = galleryImagesOf(item);
  const flagCount = reviewFlagsOf(item).length;
  const pictures = images.length > 0 || flagCount > 0;
  const hold = brief.kind === 'hold';
  const last = brief.lastNote;
  const draft = Boolean(fm.op_data?.pr_draft);
  const send = () => act(() => api.message(item.id, note.trim())).then((r) => { if (r) setNote(''); });
  return (
    <div className={`review-brief${compact ? ' compact' : ''}`} id={hold ? 'hold' : 'handoff'} data-nav="Your review" data-wait={hold && brief.answerable && item.derived.needs_you ? true : undefined}>
      <div className="decision-kicker">{brief.revising ? 'Being revised' : 'Your review'} · {item.id}{brief.at ? ` · handed off ${stamp(brief.at)}` : ''}</div>
      <h2 className="review-brief-ask">{brief.asked ?? (hold ? 'Its pull request is held until you release it.' : 'It waits for your review before it merges.')}</h2>
      <ChoiceCards item={item} compact={compact} answerable={brief.answerable} />
      {brief.revising && <p className="small muted">The worker is in a turn on it now; this is the hand-off it is revising, and it comes back to you when that turn ends.</p>}
      <dl className="review-brief-facts">
        {last && <><dt>What you last sent it <span className="muted">· {stamp(last.at)}{last.actor === 'operator' ? ' · relayed' : ''}</span></dt><dd className="review-brief-note"><Folded text={last.text} fold /></dd></>}
        {brief.summary && <><dt>What the worker handed back</dt><dd><Folded text={brief.summary} fold={compact} /></dd></>}
        {(brief.open.length > 0 || brief.accepted.length > 0) && <><dt>Parts</dt><dd>
          {brief.open.length > 0 && <ul className="parts-list">{brief.open.map((p) => <li key={p.name}><span className={`tag ${p.state === 'rejected' ? 'hot' : 'wait'}`}>{p.state === 'pending' ? 'to review' : p.state}</span> <b>{p.name}</b>{p.reason ? <span className="muted"> — {p.reason}</span> : null}</li>)}</ul>}
          {brief.accepted.length > 0 && <div className="small muted">already accepted: {brief.accepted.join(', ')}</div>}
        </dd></>}
        {compact && brief.findings.length > 0 && <><dt>The evaluator's findings <span className="muted">· advisory</span></dt><dd><ul className="flag-reasons">{brief.findings.map((f, i) => <li key={i} className={`sev-${f.severity ?? 'warn'}`}>{f.path && <><code>{f.path}</code>: </>}{f.reason}</li>)}</ul></dd></>}
      </dl>
      {!brief.summary && !pictures && <p className="small muted">The worker left no summary and attached no pictures: read the files it changed{fm.pr ? ` (PR #${fm.pr})` : ''}.</p>}
      {pictures && <>
        <h3 className="review-brief-h">{images.length ? `${askOf(item) ? 'Everything it attached' : latest ? 'What it attached for you' : 'Pictures on the item'} · ${images.length}` : 'Flagged for a look'} {images.length > 0 && flagCount > 0 && <span className="flag-count">· {flagCount} flagged </span>}<span className="small muted">{images.length ? '· click to zoom' : ''}</span></h3>
        <GalleryPictures item={item} />
      </>}
      {brief.answerable && hold && (
        <div className="review-brief-answer">
          <p className="small muted" style={{ margin: 0 }}>{draft ? 'Its pull request is a draft while it is held: approving syncs the branch, runs CI once and merges on green.' : `CI for the pushed head: ${fm.ci_result ?? 'pending'}. Approving sends it through sync and CI, then it merges.`}</p>
          <textarea aria-label="What should change" placeholder="What should change? Sent to the worker, which revises it and hands it back." value={note} onChange={(e) => setNote(e.target.value)} />
          <div className="row"><ActionGroup>
            <ActionButton className="primary" title="Releases the hold: it goes through sync and CI, then merges" working="Releasing…" onAct={() => promptReleaseHold(item.id)}>Approve &amp; merge</ActionButton>
            <span className="grow" />
            <ActionButton className="danger" disabled={!note.trim()} title="Sends your note to its session: it revises on the same pull request, which stays held" working="Sending…" onAct={send}>Send back</ActionButton>
          </ActionGroup></div>
        </div>
      )}
      {brief.answerable && !hold && <p className="small muted" style={{ margin: '8px 0 0' }}>Approve it or request changes under the files below.</p>}
    </div>
  );
}
