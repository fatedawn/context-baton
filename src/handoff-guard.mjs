import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { redactSecretsAndPii } from "./redaction.mjs";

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
    return err?.code !== "ESRCH" && err?.code !== "EINVAL" && err?.code !== "ERR_INVALID_ARG_TYPE";
  }
}

export function memoryStatus(freeBytes, totalBytes, limit = Number(process.env.CONTEXT_BATON_MEMORY_LIMIT_PCT ?? 85)) {
  if (!Number.isFinite(limit) || limit <= 0 || limit > 100) throw new Error("Invalid CONTEXT_BATON_MEMORY_LIMIT_PCT");
  if (!(Number.isFinite(totalBytes) && totalBytes > 0 && Number.isFinite(freeBytes) && freeBytes >= 0)) {
    throw new Error("Host memory information unavailable");
  }
  const used = Math.max(0, (totalBytes - freeBytes) * 100 / totalBytes);
  return { freeBytes, totalBytes, usedPct: Math.round(used * 10) / 10, limit, paused: used >= limit || freeBytes < 3 * GiB };
}

export function normalizePath(p) {
  const raw = String(p || "").trim();
  if (!raw) return "";
  let norm = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[a-zA-Z]:\//.test(norm)) {
    norm = norm.toLowerCase();
  }
  return norm;
}

export function normalizeWorktreeIdentity(worktreeId) {
  const raw = String(worktreeId || "").trim().replace(/^id:/i, "");
  if (!raw) return "";
  const idx = raw.indexOf("::");
  if (idx === -1) return raw.toLowerCase();
  const repoPart = raw.slice(0, idx).trim().toLowerCase();
  const pathPart = normalizePath(raw.slice(idx + 2));
  return `${repoPart}::${pathPart}`;
}

export function stripOrcaSessionPrefix(rawId) {
  const s = String(rawId || "").trim();
  if (!s) return "";
  return s.startsWith("orca_session_id:") ? s.slice("orca_session_id:".length).trim() : s;
}

