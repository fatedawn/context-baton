import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const GiB = 1024 ** 3;
const DEFAULT_LOCK_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_PENDING_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_RELEASE_CAP = 10;

export const takeoverPolicy =
  "Start each handoff in a fresh Run without persistent --keep-open by default. Do not reuse a live worker from the previous window. Let the host orchestrator (e.g. Orca) launch external AGY/Codex workers rather than spawning cross-provider subagents internally.";

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but is owned by another user/elevated context
    return err?.code === "EPERM";
  }
}

export function checkRotation({
  oldSessionId,
  history = [],
  freeBytes,
  now = Date.now(),
  forceRetryPending = false,
  pendingTtlMs = DEFAULT_PENDING_TTL_MS,
} = {}) {
  const safeHistory = Array.isArray(history) ? history : [];
  const srcId = typeof oldSessionId === "string" ? oldSessionId.trim() : "";
  const previous =
    srcId.length > 0
      ? [...safeHistory].reverse().find((h) => h && h.oldSessionId === srcId)
      : null;

  if (previous?.newSessionId) {
    throw new Error(
      "This source was already handed off; open successor " +
        previous.newSessionId +
        ". No agent started."
    );
  }
  if (previous) {
    const prevTs = Date.parse(previous.ts);
    const prevAgeMs = Number.isFinite(prevTs) ? now - prevTs : Infinity;
    const isPending = previous.status === "pending" && !previous.newSessionId;
    if (isPending && (forceRetryPending || prevAgeMs > pendingTtlMs)) {
      // Recoverable stale/forced pending record; proceed.
    } else {
      const ageLabel = Number.isFinite(prevAgeMs) ? ` (${Math.round(prevAgeMs / 1000)}s ago)` : "";
      throw new Error(
        `Prior launch from this source is uncertain/pending${ageLabel}; inspect before retrying or pass --force-retry-pending (auto-expires after ${Math.round(pendingTtlMs / 60000)} min). No agent started.`
      );
    }
  }
  if (!Number.isFinite(freeBytes) || freeBytes < 3 * GiB) {
    throw new Error(
      "Low available host memory; keep the current session and release finished workers first. No agent started."
    );
  }
  if (
    safeHistory.some((h) => {
      if (!h) return false;
      if (forceRetryPending && h.status === "pending" && !h.newSessionId && srcId && h.oldSessionId === srcId) {
        return false;
      }
      const tsMs = Date.parse(h.ts);
      if (!Number.isFinite(tsMs)) return false;
      const age = now - tsMs;
      return age >= 0 && age < 45000;
    })
  ) {
    throw new Error("Rotation cooldown (45 seconds); keep the current coordinator for now. No agent started.");
  }
}

