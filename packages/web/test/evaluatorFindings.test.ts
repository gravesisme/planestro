import { describe, it, expect } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EvaluatorFindings } from '../src/components/EvaluatorFindings.tsx';

/**
 * #634: the evaluator's findings were shown only while the item was in review, so a warning on a pull request nothing
 * held was gone from the page the moment it merged. Warnings and problems that stood at the merge stay; `info` alone,
 * or nothing, shows no panel on a merged item.
 */
const item = (status: string, flags: any[]) => ({ frontmatter: { status, evaluation: { head: 'abcdef1234', patch: 'p', state: 'done', at: 't', attempts: 1, runs: 1 }, review_handoff: { at: 't', attached: [], flags } } }) as any;
const html = (i: any) => renderToStaticMarkup(createElement(EvaluatorFindings, { item: i }));
const warn = { reason: 'The plan said the assert stays at 1.25; the diff lowers it to 1.2.', path: 'tests/feedback.gd', by: 'evaluator' };

describe('the evaluator\'s findings stay on a merged item (#634)', () => {
  it('in review: as before', () => {
    const out = html(item('IN_REVIEW', [warn]));
    expect(out).toContain('checked abcdef1');
    expect(out).toContain('it never holds the merge');
  });
  it.each(['MERGED', 'FINISHED'])('%s with a warning standing: listed, and said to have merged with it', (status) => {
    const out = html(item(status, [warn, { reason: 'worker flag', path: 'a.png' }]));
    expect(out).toContain('merged with this finding standing');
    expect(out).toContain('the merge did not wait for it');
    expect(out).toContain('tests/feedback.gd');
    expect(out).not.toContain('worker flag');
  });
  it('merged with only info, or nothing: no panel; nor in any other status', () => {
    expect(html(item('MERGED', [{ reason: 'a glance', severity: 'info', by: 'evaluator' }]))).toBe('');
    expect(html(item('FINISHED', []))).toBe('');
    expect(html(item('ICEBOX', [warn]))).toBe('');
  });
});
