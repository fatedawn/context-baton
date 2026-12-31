import fs from "node:fs";
import path from "node:path";
import {
  ERROR_CODES,
  STATE_DIR_NAME,
  TrustedCoreError,
  loadAndVerifyBaton,
  normalizeScope,
  readRedactionAllowlist,
  redactSecretsAndPii,
} from "./trusted-core.mjs";

export const HOOK_EVENT_NAME = "SessionStart";
export const DEFAULT_MAX_CONTEXT_CHARS = 8000;

const STATE_INDICATOR_FILES = Object.freeze([
  "CURRENT.md",
  "owner.lock",
  "PREV.md",
  "pending-handoff.json",
  ".owner-transaction.json",
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSymlinkPath(filePath) {
  try {
    return Boolean(fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink());
  } catch {
    return false;
  }
}

function truncateCodepointSafe(text, maxChars) {
  const limit = Math.max(0, Number(maxChars) || 0);
  if (text.length <= limit) return { text, truncated: false };
  const suffix = "\n...[truncated to SessionStart budget; inspect .context-baton/CURRENT.md]";
  if (limit <= suffix.length) {
    let out = "";
    for (const ch of text) {
      if (out.length + ch.length > limit) break;
      out += ch;
    }
    return { text: out, truncated: true };
  }
  const budget = limit - suffix.length;
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > budget) break;
    out += ch;
  }
  return { text: out.trimEnd() + suffix, truncated: true };
}

/**
 * Validate a Codex / Claude Code compatible hooks.json document for SessionStart wiring.
 */
