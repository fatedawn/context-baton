#!/usr/bin/env node
/**
 * orca-archive-adapter.example.mjs
 *
 * Real zero-dependency Orca rollover & archive adapter for `context-baton watch`
 * (`--on-rollover-cmd` and `--archive-old-cmd`), backed by `scripts/orca-rollover-hook.mjs`.
 *
 * Dry-run safe by default (`ORCA_ARCHIVE_APPLY=1` or `--apply` enables live Orca CLI calls).
 *
 * Usage with `context-baton watch`:
 *   context-baton watch \
 *     --status status.json \
 *     --once --apply \
 *     --require-confirmed-successor \
 *     --on-rollover-cmd node --on-rollover-arg scripts/orca-archive-adapter.example.mjs \
 *     --archive-old-cmd node --archive-old-arg scripts/orca-archive-adapter.example.mjs \
 *     --expected-pid-file expected-pid.json \
 *     --current-pid-file current-pid.json
 *
 * Direct preview usage (strictly read-only):
 *   node scripts/orca-archive-adapter.example.mjs preview-cleanup --worktree tools
 *
 * Fail-closed & history-preservation guarantees (HOST_CONTRACT.md):
 *   - Never physically deletes session records/tombstones.
 *   - Never closes the live active main session, `DEFAULT_PROTECTED_SESSION_IDS`, or active (`working`/`running`/`streaming`) sessions.
 *   - Only closes/archives a retired session and settled subagents AFTER a distinct successor main session
 *     is confirmed launched, healthy, in the matching worktree, and backed by a verified handoff receipt.
 *   - Falls back cleanly to non-destructive `[已归档]` rename + structured `ORCA_CLI_GAPS` reporting when
 *     Orca's CLI lacks `orca chat close` or `orca chat dismiss-failure`.
 */

import { pathToFileURL } from "node:url";
import { main as runOrcaHookMain } from "./orca-rollover-hook.mjs";

const EXPLICIT_MODES = new Set([
  "on-rollover",
  "archive-old",
  "preview-cleanup",
  "cleanup-worktree",
]);

function readSummary(positionalSummary) {
  const raw = positionalSummary || process.env.CONTEXT_BATON_SUMMARY || "{}";
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Infer `on-rollover` vs `archive-old` when `context-baton watch` invokes this adapter
 * with positional `[target, summaryJson]` without an explicit subcommand name.
 */
export function normalizeAdapterArgv(rawArgv = process.argv.slice(2), env = process.env) {
  const args = [...rawArgv];
  const applyFlagIdx = args.indexOf("--apply");
  const hasExplicitApply = applyFlagIdx !== -1 || env.ORCA_ARCHIVE_APPLY === "1";
  if (applyFlagIdx !== -1) {
    args.splice(applyFlagIdx, 1);
  }

  const hasExplicitDryRun = args.includes("--dry-run") || env.CONTEXT_BATON_ORCA_DRY_RUN === "1";
  const shouldDryRun = hasExplicitDryRun || !hasExplicitApply;

  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    return args;
  }

  let normalized;
  if (EXPLICIT_MODES.has(args[0])) {
    normalized = args;
  } else {
    // Invoked by `context-baton watch`: argv is `[...extraFlags, target, summaryJson]`
    const nonFlags = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a.startsWith("--")) {
        if (
          [
            "--orca-exe",
            "--cwd",
            "--agent",
            "--worktree",
            "--session",
            "--superseded-by",
            "--handoff",
            "--run",
            "--terminal",
            "--kind",
            "--title",
            "--next-gen",
            "--mock-agents-file",
            "--mock-worktree-ps-file",
            "--mock-workers-file",
          ].includes(a)
        ) {
          i++;
        }
      } else {
        nonFlags.push(a);
      }
    }
    const target = nonFlags[0] || "";
    const summaryRaw = nonFlags[1] || "";
    const summary = readSummary(summaryRaw);

    const isArchiveCall =
      Boolean(summary.archivedAt) ||
      (Boolean(summary.handoffPath) && target !== summary.handoffPath && !/\.md$/i.test(target));
    const inferredMode = isArchiveCall ? "archive-old" : "on-rollover";
    normalized = [inferredMode, ...args];
  }

  if (shouldDryRun && !normalized.includes("--dry-run")) {
    normalized.push("--dry-run");
  }
  return normalized;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const hookArgv = normalizeAdapterArgv(argv, env);
  return runOrcaHookMain(hookArgv);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`
    );
    process.exitCode = 1;
  }
}
