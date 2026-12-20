import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWatchTick } from "../src/watch.mjs";

const IDLE_OUTPUT = "assistant: Done. All tests pass.\n──────────\n› \n──────────\n";
const BUSY_OUTPUT = "⠋ Thinking (4s • esc to interrupt)\nRunning build...";
const GiB = 1024 ** 3;

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("watch --once below threshold takes no action", () => {
  const dir = mkTmpDir("cb-watch-");
  try {
    let archived = false;
    const res = runWatchTick({
      session: { sessionId: "s1", tokens: 45000, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      archiveOld: () => { archived = true; return { ok: true }; },
    });
    assert.equal(res.action, "none");
    assert.equal(res.reason, "BELOW_THRESHOLD");
    assert.equal(archived, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch blocks active/busy session even when over threshold", () => {
  const dir = mkTmpDir("cb-watch-");
  try {
    let launched = false;
    const res = runWatchTick({
      session: { sessionId: "s2", tokens: 95000, output: BUSY_OUTPUT },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      onRollover: () => { launched = true; return { ok: true }; },
    });
    assert.equal(res.action, "blocked");
    assert.equal(res.reason, "SESSION_NOT_IDLE");
    assert.equal(launched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch is dry-run safe by default when apply is false", () => {
  const dir = mkTmpDir("cb-watch-");
  const hoDir = path.join(dir, ".handoff");
  try {
    let launched = false;
    let archived = false;
    const res = runWatchTick({
      session: { sessionId: "s3", tokens: 92400, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: false,
      freeRamBytes: 8 * GiB,
      onRollover: () => { launched = true; return { ok: true }; },
      archiveOld: () => { archived = true; return { ok: true }; },
    });
    assert.equal(res.action, "would_rollover");
    assert.equal(res.reason, "DRY_RUN");
    assert.equal(fs.existsSync(hoDir), false);
    assert.equal(launched, false);
    assert.equal(archived, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch rolls over, writes scrubbed handoff, and archives old only after successor succeeds & PID verified", () => {
  const dir = mkTmpDir("cb-watch-");
  const hoDir = path.join(dir, ".handoff");
  const calls = [];
  const pidInfo = { pid: 4242, name: "node.exe", createdAtMs: 1700000000000, cmdLine: "node worker.js" };
  try {
    const res = runWatchTick({
      session: { sessionId: "s4", tokens: 92400, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      expectedPid: { ...pidInfo, cmdMustInclude: "worker.js" },
      currentPid: pidInfo,
      onRollover: (hoPath) => {
        calls.push("launch");
        assert.equal(fs.existsSync(hoPath), true);
        return { ok: true };
      },
      archiveOld: (sid) => {
        calls.push(`archive:${sid}`);
        return { ok: true };
      },
    });
    assert.equal(res.action, "rolled_over");
    assert.equal(res.successorOk, true);
    assert.equal(res.archived, true);
    assert.equal(res.archiveReason, "ARCHIVED");
    assert.deepEqual(calls, ["launch", "archive:s4"]);
    const md = fs.readFileSync(res.handoffPath, "utf8");
    assert.match(md, /## 1\. Goal/);
    assert.match(md, /## 6\. Next Concrete Steps/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch keeps old window open if successor launch fails", () => {
  const dir = mkTmpDir("cb-watch-");
  const hoDir = path.join(dir, ".handoff");
  const pidInfo = { pid: 4242, name: "node.exe", createdAtMs: 1700000000000, cmdLine: "node worker.js" };
  let archived = false;
  try {
    const res = runWatchTick({
      session: { sessionId: "s5", tokens: 92400, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      expectedPid: pidInfo,
      currentPid: pidInfo,
      onRollover: () => {
        throw new Error("spawn failed");
      },
      archiveOld: () => {
        archived = true;
        return { ok: true };
      },
    });
    assert.equal(res.action, "rollover_failed");
    assert.equal(res.reason, "SUCCESSOR_LAUNCH_FAILED");
    assert.equal(res.archived, false);
    assert.equal(archived, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