export function readRotationHistory(root) {
  try {
    return fs
      .readFileSync(path.join(root, "history.jsonl"), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

function inspectLock(lockPath, maxAgeMs) {
  const stat = fs.statSync(lockPath);
  let raw = "";
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { vanish: true };
    throw err;
  }

  let shouldReclaim = false;
  let reason = "";
  try {
    const meta = JSON.parse(raw);
    const pid = Number(meta?.pid);
    const sinceMs = Date.parse(meta?.since);
    const ageMs = Number.isFinite(sinceMs) ? Date.now() - sinceMs : Date.now() - stat.mtimeMs;
    if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) {
      shouldReclaim = true;
      reason = `stale lock owner PID ${pid || "unknown"} is not alive`;
    } else if (ageMs > maxAgeMs) {
      shouldReclaim = true;
      reason = `lock exceeded max age (${Math.round(ageMs / 1000)}s > ${Math.round(maxAgeMs / 1000)}s)`;
    }
  } catch {
    if (Date.now() - stat.mtimeMs > maxAgeMs) {
      shouldReclaim = true;
      reason = "unreadable lock exceeded max age";
    }
  }

  return {
    vanish: false,
    shouldReclaim,
    reason,
    ino: stat.ino,
    mtimeMs: stat.mtimeMs,
    raw,
  };
}

export function withRotationLock(root, fn, { maxAgeMs = DEFAULT_LOCK_MAX_AGE_MS, maxRetries = 2 } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, "rotate-inflight.lock");
  const token = crypto.randomUUID();
  const acquire = () => fs.openSync(lock, "wx", 0o600);

  let fd;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      fd = acquire();
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let snap;
      try {
        snap = inspectLock(lock, maxAgeMs);
      } catch (statErr) {
        if (statErr?.code === "ENOENT") continue;
        throw statErr;
      }
      if (snap.vanish) continue;
      if (!snap.shouldReclaim) {
        throw new Error(
          "Another Orca rotation is in progress or was interrupted; keep the old window and inspect the existing lock. No agent started."
        );
      }

      // Guard stale-lock reclamation with a short-lived reclaim lock + inode/mtime/content re-check
      // to prevent deleting a lock freshly acquired by another racing process.
      const reclaimGuard = path.join(root, "rotate-inflight.reclaim.lock");
      let rfd;
      try {
        rfd = fs.openSync(reclaimGuard, "wx", 0o600);
      } catch (reclaimErr) {
        if (reclaimErr?.code === "EEXIST") {
          if (attempt < maxRetries) continue;
          throw new Error(
            "Another Orca rotation is reclaiming the lock; keep the old window and retry shortly. No agent started."
          );
        }
        throw reclaimErr;
      }

      try {
        const confirm = inspectLock(lock, maxAgeMs);
        if (!confirm.vanish) {
          const sameFile =
            confirm.ino === snap.ino &&
            confirm.mtimeMs === snap.mtimeMs &&
            confirm.raw === snap.raw;
          if (!sameFile) {
            if (attempt < maxRetries) continue;
            throw new Error(
              "Another Orca rotation updated the lock during reclamation; no agent started."
            );
          }
          console.error(`[context-baton] Reclaiming stale rotation lock (${snap.reason}).`);
          try {
            fs.unlinkSync(lock);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
          }
        }
      } finally {
        try { fs.closeSync(rfd); } catch {}
        try { fs.unlinkSync(reclaimGuard); } catch {}
      }
    }
  }

  if (fd === undefined) {
    throw new Error(
      "Could not acquire rotation lock after retries; keep the old window and inspect existing lock files. No agent started."
    );
  }

  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, since: new Date().toISOString(), token }));
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      // Only remove the lock if we still own it (token match).
      const currentRaw = fs.readFileSync(lock, "utf8");
      const current = JSON.parse(currentRaw);
      if (current?.token === token) {
        fs.unlinkSync(lock);
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        console.error(`[context-baton] Warning: failed to remove lock file: ${err.message}`);
      }
    }
  }
}

export function safeReleaseIds(workers, runId, now = Date.now(), cap = DEFAULT_RELEASE_CAP) {
  if (!runId || !Array.isArray(workers) || !Number.isInteger(cap) || cap <= 0) return [];
  const ids = [
    ...new Set(
      workers
        .filter((w) => {
          const r = w.resource;
          const p = w.projection;
          return (
            w.runId === runId &&
            w.workerState === "succeeded" &&
            w.dispatchStatus === "completed" &&
            w.terminalState === "reclaimable" &&
            r?.ownerDispatchId === w.dispatchId &&
            r.ownershipState === "owned" &&
            r.releaseState === "reclaimable" &&
            !r.retainedReason &&
            p?.host?.kind === "local" &&
            p?.stage?.activity === "done" &&
            p?.liveness?.verdict === "live" &&
            r.autoReleaseAt != null &&
            Number(new Date(r.autoReleaseAt)) <= now
          );
        })
        .map((w) => w.dispatchId)
    ),
  ];
  return ids.slice(0, cap);
}

export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return "";
  return input
    // PEM private key blocks (multiline)
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "<REDACTED_PRIVATE_KEY>"
    )
    // URLs with embedded credentials (e.g. https://user:pass@host, postgres://user:pass@host)
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/g, "$1<REDACTED>:<REDACTED>@")
    // Known provider API keys & tokens
    .replace(
      /\b(sk-[A-Za-z0-9_\-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|ghs_[A-Za-z0-9]{20,}|ghu_[A-Za-z0-9]{20,}|ghr_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_\-]{16,}|AIza[0-9A-Za-z_\-]{20,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z\-]{10,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_\-]{20,})\b/g,
      "<REDACTED_KEY>"
    )
    // Bare JWTs (header.payload.signature)
    .replace(/\beyJ[A-Za-z0-9_\-]{8,}\.eyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\b/g, "<REDACTED_JWT>")
    // Bearer headers & tokens
    .replace(/(\bAuthorization\s*[:=]\s*Bearer\s+)[^\s"'`,;]+/gi, "$1<REDACTED>")
    .replace(/(\bBearer\s+)[A-Za-z0-9._\-]{16,}/gi, "$1<REDACTED>")
    // Common credential key/value pairs
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|password|passwd|secret|cookie|set-cookie)\s*[:=]\s*["']?)[^\s"'`,;&]+/gi,
      "$1<REDACTED>"
    );
}

function redactDeep(value, seen = new WeakSet()) {
  if (typeof value === "string") return redactSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactDeep(v, seen);
  }
  return out;
}

