import { resolveRolloverThreshold, runWatchTick } from "../src/watch.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initTrustedState, prepareHandoff, ackHandoff, collectRepoBinding } from "../src/trusted-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, "..", "bin", "context-baton.mjs");
const PKG_VERSION = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8")).version;

function runCli(args, input) {
  // Keep watch fixtures independent of host load. The guard tests cover low memory.
  const preloads = args[0] === "watch"
    ? ["--import", "data:text/javascript,import os from 'node:os'%3B os.freemem=()=>8*1024**3%3B os.totalmem=()=>16*1024**3"]
    : [];
  return execFileSync(process.execPath, [...preloads, BIN, ...args], {
    encoding: "utf8",
    input,
    stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

test("CLI --help prints usage and guarantees", () => {
  const out = runCli(["--help"]);
  assert.equal(runCli(["--version"]).trim(), PKG_VERSION);
  assert.ok(out.includes(`context-baton v${PKG_VERSION}`));
  assert.match(out, /demo/);
  assert.match(out, /snapshot/);
  assert.match(out, /check/);
  assert.match(out, /guard-check/);
  assert.match(out, /history/);
  assert.match(out, /session-list/);
  assert.match(out, /--on-rollover-cmd/);
  assert.match(out, /--archive-old-cmd/);
  assert.match(out, /redact/);
  assert.match(out, /bench/);
  assert.match(out, /auth\.json/);
});

test("CLI demo runs self-contained showcase cleanly", () => {
  const out = runCli(["demo"]);
  assert.match(out, /PROCESSING/);
  assert.match(out, /BLOCKED/);
  assert.match(out, /COMPLETED/);
  assert.match(out, /SAFE TO ROLLOVER/);
  assert.match(out, /<REDACTED/);
  assert.match(out, /-96\.8%/);
  assert.match(out, /-47\.6%/);
  assert.match(out, /-55\.2%/);
});

test("CLI snapshot --json returns valid git snapshot object", () => {
  const repoRoot = path.resolve(__dirname, "..");
  const out = runCli(["snapshot", repoRoot, "--json"]);
  const snap = JSON.parse(out);
  assert.equal(typeof snap.ok, "boolean");
  assert.equal(snap.isGitRepo, true);
  assert.equal(typeof snap.branch, "string");
  assert.equal(typeof snap.head, "string");
  assert.equal(typeof snap.dirtyCount, "number");
});

test("CLI check --json classifies terminal output from stdin", () => {
  const out = runCli(
    ["check", "--json"],
    "assistant: Done.\n──────────\n› \n──────────\n"
  );
  const res = JSON.parse(out);
  assert.equal(res.state, "COMPLETED");
  assert.equal(res.safeToRollover, true);
});

test("CLI redact scrubs synthetic secrets from stdin", () => {
  const fakeKey = "sk-TESTKEY000000000000000000";
  const out = runCli(["redact"], `API_KEY=${fakeKey}\n`);
  assert.doesNotMatch(out, /sk-TESTKEY/);
  assert.match(out, /REDACTED/);
});

test("CLI bench outputs modeled savings JSON", () => {
  const out = runCli(["bench"]);
  const data = JSON.parse(out);
  assert.equal(data.savingsPct, 55.2);
  assert.equal(data.perTier.coordinator.quotaSavedVsSinglePct, 96.8);
  assert.equal(data.perTier.workerRoll.savingsPct, 47.6);
});

test("CLI guard-check blocks multiline Windows prompts and flags silent stalls", () => {
  const okOut = runCli(["guard-check", "--prompt", "single-line handoff", "--platform", "win32", "--json"]);
  assert.equal(JSON.parse(okOut).ok, true);

  let blockedExit = 0;
  let blockedOut = "";
  try {
    runCli(["guard-check", "--prompt", "line1\nline2", "--wrapper", "agent.cmd", "--platform", "win32", "--json"]);
  } catch (err) {
    blockedExit = err.status;
    blockedOut = String(err.stdout || "");
  }
  assert.equal(blockedExit, 1);
  const blocked = JSON.parse(blockedOut);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.checks.prompt.reason, "windows_multiline_prompt_truncation");

  let stallExit = 0;
  let stallOut = "";
  try {
    runCli([
      "guard-check",
      "--state", "done",
      "--last-user", "continue where you left off",
      "--last-assistant", "",
      "--json",
    ]);
  } catch (err) {
    stallExit = err.status;
    stallOut = String(err.stdout || "");
  }
  assert.equal(stallExit, 1);
  const stalled = JSON.parse(stallOut);
  assert.equal(stalled.ok, false);
  assert.equal(stalled.checks.silentStall.reason, "empty_reply_after_resume");
});

test("CLI watch hook flags are dry-run safe by default, pass summary payload, and enforce PID gate", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-watch-"));
  try {
    const statusPath = path.join(dir, "status.json");
    const hoDir = path.join(dir, ".handoff");
    const logPath = path.join(dir, "hook.log.jsonl");
    const adapterPath = path.join(dir, "adapter.mjs");
    const expectedPidPath = path.join(dir, "expected-pid.json");
    const currentPidPath = path.join(dir, "current-pid.json");
    const wrongPidPath = path.join(dir, "wrong-pid.json");
    const pid = { pid: 7777, name: "node.exe", createdAtMs: 1700000000000, cmdLine: "node worker.js" };

    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        sessionId: "sess-a",
        title: "Sidebar cleanup",
        batonId: "baton-a",
        generation: 1,
        decisionCount: 3,
        tokens: 205000,
        output: "assistant: Done.\n──────────\n› \n──────────\n",
      })
    );
    fs.writeFileSync(expectedPidPath, JSON.stringify({ ...pid, cmdMustInclude: "worker.js" }));
    fs.writeFileSync(currentPidPath, JSON.stringify(pid));
    fs.writeFileSync(wrongPidPath, JSON.stringify({ ...pid, pid: 8888 }));
    fs.writeFileSync(
      adapterPath,
      [
        "import fs from 'node:fs';",
        "const [,, mode, target] = process.argv;",
        "const summary = JSON.parse(process.env.CONTEXT_BATON_SUMMARY || '{}');",
        `fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ mode, target, summary }) + '\\n');`,
        "if (mode === 'rollover') process.stdout.write(JSON.stringify({ ok: true, supersededBy: 'sess-b' }));",
      ].join("\n")
    );

    // Dry-run default does not invoke hooks or write handoff
    const dryOut = runCli([
      "watch",
      "--status", statusPath,
      "--cwd", dir,
      "--handoff-dir", hoDir,
      "--once",
      "--json",
      "--on-rollover-cmd", process.execPath,
      "--on-rollover-arg", adapterPath,
      "--on-rollover-arg", "rollover",
      "--on-rollover-arg", "--apply",
      "--archive-old-arg", "--apply",
      "--transcript-export-arg", "--apply",
      "--archive-old-cmd", process.execPath,
      "--archive-old-arg", adapterPath,
      "--archive-old-arg", "archive",
      "--expected-pid-file", expectedPidPath,
      "--current-pid-file", currentPidPath,
    ]);
    const dryRecord = JSON.parse(dryOut);
    assert.equal(dryRecord.action, "would_rollover");
    assert.equal(dryRecord.apply, false);
    assert.equal(dryRecord.level, "info");
    assert.equal(dryRecord.sessionId, "sess-a");
    assert.ok(!Number.isNaN(Date.parse(dryRecord.timestamp)));
    assert.equal(fs.existsSync(logPath), false);
    assert.equal(fs.existsSync(hoDir), false);
    assert.throws(() => runCli(["watch", "--status", statusPath, "--once", "--threshold"]),
      /--threshold requires a value/);

    // Mismatched PID blocks archive-old hook
    const mismatchOut = runCli([
      "watch",
      "--status", statusPath,
      "--cwd", dir,
      "--handoff-dir", hoDir,
      "--once",
      "--apply",
      "--json",
      "--on-rollover-cmd", process.execPath,
      "--on-rollover-arg", adapterPath,
      "--on-rollover-arg", "rollover",
      "--archive-old-cmd", process.execPath,
      "--archive-old-arg", adapterPath,
      "--archive-old-arg", "archive",
      "--expected-pid-file", expectedPidPath,
      "--current-pid-file", wrongPidPath,
    ]);
    const mismatch = JSON.parse(mismatchOut);
    assert.equal(mismatch.successorOk, true);
    assert.equal(mismatch.archived, false);
    assert.match(mismatch.archiveReason, /^PID_VERIFY_FAILED:/);

    // A restarted CLI must not launch again even when the first archive failed.
    const restarted = JSON.parse(runCli([
      "watch", "--status", statusPath, "--cwd", dir, "--handoff-dir", hoDir,
      "--once", "--apply", "--json", "--on-rollover-cmd", process.execPath,
      "--on-rollover-arg", adapterPath, "--on-rollover-arg", "rollover",
    ]));
    assert.equal(restarted.reason, "HANDOFF_EXISTS");
    assert.equal(fs.readFileSync(logPath, "utf8").trim().split("\n").length, 1);

    // Test a fresh launch with a matching PID in an independent directory.
    fs.rmSync(logPath, { force: true });
    const applyOut = runCli([
      "watch",
      "--status", statusPath,
      "--cwd", dir,
      "--handoff-dir", path.join(dir, "fresh-handoff"),
      "--once",
      "--apply",
      "--json",
      "--on-rollover-cmd", process.execPath,
      "--on-rollover-arg", adapterPath,
      "--on-rollover-arg", "rollover",
      "--on-rollover-arg", "--no-auto-archive",
      "--archive-old-cmd", process.execPath,
      "--archive-old-arg", adapterPath,
      "--archive-old-arg", "archive",
      "--expected-pid-file", expectedPidPath,
      "--current-pid-file", currentPidPath,
    ]);
    const applied = JSON.parse(applyOut);
    assert.equal(applied.action, "rolled_over");
    assert.equal(applied.archived, true);
    const events = fs
      .readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(events.length, 2);
    assert.equal(events[0].mode, "rollover");
    assert.equal(events[0].target, "--no-auto-archive");
    assert.equal(events[1].mode, "archive");
    assert.equal(events[1].target, "sess-a");
    assert.equal(events[1].summary.title, "Sidebar cleanup");
    assert.equal(events[1].summary.supersededBy, "sess-b");
    assert.equal(events[1].summary.batonId, "baton-a");
    assert.equal(events[1].summary.generation, 1);
    assert.equal(events[1].summary.decisionCount, 3);
    assert.equal(typeof events[1].summary.archivedAt, "string");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI history and session-list print succession chain with --query filtering", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-history-"));
  const sections = {
    hard_constraints: ["Zero runtime dependencies (Node.js built-ins only)."],
    verified: [
      {
        claim: "History chain fixture initialized",
        evidence: {
          type: "test",
          ref: "cli.test.mjs",
          summary: "Fixture ready",
        },
      },
    ],
    failed_attempts: [],
    next_step: "Verify read-only history CLI output",
  };
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");
    execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

    const initRes = initTrustedState({
      repoRoot: dir,
      sessionId: "sess-gen1",
      batonId: "baton-1",
      prdContent: "PRD v1",
      prdVersion: "1.0.0",
      sections,
      requireCleanWorktree: true,
    });
    const prep = prepareHandoff({
      repoRoot: dir,
      expectedGeneration: initRes.owner.generation,
      fromBinding: initRes.owner.binding,
      toSessionId: "sess-gen2",
      newBatonId: "baton-2",
      sections,
      requireCleanWorktree: true,
    });
    const live = collectRepoBinding(dir, { session_id: "sess-gen2", baton_id: "baton-2" });
    ackHandoff({
      repoRoot: dir,
      batonId: prep.pending.baton_id,
      generation: prep.pending.generation,
      prdHash: initRes.owner.prd_hash,
      toBinding: live.binding,
      requireCleanWorktree: true,
    });

    const jsonOut = JSON.parse(runCli(["history", "--cwd", dir, "--json"]));
    assert.equal(jsonOut.ok, true);
    assert.equal(jsonOut.count, 2);
    assert.equal(jsonOut.sessions[0].session_id, "sess-gen1");
    assert.equal(jsonOut.sessions[0].state, "superseded");
    assert.equal(jsonOut.sessions[0].superseded_by.session_id, "sess-gen2");
    assert.equal(typeof jsonOut.sessions[0].archive_path, "string");
    assert.equal(jsonOut.sessions[1].session_id, "sess-gen2");
    assert.equal(jsonOut.sessions[1].state, "active");

    const filteredOut = runCli(["session-list", "--cwd", dir, "--query", "superseded"]);
    assert.match(filteredOut, /session_id=sess-gen1/);
    assert.match(filteredOut, /state=superseded/);
    assert.match(filteredOut, /superseded_by=sess-gen2 \(gen 2\)/);
    assert.doesNotMatch(filteredOut, /session_id=sess-gen2 state=active/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI watch --transcript-export-cmd uses safe argv, redacts secrets, and feeds transcript-search + dashboard", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-tx-export-"));
  const hoDir = path.join(dir, ".handoff");
  const statusPath = path.join(dir, "status.json");
  const exporterPath = path.join(dir, "export-transcript.mjs");
  const sentinelPath = path.join(dir, "should-not-exist.txt");
  const fakeKey = ["sk", "CLISECRET0000000000000000"].join("-");

  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
    fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");
    execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

    initTrustedState({
      repoRoot: dir,
      sessionId: "sess-old",
      batonId: "baton-old",
      prdContent: "PRD v1",
      prdVersion: "1.0.0",
      sections: {
        hard_constraints: ["Zero runtime dependencies (Node.js built-ins only)."],
        verified: [
          {
            claim: "Init complete",
            evidence: { type: "test", ref: "cli.test.mjs", summary: "ok" },
          },
        ],
        failed_attempts: [],
        next_step: "Export transcript before rollover",
      },
      requireCleanWorktree: true,
    });

    fs.writeFileSync(
      statusPath,
      JSON.stringify({
        sessionId: "sess-old",
        title: "Old session",
        tokens: 206000,
        output: "assistant: Ready to rotate.\n──────────\n› \n──────────\n",
      })
    );
    fs.writeFileSync(
      exporterPath,
      [
        "const [,, label, sid] = process.argv;",
        `process.stdout.write('Snapshot ' + label + ' for ' + sid + ' token=${fakeKey}');`,
      ].join("\n")
    );

    // Shell metacharacters must be passed literally via argv, never interpreted by a shell
    const injectedArg = `alpha && echo PWN > ${sentinelPath}`;
    const watchOut = JSON.parse(
      runCli([
        "watch",
        "--status", statusPath,
        "--cwd", dir,
        "--handoff-dir", hoDir,
        "--once",
        "--apply",
        "--json",
        "--transcript-export-cmd", process.execPath,
        "--transcript-export-arg", exporterPath,
        "--transcript-export-arg", injectedArg,
      ])
    );

    assert.equal(watchOut.action, "rolled_over");
    assert.equal(watchOut.transcriptExported, true);
    assert.equal(fs.existsSync(sentinelPath), false);

    const searchOut = JSON.parse(
      runCli(["transcript-search", "--cwd", dir, "--query", "Snapshot"])
    );
    assert.equal(searchOut.ok, true);
    assert.equal(searchOut.results.length, 1);
    assert.equal(searchOut.results[0].session_id, "sess-old");
    assert.equal(searchOut.results[0].snippet.includes(fakeKey), false);
    assert.match(searchOut.results[0].snippet, /<REDACTED_[A-Z_]+>/);

    const dashPath = path.join(dir, "dashboard.html");
    runCli(["dashboard", "--cwd", dir, "--out", dashPath]);
    const html = fs.readFileSync(dashPath, "utf8");
    assert.match(html, /Snapshot alpha/);
    assert.equal(html.includes(fakeKey), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveRolloverThreshold resolves generic gemini-* to 400k, honors override, and isolates sessions", () => {
  assert.equal(resolveRolloverThreshold({ model: "gemini-4-hydrogen-medium" }), 400000);
  assert.equal(resolveRolloverThreshold({ model: "gemini-4-neon" }), 400000);
  assert.equal(resolveRolloverThreshold({ model: "gemini-4-carbon" }), 400000);
  assert.equal(resolveRolloverThreshold({ model: "gemini-2.5-pro" }), 400000);
  assert.equal(resolveRolloverThreshold({ driver: "antigravity" }), 400000);
  assert.equal(resolveRolloverThreshold({ model: "gpt-6.3-astra" }), 200000);
  assert.equal(resolveRolloverThreshold({ model: "claude-opus-5-5" }), 200000);
  assert.equal(resolveRolloverThreshold({ driver: "codex" }), 200000);
  assert.equal(resolveRolloverThreshold({}), 200000);
  assert.equal(resolveRolloverThreshold({ model: "gemini-4-hydrogen-medium", threshold: 150000 }), 150000);
  assert.equal(resolveRolloverThreshold({ model: "gpt-6.3-astra", threshold: 300000 }), 300000);
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cb-mix-"));
  try {
    const out = "assistant: Done.\n──────────\n› \n──────────\n";
    const main = runWatchTick({ session: { sessionId: "m", model: "gpt-6.3-astra", driver: "codex", tokens: 210000, output: out }, cwd: d, handoffDir: d, apply: false });
    const sub = runWatchTick({ session: { sessionId: "s", model: "gemini-4-hydrogen-medium", tokens: 210000, output: out }, cwd: d, handoffDir: d, apply: false });
    assert.equal(main.threshold, 200000);
    assert.equal(sub.threshold, 400000);
    assert.equal(sub.reason, "BELOW_THRESHOLD");
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
});
