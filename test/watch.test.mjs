import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runWatchTick, startWatcher } from "../src/watch.mjs";
import { searchTranscript } from "../src/trusted-core.mjs";

const IDLE_OUTPUT = "assistant: Done. All tests pass.\n──────────\n› \n──────────\n";
const BUSY_OUTPUT = "⠋ Thinking (4s • esc to interrupt)\nRunning build...";
const GiB = 1024 ** 3;

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("memory pressure pauses new launches before writes, then clears on the next tick", () => {
  const opts = {
    session: {sessionId: "primary", tokens: 210000, output: IDLE_OUTPUT},
    totalRamBytes: 40 * GiB, freeRamBytes: 6 * GiB,
    onRollover: () => assert.fail("must not launch under pressure"),
  };
  const blocked = runWatchTick({...opts, apply: true});
  assert.equal(blocked.reason, "ROTATION_GUARD_BLOCKED");
  assert.match(blocked.error, /85%/);
  assert.equal(runWatchTick({...opts, freeRamBytes: 7 * GiB}).action, "would_rollover");
});

test("watch prefers the current context count and never falls back from an invalid one", () => {
  const tick = (usage) => runWatchTick({
    session: { sessionId: "context", output: IDLE_OUTPUT, ...usage },
    threshold: 90000, freeRamBytes: 8 * GiB,
  });
  assert.equal(tick({ currentContextTokens: 95000 }).action, "would_rollover");
  assert.equal(tick({ currentContextTokens: 1, inputTokens: 410000 }).reason, "BELOW_THRESHOLD");
  for (const currentContextTokens of [null, "95000", [95000], 95000.5, -1, Infinity]) {
    assert.equal(tick({ currentContextTokens, tokens: 410000 }).reason, "TOKEN_COUNT_UNKNOWN");
  }
});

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

