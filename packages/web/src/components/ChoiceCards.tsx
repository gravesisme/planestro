import { useState } from 'react';
import type { ReviewAsk } from '@planestro/shared/view';
import { api, type ItemView } from '../api.ts';
import { act } from '../store.ts';
import { useSending } from '../sending.ts';
import { Sending } from './Sending.tsx';
import { ImageZoom } from './ReviewImages.tsx';

/** The choice the item's hand-off asks of the user (#624), or undefined. */
export const askOf = (item: Pick<ItemView, 'frontmatter'>): ReviewAsk | undefined => item.frontmatter.review_handoff?.ask;
/** Two options sit side by side, each under its picture; any other number, and the quick view always, is a list. */
export type ChoiceLayout = 'side' | 'list';
export const layoutFor = (ask: Pick<ReviewAsk, 'options'>, compact = false): ChoiceLayout => !compact && ask.options.length === 2 ? 'side' : 'list';

const VIDEO = /\.(mp4|webm|mov)$/i;

/**
 * A choice a hand-off asks of you (#624), on the review brief: the question, and each option as a card with the picture
 * that shows it. The worker files it with its report; one the orchestrator filed from the worker's prose says so. A pick
 * is your answer and nothing more: it goes to the worker's session as a message (with the note, if you wrote one), and
 * the hold stays. Once picked, the card shows the pick and offers nothing until the next hand-off replaces it.
 */
export function ChoiceCards({ item, compact = false, answerable = true }: { item: ItemView; compact?: boolean; answerable?: boolean }) {
  const ask = askOf(item);
  const [zoom, setZoom] = useState<string | null>(null);
  const [text, setText] = useState('');
  // One pick, shown at once; the card stays locked until it goes.
  const { sending, send: once } = useSending(`${item.id}:${ask?.at ?? ''}`);
  if (!ask) return null;
  const layout = layoutFor(ask, compact);
  const open = answerable && !ask.picked;
  const pick = (label: string) => once(label, () => act(() => api.pickReviewChoice(item.id, label, text.trim() || undefined)).then((r) => { if (r) setText(''); return r; }));
  const pictures = (paths: string[] | undefined) => (paths ?? []).map((p) => VIDEO.test(p)
    ? <video key={p} className="choice-pic" src={`/${p}`} controls muted loop playsInline />
    : <button key={p} type="button" className="checker choice-pic" title="Click to zoom" onClick={() => setZoom(`/${p}`)}><img src={`/${p}`} alt={p} /></button>);
  const badges = (o: ReviewAsk['options'][number]) => <>
    {o.recommended && <span className="decision-badge" title={ask.by ? 'The option the worker said it would take' : "The worker's own pick"}>Worker's pick</span>}
    {ask.picked?.label === o.label && <span className="decision-badge picked">Your pick</span>}
    {sending === o.label && <Sending />}
  </>;
  const cls = (o: ReviewAsk['options'][number]) => `${o.recommended && !ask.picked ? ' recommended' : ''}${ask.picked?.label === o.label ? ' chosen' : ''}`;
  return (
    <div className={`choice choice-${layout}`} id="choice">
      <div className="decision-kicker">{ask.picked ? 'You picked' : 'Your choice'} · {ask.options.length} options{ask.by === 'orchestrator' ? ' · written by the orchestrator from the worker\'s hand-off' : ''}</div>
      <h3 className="choice-question">{ask.question}</h3>
      {ask.why && <p className="decision-why">{ask.why}</p>}
      {layout === 'side' ? (
        <div className="choice-grid">
          {ask.options.map((o) => (
            <div key={o.label} className={`choice-card${cls(o)}`}>
              <div className="choice-pics">{pictures(o.paths)}</div>
              <div className="decision-label">{o.label}{badges(o)}</div>
              {o.detail && <div className="decision-desc">{o.detail}</div>}
              {open && <button className={o.recommended ? 'primary' : ''} disabled={sending !== undefined} onClick={() => void pick(o.label)}>Pick {o.label}</button>}
            </div>
          ))}
        </div>
      ) : (
        <div className="decision-options">
          {ask.options.map((o) => (
            <div key={o.label} className={`choice-row${cls(o)}`}>
              {o.paths?.length ? <div className="choice-thumbs">{pictures(o.paths.slice(0, 1))}</div> : null}
              <div className="grow"><div className="decision-label">{o.label}{badges(o)}</div>{o.detail && <div className="decision-desc">{o.detail}</div>}</div>
              {open && <button className={o.recommended ? 'primary' : ''} disabled={sending !== undefined} aria-label={`Pick ${o.label}`} onClick={() => void pick(o.label)}>Pick</button>}
            </div>
          ))}
        </div>
      )}
      {open && <>
        <textarea className="choice-note" aria-label="A note with your pick" placeholder="Optional: a note that goes with your pick" value={text} onChange={(e) => setText(e.target.value)} />
        <p className="small muted" style={{ margin: 0 }}>Your pick goes to the worker, which builds on it and hands the result back; the pull request stays held. None of them? Say what should change under "Send back" below.</p>
      </>}
      {ask.picked && <p className="small muted" style={{ margin: '8px 0 0' }}>Sent to the worker{ask.picked.note ? <> with your note: <i>{ask.picked.note}</i></> : null}. Its next hand-off replaces this.</p>}
      {zoom && <ImageZoom src={zoom} onClose={() => setZoom(null)} />}
    </div>
  );
}
