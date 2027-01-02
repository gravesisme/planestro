import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { MIN_CLAUDE_FOR_MCP_INITIALIZE } from '../../compat.ts';

/** The Claude Code version the Agent SDK bundles and runs when no executable is named. */
export function bundledClaudeVersion(): string | undefined {
  try {
    const entry = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
    return JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8')).claudeCodeVersion;
  } catch { return undefined; }
}

/** `a` is newer than `b`, comparing dotted numbers (2.1.281 > 2.1.251). */
export function newerVersion(a: string, b: string): boolean {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] ?? 0) - (pb[i] ?? 0); if (d) return d > 0; }
  return false;
}

/** `legacyMcp`: the binary predates MCP servers in the initialize request, so they go on its command line. */
export interface ClaudeBinChoice { bin?: string; version?: string; why: string; legacyMcp?: boolean }
/** The version a `--version` line names (`2.1.353 (Claude Code)`), or undefined. */
export const claudeVersionIn = (line: string): string | undefined => /\b\d+\.\d+\.\d+\b/.exec(line)?.[0];
/** Whether this Claude Code is too old for the SDK's default way of handing over MCP servers. An unknown version is not. */
export const predatesMcpInitialize = (version: string | undefined): boolean => Boolean(version) && newerVersion(MIN_CLAUDE_FOR_MCP_INITIALIZE, version!);
const versionAt = (path: string): string | undefined => { try { return claudeVersionIn(execFileSync(path, ['--version'], { encoding: 'utf8' })); } catch { return undefined; } };
type Probe = () => { path: string; version: string } | undefined;

/** `claude` on PATH, with its version. */
const probePath: Probe = () => {
  try {
    const path = execFileSync('/bin/sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim();
    const version = execFileSync(path, ['--version'], { encoding: 'utf8' }).trim().split(' ')[0];
    return path && version ? { path, version } : undefined;
  } catch { return undefined; }
};

/**
 * Which Claude Code the sessions run. A `claude_bin` in planestro.local.yml wins (`bundled` forces the
 * SDK's own). Otherwise the installed `claude` is used when it is newer than the one the SDK bundles:
 * a new model needs a new CLI, and the bundled 2.1.251 refused one with "API Error: 400 … version
 * 2.1.280 or newer is required" while 2.1.280 sat on PATH (dogfood p4).
 */
export function resolveClaudeBin(configured: string | undefined, bundled = bundledClaudeVersion(), probe: Probe = probePath, versionOf: (path: string) => string | undefined = versionAt): ClaudeBinChoice {
  if (configured === 'bundled') return { version: bundled, why: `the SDK's bundled Claude Code ${bundled ?? '(unknown version)'} (claude_bin: bundled)` };
  if (configured) {
    const version = versionOf(configured);
    return predatesMcpInitialize(version)
      ? { bin: configured, version, legacyMcp: true, why: `${configured} (claude_bin), Claude Code ${version}: older than ${MIN_CLAUDE_FOR_MCP_INITIALIZE}, so MCP servers go on its command line; update it, or set claude_bin: bundled` }
      : { bin: configured, ...(version ? { version } : {}), why: `${configured} (claude_bin)` };
  }
  const installed = probe();
  if (installed && bundled && newerVersion(installed.version, bundled)) return { bin: installed.path, version: installed.version, why: `the installed Claude Code ${installed.version} at ${installed.path}, newer than the SDK's bundled ${bundled}` };
  return { version: bundled, why: `the SDK's bundled Claude Code ${bundled ?? '(unknown version)'}${installed ? ` (the installed ${installed.version} is not newer)` : ''}` };
}
