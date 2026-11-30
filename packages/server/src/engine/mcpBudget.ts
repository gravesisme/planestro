/**
 * The count behind an item's MCP call cap (`mcp_budget`, `mcp_calls_per_item`), and what a failed call does to it (#598,
 * HH-981: 15 calls refused inside the server over a missing folder spent an 18-call budget after 3 real generations).
 * A call is counted when it is let through (`admitMcpCall`), so a crash mid-call leaves it counted; a call the server
 * answered with an error is handed back when its result arrives (`settleMcpCall`). Three things bound that: a server may
 * hand back at most as many calls as the cap itself (one that charges for what it then reports as an error costs twice
 * the budget at worst), a call that ended with no answer (timeout, lost connection, interrupt) may have been charged and
 * stays counted, and after `MCP_FAIL_STREAK` failures in a row the next call is refused once, in words.
 */
export const MCP_FAIL_STREAK = 3;

/** One server's failures on an item (`op_data.mcp_failed[server]`): how many in a row, how many were handed back, how many counted, the last error, and whether the streak's refusal was said. */
export interface McpFailed { streak: number; free: number; counted?: number; error?: string; told?: boolean }
export interface McpCount { calls: Record<string, number>; failed: Record<string, McpFailed> }
/** How one call to a model's server ended, as the port saw it. `lost`: no answer from the server, so nothing says it was not charged. */
export interface McpCallResult { tool: string; ok: boolean; error?: string; lost?: boolean }

/** The count as an item holds it (`op_data.mcp_calls`, `op_data.mcp_failed`). */
export const mcpCountOf = (opData: Record<string, unknown> | undefined): McpCount => ({ calls: { ...(opData?.mcp_calls as Record<string, number> | undefined) }, failed: { ...(opData?.mcp_failed as Record<string, McpFailed> | undefined) } });

/** The server an MCP tool name belongs to (`mcp__<server>__<tool>`). */
export const mcpServerOf = (tool: string): string | undefined => /^mcp__([^_]+(?:_[^_]+)*?)__/.exec(tool)?.[1];

/** A failure that says nothing about the server's side: the request timed out or the connection went, so the call may have been made and charged. */
export const mcpLost = (error: string): boolean => /MCP error -3200[01]\b|timed? ?out|connection closed|stream closed|aborted|interrupted/i.test(error);

const oneLine = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || 'no message';
const n = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;

/** A call about to be made: counted and allowed, or refused in words (the cap is spent, or the last calls all failed). `cap` undefined: no cap. */
export function admitMcpCall(state: McpCount, server: string, cap: number | undefined, capWhat: string): { state: McpCount; deny?: string; activity?: string; changed: boolean } {
  const calls = { ...state.calls, [server]: (state.calls[server] ?? 0) + 1 };
  if (cap !== undefined && calls[server] > cap) {
    // Refused calls are not added up: the count rests one past the cap, which is also what says "spent" only once.
    const first = calls[server] === cap + 1;
    return { state: first ? { ...state, calls } : state, changed: first, ...(first ? { activity: `${server}: the item's ${cap} calls (${capWhat}) are spent; further calls are refused` } : {}),
      deny: cap === 0 ? `Not allowed: no ${server} budget has been approved for this item. Stop and report_blocked saying how many ${server} calls the work needs; the user sets the budget.` : `Not allowed: this item has used its ${cap} ${server} calls (${capWhat}). Finish with what you have, or report_blocked saying how many more you need.` };
  }
  const f = state.failed[server];
  if (f && f.streak >= MCP_FAIL_STREAK && !f.told) {
    return { state: { ...state, failed: { ...state.failed, [server]: { ...f, told: true } } }, changed: true, activity: `${server}: ${f.streak} calls in a row failed (${oneLine(f.error)}); the next one was refused in words`,
      deny: `Not allowed yet: the last ${f.streak} ${server} calls all failed, the last with: ${oneLine(f.error)}. This call was not made and not counted. A call made the same way fails the same way: fix what the error names first (a missing folder, a wrong argument), then call again. This refusal is said once; your next ${server} call goes through.` };
  }
  return { state: { ...state, calls }, changed: true };
}

/** A call that was let through has ended: a failure the server reported is handed back (while it may be), and the worker is told in words. */
export function settleMcpCall(state: McpCount, server: string, r: McpCallResult, cap: number | undefined): { state: McpCount; note?: string; activity?: string; changed: boolean } {
  const f = state.failed[server];
  if (r.ok) {
    if (!f?.streak) return { state, changed: false };
    const { error: _error, told: _told, ...kept } = f;
    return { state: { ...state, failed: { ...state.failed, [server]: { ...kept, streak: 0 } } }, changed: true };
  }
  const used = state.calls[server] ?? 0;
  const left = (count: number) => cap === undefined ? '' : ` (${Math.max(0, cap - count)} of ${cap} left)`;
  if (r.lost) return { state, changed: false, note: `planestro: this ${server} call ended with no answer from the server, so nothing says it was not charged and it counts against the item's calls${left(used)}. Look at what it produced before you call ${server} again.` };
  const streak = (f?.streak ?? 0) + 1;
  const free = cap === undefined || (f?.free ?? 0) < cap;
  // Refused calls rest the count one past the cap (above): a call handed back comes off the cap, not off that mark.
  const now = free ? Math.max(0, Math.min(used, cap ?? used) - 1) : used;
  const next: McpFailed = { ...f, streak, free: (f?.free ?? 0) + (free ? 1 : 0), ...(free ? {} : { counted: (f?.counted ?? 0) + 1 }), error: oneLine(r.error), told: false };
  const row = streak >= 2 ? ` That is ${streak} ${server} calls in a row that failed.` : '';
  const stop = streak >= MCP_FAIL_STREAK ? ` Your next ${server} call is refused once, so that you stop and look.` : '';
  const fix = ` A call made the same way fails the same way: fix what the error names before you call ${server} again, and do not send the rest of a batch into it.`;
  return {
    state: { calls: { ...state.calls, [server]: now }, failed: { ...state.failed, [server]: next } }, changed: true,
    note: free ? `planestro: this ${server} call failed${cap === undefined ? '' : `, so it was not counted against the item's calls${left(now)}`}.${row}${fix}${stop}`
      : `planestro: this ${server} call failed and counts against the item's calls${left(now)}: ${n(next.free, 'failed call')} were already left uncounted, as many as the cap allows.${row}${fix}${stop}`,
    ...(streak === 1 && free ? { activity: `${server}: a call failed (${next.error})${cap === undefined ? '' : `; not counted against the item's ${cap} calls`}` }
      : !free && next.counted === 1 ? { activity: `${server}: a call failed (${next.error}) and is counted: ${n(next.free, 'failed call')} were already left uncounted, as many as the cap allows` } : {}),
  };
}