function parsePositivePid(value) {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}

export function verifyPidIdentity(expected, current, { maxStartDriftMs = 2000 } = {}) {
  if (!expected || !current) return { ok: false, reason: "missing_identity" };
  const expPid = parsePositivePid(expected.pid);
  const curPid = parsePositivePid(current.pid);
  if (expPid === null || curPid === null) {
    return { ok: false, reason: "invalid_pid" };
  }
  if (expPid !== curPid) {
    return { ok: false, reason: "pid_mismatch" };
  }
  const expName = String(expected.name || "").trim().toLowerCase();
  const curName = String(current.name || "").trim().toLowerCase();
  if (!expName || !curName || expName !== curName) {
    return { ok: false, reason: "name_mismatch" };
  }
  if (expected.createdAtMs != null && current.createdAtMs != null) {
    const drift = Math.abs(Number(current.createdAtMs) - Number(expected.createdAtMs));
    if (!Number.isFinite(drift) || drift > maxStartDriftMs) {
      return { ok: false, reason: "start_time_mismatch_pid_reused" };
    }
  } else {
    return { ok: false, reason: "missing_creation_time" };
  }
  if (expected.cmdMustInclude) {
    const needle = String(expected.cmdMustInclude).toLowerCase();
    if (!String(current.cmdLine || "").toLowerCase().includes(needle)) {
      return { ok: false, reason: "cmdline_mismatch" };
    }
  }
  return { ok: true, reason: "verified" };
}

export function estimateRolloverSavings({
  beforeContextTokens,
  afterContextTokens,
  turnsRemaining = 10,
  cacheHitPct = 0,
} = {}) {
  const before = Math.max(0, Number(beforeContextTokens) || 0);
  const after = Math.max(0, Number(afterContextTokens) || 0);
  const turns = Math.max(0, Number(turnsRemaining) || 0);
  const deltaPerTurn = Math.max(0, before - after);
  const rawSavedTokens = Math.round(deltaPerTurn * turns);
  const effectiveWeight = 1 - Math.min(0.95, Math.max(0, Number(cacheHitPct) / 100)) * 0.9;
  const effectiveSavedTokens = Math.round(rawSavedTokens * effectiveWeight);
  return {
    beforeContextTokens: before,
    afterContextTokens: after,
    deltaPerTurn,
    turnsRemaining: turns,
    rawSavedTokens,
    effectiveSavedTokens,
    reductionPct: before > 0 ? Number(((deltaPerTurn / before) * 100).toFixed(1)) : 0,
  };
}

export function appendMetricsLog(root, entry) {
  fs.mkdirSync(root, { recursive: true });
  const fp = path.join(root, "metrics.jsonl");
  const safePayload =
    entry && typeof entry === "object" && !Array.isArray(entry) ? redactDeep(entry) : {};
  // Immutable server-side timestamp placed AFTER spread so callers cannot spoof ts.
  const safe = { ...safePayload, ts: new Date().toISOString() };
  fs.appendFileSync(fp, JSON.stringify(safe) + "\n", { encoding: "utf8", mode: 0o600 });
  return fp;
}

const DEFAULT_ACCOUNT_SWITCH_GRACE_MS = 30 * 1000; // 30 seconds
const DEFAULT_MAX_CLI_PROMPT_CHARS = 4000;
const RESUME_PROMPT_RE = /\b(?:continue where you left off|retry with the same models)\b/i;

export function isWindowsShellWrapper(wrapperPath = "", platform = process.platform) {
  if (typeof wrapperPath === "string" && /\.(?:cmd|bat)$/i.test(wrapperPath.trim())) {
    return true;
  }
  return platform === "win32";
}

export function validateHandoffPromptArg(
  prompt,
  { platform = process.platform, wrapperPath = "", allowMultiline = false } = {}
) {
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return {
      ok: false,
      reason: "empty_prompt",
      isWindowsWrapper: isWindowsShellWrapper(wrapperPath, platform),
      hasNewline: false,
      lineCount: 0,
      firstLineLength: 0,
      recommendation: "Provide a non-empty prompt or reference a UTF-8 handoff file.",
    };
  }
  const normalized = prompt.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const hasNewline = lines.length > 1;
  const isWindowsWrapper = isWindowsShellWrapper(wrapperPath, platform);
  if (hasNewline && isWindowsWrapper && !allowMultiline) {
    return {
      ok: false,
      reason: "windows_multiline_prompt_truncation",
      isWindowsWrapper: true,
      hasNewline: true,
      lineCount: lines.length,
      firstLineLength: lines[0].length,
      recommendation:
        "Use a single-line prompt or write the handoff body to a UTF-8 file and pass its path instead of multiline CLI args.",
    };
  }
  return {
    ok: true,
    reason: "ok",
    isWindowsWrapper,
    hasNewline,
    lineCount: lines.length,
    firstLineLength: lines[0].length,
    recommendation: null,
  };
}

