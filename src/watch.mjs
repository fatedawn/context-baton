import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import os from "node:os";
import {
  checkRotation,
  classifySessionOutput,
  collectGitSnapshot,
  redactSecrets,
  verifyPidIdentity,
} from "./rollover-core.mjs";
import {
  assertSafeCliPrompt,
  stripOrcaSessionPrefix,
  normalizeWorktreeIdentity,
  checkActiveRelayBeforeSpawn,
  detectSilentRelayStall,
} from "./handoff-guard.mjs";
import {
  addTranscriptEntry,
  redactSecretsAndPii,
} from "./trusted-core.mjs";

export const DEFAULT_THRESHOLD = 200000;
export const AGY_THRESHOLD = 400000;
const DEFAULT_INTERVAL_MS = 30000;

export const MODEL_THRESHOLD_MAP = Object.freeze({
  "gpt-6.3-astra": 200000,
  "astra": 200000,
  "codex": 200000,
  "claude-opus-5-5": 200000,
  "opus-5-5": 200000,
  "claude": 200000,
  "gemini-4-neon": 400000,
  "gemini-4-carbon": 400000,
  "antigravity": 400000,
  "agy": 400000,
});

/**
 * Resolve rollover token threshold by explicit override, model, or driver.
 */
export function resolveRolloverThreshold({ model = null, driver = null, threshold = undefined } = {}) {
  if (threshold !== null && threshold !== undefined && threshold !== "") {
    const num = Number(threshold);
    if (Number.isFinite(num) && num > 0) return num;
  }
  const combined = `${model ?? ""} ${driver ?? ""}`.trim().toLowerCase();
  if (!combined) return DEFAULT_THRESHOLD;
  if (/(?:\bgemini[-_a-z0-9.]*|antigravity|\bagy\b)/.test(combined)) {
    return AGY_THRESHOLD;
  }
  if (/(?:\bgpt[-_a-z0-9.]*|\bastra\b|\bcodex\b|\bclaude[-_a-z0-9.]*|opus[ -]?5\.5)/.test(combined)) {
    return DEFAULT_THRESHOLD;
  }
  return DEFAULT_THRESHOLD;
}