export function validateHooksConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) {
    return { ok: false, errors: ["Root hooks.json payload must be a JSON object."] };
  }
  if (!isPlainObject(config.hooks)) {
    return { ok: false, errors: ["Missing required top-level \"hooks\" object."] };
  }
  const sessionStart = config.hooks[HOOK_EVENT_NAME];
  if (!Array.isArray(sessionStart) || sessionStart.length === 0) {
    errors.push(`hooks.${HOOK_EVENT_NAME} must be a non-empty array.`);
    return { ok: false, errors };
  }

  for (let i = 0; i < sessionStart.length; i++) {
    const entry = sessionStart[i];
    if (!isPlainObject(entry)) {
      errors.push(`hooks.${HOOK_EVENT_NAME}[${i}] must be an object.`);
      continue;
    }
    if (entry.matcher !== undefined) {
      if (typeof entry.matcher !== "string" || entry.matcher.trim() === "") {
        errors.push(`hooks.${HOOK_EVENT_NAME}[${i}].matcher must be a non-empty string when provided.`);
      } else {
        try {
          new RegExp(entry.matcher);
        } catch {
          errors.push(`hooks.${HOOK_EVENT_NAME}[${i}].matcher must be a valid regular expression.`);
        }
      }
    }
    if (!Array.isArray(entry.hooks) || entry.hooks.length === 0) {
      errors.push(`hooks.${HOOK_EVENT_NAME}[${i}].hooks must be a non-empty array.`);
      continue;
    }
    for (let j = 0; j < entry.hooks.length; j++) {
      const handler = entry.hooks[j];
      const prefix = `hooks.${HOOK_EVENT_NAME}[${i}].hooks[${j}]`;
      if (!isPlainObject(handler)) {
        errors.push(`${prefix} must be an object.`);
        continue;
      }
      if (handler.type !== "command") {
        errors.push(`${prefix}.type must be "command".`);
      }
      if (typeof handler.command !== "string" || handler.command.trim() === "") {
        errors.push(`${prefix}.command must be a non-empty string.`);
      } else if (/auth\.json/i.test(handler.command)) {
        errors.push(`${prefix}.command must never reference auth.json.`);
      }
      if (
        handler.timeout !== undefined &&
        (typeof handler.timeout !== "number" || !Number.isFinite(handler.timeout) || handler.timeout <= 0)
      ) {
        errors.push(`${prefix}.timeout must be a positive number when provided.`);
      }
      if (
        handler.statusMessage !== undefined &&
        (typeof handler.statusMessage !== "string" || handler.statusMessage.trim() === "")
      ) {
        errors.push(`${prefix}.statusMessage must be a non-empty string when provided.`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Safely parse a SessionStart stdin JSON payload without throwing on empty or malformed input.
 */
export function parseSessionStartPayload(rawInput) {
  if (typeof rawInput !== "string" || rawInput.trim() === "") {
    return {};
  }
  try {
    const parsed = JSON.parse(rawInput);
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function buildHookOutput(additionalContext) {
  return {
    hookSpecificOutput: {
      hookEventName: HOOK_EVENT_NAME,
      additionalContext,
    },
  };
}

function scopeFlagSuffix(scope) {
  return scope ? ` --scope ${scope}` : "";
}

function relativeStatePrefix(scope) {
  return scope ? `${STATE_DIR_NAME}/scopes/${scope}` : STATE_DIR_NAME;
}

function formatVerifiedContext({ baton, owner, liveRepo, pending, stateDir, scope, sessionId }) {
  const relDir = relativeStatePrefix(scope);
  const scopeSuffix = scopeFlagSuffix(scope);
  const lines = [
    `[context-baton] Verified active handoff recovered (baton=${baton.baton_id}, gen=${baton.generation})`,
    `- Active session: ${owner.active_session_id}${scope ? ` | Scope: ${scope}` : ""}`,
    `- Repo anchor: branch=${liveRepo.branch}${liveRepo.head_sha ? ` | head=${liveRepo.head_sha}` : ""} | worktree=${liveRepo.isClean ? "clean" : "dirty"}`,
    `- Locked PRD: version=${baton.prd.version} | sha256=${baton.prd.sha256}`,
    "",
    "## 1. Uncompressed Hard Constraints",
    ...baton.sections.hard_constraints.map((item) => `- ${item}`),
    "",
    "## 2. Verified Facts",
    ...(baton.sections.verified.length > 0
      ? baton.sections.verified.map(
          (v) =>
            `- ${v.claim} [evidence: ${v.evidence.type} | ${v.evidence.ref}${
              v.evidence.summary ? ` | ${v.evidence.summary}` : ""
            }]`
        )
      : ["- None recorded yet."]),
    "",
    "## 3. Failed Attempts & Pitfalls",
    ...(baton.sections.failed_attempts.length > 0
      ? baton.sections.failed_attempts.map((item) => `- ${item}`)
      : ["- None recorded."]),
    "",
    "## 4. Single Explicit Next Step",
    baton.sections.next_step,
  ];

  if (pending) {
    const matchesCurrent =
      typeof sessionId === "string" &&
      sessionId.trim() !== "" &&
      sessionId.trim() === pending.to_session_id;
    lines.push(
      "",
      "## Pending Handoff Staged (Not Yet Acknowledged)",
      `- baton_id=${pending.baton_id} | generation=${pending.generation} | ${pending.from_session_id} -> ${pending.to_session_id}`,
      `- prd_hash=${pending.prd_hash}${pending.expires_at ? ` | expires_at=${pending.expires_at}` : ""}`,
      ...(matchesCurrent
        ? ["- Current session_id matches the staged successor."]
        : []),
      `- Ownership transfers only on explicit ack: \`context-baton baton ack --session ${pending.to_session_id} --baton ${pending.baton_id} --generation ${pending.generation} --prd-hash ${pending.prd_hash}${scopeSuffix}${pending.worktree_sha256 ? " --allow-dirty" : ""}\``
    );
  }

  const pointers = [];
  if (fs.existsSync(path.join(stateDir, "PRD.md"))) {
    pointers.push(`\`${relDir}/PRD.md\` (locked PRD anchor)`);
  }
  if (fs.existsSync(path.join(stateDir, "DECISIONS.md"))) {
    pointers.push(`\`${relDir}/DECISIONS.md\` (\`context-baton decision-list${scopeSuffix}\`)`);
  }
  if (fs.existsSync(path.join(stateDir, "TRANSCRIPT.jsonl"))) {
    pointers.push(
      `\`${relDir}/TRANSCRIPT.jsonl\` (on-demand only: \`context-baton transcript-search --query "<term>"${scopeSuffix}\`)`
    );
  }
  if (pointers.length > 0) {
    lines.push("", "On-demand state pointers (not dumped in full):", ...pointers.map((p) => `- ${p}`));
  }

  return lines.join("\n");
}

function formatRecoveryWarning({ code, message, details = {}, scope = null, stateDir = null }) {
  const scopeSuffix = scopeFlagSuffix(scope);
  const relDir = relativeStatePrefix(scope);
  const lines = [
    `[context-baton] Fail-closed recovery notice (${code})`,
    `- Active baton was NOT auto-trusted: ${message}`,
  ];

  if (code === ERROR_CODES.FINGERPRINT_MISMATCH && details.recoverable && Array.isArray(details.warnings)) {
    lines.push("- Detected checkout drift:");
    for (const w of details.warnings) {
      lines.push(`  - ${w.field}: expected=${String(w.expected ?? "null")} actual=${String(w.actual ?? "null")}`);
    }
    lines.push(
      `- Next action: inspect drift with \`context-baton baton verify${scopeSuffix}\` and run \`context-baton baton reanchor${scopeSuffix}\` if the move/branch change is intentional.`
    );
  } else if (code === ERROR_CODES.CORRUPT_STATE) {
    const hasPrev = Boolean(details.canRollback || (stateDir && fs.existsSync(path.join(stateDir, "PREV.md"))));
    if (hasPrev) {
      lines.push(
        `- Recovery available: \`${relDir}/PREV.md\` exists. Run \`context-baton baton rollback${scopeSuffix}\` then \`context-baton baton verify${scopeSuffix}\`.`
      );
    } else {
      lines.push(
        `- Inspect \`${relDir}/CURRENT.md\` and \`${relDir}/owner.lock\` before editing.`
      );
    }
  } else if (code === ERROR_CODES.PRD_HASH_MISMATCH || code === ERROR_CODES.PRD_MISSING) {
    lines.push(
      `- Halt before substantive edits and confirm the authoritative \`${relDir}/PRD.md\` with the user.`
    );
  } else if (code === ERROR_CODES.FOREIGN_REPOSITORY) {
    lines.push(
      `- \`${relDir}/\` belongs to a different repository/subpath identity and must not be reused here.`
    );
  } else if (code === ERROR_CODES.STATE_NOT_INITIALIZED && stateDir && fs.existsSync(path.join(stateDir, "PREV.md"))) {
    lines.push(
      `- \`${relDir}/CURRENT.md\` is missing while \`${relDir}/PREV.md\` exists. Run \`context-baton baton rollback${scopeSuffix}\` to attempt recovery.`
    );
  } else {
    lines.push(`- Inspect state with \`context-baton baton verify${scopeSuffix}\`.`);
  }

  return lines.join("\n");
}

function inspectStatePresence(repoRoot, scope) {
  const baseDir = path.join(repoRoot, STATE_DIR_NAME);
  if (isSymlinkPath(baseDir)) {
    throw new TrustedCoreError(ERROR_CODES.INVALID_SCOPE, "State paths cannot be links or junctions.");
  }
  let stateDir = baseDir;
  if (scope) {
    const scopesDir = path.join(baseDir, "scopes");
    stateDir = path.join(scopesDir, scope);
    if (isSymlinkPath(scopesDir) || isSymlinkPath(stateDir)) {
      throw new TrustedCoreError(ERROR_CODES.INVALID_SCOPE, "State paths cannot be links or junctions.");
    }
  }
  if (!fs.existsSync(stateDir)) {
    return { exists: false, stateDir };
  }
  const hasAnyIndicator = STATE_INDICATOR_FILES.some((name) => {
    const candidate = path.join(stateDir, name);
    if (isSymlinkPath(candidate)) {
      throw new TrustedCoreError(ERROR_CODES.INVALID_SCOPE, "State paths cannot be links or junctions.");
    }
    return fs.existsSync(candidate);
  });
  return { exists: hasAnyIndicator, stateDir };
}

/**
 * Execute the context-baton SessionStart auto-hook.
 *
 * - Clean no-op (no stdout, no state mutations) when no baton exists.
 * - Verifies active baton fail-closed (schema, PRD SHA-256, repo fingerprint, ownership)
 *   and returns Codex / Claude Code `hookSpecificOutput.additionalContext`.
 * - Never crashes session startup or leaks secrets/PII.
 */
export function runSessionStartHook({
  cwd = null,
  scope = null,
  payload = {},
  maxChars = DEFAULT_MAX_CONTEXT_CHARS,
} = {}) {
  const eventPayload = isPlainObject(payload) ? payload : {};
  if (
    typeof eventPayload.hook_event_name === "string" &&
    eventPayload.hook_event_name.trim() !== "" &&
    eventPayload.hook_event_name.trim() !== HOOK_EVENT_NAME
  ) {
    return {
      ok: true,
      action: "noop",
      reason: "EVENT_MISMATCH",
      injected: false,
      hookOutput: null,
    };
  }

  const rawCwd =
    (typeof cwd === "string" && cwd.trim()) ||
    (typeof eventPayload.cwd === "string" && eventPayload.cwd.trim()) ||
    process.cwd();
  const resolvedCwd = path.resolve(rawCwd);

  if (!fs.existsSync(resolvedCwd)) {
    return {
      ok: true,
      action: "noop",
      reason: "CWD_NOT_FOUND",
      injected: false,
      hookOutput: null,
    };
  }

  const rawScope =
    scope ??
    (typeof eventPayload.scope === "string" && eventPayload.scope.trim() ? eventPayload.scope.trim() : null) ??
    (typeof process.env.CONTEXT_BATON_SCOPE === "string" && process.env.CONTEXT_BATON_SCOPE.trim()
      ? process.env.CONTEXT_BATON_SCOPE.trim()
      : null);

  let safeScope = null;
  let stateDir = null;
  let allowlist = [];

  try {
    safeScope = normalizeScope(rawScope);
    const presence = inspectStatePresence(resolvedCwd, safeScope);
    stateDir = presence.stateDir;
    if (!presence.exists) {
      return {
        ok: true,
        action: "noop",
        reason: "NO_BATON",
        injected: false,
        hookOutput: null,
      };
    }

    allowlist = readRedactionAllowlist(resolvedCwd, { scope: safeScope }).rules;
    const verified = loadAndVerifyBaton({
      repoRoot: resolvedCwd,
      scope: safeScope,
      requireCleanWorktree: false,
      includePending: true,
    });
    const { owner, pending } = verified;
    const actionable = pending && pending.state !== "expired" &&
      pending.base_generation === owner.generation && pending.from_session_id === owner.active_session_id &&
      pending.from_baton_id === owner.active_baton_id && pending.prd_hash === owner.prd_hash &&
      pending.prd_version === owner.prd_version;

    const rawContext = formatVerifiedContext({
      baton: verified.baton,
      owner,
      liveRepo: verified.liveRepo,
      pending: actionable ? pending : null,
      stateDir,
      scope: safeScope,
      sessionId: eventPayload.session_id,
    });
    const scrubbed = redactSecretsAndPii(rawContext, { allowlist });
    const bounded = truncateCodepointSafe(scrubbed, maxChars);

    return {
      ok: true,
      action: "inject",
      reason: "BATON_VERIFIED",
      injected: true,
      truncated: bounded.truncated,
      batonId: verified.baton.baton_id,
      generation: verified.baton.generation,
      hasPending: Boolean(actionable),
      hookOutput: buildHookOutput(bounded.text),
    };
  } catch (err) {
    const code = err instanceof TrustedCoreError ? err.code : "HOOK_VERIFICATION_ERROR";
    const message =
      err instanceof TrustedCoreError
        ? err.message
        : redactSecretsAndPii(err instanceof Error ? err.message : String(err), { allowlist });
    const details = err instanceof TrustedCoreError ? err.details || {} : {};

    const warningRaw = formatRecoveryWarning({
      code,
      message,
      details,
      scope: safeScope,
      stateDir,
    });
    const scrubbedWarning = redactSecretsAndPii(warningRaw, { allowlist });
    const bounded = truncateCodepointSafe(scrubbedWarning, maxChars);

    return {
      ok: true,
      action: "warn_recovery",
      reason: code,
      injected: true,
      truncated: bounded.truncated,
      hookOutput: buildHookOutput(bounded.text),
    };
  }
}
