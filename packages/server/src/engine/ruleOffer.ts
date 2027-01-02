import type { JournalEntry } from '@planestro/shared';
import { classify, segmentsOf, type CommandClass, type Ruling } from './allowSuggest.ts';
import { allowedByRules, BASE_ALLOWED } from './policy.ts';

/**
 * An allow rule offered to the user once the same kind of command keeps being allowed (#622). HH-1058 parked 45 times
 * on headless Blender in its own worktree; the orchestrator allowed every one, so the user's card, the only place the
 * rule was offered (#108), never showed. Each park ended the turn and cost a wake and a resume.
 *
 * Code decides the offer (invariant 4), from the rulings the journal holds: the rule would have let at least
 * `RULE_OFFER_AFTER` approved requests run without a park, and no request it would have let through was ever denied.
 * It is offered once, as a question to the user (`permission.rule_offered` is the memory), and never applied: only the
 * user adds allow rules.
 */
export const RULE_OFFER_AFTER = 5;
export const RULE_OFFERED = 'permission.rule_offered';

/** Never offered on a count, however often allowed: what installs or fetches, removes, or edits through the shell (`npm ci`, `git rm`, `cp`). */
const NOT_ON_A_COUNT: readonly CommandClass[] = ['network', 'destructive', 'shell-edit'];

export interface RuleOffer { rule: string; shape: string; approvals: number; items: number; examples: string[] }

const allows = (r: Ruling, rules: string[]): boolean => allowedByRules({ tool: 'Bash', input: { command: r.command ?? '' } }, rules, r.worktree);

/**
 * The offer for `rule`, or nothing: it is already a rule, its kind of command installs, removes or edits, it would have
 * saved fewer than `after` parks, or a request of
 * its kind was denied before (a denied request it would have let through, or any denied request that ran this kind of
 * command: the zero-false-allow bar of #169).
 */
export function ruleOfferOf(rulings: Ruling[], rule: string, shape: string, allow: string[], after = RULE_OFFER_AFTER): RuleOffer | undefined {
  const current = allow.map((r) => r.trim()).filter(Boolean);
  if (current.includes(rule) || NOT_ON_A_COUNT.includes(classify(shape.split(' ')))) return undefined;
  const head = shape.split(' ')[0];
  // The rule can only change the ruling on a command that names this kind of command.
  const near = rulings.filter((r) => r.tool === 'Bash' && !r.inexact && (r.command ?? '').includes(head));
  const base = [...new Set([...BASE_ALLOWED.implement, ...current])];
  const withRule = [...base, rule];
  const unlocked = near.filter((r) => r.decision === 'allow' && !allows(r, base) && allows(r, withRule));
  if (unlocked.length < after) return undefined;
  const denied = rulings.filter((r) => r.tool === 'Bash' && r.decision === 'deny' && (r.command ?? '').includes(head));
  if (denied.some((r) => r.inexact || (segmentsOf(r.command ?? '', r.worktree) ?? []).some((s) => s.shape === shape) || (!allows(r, base) && allows(r, withRule)))) return undefined;
  return {
    rule, shape, approvals: unlocked.length, items: new Set(unlocked.map((r) => r.item)).size,
    examples: [...new Set(unlocked.map((r) => (r.command ?? '').replace(/\s+/g, ' ').slice(0, 160)))].slice(-3),
  };
}

/** The question the user is asked, in plain words. */
export function ruleOfferQuestion(o: RuleOffer): { headline: string; summary: string; details: string; recommendation: string } {
  const items = o.items === 1 ? 'one item' : `${o.items} items`;
  return {
    headline: `Let workers run ${o.shape} inside their worktree without asking?`,
    summary: `Workers have asked ${o.approvals} times to run \`${o.shape} …\`, on ${items}, and every request was allowed. Each request ends the worker's turn, wakes the orchestrator and resumes the worker afterwards. The rule below would have let those ${o.approvals} run without a stop.`,
    details: [
      `The rule: \`${o.rule}\``,
      '',
      `It allows this kind of command only inside the item's own worktree. No request it would have let through was ever denied, and no request that ran \`${o.shape}\` was denied.`,
      '',
      'The most recent requests it would have allowed:',
      ...o.examples.map((e) => `- \`${e.replace(/`/g, "'")}\``),
    ].join('\n'),
    recommendation: `Add \`${o.rule}\` to the commands workers may always run. Only you add allow rules: use the button here, or Settings → Workers & permissions. To keep being asked, dismiss this; planestro does not offer this rule again.`,
  };
}

/** The rules already offered, and the question each was offered in. */
export function offeredRules(entries: JournalEntry[]): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  for (const e of entries) if (e.type === RULE_OFFERED && typeof e.data?.rule === 'string') out.set(e.data.rule, typeof e.data.question === 'string' ? e.data.question : undefined);
  return out;
}

/** The rule a question offers, when it is one of these. */
export function ruleOfferedIn(entries: JournalEntry[], question: string): string | undefined {
  for (const [rule, q] of offeredRules(entries)) if (q === question) return rule;
  return undefined;
}
