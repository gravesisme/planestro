import type { ReviewFlag } from '@planestro/shared/view';
import type { ItemView } from '../api.ts';

/** The advisory evaluator's findings on the hand-off (#569): the flags it raised, told apart from the worker's by `by`. */
export const evaluatorFlagsOf = (item: Pick<ItemView, 'frontmatter'>): ReviewFlag[] => (item.frontmatter.review_handoff?.flags ?? []).filter((f) => f.by === 'evaluator');

const RANK = { problem: 0, warn: 1, info: 2 } as const;
const WORD = { problem: 'missing or contradicted', warn: 'narrower or out of scope', info: 'worth a glance' } as const;

/**
 * What the evaluator found when it read the pull request's diff against the item and its plan (#569), above the
 * review: one line per finding, the worst first, each with the file it is about when it is about one. It says how the
 * check stands when there is nothing to list (running, nothing to flag, could not check), and always that it is advice:
 * nothing here holds the merge. Shown while the item is in review, and after its merge when warnings or problems still
 * stood (#634): the merge went ahead, and what stood stays on the page for whoever reads it next.
 */
export function EvaluatorFindings({ item }: { item: ItemView }) {
  const fm = item.frontmatter;
  const ev = fm.evaluation;
  const merged = fm.status === 'MERGED' || fm.status === 'FINISHED';
  if ((fm.status !== 'IN_REVIEW' && !merged) || !ev) return null;
  const flags = [...evaluatorFlagsOf(item)].sort((a, b) => RANK[a.severity ?? 'warn'] - RANK[b.severity ?? 'warn']);
  if (merged && !flags.some((f) => (f.severity ?? 'warn') !== 'info')) return null;
  // A look that was skipped (an empty diff, the item's looks spent) with nothing found earlier has nothing to show.
  if (ev.state === 'skipped' && !flags.length) return null;
  const head = ev.head.slice(0, 7);
  const stands = merged ? `checked ${head} · merged with ${flags.length === 1 ? 'this finding' : 'these findings'} standing`
    : ev.state === 'running' ? `reading ${head}…`
    : ev.state === 'failed' ? `could not check ${head}${ev.reason ? `: ${ev.reason}` : ''}`
    : ev.state === 'skipped' ? `${head} not checked${ev.reason ? `: ${ev.reason}` : ''}`
    : flags.length ? `checked ${head}` : `checked ${head}: nothing to flag${ev.reason ? ` (${ev.reason})` : ''}`;
  const title = flags.length ? `Evaluator · ${flags.length} finding${flags.length === 1 ? '' : 's'}` : ev.state === 'running' ? 'Evaluator · checking' : ev.state === 'done' ? 'Evaluator · nothing to flag' : 'Evaluator';
  return (
    <div className="section evaluator" id="evaluator" data-nav={title}>
      <h2>
        <span>Evaluator{flags.length > 0 && <span className="flag-count"> · {flags.length} finding{flags.length === 1 ? '' : 's'}</span>}</span>
        <span className="small muted" style={{ textTransform: 'none', letterSpacing: 0 }}>a second reader of the diff against the item and its plan · {merged ? 'advisory: the merge did not wait for it' : 'advisory: it never holds the merge'}</span>
      </h2>
      <p className="small muted" style={{ margin: '0 0 6px' }}>{stands}{!merged && ev.state !== 'running' && flags.length > 0 && ev.state !== 'done' ? ' · the findings below are from its last check' : ''}</p>
      {flags.length > 0 && (
        <ul className="flag-reasons evaluator-findings">
          {flags.map((f, i) => (
            <li key={i} className={`sev-${f.severity ?? 'warn'}`}>
              <span className={`tag sev-${f.severity ?? 'warn'}`} title={WORD[f.severity ?? 'warn']}>{f.severity ?? 'warn'}</span>{' '}
              {f.path && <><code>{f.path}</code>: </>}{f.reason}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
