import fs from "node:fs";
import path from "node:path";

const GiB = 1024 ** 3;
const DEFAULT_LOCK_MAX_AGE_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_PENDING_TTL_MS = 15 * 60 * 1000; // 15 minutes
const DEFAULT_RELEASE_CAP = 10;

export const takeoverPolicy =
  "： Run ，； --keep-open；。 worker ，。 worker  Orca 。 AGY/Codex ；。";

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
  history,
  freeBytes,
  now = Date.now(),
  forceRetryPending = false,
  pendingTtlMs = DEFAULT_PENDING_TTL_MS,
}) {
  const previous =
    oldSessionId && [...history].reverse().find((h) => h.oldSessionId === oldSessionId);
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
    history.some((h) => {
      if (forceRetryPending && h.status === "pending" && !h.newSessionId && h.oldSessionId === oldSessionId) {
        return false;
      }
      const age = now - Date.parse(h.ts);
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

export function withRotationLock(root, fn, { maxAgeMs = DEFAULT_LOCK_MAX_AGE_MS } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, "rotate-inflight.lock");

  const acquire = () => fs.openSync(lock, "wx", 0o600);
  let fd;
  try {
    fd = acquire();
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    let shouldReclaim = false;
    let reason = "";
    try {
      const raw = fs.readFileSync(lock, "utf8");
      const meta = JSON.parse(raw);
      const pid = Number(meta?.pid);
      const sinceMs = Date.parse(meta?.since);
      const stat = fs.statSync(lock);
      const ageMs = Number.isFinite(sinceMs) ? Date.now() - sinceMs : Date.now() - stat.mtimeMs;
      if (!isProcessAlive(pid)) {
        shouldReclaim = true;
        reason = `stale lock owner PID ${pid || "unknown"} is not alive`;
      } else if (ageMs > maxAgeMs) {
        shouldReclaim = true;
        reason = `lock exceeded max age (${Math.round(ageMs / 1000)}s > ${Math.round(maxAgeMs / 1000)}s)`;
      }
    } catch {
      // Corrupt or empty lock file — reclaim if older than maxAgeMs
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > maxAgeMs) {
          shouldReclaim = true;
          reason = "unreadable lock exceeded max age";
        }
      } catch {
        shouldReclaim = true;
        reason = "lock vanished during inspection";
      }
    }
    if (!shouldReclaim) {
      throw new Error(
        "Another Orca rotation is in progress or was interrupted; keep the old window and inspect the existing lock. No agent started."
      );
    }
    console.error(`[context-baton] Reclaiming stale rotation lock (${reason}).`);
    try {
      fs.unlinkSync(lock);
    } catch (unlinkErr) {
      if (unlinkErr.code !== "ENOENT") throw unlinkErr;
    }
    fd = acquire();
  }

  try {
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(lock);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        console.error(`[context-baton] Warning: failed to remove lock file: ${err.message}`);
      }
    }
  }
}

export function safeReleaseIds(workers, runId, now = Date.now(), cap = DEFAULT_RELEASE_CAP) {
  if (!runId) return [];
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
  return Number.isFinite(cap) && cap > 0 ? ids.slice(0, cap) : ids;
}

export function redactSecrets(input) {
  if (typeof input !== "string" || !input) return "";
  return input
    .replace(/\b(sk-[A-Za-z0-9_\-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_\-]{16,}|AIza[0-9A-Za-z_\-]{20,})\b/g, "<REDACTED_KEY>")
    .replace(/(\bAuthorization\s*[:=]\s*Bearer\s+)[^\s"'`,;]+/gi, "$1<REDACTED>")
    .replace(/(\bBearer\s+)[A-Za-z0-9._\-]{16,}/gi, "$1<REDACTED>")
    .replace(/(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|password|passwd|secret|cookie|set-cookie)\s*[:=]\s*["']?)[^\s"'`,;&]+/gi, "$1<REDACTED>");
}

export function verifyPidIdentity(expected, current, { maxStartDriftMs = 2000 } = {}) {
  if (!expected || !current) return { ok: false, reason: "missing_identity" };
  if (!Number.isInteger(Number(expected.pid)) || Number(expected.pid) !== Number(current.pid)) {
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
  const safe = { ts: new Date().toISOString(), ...entry };
  fs.appendFileSync(fp, JSON.stringify(safe) + "\n", { encoding: "utf8", mode: 0o600 });
  return fp;
}