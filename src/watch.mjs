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
  checkActiveRelayBeforeSpawn,
  detectSilentRelayStall,
} from "./handoff-guard.mjs";

const DEFAULT_THRESHOLD = 90000;
const DEFAULT_INTERVAL_MS = 30000;

function writeFileAtomic(outPath, content) {
  const dir = path.dirname(outPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(outPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return outPath;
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

function runCommandSpec(spec, extraArgs = [], cwd = process.cwd()) {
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
  });
  return { ok: true, stdout: stdout.trim() };
}

function loadSessionSource({ session, statusFile, transcriptFile }) {
  if (session && typeof session === "object") {
    return session;
  }
  let parsed = {};
  if (statusFile) {
    parsed = JSON.parse(fs.readFileSync(statusFile, "utf8"));
  }
  if (transcriptFile) {
    parsed = {
      ...parsed,
      output: fs.readFileSync(transcriptFile, "utf8"),
    };
  }
  return parsed;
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
  threshold = DEFAULT_THRESHOLD,
  apply = false,
  history = [],
  freeRamBytes = os.freemem(),
  onRollover = null,
  archiveOld = null,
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
  const src = loadSessionSource({ session, statusFile, transcriptFile });
  const sessionId = String(src.sessionId || src.id || "session-unknown");
  const title = String(src.title || sessionId);
  const tokens = Number(src.tokens ?? src.tokenCount ?? src.inputTokens ?? 0);
  const output = String(src.output ?? src.transcript ?? "");
  const effectiveCwd = String(src.cwd || cwd);

  // 1. Threshold gate
  if (!Number.isFinite(tokens) || tokens < threshold) {
    return {
      action: "none",
      reason: "BELOW_THRESHOLD",
      sessionId,
      tokens,
      threshold,
      apply,
    };
  }

  // 2. Session FSM gate (must be IDLE or COMPLETED)
  const classification = classifySessionOutput(output);
  if (!classification.safeToRollover) {
    return {
      action: "blocked",
      reason: "SESSION_NOT_IDLE",
      sessionId,
      tokens,
      threshold,
      state: classification.state,
      fsmReason: classification.reason,
      apply,
    };
  }

  // 2b. Silent relay stall guard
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
      threshold,
      state: classification.state,
      apply,
    };
  }

  // 3. Rotation guardrails (duplicate handoff, cooldown, low RAM)
  try {
    checkRotation({
      oldSessionId: sessionId,
      history,
      freeBytes: freeRamBytes,
      now,
    });
  } catch (err) {
    return {
      action: "blocked",
      reason: "ROTATION_GUARD_BLOCKED",
      sessionId,
      tokens,
      threshold,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
      apply,
    };
  }

  // 3b. Duplicate-launch & account-switch grace guard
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
      threshold,
      apply,
    };
  }

  // 3c. Windows multiline CLI prompt truncation guard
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
        threshold,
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
            threshold,
            error: redactSecrets(err instanceof Error ? err.message : String(err)),
            apply,
          };
        }
      }
    }
  }

  // 4. Dry-run safety gate
  if (!apply) {
    return {
      action: "would_rollover",
      reason: "DRY_RUN",
      sessionId,
      tokens,
      threshold,
      state: classification.state,
      apply: false,
      handoffPath: null,
      archived: false,
    };
  }

  // 5. 0-token git snapshot + atomic secret-scrubbed 6-section handoff
  const gitSnapshot = collectGitSnapshot(effectiveCwd);
  const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "session";
  const handoffPath = path.join(handoffDir, `handoff-${safeId}.md`);
  const markdown = buildHandoffMarkdown({
    sessionId,
    title,
    cwd: effectiveCwd,
    tokens,
    threshold,
    gitSnapshot,
    nextSteps,
  });
  writeFileAtomic(handoffPath, markdown);

  // 6. Launch successor window via safe hook/execFileSync array (no raw shell)
  let successor = { ok: false, skipped: true };
  if (onRollover) {
    try {
      const res = runCommandSpec(onRollover, [handoffPath], effectiveCwd);
      successor = res && typeof res === "object" ? { ...res, ok: res.ok !== false } : { ok: Boolean(res) };
    } catch (err) {
      return {
        action: "rollover_failed",
        reason: "SUCCESSOR_LAUNCH_FAILED",
        sessionId,
        tokens,
        threshold,
        handoffPath,
        archived: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
        apply: true,
      };
    }
  }

  // 7. Close/archive old window ONLY if successor succeeded AND PID identity verified
  let archived = false;
  let archiveReason = "NOT_REQUESTED";
  if (archiveOld) {
    if (!onRollover || !successor.ok) {
      archiveReason = "SUCCESSOR_NOT_CONFIRMED";
    } else {
      const pidCheck = verifyPidIdentity(expectedPid, currentPid);
      if (!pidCheck.ok) {
        archiveReason = `PID_VERIFY_FAILED:${pidCheck.reason}`;
      } else {
        try {
          const aRes = runCommandSpec(archiveOld, [sessionId], effectiveCwd);
          archived = aRes && typeof aRes === "object" ? aRes.ok !== false : Boolean(aRes);
          archiveReason = archived ? "ARCHIVED" : "ARCHIVE_DECLINED";
        } catch (err) {
          archiveReason = `ARCHIVE_FAILED:${redactSecrets(err instanceof Error ? err.message : String(err))}`;
        }
      }
    }
  }

  return {
    action: "rolled_over",
    reason: "OK",
    sessionId,
    tokens,
    threshold,
    state: classification.state,
    handoffPath,
    successorOk: Boolean(successor.ok && !successor.skipped),
    archived,
    archiveReason,
    apply: true,
  };
}

/**
 * Poll a session source repeatedly until aborted or --once finishes.
 */
export async function startWatcher({
  intervalMs = DEFAULT_INTERVAL_MS,
  once = false,
  signal = null,
  onTick = null,
  ...tickOpts
} = {}) {
  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 50 ? intervalMs : DEFAULT_INTERVAL_MS;
  const runOne = () => {
    const res = runWatchTick(tickOpts);
    if (typeof onTick === "function") onTick(res);
    return res;
  };

  const first = runOne();
  if (once) return first;

  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (signal?.aborted) {
        clearInterval(timer);
        resolve(first);
        return;
      }
      runOne();
    }, safeInterval);

    if (signal) {
      signal.addEventListener(
        "abort",
        () => {
          clearInterval(timer);
          resolve(first);
        },
        { once: true }
      );
    }
  });
}