export function checkRotation({
  oldSessionId,
  history = [],
  freeBytes,
  totalBytes,
  now = Date.now(),
  forceRetryPending = false,
  pendingTtlMs = DEFAULT_PENDING_TTL_MS,
} = {}) {
  const safeHistory = Array.isArray(history) ? history : [];
  const srcId = typeof oldSessionId === "string" ? stripOrcaSessionPrefix(oldSessionId) : "";
  let previous;
  for (const row of safeHistory) {
    if (!srcId || stripOrcaSessionPrefix(row?.oldSessionId) !== srcId) continue;
    if (row.newSessionId) {
      throw new Error(`This source was already handed off; open successor ${row.newSessionId}. No agent started.`);
    }
    previous = row;
  }
  if (previous) {
    const prevAgeMs = now - Date.parse(previous.ts);
    const expired = Number.isFinite(prevAgeMs) && prevAgeMs > pendingTtlMs;
    if (previous.status !== "pending" || !(forceRetryPending || expired)) {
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
  if (totalBytes !== undefined) {
    const memory = memoryStatus(freeBytes, totalBytes);
    if (memory.paused) throw new Error(`Host memory reached the ${memory.limit}% limit. No agent started.`);
  }
  if (
    safeHistory.some((h) => {
      if (!h) return false;
      if (forceRetryPending && h.status === "pending" && !h.newSessionId && srcId && stripOrcaSessionPrefix(h.oldSessionId) === srcId) {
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
      .map((line, index) => {
        try {
          const row = JSON.parse(line);
          if (typeof row?.oldSessionId === "string" && stripOrcaSessionPrefix(row.oldSessionId)) return row;
          // Earlier manual launches without a source still count for cooldown.
          if (row?.oldSessionId === null && Object.hasOwn(row, "runId") && Number.isFinite(Date.parse(row.ts)) &&
              ((row.status === "pending" && row.newSessionId === null) ||
               (typeof row.newSessionId === "string" && row.newSessionId && row.handoffFile))) return row;
        } catch { /* Do not include potentially sensitive history in the error. */ }
        throw new Error(`Invalid rotation history record ${index + 1}. No agent started.`);
      });
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
}

// Publish a nonempty directory atomically. A reclaimer only removes the
// dead owner's unique entry. rmdir cannot remove a new owner's nonempty lock.
function clearAbandonedLock(lock, maxAgeMs) {
  const stat = fs.lstatSync(lock);
  if (stat.isDirectory()) {
    const entries = fs.readdirSync(lock);
    if (entries.length) {
      const match = /^([1-9]\d*)-[a-f0-9-]{36}$/.exec(entries[0]);
      if (entries.length !== 1 || !match || isProcessAlive(Number(match[1]))) return false;
      fs.unlinkSync(path.join(lock, entries[0]));
    }
    fs.rmdirSync(lock);
    return true;
  }
  // Migrate a pre-1.8.6 file. Its unlink cannot remove a new directory.
  if (!stat.isFile()) return false;
  const raw = fs.readFileSync(lock, "utf8");
  let pid;
  try { pid = JSON.parse(raw)?.pid; } catch { /* Interrupted legacy write. */ }
  if (Number.isSafeInteger(pid) && pid > 0 ? isProcessAlive(pid) : Date.now() - stat.mtimeMs <= maxAgeMs) return false;
  if (fs.lstatSync(lock).ino !== stat.ino || fs.readFileSync(lock, "utf8") !== raw) return false;
  fs.unlinkSync(lock);
  return true;
}

export function acquireRotationLock(root, { maxAgeMs = DEFAULT_LOCK_MAX_AGE_MS, maxRetries = 2 } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, "rotate-inflight.lock");
  const owner = process.pid + "-" + crypto.randomUUID();
  const stage = lock + "." + owner;
  fs.mkdirSync(stage, { mode: 0o700 });
  let acquired = false;
  try {
    fs.writeFileSync(path.join(stage, owner), "", { flag: "wx", mode: 0o600 });
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const current = fs.lstatSync(lock, { throwIfNoEntry: false });
        if (current?.isSymbolicLink()) {
          fs.unlinkSync(lock);
          continue;
        }
        if (current && !clearAbandonedLock(lock, maxAgeMs)) break;
        fs.renameSync(stage, lock);
        acquired = true;
        return () => {
          if (!acquired || !fs.existsSync(path.join(lock, owner))) return;
          fs.renameSync(lock, stage);
          acquired = false;
          fs.unlinkSync(path.join(stage, owner));
          fs.rmdirSync(stage);
        };
      } catch (err) {
        if (err.code === "EISDIR") break;
        if (!["ENOENT", "EEXIST", "ENOTEMPTY", "EPERM", "ENOTDIR", "EACCES"].includes(err.code)) throw err;
      }
    }
    throw Object.assign(new Error("Another rotation is in progress. No agent started."), { code: "ROTATION_BUSY" });
  } finally {
    if (!acquired) {
      fs.rmSync(path.join(stage, owner), { force: true });
    fs.rmSync(stage, { recursive: true, force: true });
    }
  }
}

export function withRotationLock(root, fn, options) {
  const release = acquireRotationLock(root, options);
  try { return fn(); } finally { release(); }
}

// A crash after submitting a launch is ambiguous. This claim outlives the
// process lock and is shared by direct, manual and automated Orca entrypoints.
export function claimOrcaLaunch(root, source) {
  const id = stripOrcaSessionPrefix(source);
  if (!id) throw new Error("Missing Orca source");
  const key = crypto.createHash("sha256").update(id).digest("hex");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(root, ".orca-launch-" + key), new Date().toISOString(), { flag: "wx", mode: 0o600 });
}

export function safeReleaseIds(workers, runId, now = Date.now(), cap = DEFAULT_RELEASE_CAP) {
  if (!runId || !Array.isArray(workers) || !Number.isInteger(cap) || cap <= 0) return [];
  const ids = [
    ...new Set(
      workers
        .filter((w) => {
          if (!w?.dispatchId || !w.resource) return false;
          const r = w.resource;
          const p = w.projection;
          return (
            w.runId === runId &&
            w.workerState === "succeeded" &&
            w.dispatchStatus === "completed" &&
            w.terminalState === "reclaimable" &&
            r?.ownerDispatchId === w.dispatchId &&
            r.ownershipState === "owned" &&
            ["reclaimable", "not_requested"].includes(r.releaseState) &&
            !r.retainedReason &&
            p?.host?.kind === "local" &&
            p?.stage?.activity === "done" &&
            p?.liveness?.verdict === "live" &&
            !p.attention?.requiresAction &&
            (Number.isSafeInteger(r.autoReleaseAt) || (typeof r.autoReleaseAt === "string" && /^\d{4}-\d\d-\d\dT/.test(r.autoReleaseAt))) &&
            Number(new Date(r.autoReleaseAt)) > 0 && Number(new Date(r.autoReleaseAt)) <= now
          );
        })
        .map((w) => w.dispatchId)
    ),
  ];
  return ids.slice(0, cap);
}

export function redactSecrets(input) {
  return redactSecretsAndPii(input);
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

  const srcId = typeof sourceSessionId === "string" ? stripOrcaSessionPrefix(sourceSessionId) : "";
  const activeStates = new Set(["working", "running", "queued", "pending", "spawning", "launching", "opening", "unattached", "blocked", "waiting", "in_progress", "in-progress", "starting", "streaming"]);
  const matches = [];
  for (const s of Array.isArray(activeSessions) ? activeSessions : []) {
    if (!s || typeof s !== "object") continue;
    const isActive = [s.state, s.status, s.mainAgentState].some(value => activeStates.has(String(value).trim().toLowerCase()));
    const sameSource = srcId && [s.sourceSessionId, s.parentSessionId, s.id, s.sessionId, s.orcaSessionId]
      .some(id => stripOrcaSessionPrefix(id) === srcId);
    const autoRespawn = String(s.respawnReason || "").trim().toLowerCase() === "usage-limit";
    if (isActive && (sameSource || autoRespawn)) {
      matches.push(String(s.orcaSessionId || s.id || s.sessionId || "unknown"));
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