export function formatSingleLineHandoffPrompt(
  prompt,
  { maxChars = DEFAULT_MAX_CLI_PROMPT_CHARS } = {}
) {
  if (typeof prompt !== "string") {
    throw new Error("Handoff prompt must be a string.");
  }
  const collapsed = prompt
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) {
    throw new Error("Handoff prompt cannot be empty.");
  }
  if (Number.isFinite(maxChars) && maxChars > 0 && collapsed.length > maxChars) {
    return {
      text: collapsed.slice(0, maxChars).trimEnd(),
      truncated: true,
      originalLength: collapsed.length,
    };
  }
  return {
    text: collapsed,
    truncated: false,
    originalLength: collapsed.length,
  };
}

export function assertSafeCliPrompt(prompt, options = {}) {
  const result = validateHandoffPromptArg(prompt, options);
  if (!result.ok) {
    throw new Error(`Unsafe CLI handoff prompt (${result.reason}): ${result.recommendation}`);
  }
  return result;
}

export function checkActiveRelayBeforeSpawn({
  sourceSessionId,
  activeSessions = [],
  lastAccountSwitchAt = null,
  accountSwitchGraceMs = DEFAULT_ACCOUNT_SWITCH_GRACE_MS,
  now = Date.now(),
} = {}) {
  const switchTs =
    typeof lastAccountSwitchAt === "number"
      ? lastAccountSwitchAt
      : lastAccountSwitchAt
        ? Date.parse(String(lastAccountSwitchAt))
        : NaN;
  if (Number.isFinite(switchTs)) {
    const elapsed = now - switchTs;
    if (elapsed >= 0 && elapsed < accountSwitchGraceMs) {
      return {
        allowed: false,
        reason: "account_switch_grace_window",
        waitMs: accountSwitchGraceMs - elapsed,
        existingSessionIds: [],
      };
    }
  }

  const srcId = typeof sourceSessionId === "string" ? sourceSessionId.trim() : "";
  const activeStates = new Set(["working", "running", "queued", "pending", "spawning"]);
  const matches = [];
  for (const s of Array.isArray(activeSessions) ? activeSessions : []) {
    if (!s || typeof s !== "object") continue;
    const state = String(s.state || s.status || "").trim().toLowerCase();
    const isActive = activeStates.has(state);
    const sameSource =
      srcId.length > 0 &&
      (s.sourceSessionId === srcId || s.parentSessionId === srcId || s.id === srcId);
    const autoRespawn = String(s.respawnReason || "").trim().toLowerCase() === "usage-limit";
    if (isActive && (sameSource || autoRespawn)) {
      matches.push(String(s.id || s.sessionId || "unknown"));
    }
  }
  if (matches.length > 0) {
    return {
      allowed: false,
      reason: "duplicate_active_relay",
      waitMs: 0,
      existingSessionIds: [...new Set(matches)],
    };
  }
  return { allowed: true, reason: "ok", waitMs: 0, existingSessionIds: [] };
}

export function detectSilentRelayStall({
  state,
  lastUserMessage = "",
  lastAssistantMessage = "",
  completionMarkers = [],
  idleMs = 0,
  stallThresholdMs = 0,
} = {}) {
  const normState = String(state || "").trim().toLowerCase();
  const userText = String(lastUserMessage || "").trim();
  const assistantText = String(lastAssistantMessage || "").trim();

  if (normState === "done" || normState === "idle" || normState === "completed") {
    if (RESUME_PROMPT_RE.test(userText) && assistantText.length === 0) {
      return { stalled: true, reason: "empty_reply_after_resume" };
    }
    const markers = Array.isArray(completionMarkers)
      ? completionMarkers.filter((m) => typeof m === "string" && m.length > 0)
      : [];
    if (markers.length > 0 && !markers.some((m) => assistantText.includes(m))) {
      return { stalled: true, reason: "missing_completion_marker" };
    }
  }

  if (
    (normState === "working" || normState === "running" || normState === "processing") &&
    Number.isFinite(stallThresholdMs) &&
    stallThresholdMs > 0 &&
    Number(idleMs) > stallThresholdMs
  ) {
    return { stalled: true, reason: "idle_timeout_while_working" };
  }

  return { stalled: false, reason: "ok" };
}
