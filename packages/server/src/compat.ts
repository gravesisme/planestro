/**
 * Versions of Claude Code and the Agent SDK against which the Phase 0 spike
 * (spikes/sdk-spike.ts, findings in docs/notes/sdk-notes.md) validated every
 * orchestration assumption. planestro compares these against the installed
 * CLI at startup and shows a non-blocking warning when they drift.
 */
export const VALIDATED_CLAUDE_VERSION = '2.1.318';
export const VALIDATED_SDK_VERSION = '0.3.312';
export const VALIDATED_ON = '2026-11-04';
/**
 * The oldest Claude Code that takes its MCP servers in the initialize request, the Agent SDK's default from 0.3.333.
 * An older one named by `claude_bin` would start with none of a model row's MCP servers and say nothing, so its
 * sessions get them on the command line instead (`mcpServersDelivery: 'argv'`) and preflight warns.
 */
export const MIN_CLAUDE_FOR_MCP_INITIALIZE = '2.1.326';

/** The Codex CLI the Codex runner was validated against (spikes/codex-spike.ts, docs/notes/codex-spike.md). */
export const VALIDATED_CODEX_VERSION = '0.154.0';
export const CODEX_VALIDATED_ON = '2026-10-07';