test("watch skips transcript I/O below budget and when host status blocks a stale prompt", () => {
  const dir = mkTmpDir("cb-watch-read-");
  const statusFile = path.join(dir, "status.json");
  const opts = { statusFile, transcriptFile: path.join(dir, "missing"), threshold: 90000, freeRamBytes: 8 * GiB };
  try {
    fs.writeFileSync(statusFile, JSON.stringify({ tokens: 1 }));
    assert.equal(runWatchTick(opts).reason, "BELOW_THRESHOLD");
    for (const busy of [{ status: "running" }, { status: "waiting" }, { pendingRequestCount: 1 }, { pendingBackgroundTasks: [{}] }]) {
      fs.writeFileSync(statusFile, JSON.stringify({ tokens: 95000, output: IDLE_OUTPUT, ...busy }));
      assert.equal(runWatchTick(opts).reason, "SESSION_NOT_IDLE");
    }
    fs.writeFileSync(statusFile, JSON.stringify({ sessionId: "prior", tokens: 95000 }));
    const history = [{ oldSessionId: "prior", newSessionId: "successor" }];
    assert.equal(runWatchTick({ ...opts, history }).reason, "ROTATION_GUARD_BLOCKED");
    assert.equal(runWatchTick({ ...opts, freeRamBytes: 1 }).reason, "ROTATION_GUARD_BLOCKED");
    assert.throws(() => runWatchTick(opts), { code: "ENOENT" });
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

test("watch never archives when successor reports failure, skip, or dry-run", () => {
  const dir = mkTmpDir("cb-watch-");
  try {
    const pid = { pid: 4242, name: "node.exe", createdAtMs: 1700000000000, cmdLine: "node worker.js" };
    let attempt = 0;
    for (const response of [
      { ok: false, supersededBy: "not-started" },
      { ok: true, dryRun: true },
      { ok: true, skipped: true },
      { ok: true, skipped: "true" },
      { ok: true, stdout: '{"ok":true,"dryRun":1}' },
      { ok: true, stdout: '{"ok":true,"supersededBy":{}}' },
      { ok: true, stdout: "{bad" },
      { ok: true, stdout: '{"skipped":true,"supersededBy":"skipped"}' },
      { ok: true, stdout: '{"ok":false,"batonId":"bad-id"}' },
      { ok: true, stdout: JSON.stringify({ ok: false, supersededBy: "unlaunched" }) },
      { ok: true, stdout: JSON.stringify({ ok: true, dryRun: true }) },
    ]) {
      let archived = false;
      const res = runWatchTick({
        session: { sessionId: "unconfirmed-" + attempt++, tokens: 92400, output: IDLE_OUTPUT },
        cwd: dir,
        handoffDir: path.join(dir, ".handoff"),
        threshold: 90000,
        apply: true,
        freeRamBytes: 8 * GiB,
        expectedPid: pid,
        currentPid: pid,
        onRollover: () => response,
        archiveOld: () => { archived = true; return { ok: true }; },
      });
      assert.equal(res.action, "rollover_failed");
      assert.match(res.reason, /^SUCCESSOR_(NOT_CONFIRMED|LAUNCH_FAILED)$/);
      assert.equal(res.summary.batonId, null);
      assert.equal(res.archived, false);
      assert.equal(res.summary.supersededBy, null);
      assert.equal(archived, false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch blocks silent relay stall (empty reply after resume)", () => {
  const dir = mkTmpDir("cb-watch-");
  try {
    let launched = false;
    const res = runWatchTick({
      session: {
        sessionId: "s6",
        tokens: 95000,
        output: IDLE_OUTPUT,
        lastUserMessage: "continue where you left off",
        lastAssistantMessage: "",
      },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      onRollover: () => { launched = true; return { ok: true }; },
    });
    assert.equal(res.action, "blocked");
    assert.equal(res.reason, "SILENT_RELAY_STALL");
    assert.equal(res.stallReason, "empty_reply_after_resume");
    assert.equal(launched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch blocks duplicate active relay and account-switch grace window", () => {
  const dir = mkTmpDir("cb-watch-");
  const now = Date.parse("2026-12-21T20:00:00Z");
  try {
    let launched = false;
    const dup = runWatchTick({
      session: { sessionId: "s7", tokens: 95000, output: IDLE_OUTPUT },
      activeSessions: [{ id: "s7-child", sourceSessionId: "s7", state: "working" }],
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      now,
      onRollover: () => { launched = true; return { ok: true }; },
    });
    assert.equal(dup.action, "blocked");
    assert.equal(dup.reason, "DUPLICATE_ACTIVE_RELAY");
    assert.deepEqual(dup.existingSessionIds, ["s7-child"]);
    assert.equal(launched, false);

    const grace = runWatchTick({
      session: { sessionId: "s8", tokens: 95000, output: IDLE_OUTPUT },
      lastAccountSwitchAt: new Date(now - 5000).toISOString(),
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      now,
      onRollover: () => { launched = true; return { ok: true }; },
    });
    assert.equal(grace.action, "blocked");
    assert.equal(grace.reason, "ACCOUNT_SWITCH_GRACE");
    assert.equal(launched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch blocks multiline CLI handoff prompt on Windows or .cmd wrapper", () => {
  const dir = mkTmpDir("cb-watch-");
  try {
    let launched = false;
    const res = runWatchTick({
      session: { sessionId: "s9", tokens: 95000, output: IDLE_OUTPUT },
      handoffPrompt: "RULE 1\nRULE 2",
      wrapperPath: "launch.cmd",
      platform: "win32",
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      onRollover: () => { launched = true; return { ok: true }; },
    });
    assert.equal(res.action, "blocked");
    assert.equal(res.reason, "UNSAFE_CLI_PROMPT");
    assert.equal(launched, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch passes structured summary payload to rollover and archive hooks", () => {
  const dir = mkTmpDir("cb-watch-summary-");
  const hoDir = path.join(dir, ".handoff");
  const pidInfo = { pid: 5151, name: "node.exe", createdAtMs: 1700000000000, cmdLine: "node worker.js" };
  let rolloverSummary = null;
  let archiveSummary = null;
  try {
    const res = runWatchTick({
      session: {
        sessionId: "s10",
        orcaSessionId: "chat-10",
        orcaWorktreeId: "repo::/src",
        driver: "codex",
        kind: "chat",
        model: "custom/model",
        reasoningEffort: "ultra",
        title: "Refactor parser",
        batonId: "baton-10",
        generation: 2,
        decisionCount: 4,
        tokens: 94000,
        output: IDLE_OUTPUT,
      },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      expectedPid: { ...pidInfo, cmdMustInclude: "worker.js" },
      currentPid: pidInfo,
      now: Date.parse("2026-12-22T01:00:00.000Z"),
      onRollover: (_hoPath, summary) => {
        rolloverSummary = { ...summary };
        return { ok: true, supersededBy: "s11" };
      },
      archiveOld: (_sid, summary) => {
        archiveSummary = { ...summary };
        return { ok: true };
      },
    });
    assert.equal(res.action, "rolled_over");
    assert.equal(res.archived, true);
    assert.equal(rolloverSummary.title, "Refactor parser");
    assert.equal(rolloverSummary.batonId, "baton-10");
    assert.equal(rolloverSummary.sessionId, "s10");
    assert.equal(rolloverSummary.orcaSessionId, "chat-10");
    assert.equal(rolloverSummary.worktreeId, "repo::/src");
    assert.equal(rolloverSummary.driver, "codex");
    assert.equal(rolloverSummary.kind, "chat");
    assert.equal(rolloverSummary.model, "custom/model");
    assert.equal(rolloverSummary.effort, "ultra");
    assert.equal(rolloverSummary.generation, 2);
    assert.equal(rolloverSummary.decisionCount, 4);
    assert.equal(rolloverSummary.archivedAt, null);
    assert.equal(archiveSummary.supersededBy, "s11");
    assert.equal(archiveSummary.handoffPath, res.handoffPath);
    assert.equal(archiveSummary.archivedAt, "2026-12-22T01:00:00.000Z");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch blocks archiveOld when PID verification fails or is missing", () => {
  const dir = mkTmpDir("cb-watch-pid-");
  const hoDir = path.join(dir, ".handoff");
  let archived = false;
  try {
    const res = runWatchTick({
      session: { sessionId: "s11", tokens: 95000, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      expectedPid: { pid: 1001, name: "node.exe", createdAtMs: 1700000000000 },
      currentPid: { pid: 2002, name: "node.exe", createdAtMs: 1700000000000 },
      onRollover: () => ({ ok: true }),
      archiveOld: () => {
        archived = true;
        return { ok: true };
      },
    });
    assert.equal(res.action, "rolled_over");
    assert.equal(res.successorOk, true);
    assert.equal(res.archived, false);
    assert.match(res.archiveReason, /^PID_VERIFY_FAILED:/);
    assert.equal(archived, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch runs pre-rollover redacted transcript export before onRollover and indexes for search", () => {
  const dir = mkTmpDir("cb-watch-tx-export-");
  const hoDir = path.join(dir, ".handoff");
  const events = [];
  const fakeKey = ["sk", "EXPORTSECRET99999999999999"].join("-");
  try {
    // Dry-run does not execute transcriptExport
    const dryRes = runWatchTick({
      session: { sessionId: "s-tx-1", tokens: 95000, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: false,
      freeRamBytes: 8 * GiB,
      transcriptExport: () => {
        events.push("export");
        return { stdout: `Discussed migration plan API_KEY=${fakeKey}` };
      },
    });
    assert.equal(dryRes.action, "would_rollover");
    assert.deepEqual(events, []);

    // Apply mode exports BEFORE onRollover, redacts secrets, and indexes into TRANSCRIPT.jsonl
    const res = runWatchTick({
      session: { sessionId: "s-tx-1", tokens: 95000, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      transcriptExport: () => {
        events.push("export");
        return { stdout: `Discussed migration plan API_KEY=${fakeKey}` };
      },
      onRollover: () => {
        events.push("rollover");
        return { ok: true, supersededBy: "s-tx-2" };
      },
    });

    assert.equal(res.action, "rolled_over");
    assert.equal(res.transcriptExported, true);
    assert.equal(res.transcriptExportReason, "EXPORTED");
    assert.equal(typeof res.transcriptPath, "string");
    assert.equal(res.transcriptSeq, 1);
    assert.deepEqual(events, ["export", "rollover"]);

    const rawFile = fs.readFileSync(res.transcriptPath, "utf8");
    assert.equal(rawFile.includes(fakeKey), false);
    assert.match(rawFile, /<REDACTED_[A-Z_]+>/);

    const found = searchTranscript({ repoRoot: dir, query: "migration plan" });
    assert.equal(found.results.length, 1);
    assert.equal(found.results[0].session_id, "s-tx-1");
    assert.equal(found.results[0].trust_boundary, "external_log");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch records transcript export failure without crashing rollover", () => {
  const dir = mkTmpDir("cb-watch-tx-fail-");
  const hoDir = path.join(dir, ".handoff");
  try {
    const res = runWatchTick({
      session: { sessionId: "s-tx-err", tokens: 95000, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: hoDir,
      threshold: 90000,
      apply: true,
      freeRamBytes: 8 * GiB,
      transcriptExport: () => {
        throw new Error("exporter unavailable");
      },
      onRollover: () => ({ ok: true }),
    });
    assert.equal(res.action, "rolled_over");
    assert.equal(res.successorOk, true);
    assert.equal(res.transcriptExported, false);
    assert.match(res.transcriptExportReason, /^TRANSCRIPT_EXPORT_FAILED:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watcher reports bad status as blocked and retries after it becomes valid", async () => {
  const dir = mkTmpDir("cb-watch-retry-");
  const statusFile = path.join(dir, "status.json");
  const abort = new AbortController();
  fs.writeFileSync(statusFile, "{");
  const ticks = [];
  try {
    await startWatcher({
      statusFile,
      threshold: 90000,
      intervalMs: 50,
      signal: abort.signal,
      onTick(res) {
        ticks.push(res);
        if (ticks.length === 1) {
          fs.writeFileSync(statusFile, JSON.stringify({ sessionId: "retry", tokens: 10 }));
        } else {
          abort.abort();
        }
      },
    });
    assert.equal(ticks[0].action, "blocked");
    assert.equal(ticks[0].reason, "WATCH_TICK_ERROR");
    assert.equal(ticks[1].action, "none");
    assert.equal(ticks[1].reason, "BELOW_THRESHOLD");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watcher stops when a launch may have succeeded but its receipt is malformed", async () => {
  const dir = mkTmpDir("cb-watch-uncertain-");
  const signal = AbortSignal.timeout(3000);
  let launches = 0;
  try {
    const result = await startWatcher({
      session: { sessionId: "uncertain", tokens: 210000, output: IDLE_OUTPUT },
      cwd: dir, freeRamBytes: 8 * GiB, totalRamBytes: 16 * GiB,
      intervalMs: 50, apply: true, signal,
      onRollover() {
        launches++;
        return { ok: true, stdout: "{" };
      },
    });
    assert.equal(result.action, "rollover_failed");
    assert.equal(launches, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watcher stops after a successful rollover instead of relaunching the same source", async () => {
  const dir = mkTmpDir("cb-watch-stop-");
  const statusFile = path.join(dir, "status.json");
  fs.writeFileSync(statusFile, JSON.stringify({ sessionId: "repeat", tokens: 1 }));
  let launches = 0;
  try {
    const result = await startWatcher({
      statusFile,
      threshold: 90000,
      intervalMs: 50,
      cwd: dir,
      freeRamBytes: 8 * GiB,
      totalRamBytes: 16 * GiB,
      apply: true,
      onRollover: () => {
        launches++;
        return { ok: true, supersededBy: "successor" };
      },
      signal: AbortSignal.timeout(3000),
      onTick(res) {
        if (res.action === "none") fs.writeFileSync(statusFile, JSON.stringify({ sessionId: "repeat", tokens: 95000, output: IDLE_OUTPUT }));
      },
    });
    assert.equal(result.action, "rolled_over");
    assert.equal(launches, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("watch prevents repeat Orca launches after an uncertain result and limits hook diagnostics", () => {
  const dir = mkTmpDir("cb-orca-repeat-");
  try {
    const opts = {
      session: { sessionId: "native", orcaSessionId: "orca", model: "sk-abcdefghijklmnop", tokens: 220000, output: IDLE_OUTPUT },
      cwd: dir, apply: true, freeRamBytes: 8 * GiB, totalRamBytes: 16 * GiB,
      onRollover: [process.execPath, "-e", "console.log(JSON.stringify({error: 'SOURCE_NOT_SETTLED', detail: 'private'})); process.exitCode=1"],
    };
    const result = runWatchTick(opts);
    assert.equal(result.hookError, "SOURCE_NOT_SETTLED");
    assert.equal(result.summary.model, undefined);
    assert.doesNotMatch(JSON.stringify(result), /private|sk-abcdefghijklmnop/);
    opts.session.tokens += 8000;
    opts.session.sessionId = "changed-provider-thread";
    opts.session.orcaSessionId = "orca_session_id:orca";
    assert.equal(runWatchTick(opts).reason, "HANDOFF_EXISTS");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("in-memory launch claims without a separate Orca ID survive a restart", (t) => {
  const dir = mkTmpDir("cb-once-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let attempts = 0;
  const opts = {
    session: { sessionId: "old", tokens: 210000, output: IDLE_OUTPUT },
    cwd: dir, apply: true, freeRamBytes: 8 * GiB, totalRamBytes: 16 * GiB,
    onRollover: () => { attempts++; return { ok: false }; },
  };
  assert.equal(runWatchTick(opts).action, "rollover_failed");
  opts.session.sessionId = "orca_session_id:old";
  assert.equal(runWatchTick(opts).reason, "HANDOFF_EXISTS");
  opts.session.orcaSessionId = "old";
  assert.equal(runWatchTick(opts).reason, "HANDOFF_EXISTS");
  assert.equal(attempts, 1);
});

test("long distinct session IDs do not collide in handoff claim filenames", t => {
  const dir=mkTmpDir("cb-long-session-");
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const base="session-"+"x".repeat(80);
  const run=id=>runWatchTick({session:{sessionId:id,tokens:210000,output:IDLE_OUTPUT},cwd:dir,
    handoffDir:path.join(dir,"handoffs"),apply:true,freeRamBytes:8*GiB,totalRamBytes:16*GiB,
    onRollover:()=>({ok:true,supersededBy:"successor-"+id.slice(-1)})});
  assert.equal(run(base+"a").action,"rolled_over");
  assert.equal(run(base+"b").action,"rolled_over");
  assert.equal(fs.readdirSync(path.join(dir,"handoffs")).filter(x=>x.startsWith("handoff-")).length,2);
});

test("watch checks host state conflicts before trusting an idle prompt", () => {
  for (const change of [{ state: "running" }, { mainAgentState: "working" }, { activity: "streaming" },
    { streaming: true }, { finish_reason: "length" }, { tool_calls: [{}] }]) {
    const result = runWatchTick({ session: { sessionId: "t", tokens: 220000, status: "idle", ...change,
      get output() { throw Error("read a busy reply"); } }, freeRamBytes: 8 * GiB });
    assert.equal(result.reason, "SESSION_NOT_IDLE", JSON.stringify(change));
  }
});
