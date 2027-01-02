import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  withRotationLock,
  checkRotation,
  readRotationHistory,
  safeReleaseIds,
  takeoverPolicy,
  validateHandoffPromptArg,
  formatSingleLineHandoffPrompt,
  assertSafeCliPrompt,
  checkActiveRelayBeforeSpawn,
  detectSilentRelayStall,
} from "../src/handoff-guard.mjs";

const GiB = 1024 ** 3;
test("a crash releases the rotation on retry, but elapsed time never evicts a live owner", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rotation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, "rotate-inflight.lock");
  fs.writeFileSync(lock, JSON.stringify({pid:process.pid, since:"2001-01-01T00:00:00Z"}));
  assert.throws(() => withRotationLock(root, () => {}), /in progress/);
  fs.unlinkSync(lock);
  const url = new URL("../src/handoff-guard.mjs", import.meta.url);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { withRotationLock } from '${url}'; withRotationLock(process.argv[1], () => process.exit(42));`, root]);
  assert.equal(child.status, 42);
  fs.writeFileSync(path.join(root, "rotate-inflight.reclaim.lock"), "");
  withRotationLock(root, () => {
    assert.throws(() => withRotationLock(root, () => {}, { maxAgeMs: -1 }), /in progress/);
  });
  assert.equal(fs.existsSync(lock), false);
});

test("a dangling rotation-lock symlink does not permanently block a fresh owner", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rotation-link-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.symlinkSync(path.join(root, "missing-target"), path.join(root, "rotate-inflight.lock"), "file");
  withRotationLock(root, () => assert.ok(fs.existsSync(path.join(root, "rotate-inflight.lock"))));
  assert.equal(fs.existsSync(path.join(root, "rotate-inflight.lock")), false);
});
const now = 1700000000000;
const row = (r = {}) => ({ ts: new Date(now - 60000).toISOString(), oldSessionId: "old", newSessionId: "new", ...r });

test("avoid relaunch from an already handed-off source", () =>
  assert.throws(() => checkRotation({ oldSessionId: "old", history: [row()], freeBytes: 8 * GiB, now }), /already handed off/));
test("restarts with known successor never spawn duplicate", () =>
  assert.throws(() => checkRotation({ oldSessionId: "old", history: [row({ newSessionId: null })], freeBytes: 8 * GiB, now }), /inspect before retrying/));
test("avoid concurrent burst across runs after recent launch", () =>
  assert.throws(() => checkRotation({ oldSessionId: "another", history: [row({ ts: new Date(now - 5000).toISOString() })], freeBytes: 8 * GiB, now }), /cooldown/));
test("avoid low-memory rotation, leave old session intact", () =>
  assert.throws(() => checkRotation({ oldSessionId: "old", history: [], freeBytes: 2 * GiB, now }), /memory/));
test("known idle and enough memory passes", () =>
  assert.doesNotThrow(() => checkRotation({ oldSessionId: "another", history: [row()], freeBytes: 8 * GiB, now })));

test("retrying a stale pending launch cannot hide an existing successor", () => {
  const pending = row({ status: "pending", newSessionId: null, ts: new Date(now - 3600000).toISOString() });
  const check = (history, forceRetryPending = false) =>
    checkRotation({ oldSessionId: "old", history, freeBytes: 8 * GiB, now, forceRetryPending });
  assert.doesNotThrow(() => check([pending]));
  assert.throws(() => check([row(), pending]), /already handed off/);
  assert.throws(() => check([row(), pending], true), /already handed off/);
  for (const ts of [undefined, "broken"]) {
    assert.throws(() => check([{ ...pending, ts }]), /inspect before retrying/);
  }
});

test("a truncated rotation history blocks instead of dropping a possible launch", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rotation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(readRotationHistory(root), []);
  const file = path.join(root, "history.jsonl");
  fs.writeFileSync(file, JSON.stringify(row()) + "\n");
  assert.deepEqual(readRotationHistory(root), [row()]);
  const legacy = { ts: new Date(now).toISOString(), oldSessionId: null, runId: null, status: "pending", newSessionId: null };
  fs.appendFileSync(file, JSON.stringify(legacy) + "\n");
  assert.throws(() => checkRotation({ oldSessionId: "other", history: readRotationHistory(root),
    freeBytes: 8 * GiB, now }), /cooldown/);
  fs.appendFileSync(file, '{"oldSessionId":');
  assert.throws(() => readRotationHistory(root), /Invalid rotation history/);
});

test("an out-of-range PID cannot hold a legacy rotation lock forever", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rotation-invalid-pid-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "rotate-inflight.lock"), JSON.stringify({pid:Number.MAX_SAFE_INTEGER,since:"2000-01-01T00:00:00Z"}));
  assert.doesNotThrow(() => withRotationLock(root, () => {}));
  assert.equal(fs.existsSync(path.join(root, "rotate-inflight.lock")), false);
});

const base = {
  dispatchId: "ctx_a",
  runId: "r",
  workerState: "succeeded",
  dispatchStatus: "completed",
  terminalState: "reclaimable",
  resource: { ownerDispatchId: "ctx_a", ownershipState: "owned", releaseState: "reclaimable", autoReleaseAt: now - 1 },
  projection: { host: { kind: "local" }, stage: { activity: "done" }, liveness: { verdict: "live" } },
};
test("only proven settled owned local workers can be scheduled for release", () =>
  assert.deepEqual(
    safeReleaseIds(
      [
        base,
        { ...base, dispatchId: "ctx_b" },
        { ...base, terminalState: "retained" },
        { ...base, resource: { ...base.resource, retainedReason: "user_requested" } },
        { ...base, projection: { ...base.projection, host: { kind: "remote" } } },
        { ...base, projection: { ...base.projection, stage: { activity: "working" } } },
        { ...base, resource: { ...base.resource, autoReleaseAt: now + 1 } },
      ],
      "r",
      now
    ),
    ["ctx_a"]
  ));

test("release cap fails closed for zero, invalid, and fractional limits", () => {
  assert.deepEqual(safeReleaseIds([base], "r", now, 0), []);
  assert.deepEqual(safeReleaseIds([base], "r", now, -1), []);
  assert.deepEqual(safeReleaseIds([base], "r", now, NaN), []);
  assert.deepEqual(safeReleaseIds([base], "r", now, 0.5), []);
  assert.deepEqual(safeReleaseIds(null, "r", now), []);
  assert.deepEqual(safeReleaseIds([null, {}, base], "r", now), ["ctx_a"]);
  assert.deepEqual(safeReleaseIds([base], "r", now, 1), ["ctx_a"]);
});

test("takeover instructions avoid persistent keep-open default and reusing live worker", () => {
  assert.match(takeoverPolicy, /--keep-open/);
  assert.match(takeoverPolicy, /Do not reuse a live worker/i);
  assert.doesNotMatch(takeoverPolicy, /[\u4e00-\u9fff]/);
});

// v1.2.0: Windows multiline prompt truncation guard
test("validateHandoffPromptArg blocks multiline prompts on Windows or .cmd wrappers", () => {
  const r1 = validateHandoffPromptArg("CRITICAL RULES:\nDo task 1", { platform: "win32" });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, "windows_multiline_prompt_truncation");
  assert.equal(r1.lineCount, 2);

  const r2 = validateHandoffPromptArg("line1\r\nline2", { platform: "linux", wrapperPath: "tool.cmd" });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, "windows_multiline_prompt_truncation");

  const r3 = validateHandoffPromptArg("single-line handoff prompt", { platform: "win32" });
  assert.equal(r3.ok, true);

  assert.throws(
    () => assertSafeCliPrompt("HEADER:\nBODY", { platform: "win32" }),
    /windows_multiline_prompt_truncation/
  );
});

test("formatSingleLineHandoffPrompt collapses newlines and reports truncation", () => {
  const out = formatSingleLineHandoffPrompt("Line 1\r\n  Line 2\nLine 3");
  assert.equal(out.text, "Line 1 Line 2 Line 3");
  assert.equal(out.truncated, false);

  const capped = formatSingleLineHandoffPrompt("alpha beta gamma", { maxChars: 10 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.text, "alpha beta");
});

// v1.2.0: Duplicate-launch & silent-stall guard
test("checkActiveRelayBeforeSpawn enforces account-switch grace window and blocks duplicates", () => {
  const grace = checkActiveRelayBeforeSpawn({
    sourceSessionId: "src-1",
    lastAccountSwitchAt: now - 10_000,
    accountSwitchGraceMs: 30_000,
    now,
  });
  assert.equal(grace.allowed, false);
  assert.equal(grace.reason, "account_switch_grace_window");
  assert.equal(grace.waitMs, 20_000);

  const dup = checkActiveRelayBeforeSpawn({
    sourceSessionId: "src-1",
    activeSessions: [{ id: "child-1", parentSessionId: "src-1", state: "working" }],
    lastAccountSwitchAt: now - 60_000,
    now,
  });
  assert.equal(dup.allowed, false);
  assert.equal(dup.reason, "duplicate_active_relay");
  assert.deepEqual(dup.existingSessionIds, ["child-1"]);

  const respawn = checkActiveRelayBeforeSpawn({
    sourceSessionId: "src-2",
    activeSessions: [{ id: "auto-1", respawnReason: "usage-limit", state: "queued" }],
    now,
  });
  assert.equal(respawn.allowed, false);
  assert.equal(respawn.reason, "duplicate_active_relay");

  const ok = checkActiveRelayBeforeSpawn({
    sourceSessionId: "src-1",
    activeSessions: [{ id: "old-1", parentSessionId: "src-1", state: "done" }],
    lastAccountSwitchAt: now - 60_000,
    now,
  });
  assert.equal(ok.allowed, true);
});

test("detectSilentRelayStall flags empty resume replies, missing markers, and working timeouts", () => {
  assert.deepEqual(
    detectSilentRelayStall({
      state: "done",
      lastUserMessage: "Continue where you left off. Retry with the same models.",
      lastAssistantMessage: "",
    }),
    { stalled: true, reason: "empty_reply_after_resume" }
  );

  assert.deepEqual(
    detectSilentRelayStall({
      state: "idle",
      lastAssistantMessage: "partial update without marker",
      completionMarkers: ["DONE", "VERIFIED"],
    }),
    { stalled: true, reason: "missing_completion_marker" }
  );

  assert.deepEqual(
    detectSilentRelayStall({
      state: "working",
      idleMs: 120_000,
      stallThresholdMs: 60_000,
    }),
    { stalled: true, reason: "idle_timeout_while_working" }
  );

  assert.deepEqual(
    detectSilentRelayStall({
      state: "done",
      lastUserMessage: "Continue where you left off.",
      lastAssistantMessage: "All checks VERIFIED.",
      completionMarkers: ["VERIFIED"],
    }),
    { stalled: false, reason: "ok" }
  );
});

test("active Orca relay identifiers and in-progress host states block duplicate launches", () => {
  for (const active of [{ orcaSessionId: "source", mainAgentState: "working" },
    { sessionId: "source", state: "idle", status: "in_progress" }]) {
    const guard = checkActiveRelayBeforeSpawn({ sourceSessionId: "source", activeSessions: [active] });
    assert.equal(guard.allowed, false);
    assert.deepEqual(guard.existingSessionIds, ["source"]);
  }
  for (const state of ["launching", "opening", "unattached", "blocked", "waiting"]) {
    const guard = checkActiveRelayBeforeSpawn({ sourceSessionId: "source", activeSessions: [{ id: "child", parentSessionId: "source", state }] });
    assert.equal(guard.allowed, false, state);
  }
});
