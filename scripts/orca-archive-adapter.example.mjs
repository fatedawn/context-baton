#!/usr/bin/env node
/**
 * orca-archive-adapter.example.mjs
 *
 * Zero-dependency reference host adapter for `context-baton watch --archive-old-cmd`.
 *
 * Usage (dry-run safe by default):
 *   context-baton watch \
 *     --status status.json \
 *     --once --apply \
 *     --on-rollover-cmd node --on-rollover-arg scripts/orca-archive-adapter.example.mjs \
 *     --archive-old-cmd node --archive-old-arg scripts/orca-archive-adapter.example.mjs \
 *     --expected-pid-file expected-pid.json \
 *     --current-pid-file current-pid.json
 *
 * Environment / argv contract provided by `context-baton`:
 *   - argv[2]: sessionId (for archive-old) or handoffPath (for on-rollover)
 *   - argv[3]: single-line JSON summary payload (optional)
 *   - env.CONTEXT_BATON_SUMMARY: same JSON summary payload:
 *       {
 *         title,          // Redacted session title
 *         supersededBy,   // Successor session id (if known)
 *         batonId,        // Trusted-core baton id (if known)
 *         generation,     // Current generation integer (if known)
 *         handoffPath,    // Path to scrubbed 6-section handoff markdown
 *         decisionCount,  // Number of recorded decisions
 *         archivedAt      // ISO timestamp when archive gate cleared
 *       }
 *
 * Set ORCA_ARCHIVE_APPLY=1 in your own host wrapper only after wiring your
 * local session-rename / archive IPC call (this example performs zero network
 * calls and zero destructive operations).
 */

function readSummary() {
  const raw = process.env.CONTEXT_BATON_SUMMARY || process.argv[3] || "{}";
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function formatArchivedTitle(summary, sessionId) {
  const baseTitle = String(summary.title || sessionId || "session").trim();
  const nextGen =
    Number.isFinite(Number(summary.generation)) && Number(summary.generation) > 0
      ? Number(summary.generation) + 1
      : null;
  const tag = nextGen !== null ? `[DONE → gen ${nextGen}]` : "[DONE]";
  return baseTitle.startsWith("[DONE") ? baseTitle : `${tag} ${baseTitle}`;
}

const target = process.argv[2] || "";
const summary = readSummary();
const apply = process.env.ORCA_ARCHIVE_APPLY === "1";
const taggedTitle = formatArchivedTitle(summary, target);

const plan = {
  ok: true,
  dryRun: !apply,
  target,
  taggedTitle,
  supersededBy: summary.supersededBy ?? null,
  batonId: summary.batonId ?? null,
  generation: summary.generation ?? null,
  handoffPath: summary.handoffPath ?? null,
  decisionCount: Number.isFinite(Number(summary.decisionCount)) ? Number(summary.decisionCount) : 0,
  archivedAt: summary.archivedAt ?? null,
  actions: [
    `rename_session("${target}", "${taggedTitle}")`,
    "archive_and_collapse_sidebar_entry",
  ],
};

// In your host integration, replace this console output with your local
// Orca / IDE sidebar IPC call when `apply === true`.
process.stdout.write(`${JSON.stringify(plan)}\n`);