function writeFileAtomic(outPath, content, exclusive) {
  const dir = path.dirname(outPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(outPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    // Publish the complete file without replacing another watcher's launch claim.
    if (exclusive) fs.linkSync(tmpPath, outPath);
    else fs.renameSync(tmpPath, outPath);
    return true;
  } catch (err) {
    if (exclusive && err.code === "EEXIST") return false;
    throw err;
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

function buildHandoffMarkdown({ sessionId, title, cwd, tokens, threshold, gitSnapshot, nextSteps }) {
  const steps =
    Array.isArray(nextSteps) && nextSteps.length > 0
      ? nextSteps.map((s) => `- ${s}`).join("\n")
      : "- Resume work cleanly from the verified git snapshot above.";

  const raw = [
    `# Handoff: ${title || sessionId || "Active Session"}`,
    "",
    "## 1. Goal",
    `Continue session \`${sessionId || "unknown"}\` in a fresh context window.`,
    "",
    "## 2. Verified Progress",
    `- Automatic watch gate triggered at **${tokens} / ${threshold}** tokens.`,
    "- Previous session confirmed `IDLE`/`COMPLETED` before rollover.",
    "",
    "## 3. Hard Constraints",
    "- Zero runtime dependencies; never touch `auth.json` or provider credentials.",
    "- Close/archive old window only after successor launch succeeds and PID identity matches.",
    "",
    "## 4. Git State (0-token snapshot)",
    gitSnapshot ? gitSnapshot.markdown : "Skipped.",
    "",
    "## 5. Key Files / Entrypoints",
    `- Working directory: \`${cwd || process.cwd()}\``,
    "",
    "## 6. Next Concrete Steps",
    steps,
  ].join("\n");

  return redactSecrets(raw);
}

function buildSummaryEnv(summary) {
  return {
    CONTEXT_BATON_SUMMARY: JSON.stringify(summary),
    CONTEXT_BATON_TITLE: String(summary.title ?? ""),
    CONTEXT_BATON_SUPERSEDED_BY: summary.supersededBy ? String(summary.supersededBy) : "",
    CONTEXT_BATON_BATON_ID: summary.batonId ? String(summary.batonId) : "",
    CONTEXT_BATON_GENERATION: summary.generation !== null && summary.generation !== undefined ? String(summary.generation) : "",
    CONTEXT_BATON_HANDOFF_PATH: summary.handoffPath ? String(summary.handoffPath) : "",
    CONTEXT_BATON_DECISION_COUNT: String(summary.decisionCount ?? 0),
    CONTEXT_BATON_ARCHIVED_AT: summary.archivedAt ? String(summary.archivedAt) : "",
    CONTEXT_BATON_HANDOFF_CONFIRMED:
      summary.handoffConfirmed === null || summary.handoffConfirmed === undefined
        ? ""
        : String(Boolean(summary.handoffConfirmed)),
  };
}

function runCommandSpec(spec, extraArgs = [], cwd = process.cwd(), envExtra = null) {
  if (!spec) return { ok: true, skipped: true };
  if (typeof spec === "function") {
    return spec(...extraArgs);
  }
  if (!Array.isArray(spec) || spec.length === 0 || typeof spec[0] !== "string") {
    throw new TypeError("Command hook must be a function or non-empty [bin, ...args] array.");
  }
  const [bin, ...baseArgs] = spec;
  const stdout = execFileSync(bin, [...baseArgs, ...extraArgs], {
    cwd,
    encoding: "utf8",
    timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"],
    ...(envExtra ? { env: { ...process.env, ...envExtra } } : {}),
  });
  return { ok: true, stdout: stdout.trim() };
}

const IDLE_STATUSES = new Set(["idle", "completed", "done", "ready", "stopped"]);

const COMPLETE_REASONS = new Set(["stop", "end_turn", "stop_sequence", "completed", "done", "success"]);

// A terminal prompt must never override explicit host activity or truncated output.
export function hostBlocksRollover(src, status = src.status) {
  const tasks = src.pendingBackgroundTasks;
  return Boolean(src.ok === false || src.error || src.isError === true || src.activeRunId || src.blocked ||
    src.activeTurnId || src.currentTurnId || src.currentRunId ||
    src.archived || src.blockedOnThreadWait || (src.pendingRequestCount ?? 0) !== 0 ||
    src.incomplete === true || src.isComplete === false || src.done === false ||
    (tasks != null && (!Array.isArray(tasks) || tasks.length)) ||
    src.streaming || src.isStreaming || src.partial || src.isPartial || src.truncated || src.textTruncated ||
    src.nextTextOffset != null || src.toolCalls?.length || src.tool_calls?.length ||
    [src.finishReason, src.finish_reason, src.stopReason, src.stop_reason].some(reason =>
      reason != null && (typeof reason !== "string" || !COMPLETE_REASONS.has(reason.trim().toLowerCase()))) ||
    [status, src.state, src.activity, src.mainAgentState].some(value =>
      value != null && (typeof value !== "string" || !IDLE_STATUSES.has(value.trim().toLowerCase()))));
}

/**
 * Run a single deterministic watch evaluation tick.
 * Dry-run safe by default (apply must be explicitly true to write files or invoke hooks).
 */
export function runWatchTick({
  session = null,
  statusFile = null,
  transcriptFile = null,
  cwd = process.cwd(),
  handoffDir = path.join(cwd, ".handoff"),
  threshold = undefined,
  model = null,
  driver = null,
  apply = false,
  history = [],
  freeRamBytes,
  totalRamBytes,
  onRollover = null,
  archiveOld = null,
  requireConfirmedSuccessor = false,
  transcriptExport = null,
  transcriptTrustBoundary = "external_log",
  scope = null,
  expectedPid = null,
  currentPid = null,
  nextSteps = [],
  activeSessions = [],
  lastAccountSwitchAt = null,
  accountSwitchGraceMs = undefined,
  lastUserMessage = undefined,
  lastAssistantMessage = undefined,
  completionMarkers = undefined,
  idleMs = undefined,
  stallThresholdMs = undefined,
  handoffPrompt = null,
  wrapperPath = "",
  platform = process.platform,
  now = Date.now(),
} = {}) {
  const src = session ?? (statusFile ? JSON.parse(fs.readFileSync(statusFile, "utf8")) : {});
  const orcaId = typeof src.orcaSessionId === "string" ? stripOrcaSessionPrefix(src.orcaSessionId) : "";
  const sessionId = orcaId || stripOrcaSessionPrefix(src.sessionId || src.id) || "session-unknown";
  const title = String(src.title || sessionId);
  const tokens = Object.hasOwn(src, "currentContextTokens")
    ? src.currentContextTokens
    : Number(src.tokens ?? src.tokenCount ?? src.inputTokens ?? 0);
  const effectiveCwd = String(src.cwd || cwd);
  const resolvedThreshold = resolveRolloverThreshold({
    model: model ?? src.model ?? null,
    driver: driver ?? src.driver ?? src.agent ?? null,
    threshold,
  });

  // 1. Threshold gate
  if (!Number.isSafeInteger(tokens) || tokens < 0) {
    return { action: "blocked", reason: "TOKEN_COUNT_UNKNOWN", sessionId, tokens: null, threshold: resolvedThreshold, apply };
  }
  if (tokens < resolvedThreshold) {
    return {
      action: "none",
      reason: "BELOW_THRESHOLD",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      apply,
    };
  }

  // 2. Reject blocked sources before reading a potentially large transcript.
  if (hostBlocksRollover(src)) {
    return { action: "blocked", reason: "SESSION_NOT_IDLE", sessionId, tokens, threshold: resolvedThreshold, apply };
  }
  // Rotation guardrails (duplicate handoff, cooldown, low RAM)
  try {
    checkRotation({
      oldSessionId: sessionId,
      history,
      freeBytes: freeRamBytes === undefined ? os.freemem() : freeRamBytes,
      totalBytes: onRollover ? (totalRamBytes === undefined ? os.totalmem() : totalRamBytes) : undefined,
      now,
    });
  } catch (err) {
    return {
      action: "blocked",
      reason: "ROTATION_GUARD_BLOCKED",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
      apply,
    };
  }

  // Duplicate-launch & account-switch grace guard
  const activeGuard = checkActiveRelayBeforeSpawn({
    sourceSessionId: sessionId,
    activeSessions: activeSessions.length > 0 ? activeSessions : (src.activeSessions ?? []),
    lastAccountSwitchAt: lastAccountSwitchAt ?? src.lastAccountSwitchAt ?? null,
    ...(accountSwitchGraceMs !== undefined ? { accountSwitchGraceMs } : {}),
    now,
  });
  if (!activeGuard.allowed) {
    return {
      action: "blocked",
      reason:
        activeGuard.reason === "account_switch_grace_window"
          ? "ACCOUNT_SWITCH_GRACE"
          : "DUPLICATE_ACTIVE_RELAY",
      guardReason: activeGuard.reason,
      waitMs: activeGuard.waitMs,
      existingSessionIds: activeGuard.existingSessionIds,
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      apply,
    };
  }

  // Windows multiline CLI prompt truncation guard
  const promptToCheck = handoffPrompt ?? src.handoffPrompt ?? null;
  if (promptToCheck !== null) {
    try {
      assertSafeCliPrompt(String(promptToCheck), { platform, wrapperPath });
    } catch (err) {
      return {
        action: "blocked",
        reason: "UNSAFE_CLI_PROMPT",
        sessionId,
        tokens,
        threshold: resolvedThreshold,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
        apply,
      };
    }
  }
  if (Array.isArray(onRollover) && onRollover.length > 1) {
    const effectiveWrapper = wrapperPath || onRollover[0];
    for (const arg of onRollover.slice(1)) {
      if (typeof arg === "string" && /[\r\n]/.test(arg)) {
        try {
          assertSafeCliPrompt(arg, { platform, wrapperPath: effectiveWrapper });
        } catch (err) {
          return {
            action: "blocked",
            reason: "UNSAFE_CLI_PROMPT",
            sessionId,
            tokens,
            threshold: resolvedThreshold,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
            apply,
          };
        }
      }
    }
  }

  // 3. Session FSM gate (must be IDLE or COMPLETED)
  const output = !session && transcriptFile ? fs.readFileSync(transcriptFile, "utf8") : src.output ?? src.transcript;
  const classification = classifySessionOutput(output);
  if (!classification.safeToRollover) {
    return {
      action: "blocked",
      reason: "SESSION_NOT_IDLE",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      state: classification.state,
      fsmReason: classification.reason,
      apply,
    };
  }

  // 3b. Silent relay stall guard
  const stall = detectSilentRelayStall({
    state: classification.state,
    lastUserMessage: lastUserMessage ?? src.lastUserMessage ?? "",
    lastAssistantMessage: lastAssistantMessage ?? src.lastAssistantMessage ?? "",
    completionMarkers: completionMarkers ?? src.completionMarkers ?? [],
    idleMs: idleMs ?? src.idleMs ?? 0,
    stallThresholdMs: stallThresholdMs ?? src.stallThresholdMs ?? 0,
  });
  if (stall.stalled) {
    return {
      action: "blocked",
      reason: "SILENT_RELAY_STALL",
      stallReason: stall.reason,
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      state: classification.state,
      apply,
    };
  }

  // 4. Dry-run safety gate
  if (!apply) {
    return {
      action: "would_rollover",
      reason: "DRY_RUN",
      sessionId,
      tokens,
      threshold: resolvedThreshold,
      state: classification.state,
      apply: false,
      handoffPath: null,
      archived: false,
    };
  }

  // 5. 0-token git snapshot + atomic secret-scrubbed 6-section handoff
  const gitSnapshot = collectGitSnapshot(effectiveCwd);
  const handoffFor = (id) => {
    const raw=String(id), safe=raw.replace(/[^a-zA-Z0-9._-]/g,"_").slice(0,64)||"session";
    const suffix=raw.length>64?`-${crypto.createHash("sha256").update(raw).digest("hex").slice(0,16)}`:"";
    return path.join(handoffDir,`handoff-${safe}${suffix}.md`);
  };
  const handoffPath = handoffFor(sessionId);
  if (onRollover) {
    // Also honor older claims named with the provider ID or the full Orca handle.
    for (const id of [src.sessionId, stripOrcaSessionPrefix(src.sessionId), "orca_session_id:" + sessionId]) {
      if (id && id !== sessionId && fs.existsSync(handoffFor(id))) {
        return { action: "blocked", reason: "HANDOFF_EXISTS", sessionId, tokens, threshold: resolvedThreshold, handoffPath: handoffFor(id), apply };
      }
    }
  }
  const markdown = buildHandoffMarkdown({
    sessionId,
    title,
    cwd: effectiveCwd,
    tokens,
    threshold: resolvedThreshold,
    gitSnapshot,
    nextSteps,
  });
  if (!writeFileAtomic(handoffPath, markdown, Boolean(onRollover))) {
    return { action: "blocked", reason: "HANDOFF_EXISTS", sessionId, tokens, threshold: resolvedThreshold, handoffPath, apply };
  }

  // 6. Build structured summary payload
  const effectiveExpectedPid = expectedPid ?? src.expectedPid ?? null;
  const effectiveCurrentPid = currentPid ?? src.currentPid ?? null;
  // Forward only explicit, unredacted launch settings. Never turn a secret into a model selector.
  const setting = (value) => typeof value === "string" && redactSecrets(value) === value ? value : undefined;
  const worktreeId = src.worktreeId ?? src.orcaWorktreeId;
  const summaryBase = {
    title: redactSecrets(title),
    sessionId: setting(src.sessionId),
    orcaSessionId: setting(orcaId || undefined),
    driver: setting(src.driver ?? src.agent ?? driver),
    kind: setting(src.kind),
    worktreeId: setting(worktreeId),
    // A home path is redacted from the hook payload. Bind the exact host ID without exposing it.
    worktreeIdHash: typeof worktreeId === "string" && !setting(worktreeId)
      ? crypto.createHash("sha256").update(normalizeWorktreeIdentity(worktreeId)).digest("hex") : undefined,
    model: setting(src.model ?? model),
    effort: setting(src.effort ?? src.reasoningEffort),
    reasoningEffort: setting(src.reasoningEffort),
    supersededBy: onRollover ? null : (src.supersededBy ?? src.nextSessionId ?? null),
    batonId: src.batonId ?? src.baton_id ?? null,
    generation: Number.isFinite(Number(src.generation)) ? Number(src.generation) : null,
    handoffPath,
    decisionCount: Number.isFinite(Number(src.decisionCount ?? src.decision_count))
      ? Number(src.decisionCount ?? src.decision_count)
      : 0,
    archivedAt: null,
  };

  // 6a. Pre-rollover redacted transcript snapshot export (opt-in, safe argv, no shell)
  let transcriptExported = false;
  let transcriptPath = null;
  let transcriptSeq = null;
  let transcriptExportReason = "NOT_REQUESTED";
  if (transcriptExport) {
    try {
      const exportEnv = buildSummaryEnv(summaryBase);
      const expRes = typeof transcriptExport === "function"
        ? runCommandSpec(transcriptExport, [sessionId, summaryBase], effectiveCwd)
        : runCommandSpec(transcriptExport, [sessionId, JSON.stringify(summaryBase)], effectiveCwd, exportEnv);
      const rawSnapshot =
        typeof expRes === "string"
          ? expRes
          : typeof expRes?.stdout === "string"
            ? expRes.stdout
            : typeof expRes?.text === "string"
              ? expRes.text
              : "";
      const redactedSnapshot = redactSecretsAndPii(rawSnapshot).trim();
      if (!redactedSnapshot) {
        transcriptExportReason = "EMPTY_SNAPSHOT";
      } else {
        const indexed = addTranscriptEntry({
          repoRoot: effectiveCwd,
          sessionId,
          text: redactedSnapshot,
          timestamp: new Date(now),
          scope,
          trustBoundary: transcriptTrustBoundary,
          secretPolicy: "redact",
        });
        transcriptExported = true;
        transcriptPath = indexed.path;
        transcriptSeq = indexed.entry.seq;
        transcriptExportReason = "EXPORTED";
      }
    } catch (err) {
      transcriptExportReason = `TRANSCRIPT_EXPORT_FAILED:${redactSecrets(err instanceof Error ? err.message : String(err))}`;
    }
  }

  // 6b. Launch successor window via safe hook/execFileSync array (no raw shell)
  let successorMeta = {};
  if (onRollover) {
    try {
      const rolloverEnv = buildSummaryEnv(summaryBase);
      const res = typeof onRollover === "function"
        ? runCommandSpec(onRollover, [handoffPath, summaryBase], effectiveCwd)
        : runCommandSpec(onRollover, [handoffPath, JSON.stringify(summaryBase)], effectiveCwd, rolloverEnv);
      const successor = res && typeof res === "object" ? res : { ok: res === true };
      successorMeta = typeof successor.stdout === "string"
        ? JSON.parse(successor.stdout.trim())
        : successor;
      const dryRun = successor.dryRun || successorMeta?.dryRun;
      const skipped = successor.skipped || successorMeta?.skipped;
      const id = successorMeta?.supersededBy;
      if (successor.ok !== true || successorMeta?.ok !== true || dryRun || skipped ||
          (id != null && (typeof id !== "string" || !id.trim()))) {
        return {
          action: "rollover_failed",
          reason: dryRun || skipped ? "SUCCESSOR_NOT_CONFIRMED" : "SUCCESSOR_LAUNCH_FAILED",
          archiveReason: dryRun ? "SUCCESSOR_DRY_RUN" : "SUCCESSOR_NOT_CONFIRMED",
          sessionId,
          tokens,
          threshold: resolvedThreshold,
          handoffPath,
          transcriptExported,
          transcriptPath,
          transcriptSeq,
          transcriptExportReason,
          archived: false,
          summary: summaryBase,
          apply: true,
        };
      }
      if (id) summaryBase.supersededBy = id.trim();
      if (successorMeta.batonId && !summaryBase.batonId) summaryBase.batonId = String(successorMeta.batonId);
      if ("handoffConfirmed" in successorMeta) summaryBase.handoffConfirmed = successorMeta.handoffConfirmed === true;
      if ("successorHealthy" in successorMeta) summaryBase.successorHealthy = successorMeta.successorHealthy === true;
      if (successorMeta.promptOutcome !== undefined) summaryBase.promptOutcome = successorMeta.promptOutcome;
    } catch (err) {
      let hookError;
      try {
        const code = JSON.parse(err.stdout).error;
        if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,64}$/.test(code)) hookError = code;
      } catch {}
      return {
        action: "rollover_failed",
        hookError,
        reason: "SUCCESSOR_LAUNCH_FAILED",
        sessionId,
        tokens,
        threshold: resolvedThreshold,
        handoffPath,
        transcriptExported,
        transcriptPath,
        transcriptSeq,
        transcriptExportReason,
        archived: false,
        summary: summaryBase,
        error: "Successor hook failed or returned invalid JSON",
        apply: true,
      };
    }
  }

  // 7. Close/archive old window ONLY if successor succeeded, is confirmed healthy, AND PID identity verified
  let archived = false;
  let archiveReason = "NOT_REQUESTED";
  if (archiveOld) {
    const mustConfirmSuccessor =
      Boolean(requireConfirmedSuccessor) ||
      successorMeta?.mode === "on-rollover" ||
      successorMeta?.requireConfirmedSuccessor === true;
    const confirmedSuccessorId = String(summaryBase.supersededBy || "").trim();

    if (!onRollover) {
      archiveReason = "SUCCESSOR_NOT_CONFIRMED";
    } else if (summaryBase.handoffConfirmed === false) {
      archiveReason = "SUCCESSOR_HANDOFF_UNCONFIRMED";
    } else if (summaryBase.successorHealthy === false) {
      archiveReason = "SUCCESSOR_UNHEALTHY";
    } else if (confirmedSuccessorId && confirmedSuccessorId === sessionId) {
      archiveReason = "SELF_SUPERSESSION_FORBIDDEN";
    } else if (mustConfirmSuccessor && !confirmedSuccessorId) {
      archiveReason = "MISSING_CONFIRMED_SUCCESSOR";
    } else {
      const pidCheck = verifyPidIdentity(effectiveExpectedPid, effectiveCurrentPid);
      if (!pidCheck.ok) {
        archiveReason = `PID_VERIFY_FAILED:${pidCheck.reason}`;
      } else {
        summaryBase.archivedAt = new Date(now).toISOString();
        try {
          const archiveEnv = buildSummaryEnv(summaryBase);
          const aRes = typeof archiveOld === "function"
            ? runCommandSpec(archiveOld, [sessionId, summaryBase], effectiveCwd)
            : runCommandSpec(archiveOld, [sessionId, JSON.stringify(summaryBase)], effectiveCwd, archiveEnv);
          if (aRes && typeof aRes === "object") {
            let parsedOut = null;
            if (typeof aRes.stdout === "string" && aRes.stdout.trim()) {
              try {
                parsedOut = JSON.parse(aRes.stdout.trim());
              } catch {}
            }
            if (parsedOut && typeof parsedOut === "object" && ("ok" in parsedOut || "skipped" in parsedOut)) {
              archived = aRes.ok !== false && !aRes.skipped && !aRes.dryRun &&
                parsedOut.ok === true && !parsedOut.skipped && !parsedOut.dryRun && parsedOut.archived !== false;
              archiveReason = archived
                ? (parsedOut.reason ? String(parsedOut.reason) : "ARCHIVED")
                : (parsedOut.reason ? `ARCHIVE_SKIPPED:${parsedOut.reason}` : "ARCHIVE_DECLINED");
            } else {
              archived = aRes.ok === true && !aRes.skipped && !aRes.dryRun && aRes.archived !== false && !aRes.stdout;
              archiveReason = archived ? "ARCHIVED" : "ARCHIVE_DECLINED";
            }
          } else {
            archived = aRes === true;
            archiveReason = archived ? "ARCHIVED" : "ARCHIVE_DECLINED";
          }
        } catch (err) {
          summaryBase.archivedAt = null;
          archiveReason = `ARCHIVE_FAILED:${redactSecrets(err instanceof Error ? err.message : String(err))}`;
        }
      }
    }
  }

  if (!archived) summaryBase.archivedAt = null;
  return {
    action: "rolled_over",
    reason: "OK",
    sessionId,
    tokens,
    threshold: resolvedThreshold,
    state: classification.state,
    handoffPath,
    transcriptExported,
    transcriptPath,
    transcriptSeq,
    transcriptExportReason,
    successorOk: Boolean(onRollover),
    archived,
    archiveReason,
    summary: summaryBase,
    apply: true,
  };
}

/**
 * Stop after any launch attempt. A hook may fail after spawning the successor.
 */
export async function startWatcher({
  intervalMs = DEFAULT_INTERVAL_MS,
  once = false,
  signal = null,
  onTick = null,
  ...tickOpts
} = {}) {
  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 50 ? intervalMs : DEFAULT_INTERVAL_MS;
  if (signal?.aborted) return null;
  let lastResult;
  const runOne = () => {
    let res;
    try {
      res = runWatchTick(tickOpts);
    } catch (err) {
      res = {
        action: "blocked",
        reason: "WATCH_TICK_ERROR",
        error: redactSecretsAndPii(err instanceof Error ? err.message : String(err)),
        apply: Boolean(tickOpts.apply),
      };
    }
    lastResult = res;
    if (typeof onTick === "function") onTick(res);
    return res.action === "rolled_over" || res.action === "rollover_failed" || res.reason === "HANDOFF_EXISTS";
  };

  if (runOne() || once || signal?.aborted) return lastResult;

  return new Promise((resolve) => {
    const stop = () => {
      clearInterval(timer);
      signal?.removeEventListener("abort", stop);
      resolve(lastResult);
    };
    const timer = setInterval(() => {
      if (runOne()) stop();
    }, safeInterval);
    signal?.addEventListener("abort", stop, { once: true });
  });
}
