import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PROTECTED_SESSION_IDS,
  ORCA_CLI_GAPS,
  extractLaunchOutcome,
  listOrcaWorkers,
  orcaResources,
  retryOrcaRelease,
  formatArchivedTitle,
  formatSuccessorTitle,
  matchWorktreeByCwd,
  verifySuccessorSession,
} from "../scripts/orca-rollover-hook.mjs";
import { normalizeAdapterArgv } from "../scripts/orca-archive-adapter.example.mjs";
import { runWatchTick } from "../src/watch.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_SCRIPT = path.resolve(__dirname, "..", "scripts", "orca-rollover-hook.mjs");
const ADAPTER_SCRIPT = path.resolve(__dirname, "..", "scripts", "orca-archive-adapter.example.mjs");
const IDLE_OUTPUT = "assistant: All checks passed.\n──────────\n› \n──────────\n";
const GiB = 1024 ** 3;

test("Orca inventory follows full local pages and never accepts an incomplete snapshot", () => {
  const dir = mkTmpDir("cb-pages-");
  try {
    const mock = writeMockOrcaCli(dir);
    const first = { workers: [{dispatchId: "one"}], page: { total: 2, hasMore: true, nextCursor: "opaque+2" } };
    const second = { workers: [{dispatchId: "two"}], page: { total: 2, hasMore: false, nextCursor: null } };
    mock.setState({pages: {start: first, "opaque+2": second}});
    assert.deepEqual(listOrcaWorkers(mock.cliPath).map(w => w.dispatchId), ["one", "two"]);
    assert.match(fs.readFileSync(mock.callsPath, "utf8"), /"--full"/);
    for (const bad of [null, first, {...second, workers: first.workers}, {...second, workers: []}]) {
      mock.setState({pages: {start: first, "opaque+2": bad}});
      assert.throws(() => listOrcaWorkers(mock.cliPath));
    }
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Create a self-contained cross-platform mocked `orca` CLI script (.mjs) that records every
 * invocation to `callsPath` and serves deterministic JSON responses from `statePath`.
 */
function writeMockOrcaCli(dir) {
  const cliPath = path.join(dir, "mock-orca.mjs");
  const statePath = path.join(dir, "mock-orca-state.json");
  const callsPath = path.join(dir, "mock-orca-calls.jsonl");

  const script = `
import fs from "node:fs";
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(statePath)}, "utf8"));
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n", "utf8");

function out(obj, code = 0) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(code);
}

const cmd2 = args.slice(0, 2).join(" ");
if (args[0] === "agent-context") {
  out({ schemaVersion: 1, commands: state.commands || [{ path: ["chat", "rename"] }] });
} else if (cmd2 === "agent list") {
  out({ ok: true, result: { agents: state.agents || [], truncated: state.truncated } });
} else if (cmd2 === "worktree ps") {
  out({ ok: true, result: { worktrees: state.worktreePs || [] } });
} else if (cmd2 === "orchestration worker-list") {
  if (state.pages) {
    const cursor = args.includes("--cursor") ? args[args.indexOf("--cursor") + 1] : "start";
    out({ok: true, result: state.pages[cursor]});
  }
  out({ ok: true, result: { workers: state.workers || [] } });
} else if (cmd2 === "diagnostics memory") {
  out({ok: true, result: {totalMemory: 424242, details: "private fixture"}});
} else if (cmd2 === "orchestration worker-show") {
  const changed = fs.readFileSync(${JSON.stringify(callsPath)}, "utf8").includes("worker-release");
  out({ok: true, result: changed ? state.after : state.before});
} else if (cmd2 === "agent show") {
  const idArg = (args.find((a) => a.startsWith("orca_session_id:")) || args[2] || "").replace(/^orca_session_id:/, "");
  const places = (state.showAgents || state.agents || []).filter((a) => a.orcaSessionId === idArg);
  out({ ok: true, result: { orcaSessionId: idArg, kind: places[0]?.kind || "chat", places } });
} else if (cmd2 === "agent launch") {
  if (state.launchError) {
    out({ ok: false, error: state.launchError }, state.launchExitCode ?? 0);
  }
  const launched = state.launchResponse || {
    ok: true,
    result: {
      outcome: {
        kind: "structured",
        handle: "orca_session_id:succ-chat-1",
        sessionId: "succ-chat-1",
      },
      worktreeId: state.defaultWorktreeId || "repo1::D:/proj/alpha",
      operationId: "1798170000000-0123456789abcdef0123456789abcdef",
      receipt: { detail: "opened chat" },
      prompt: { outcome: "journaled", messageId: "msg-1" },
    },
  };
  if (state.autoRegisterLaunchedAgent && launched?.result?.outcome?.sessionId) {
    state.agents = [
      ...(state.agents || []),
      {
        orcaSessionId: launched.result.outcome.sessionId,
        kind: launched.result.outcome.kind === "terminal" ? "terminal" : "chat",
        agent: "codex",
        state: state.launchedAgentState || "working",
        worktreeId: launched.result.worktreeId,
        workspace: "alpha",
        title: "Launched successor",
      },
    ];
    fs.writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(state, null, 2), "utf8");
  }
  out(launched);
} else if (cmd2 === "chat archive" || cmd2 === "chat close") {
  if (state.failChatClose) {
    out({ ok: false, error: "incompatible_runtime" }, 0);
  }
  out({ ok: true, result: { archived: true } });
} else if (cmd2 === "chat rename") {
  const sIdx = args.indexOf("--session");
  const nIdx = args.indexOf("--name");
  out({ ok: true, result: { applied: true, sessionId: args[sIdx + 1], name: args[nIdx + 1] } });
} else if (cmd2 === "terminal close") {
  const tIdx = args.indexOf("--terminal");
  out({ ok: true, result: { closed: true, terminalHandle: args[tIdx + 1] } });
} else if (cmd2 === "terminal rename") {
  out({ ok: true, result: { renamed: true } });
} else if (cmd2 === "orchestration worker-release") {
  const dIdx = args.indexOf("--dispatch");
  if (state.receipt) out({ok: true, result: state.receipt});
  out({ ok: true, result: { status: "released", dispatchId: args[dIdx + 1] } });
} else {
  out({ ok: false, error: "unknown_mock_cmd:" + args.join(" ") }, 1);
}
`;
  fs.writeFileSync(cliPath, script, "utf8");
  return {
    cliPath,
    statePath,
    callsPath,
    setState(obj) {
      fs.writeFileSync(statePath, JSON.stringify(obj, null, 2), "utf8");
    },
    readCalls() {
      if (!fs.existsSync(callsPath)) return [];
      return fs
        .readFileSync(callsPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l));
    },
    clearCalls() {
      if (fs.existsSync(callsPath)) fs.unlinkSync(callsPath);
    },
  };
}

test("resource scans only observe, and retry requires matching ownership, no wait, receipt and readback", () => {
  const dir = mkTmpDir("cb-resources-");
  try {
    const mock = writeMockOrcaCli(dir);
    const resource = {id: "r", ownerDispatchId: "task", ownershipState: "owned", retainedReason: null,
      terminalHandle: "handle", releaseState: "not_requested", autoReleaseAt: "2026-01-01T00:00:00Z"};
    const projection = {stage: {activity: "done"}, host: {kind: "local"}, liveness: {verdict: "live"},
      resource: {terminalState: "reclaimable"}};
    const w = {dispatchId: "task", runId: "run", workerState: "succeeded", dispatchStatus: "completed",
      terminalState: "reclaimable", agentTerminalHandle: "handle", resource, projection};
    const before = {dispatch: {id: "task", runId: "run", status: "completed"}, handedOnTo: null,
      worker: {dispatchId: "task", state: "succeeded"}, terminal: {handle: "handle", preview: "private fixture"},
      observation: {exactWorker: true, status: "live", agentWait: null}, terminalResource: resource, projection};
    const after = {...before, terminalResource: {...resource, releaseState: "released",
      releaseCompletedAt: "2026-01-01T00:02:00Z", archive: {status: "unavailable"}}};
    const fixture = {workers: [w], before, after, receipt: {dispatchId: "task", state: "released"}};
    mock.setState(fixture);
    const report = orcaResources(mock.cliPath);
    assert.equal(report.overdue, 1);
    assert.equal(report.orcaBytes, 424242);
    assert.equal(report.review[0].check, "live");
    assert.doesNotMatch(JSON.stringify(report), /private fixture/);
    assert.ok(!mock.readCalls().some(a => a[1] === "worker-release"));
    const retry = changes => {
      mock.clearCalls();
      mock.setState({...fixture, ...changes});
      return retryOrcaRelease(mock.cliPath, "run", "task");
    };
    for (const changes of [
      {workers: [{...w, terminalState: "retained"}]},
      {workers: [{...w, resource: {...resource, autoReleaseAt: null}}]},
      {before: {...before, observation: {...before.observation, agentWait: {}}}},
      {before: {...before, terminalResource: {...resource, retainedReason: "user_requested"}}},
      {before: {...before, handedOnTo: "follow-up"}},
    ]) {
      assert.equal(retry(changes).ok, false);
      assert.ok(!mock.readCalls().some(a => a[1] === "worker-release"));
    }
    assert.equal(retry({receipt: {dispatchId: "task", state: "retained"}}).ok, false);
    assert.equal(retry({after: before}).ok, false);
    assert.deepEqual(retry({}), {ok: true, reason: "RELEASED", archive: "unavailable"});
    assert.equal(mock.readCalls().filter(a => a[1] === "worker-release").length, 1);
  } finally {
    fs.rmSync(dir, {recursive: true, force: true});
  }
});

// Match the CLI watch fixtures without depending on memory pressure on this host.
const mockMemory = ["--import", "data:text/javascript,import os from 'node:os'%3B import path from 'node:path'%3B os.homedir=()=>path.dirname(process.argv[process.argv.indexOf('--orca-exe')+1])%3B os.freemem=()=>8*1024**3%3B os.totalmem=()=>16*1024**3"];
function runHook(args, envExtra = {}) {
  try {
    const stdout = execFileSync(process.execPath, [...(args[0] === "on-rollover" ? mockMemory : []), HOOK_SCRIPT, ...args], {
      encoding: "utf8",
      env: { ...process.env, ...envExtra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { exitCode: 0, payload: JSON.parse(stdout.trim()) };
  } catch (err) {
    const raw = String(err.stdout || "").trim();
    return {
      exitCode: err.status ?? 1,
      payload: raw ? JSON.parse(raw) : { ok: false, rawError: String(err.message) },
    };
  }
}

test("calm, clean active titles strip [接N]/vN clutter and archived fallback titles never stack", () => {
  assert.equal(formatSuccessorTitle("[接2] CutForge接入剪映12资源验收 v2", 2), "CutForge接入剪映12资源验收");
  assert.equal(formatSuccessorTitle("[主] 炉石-竞技场Colab迁移 v1", 1), "炉石-竞技场Colab迁移");
  assert.equal(formatSuccessorTitle("[已完结-可关] [接3] Refactor parser v3"), "Refactor parser");
  assert.equal(
    formatSuccessorTitle("Refactor parser", 1, { style: "legacy" }),
    "[接2] Refactor parser v2"
  );

  assert.equal(formatArchivedTitle("[接2] CutForge接入剪映12资源验收 v2", 2), "[已归档] CutForge接入剪映12资源验收");
  assert.equal(formatArchivedTitle("[已归档] [已完结-可关] CutForge接入剪映12资源验收"), "[已归档] CutForge接入剪映12资源验收");
  assert.equal(
    formatArchivedTitle("[子] 颜知V2-交互视觉-AGY", null, "next", { isSubagent: true }),
    "[已归档·子] 颜知V2-交互视觉-AGY"
  );
});

test("regression: real `orca agent launch --json` nested outcome.sessionId & orca_session_id handle are extracted", () => {
  // Reproduces real-world 2026-12-24T02:15:11Z bug where supersededBy evaluated to null
  const realOrcaLaunchJson = {
    id: "req-1",
    ok: true,
    result: {
      outcome: {
        kind: "structured",
        handle: "orca_session_id:57921d7d-d3bc-44ba-bad7-484da5df44f6",
        sessionId: "57921d7d-d3bc-44ba-bad7-484da5df44f6",
      },
      worktreeId: "36023515-d29d-4dab-af8a-7cffce4b513d::D:/yanjiu/HearthPilot",
      operationId: "1798078511356-3fe6cacc2c8042a2b2ecb4cc1a4d5d0c",
      receipt: { detail: "opened structured chat" },
      prompt: { outcome: "submitted" },
    },
  };
  const parsed = extractLaunchOutcome(realOrcaLaunchJson);
  assert.equal(parsed.orcaSessionId, "57921d7d-d3bc-44ba-bad7-484da5df44f6");
  assert.equal(parsed.surfaceKind, "chat");
  assert.equal(parsed.promptOutcome, "submitted");
  assert.equal(parsed.promptHealthy, true);

  const failedPromptJson = {
    ok: true,
    result: {
      outcome: { kind: "structured", handle: "orca_session_id:abc-123", sessionId: "abc-123" },
      prompt: { outcome: "unconfirmed" },
    },
  };
  assert.equal(extractLaunchOutcome(failedPromptJson).promptHealthy, false);
});

test("regression: `~/.context-baton` or `.orca` state directories never hijack home `~` worktree via prefix match", () => {
  // Reproduces real-world 2026-12-24T02:15:11Z HearthPilot -> C:\Users\Administrator (`~`) hijack
  const agents = [
    {
      orcaSessionId: "home-sess-1",
      kind: "chat",
      state: "done",
      worktreeId: "6dcd5312-7c80-4c3c-b9bf-b3320bcb98c3::C:\\Users\\Administrator",
      workspace: "~",
      repo: "99-桌面主目录 [通用]",
    },
    {
      orcaSessionId: "hp-sess-1",
      kind: "chat",
      state: "done",
      worktreeId: "36023515-d29d-4dab-af8a-7cffce4b513d::D:/yanjiu/HearthPilot",
      workspace: "HearthPilot",
      repo: "02-炉石冲传说与竞技场 [主]",
    },
  ];

  const hijacked = matchWorktreeByCwd(
    agents,
    "C:\\Users\\Administrator\\.context-baton",
    new Set(),
    { homeDir: "C:\\Users\\Administrator" }
  );
  assert.equal(hijacked.worktreeId, null);
  assert.equal(hijacked.matchedAgent, null);

  // Legitimate subdirectory inside a real project worktree still matches
  const projectSubdir = matchWorktreeByCwd(
    agents,
    "D:\\yanjiu\\HearthPilot\\arena_local",
    new Set(),
    { homeDir: "C:\\Users\\Administrator" }
  );
  assert.equal(projectSubdir.worktreeId, "36023515-d29d-4dab-af8a-7cffce4b513d::D:/yanjiu/HearthPilot");

  // Internal `.context-baton` inside a project does NOT guess via prefix match
  const dotStateInProj = matchWorktreeByCwd(
    agents,
    "D:\\yanjiu\\HearthPilot\\.context-baton",
    new Set(),
    { homeDir: "C:\\Users\\Administrator" }
  );
  assert.equal(dotStateInProj.worktreeId, null);
});

test("mocked CLI: chat auto-archive/close when CLI advertises `chat archive`, plus clean fallback when unavailable", () => {
  const dir = mkTmpDir("cb-orca-chat-");
  try {
    const mock = writeMockOrcaCli(dir);
    const hoFile = path.join(dir, "handoff-old-1.md");
    fs.writeFileSync(hoFile, "# Handoff: Clean relay\n## 1. Goal\nContinue.\n", "utf8");

    const baseAgents = [
      {
        orcaSessionId: "old-chat-1",
        kind: "chat",
        agent: "codex",
        state: "done",
        worktreeId: "repo1::D:/proj/alpha",
        workspace: "alpha",
        title: "[接2] Alpha feature work v2",
      },
      {
        orcaSessionId: "succ-chat-1",
        kind: "chat",
        agent: "codex",
        state: "working",
        worktreeId: "repo1::D:/proj/alpha",
        workspace: "alpha",
        title: "Alpha feature work",
      },
    ];

    // A) CLI supports `chat archive` -> directly invokes `orca chat archive --session old-chat-1 --json`
    mock.setState({
      commands: [{ path: ["chat", "rename"] }, { path: ["chat", "archive"] }],
      agents: baseAgents,
    });
    const directRes = runHook([
      "archive-old",
      "old-chat-1",
      JSON.stringify({
        title: "[接2] Alpha feature work v2",
        supersededBy: "succ-chat-1",
        handoffPath: hoFile,
        handoffConfirmed: true,
      }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(directRes.exitCode, 0);
    assert.equal(directRes.payload.ok, true);
    assert.equal(directRes.payload.primaryAction, "chat_close");
    assert.deepEqual(directRes.payload.args, ["chat", "archive", "--session", "old-chat-1", "--json"]);
    assert.deepEqual(directRes.payload.cliGaps, []);

    // B) CLI lacks `chat close`/`chat archive` (current Orca) & old session had `outcome: "failure"`
    //    -> non-destructively falls back to `orca chat rename` + reports both exact Orca CLI gaps
    mock.clearCalls();
    mock.setState({
      commands: [{ path: ["chat", "rename"] }],
      agents: baseAgents,
      worktreePs: [
        {
          worktreeId: "repo1::D:/proj/alpha",
          agents: [
            {
              orcaSessionId: "old-chat-1",
              state: "done",
              mainAgent: { state: "done", outcome: "failure", stateStartedAt: 1798000000000 },
            },
            {
              orcaSessionId: "succ-chat-1",
              state: "working",
              mainAgent: { state: "working", stateStartedAt: 1798000010000 },
            },
          ],
        },
      ],
    });
    const fallbackRes = runHook([
      "archive-old",
      "old-chat-1",
      JSON.stringify({
        title: "[接2] Alpha feature work v2",
        supersededBy: "succ-chat-1",
        handoffPath: hoFile,
        handoffConfirmed: true,
      }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(fallbackRes.exitCode, 0);
    assert.equal(fallbackRes.payload.ok, true);
    assert.equal(fallbackRes.payload.primaryAction, "chat_rename_fallback");
    assert.equal(fallbackRes.payload.fallbackUsed, true);
    assert.equal(fallbackRes.payload.renamedTitle, "[已归档] Alpha feature work");
    assert.equal(fallbackRes.payload.failedBadgeStuck, true);
    assert.deepEqual(fallbackRes.payload.cliGaps, [
      ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE.code,
      ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE.code,
    ]);
    const calls = mock.readCalls();
    assert.equal(
      calls.some(
        (c) =>
          c[0] === "chat" &&
          c[1] === "rename" &&
          c.includes("old-chat-1") &&
          c.includes("[已归档] Alpha feature work")
      ),
      true
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mocked CLI: terminal close & settled subagent release/cleanup (never touching protected or active subagents)", () => {
  const dir = mkTmpDir("cb-orca-subagents-");
  try {
    const mock = writeMockOrcaCli(dir);
    const hoFile = path.join(dir, "handoff-term.md");
    fs.writeFileSync(hoFile, "# Handoff\n## 1. Goal\nContinue.\n", "utf8");
    const protectedId = DEFAULT_PROTECTED_SESSION_IDS[0];

    mock.setState({
      commands: [{ path: ["chat", "rename"] }],
      agents: [
        {
          orcaSessionId: "old-term-main",
          kind: "terminal",
          terminalHandle: "term_main_old",
          paneKey: "pane_main_old",
          agent: "codex",
          state: "done",
          worktreeId: "repo2::D:/proj/beta",
          title: "Beta main terminal",
        },
        {
          orcaSessionId: "succ-term-main",
          sourceSessionId: "old-term-main",
          kind: "terminal",
          terminalHandle: "term_main_new",
          paneKey: "pane_main_new",
          agent: "codex",
          state: "done",
          worktreeId: "repo2::D:/proj/beta",
          title: "Beta main terminal",
        },
        // Settled terminal child subagent -> should close via `orca terminal close`
        {
          orcaSessionId: "sub-term-settled",
          kind: "terminal",
          terminalHandle: "term_sub_1",
          parentPaneKey: "pane_main_old",
          state: "done",
          worktreeId: "repo2::D:/proj/beta",
          title: "Helper terminal subagent",
        },
        // Settled chat child subagent -> should archive/rename cleanly
        {
          orcaSessionId: "sub-chat-settled",
          kind: "chat",
          parentSessionId: "old-term-main",
          state: "done",
          worktreeId: "repo2::D:/proj/beta",
          title: "[子] UI audit subagent",
        },
        // Active/working child subagent -> MUST NOT touch
        {
          orcaSessionId: "sub-chat-active",
          kind: "chat",
          parentSessionId: "old-term-main",
          state: "working",
          worktreeId: "repo2::D:/proj/beta",
          title: "Still running subagent",
        },
        // Protected session ID -> MUST NOT touch even if linked & done
        {
          orcaSessionId: protectedId,
          kind: "chat",
          parentSessionId: "old-term-main",
          state: "done",
          worktreeId: "repo2::D:/proj/beta",
          title: "Protected main",
        },
      ],
      workers: [
        // Only Orca may close a supervised worker automatically.
        {
          dispatchId: "disp_settled_1",
          parentSessionId: "old-term-main",
          orcaSessionId: "worker-sess-1",
          workerState: "succeeded",
          resource: { releaseState: "reclaimable", retainedReason: null },
          projection: { stage: { activity: "done" } },
        },
        // Running orchestration worker -> MUST NOT release
        {
          dispatchId: "disp_running_2",
          parentSessionId: "old-term-main",
          orcaSessionId: "worker-sess-2",
          workerState: "running",
          resource: { releaseState: "active" },
          projection: { stage: { activity: "working" } },
        },
        // User-retained (`worker-keep-open`) worker -> MUST NOT release
        {
          dispatchId: "disp_retained_3",
          parentSessionId: "old-term-main",
          orcaSessionId: "worker-sess-3",
          workerState: "succeeded",
          resource: { releaseState: "retained", retainedReason: "user_requested" },
          projection: { stage: { activity: "done" } },
        },
      ],
    });

    const res = runHook([
      "archive-old",
      "old-term-main",
      JSON.stringify({
        supersededBy: "succ-term-main",
        handoffPath: hoFile,
        handoffConfirmed: true,
      }),
      "--orca-exe",
      mock.cliPath,
    ]);

    assert.equal(res.exitCode, 0);
    assert.equal(res.payload.ok, true);
    assert.equal(res.payload.primaryAction, "terminal_close");
    assert.deepEqual(res.payload.args, ["terminal", "close", "--terminal", "term_main_old", "--json"]);

    // Verify subagent outcomes
    const releasedIds = res.payload.subagents.released.map((r) => r.dispatchId || r.orcaSessionId);
    assert.deepEqual(releasedIds, ["sub-term-settled"]);
    assert.ok(!mock.readCalls().some(args => args.includes("term_main_new")));
    assert.ok(!mock.readCalls().some(args => args[1] === "worker-release"));

    assert.equal(res.payload.subagents.fallbackArchived.length, 1);
    assert.equal(res.payload.subagents.fallbackArchived[0].orcaSessionId, "sub-chat-settled");
    assert.equal(res.payload.subagents.fallbackArchived[0].renamedTitle, "[已归档·子] UI audit subagent");

    const skippedMap = new Map(
      res.payload.subagents.skipped.map((s) => [s.dispatchId || s.orcaSessionId, s.reason])
    );
    assert.equal(skippedMap.get("disp_settled_1"), "ORCA_MANAGED_WORKER");
    assert.equal(skippedMap.get("disp_running_2"), "ACTIVE_SUBAGENT_STATE");
    assert.equal(skippedMap.get("disp_retained_3"), "USER_RETAINED");
    assert.equal(skippedMap.get("sub-chat-active"), "ACTIVE_SUBAGENT_STATE");
    assert.equal(skippedMap.get(protectedId), "PROTECTED_SESSION_ID");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("fail-closed resource release: refuses to close protected, active, or unconfirmed-successor sessions", () => {
  const dir = mkTmpDir("cb-fail-closed-");
  try {
    const mock = writeMockOrcaCli(dir);
    const hoFile = path.join(dir, "handoff-fc.md");
    fs.writeFileSync(hoFile, "# Handoff\n## 1. Goal\nContinue.\n", "utf8");
    const protectedId = DEFAULT_PROTECTED_SESSION_IDS[0];

    const agents = [
      {
        orcaSessionId: protectedId,
        kind: "chat",
        state: "done",
        worktreeId: "wt1::D:/proj/fc",
        title: "Protected session",
      },
      {
        orcaSessionId: "live-working-main",
        kind: "chat",
        state: "working",
        worktreeId: "wt1::D:/proj/fc",
        title: "Live active main",
      },
      {
        orcaSessionId: "live-streaming-main",
        kind: "chat",
        state: "streaming",
        worktreeId: "wt1::D:/proj/fc",
        title: "Streaming main",
      },
      {
        orcaSessionId: "retired-main",
        kind: "terminal",
        terminalHandle: "term_retired",
        state: "done",
        worktreeId: "wt1::D:/proj/fc",
        title: "Retired main",
      },
      {
        orcaSessionId: "succ-launching",
        kind: "chat",
        state: "launching",
        worktreeId: "wt1::D:/proj/fc",
        title: "Opening successor",
      },
      {
        orcaSessionId: "succ-failed",
        kind: "chat",
        state: "done",
        outcome: "failure",
        worktreeId: "wt1::D:/proj/fc",
        title: "Failed successor",
      },
      {
        orcaSessionId: "succ-wrong-wt",
        kind: "chat",
        state: "working",
        worktreeId: "wt-home::C:/Users/Administrator",
        title: "Wrong worktree successor",
      },
      {
        orcaSessionId: "succ-healthy",
        kind: "chat",
        state: "working",
        worktreeId: "wt1::D:/proj/fc",
        title: "Healthy successor",
      },
    ];
    mock.setState({ agents });

    for (const [supersededBy, flags] of [["term_retired", []], ["succ-healthy", ["--terminal", "unrelated"]]]) {
      const result = runHook(["archive-old", "retired-main", JSON.stringify({ supersededBy, handoffPath: hoFile }),
        "--orca-exe", mock.cliPath, ...flags]);
      assert.equal(result.payload.ok, false);
    }

    // 1. Protected session ID -> refused
    const rProt = runHook([
      "archive-old",
      protectedId,
      JSON.stringify({ supersededBy: "succ-healthy", handoffPath: hoFile }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rProt.payload.ok, false);
    assert.equal(rProt.payload.skipped, true);
    assert.equal(rProt.payload.reason, "PROTECTED_SESSION_ID");

    // 2. Live active ("working" / "streaming") source session -> refused
    for (const activeId of ["live-working-main", "live-streaming-main"]) {
      const rAct = runHook([
        "archive-old",
        activeId,
        JSON.stringify({ supersededBy: "succ-healthy", handoffPath: hoFile }),
        "--orca-exe",
        mock.cliPath,
      ]);
      assert.equal(rAct.payload.ok, false);
      assert.equal(rAct.payload.skipped, true);
      assert.equal(rAct.payload.reason, "ACTIVE_SESSION_STATE");
    }

    // 3. Missing successor ID -> fail-closed refusal
    const rNoSucc = runHook(["archive-old", "retired-main", "{}", "--orca-exe", mock.cliPath]);
    assert.equal(rNoSucc.payload.ok, false);
    assert.equal(rNoSucc.payload.failClosed, true);
    assert.equal(rNoSucc.payload.reason, "MISSING_SUCCESSOR_ID");

    // 4. Self-supersession (successor === retired) -> fail-closed refusal
    const rSelf = runHook([
      "archive-old",
      "retired-main",
      JSON.stringify({ supersededBy: "retired-main", handoffPath: hoFile }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rSelf.payload.ok, false);
    assert.equal(rSelf.payload.reason, "SELF_SUPERSESSION_FORBIDDEN");

    // 5. Successor missing / closed in Orca -> fail-closed refusal
    const rGhost = runHook([
      "archive-old",
      "retired-main",
      JSON.stringify({ supersededBy: "ghost-session-404", handoffPath: hoFile }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rGhost.payload.ok, false);
    assert.equal(rGhost.payload.reason, "SUCCESSOR_NOT_FOUND");

    // 6. Successor still launching / unattached -> fail-closed refusal
    const rLaunching = runHook([
      "archive-old",
      "retired-main",
      JSON.stringify({ supersededBy: "succ-launching", handoffPath: hoFile }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rLaunching.payload.ok, false);
    assert.equal(rLaunching.payload.reason, "SUCCESSOR_STILL_LAUNCHING");

    // 7. Successor unhealthy (`outcome: "failure"`) -> fail-closed refusal
    const rUnhealthy = runHook([
      "archive-old",
      "retired-main",
      JSON.stringify({ supersededBy: "succ-failed", handoffPath: hoFile }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rUnhealthy.payload.ok, false);
    assert.equal(rUnhealthy.payload.reason, "SUCCESSOR_UNHEALTHY");

    // 8. Successor spawned in wrong worktree (e.g. home `~` hijack) -> fail-closed refusal
    const rWrongWt = runHook([
      "archive-old",
      "retired-main",
      JSON.stringify({ supersededBy: "succ-wrong-wt", handoffPath: hoFile }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rWrongWt.payload.ok, false);
    assert.equal(rWrongWt.payload.reason, "SUCCESSOR_WORKTREE_MISMATCH");

    // 9. Missing handoff receipt file -> fail-closed refusal
    const rMissingHo = runHook([
      "archive-old",
      "retired-main",
      JSON.stringify({
        supersededBy: "succ-healthy",
        handoffPath: path.join(dir, "nonexistent-handoff.md"),
      }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rMissingHo.payload.ok, false);
    assert.equal(rMissingHo.payload.reason, "MISSING_HANDOFF_RECEIPT");

    // 10. Unconfirmed handoff prompt delivery -> fail-closed refusal
    const rUnconfirmed = runHook([
      "archive-old",
      "retired-main",
      JSON.stringify({
        supersededBy: "succ-healthy",
        handoffPath: hoFile,
        promptOutcome: "unconfirmed",
      }),
      "--orca-exe",
      mock.cliPath,
    ]);
    assert.equal(rUnconfirmed.payload.ok, false);
    assert.equal(rUnconfirmed.payload.reason, "UNCONFIRMED_HANDOFF_RECEIPT");

    // Ensure ZERO destructive `terminal close` or `chat rename` calls were ever executed across all 10 refusals!
    const destructiveCalls = mock
      .readCalls()
      .filter((c) => (c[0] === "terminal" && c[1] === "close") || (c[0] === "chat" && c[1] !== "list"));
    assert.deepEqual(destructiveCalls, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function rolloverFixture(t) {
  const dir = mkTmpDir("cb-inherit-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mock = writeMockOrcaCli(dir);
  const file = path.join(dir, "handoff.md");
  fs.writeFileSync(file, "fixture");
  const source = {
    orcaSessionId: "original", kind: "chat", agent: "codex", state: "done",
    worktreeId: `repo::${dir}`, title: "Source task",
  };
  const neighbor = { ...source, orcaSessionId: "neighbor", agent: "antigravity" };
  function run(summary = {}, state = {}, env = {}, flags = []) {
    mock.clearCalls();
    mock.setState({ agents: [neighbor, source], defaultWorktreeId: source.worktreeId, ...state });
    return runHook(["on-rollover", file, JSON.stringify({
      orcaSessionId: "original", model: "gpt-6-astra", effort: "ultra", ...summary,
    }), "--orca-exe", mock.cliPath, "--cwd", dir, ...flags], env);
  }
  return { mock, source, neighbor, run, file };
}

test("Orca rollover launches from the exact source with its model, effort and surface", (t) => {
  for (const kind of ["chat", "terminal"]) {
    const { mock, source, run } = rolloverFixture(t);
    const terminal = kind === "terminal";
    const { payload } = terminal
      ? run({ model: "provider/model-id", effort: undefined, reasoningEffort: "xhigh" }, {
          agents: [{ ...source, kind, agent: "pi" }],
          launchResponse: { ok: true, result: {
            outcome: { kind, handle: "terminal:next" }, prompt: { outcome: "handed-to-terminal" },
          } },
        })
      : run();
    assert.equal(payload.handoffConfirmed, true);
    const launch = mock.readCalls().find((args) => args[1] === "launch");
    const flag = (name) => launch[launch.indexOf(name) + 1];
    assert.equal(flag("--agent"), terminal ? "pi" : "codex");
    assert.equal(flag("--model"), terminal ? "provider/model-id" : "gpt-6-astra");
    assert.equal(flag("--effort"), terminal ? "xhigh" : "ultra");
    assert.equal(flag("--surface"), kind);
    assert.equal(flag("--worktree"), `id:${source.worktreeId}`);
  }
});

test("watch binds a redacted home worktree without sending its path to the hook", (t) => {
  const { mock, run, file } = rolloverFixture(t);
  const home = path.resolve("/home/private-user/project").replaceAll("\\", "/");
  const worktreeId = "repo::" + home;
  const result = runWatchTick({
    session: { sessionId: "original", worktreeId, tokens: 210000, output: IDLE_OUTPUT },
    cwd: path.dirname(file), apply: true, freeRamBytes: 8 * GiB,
    onRollover: (_, summary) => run({ ...summary, model: "gpt-6-astra", effort: "ultra" }).payload,
  });
  assert.equal(result.action, "rollover_failed");
  assert.doesNotMatch(JSON.stringify(result.summary), /private-user/);
  assert.match(result.summary.worktreeIdHash, /^[a-f0-9]{64}$/);
  const equivalent = run({ ...result.summary, model: "gpt-6-astra", effort: "ultra" }, { agents: [{ orcaSessionId: "original", kind: "chat", state: "done",
    agent: "codex", worktreeId: "id:REPO::" + home + "/" }] }, {},
    ["--dry-run", "--cwd", "/home/private-user/project"]);
  assert.equal(equivalent.payload.ok, true, equivalent.payload.error);
  assert.deepEqual(mock.readCalls().map(args => args[1]), ["show"]);
});

test("archive protects managed aliases and checks a missing successor on a partial list", (t) => {
  const { mock, source, file } = rolloverFixture(t);
  const old = { ...source, kind: "terminal", agentTerminalHandle: "managed" };
  const next = { ...source, orcaSessionId: "next" };
  const archive = () => runHook(["archive-old", "original", JSON.stringify({
    supersededBy: "next", handoffConfirmed: true, handoffPath: file,
  }), "--orca-exe", mock.cliPath]);
  mock.setState({ agents: [old, next], workers: [{ dispatchId: "w", agentTerminalHandle: "managed" }] });
  assert.equal(archive().payload.reason, "ORCA_MANAGED_WORKER");
  mock.setState({ truncated: true, agents: [old, { ...old, orcaSessionId: "alias", agentTerminalHandle: "next" }],
    showAgents: [{ ...next, state: "failed" }] });
  assert.equal(archive().payload.reason, "SUCCESSOR_UNHEALTHY");
  assert.ok(!mock.readCalls().some(args => args[1] === "close"));
});

test("successor lookup prefers exact IDs and requires unique terminal handles", () => {
  const check = (...agents) => verifySuccessorSession({ successorId: "next", retiredSessionId: "old", agents });
  const other = { orcaSessionId: "other", state: "done", kind: "chat", paneKey: "next" };
  const failed = { orcaSessionId: "next", state: "failed", kind: "chat" };
  const terminal = { ...other, kind: "terminal", terminalHandle: "next" };
  assert.equal(check(other, failed).reason, "SUCCESSOR_UNHEALTHY");
  assert.equal(check(terminal, failed).reason, "SUCCESSOR_UNHEALTHY");
  assert.equal(check(other).reason, "SUCCESSOR_NOT_FOUND");
  assert.equal(check(terminal, { ...terminal, orcaSessionId: "second" }).reason, "AMBIGUOUS_SUCCESSOR");
  assert.equal(check(terminal).successor.orcaSessionId, "other");
});

test("Orca refuses a successor that reuses a terminal or resolves to its source", (t) => {
  const { mock, run, source } = rolloverFixture(t);
  const original = { ...source, kind: "terminal", terminalHandle: "terminal:old" };
  const { payload } = run({}, { agents: [original], launchResponse: { ok: true, result: {
    outcome: { kind: "terminal", handle: original.terminalHandle }, prompt: { outcome: "handed-to-terminal" },
  } } });
  assert.equal(payload.ok, false);
  assert.deepEqual(mock.readCalls().map(args => args[1]), ["show", "launch"]);
  for (const other of [original, { ...original, orcaSessionId: "alias" }]) {
    const result = verifySuccessorSession({ retiredSessionId: "original", successorId: other === original
      ? original.terminalHandle : "alias", agents: [...new Set([original, other])] });
    assert.equal(result.reason, "SELF_SUPERSESSION_FORBIDDEN");
  }
});

test("Orca preserves explicit levels in model IDs without adding a conflicting effort argument", (t) => {
  for (const [agent, model] of [["antigravity", "example-xhigh"], ["antigravity", "example-XHIGH"], ["opencode", "vendor/model#level"]]) {
    const { mock, source, run } = rolloverFixture(t);
    const state = { agents: [{ ...source, agent }] };
    const { payload } = run({ model, effort: undefined }, state);
    assert.equal(payload.handoffConfirmed, true);
    const launch = mock.readCalls().find((args) => args[1] === "launch");
    assert.equal(launch[launch.indexOf("--model") + 1], model);
    assert.ok(!launch.includes("--effort"));
    assert.ok(run({ model, effort: agent === "antigravity" ? "Xhigh" : "level" }, state, {}, ["--dry-run"]).payload.ok);
    assert.equal(run({ model, effort: "low" }, state).payload.error, "SOURCE_EFFORT_MISMATCH");
    assert.equal(mock.readCalls().some((args) => args[1] === "launch"), false);
  }
});

test("Orca rollover never guesses a source or launches with missing or conflicting settings", (t) => {
  const { mock, source, neighbor, run } = rolloverFixture(t);
  const conflict = run({}, {}, {}, ["--session", "orca_session_id:neighbor"]);
  assert.equal(conflict.payload.error, "SOURCE_SESSION_MISMATCH");
  assert.deepEqual(mock.readCalls(), []);
  for (const [summary, state, env] of [
    [{ orcaSessionId: undefined }],
    [{}, { agents: [neighbor] }],
    [{}, { agents: [source, source] }],
    [{}, { agents: [{ ...source, state: "working" }] }],
    [{}, { agents: [{ ...source, mainAgentState: "waiting" }] }],
    [{}, { agents: [{ ...source, mainAgent: { state: "running" } }] }],
    [{}, { agents: [{ ...source, lastTurn: { state: "open" } }] }],
    [{}, { agents: [{ ...source, outcome: "success", mainAgent: { outcome: "failure" } }] }],
    [{}, { agents: [{ ...source, interrupted: true }] }],
    [{}, { agents: [{ ...source, model: "different" }] }],
    [{}, { agents: [{ ...source, effort: "low" }] }],
    [{ reasoningEffort: "xhigh" }],
    [{}, { agents: [{ ...source, worktreeId: "wrong::/other" }] }],
    [{}, { agents: [{ ...source, outcome: "failure" }] }],
    [{}, { agents: [{ ...source, hostId: "remote" }] }],
    [{}, { agents: [{ ...source, agent: "" }] }],
    [{}, {}, { ORCA_PROTECTED_SESSION_IDS: "original" }],
    [{ model: "provider/model#--bad", effort: undefined }, { agents: [{ ...source, agent: "opencode" }] }],
    [{ model: null }], [{ model: "--unknown" }], [{ effort: "invalid\nvalue" }],
    [{ effort: undefined }], [{ driver: "claude" }], [{ kind: "terminal" }],
    [{ worktreeId: "different::/somewhere" }],
  ]) {
    const { exitCode, payload } = run(summary, state, env);
    assert.equal(exitCode, 1);
    assert.equal(payload.handoffConfirmed, false);
    assert.match(payload.error, /SOURCE/);
    assert.ok(mock.readCalls().every((args) => args[1] === "show"));
  }
});

test("Orca rollover refuses a changed surface, reused session or rejected preferences without retrying defaults", (t) => {
  for (const state of [
    { launchResponse: { ok: true, result: { outcome: { kind: "terminal", handle: "other" } } } },
    { launchResponse: { ok: true, result: { outcome: { kind: "chat", sessionId: "original" } } } },
    { launchResponse: { ok: true, result: { outcome: { kind: "chat", sessionId: "other" }, worktreeId: "wrong" } } },
    { launchResponse: { ok: true, result: { outcome: { kind: "chat", sessionId: "other", handle: "orca_session_id:original" }, prompt: { outcome: "submitted" } } } },
    ...["not-delivered", "journaled", "unknown", undefined, "handed-to-terminal"].map((outcome) => ({
      launchResponse: { ok: true, result: { outcome: { kind: "chat", sessionId: "other" }, prompt: { outcome } } },
    })),
    { launchError: "invalid_argument", launchExitCode: 1 },
  ]) {
    const { mock, run } = rolloverFixture(t);
    const { exitCode, payload } = run({}, state);
    assert.equal(exitCode, 1);
    assert.equal(payload.handoffConfirmed, false);
    assert.ok(payload.error);
    assert.deepEqual(mock.readCalls().map((args) => args[1]), ["show", "launch"]);
  }
});

test("watch + orca-archive-adapter.example.mjs end-to-end: dry-run safe by default, fail-closed on missing successor, and full apply relay", () => {
  const dir = mkTmpDir("cb-adapter-e2e-");
  try {
    const mock = writeMockOrcaCli(dir);
    const pid = { pid: 9090, name: "node.exe", createdAtMs: 1700000000000 };

    // Verify adapter argv inference for watch hooks
    assert.equal(
      normalizeAdapterArgv(["/tmp/handoff-s1.md", '{"handoffPath":"/tmp/handoff-s1.md","archivedAt":null}'], {})[0],
      "on-rollover"
    );
    assert.equal(
      normalizeAdapterArgv(["s1", '{"handoffPath":"/tmp/handoff-s1.md","archivedAt":"2026-12-24T00:00:00Z"}'], {})[0],
      "archive-old"
    );

    mock.setState({
      commands: [{ path: ["chat", "rename"] }, { path: ["chat", "archive"] }],
      defaultWorktreeId: `wt-e2e::${dir}`,
      autoRegisterLaunchedAgent: true,
      launchedAgentState: "working",
      agents: [
        {
          orcaSessionId: "e2e-old-1",
          kind: "chat",
          agent: "codex",
          state: "done",
          worktreeId: `wt-e2e::${dir}`,
          workspace: "e2e",
          title: "[接2] E2E service refactor v2",
        },
      ],
    });

    // 1) Default adapter invocation (no ORCA_ARCHIVE_APPLY=1) stays dry-run and watch refuses to archive old!
    const dryAdapterTick = runWatchTick({
      session: {
        sessionId: "e2e-old-1",
        orcaSessionId: "e2e-old-1",
        model: "gpt-6-astra",
        effort: "high",
        title: "[接2] E2E service refactor v2",
        tokens: 210000,
        output: IDLE_OUTPUT,
      },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      apply: true,
      requireConfirmedSuccessor: true,
      freeRamBytes: 8 * GiB,
      expectedPid: pid,
      currentPid: pid,
      onRollover: [process.execPath, ADAPTER_SCRIPT, "--orca-exe", mock.cliPath, "--cwd", dir],
      archiveOld: [process.execPath, ADAPTER_SCRIPT, "--orca-exe", mock.cliPath],
    });
    assert.equal(dryAdapterTick.action, "rollover_failed");
    assert.equal(dryAdapterTick.archived, false);
    assert.equal(dryAdapterTick.archiveReason, "SUCCESSOR_DRY_RUN");

    // 2) Fail-closed in watch.mjs when `requireConfirmedSuccessor: true` and hook omits `supersededBy`
    let archiveCalledOnUnconfirmed = false;
    const unconfirmedTick = runWatchTick({
      session: { sessionId: "e2e-unconfirmed", tokens: 210000, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      apply: true,
      requireConfirmedSuccessor: true,
      freeRamBytes: 8 * GiB,
      expectedPid: pid,
      currentPid: pid,
      onRollover: () => ({ ok: true, supersededBy: null }),
      archiveOld: () => {
        archiveCalledOnUnconfirmed = true;
        return { ok: true };
      },
    });
    assert.equal(unconfirmedTick.archived, false);
    assert.equal(unconfirmedTick.archiveReason, "MISSING_CONFIRMED_SUCCESSOR");
    assert.equal(archiveCalledOnUnconfirmed, false);

    // 3) Full apply mode (`--apply` on adapter): launches `succ-chat-1`, renames successor to clean
    //    `"E2E service refactor"`, verifies successor health, and archives `e2e-old-1`!
    mock.clearCalls();
    const liveAdapterTick = runWatchTick({
      session: {
        sessionId: "e2e-old-1",
        orcaSessionId: "e2e-old-1",
        model: "gpt-6-astra",
        effort: "high",
        title: "[接2] E2E service refactor v2",
        tokens: 210000,
        output: IDLE_OUTPUT,
      },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff-live"),
      apply: true,
      requireConfirmedSuccessor: true,
      freeRamBytes: 8 * GiB,
      expectedPid: pid,
      currentPid: pid,
      onRollover: [process.execPath, ...mockMemory, ADAPTER_SCRIPT, "--apply", "--orca-exe", mock.cliPath, "--cwd", dir],
      archiveOld: [process.execPath, ADAPTER_SCRIPT, "--apply", "--orca-exe", mock.cliPath],
    });
    assert.equal(liveAdapterTick.action, "rolled_over");
    assert.equal(liveAdapterTick.successorOk, true);
    assert.equal(liveAdapterTick.summary.supersededBy, "succ-chat-1");
    assert.equal(liveAdapterTick.archived, true);
    assert.equal(liveAdapterTick.archiveReason, "ARCHIVED");

    const liveCalls = mock.readCalls();
    const launch = liveCalls.find((args) => args[1] === "launch");
    assert.equal(launch[launch.indexOf("--model") + 1], "gpt-6-astra");
    assert.equal(launch[launch.indexOf("--effort") + 1], "high");
    // Successor received calm clean title (no `[接3]` / `v3` noise!)
    assert.equal(
      liveCalls.some(
        (c) =>
          c[0] === "chat" &&
          c[1] === "rename" &&
          c.includes("succ-chat-1") &&
          c.includes("E2E service refactor")
      ),
      true
    );
    // Retired chat was auto-archived via `chat archive`
    assert.equal(
      liveCalls.some((c) => c[0] === "chat" && c[1] === "archive" && c.includes("e2e-old-1")),
      true
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("preview-cleanup reports all retired tabs, failed-badge sources, and fail-closed live-main status without mutating", () => {
  const dir = mkTmpDir("cb-preview-");
  try {
    const mock = writeMockOrcaCli(dir);
    mock.setState({
      commands: [{ path: ["chat", "rename"] }],
      agents: [
        {
          orcaSessionId: "21e66757-329f-45f0-8b4c-6df097bd8aa1",
          kind: "chat",
          agent: "codex",
          state: "done",
          worktreeId: "291c64a0::D:\\JianyingPro\\tools",
          workspace: "tools",
          repo: "07b-CutForge剪映工具 [主]",
          title: "[已完结-可关] CutForge样片与9个转场预设验证",
          updatedAt: 100,
        },
        {
          orcaSessionId: "4f27973e-da86-462b-93e2-dddd6cd15478",
          kind: "chat",
          agent: "antigravity",
          state: "done",
          worktreeId: "291c64a0::D:\\JianyingPro\\tools",
          workspace: "tools",
          repo: "07b-CutForge剪映工具 [主]",
          title: "[已完结-可关] CutForge三项P0缺陷修复",
          updatedAt: 200,
        },
      ],
      worktreePs: [
        {
          worktreeId: "291c64a0::D:\\JianyingPro\\tools",
          agents: [
            {
              orcaSessionId: "21e66757-329f-45f0-8b4c-6df097bd8aa1",
              state: "done",
              mainAgent: { state: "done", outcome: "failure", stateStartedAt: 100 },
            },
            {
              orcaSessionId: "4f27973e-da86-462b-93e2-dddd6cd15478",
              state: "done",
              mainAgent: { state: "done", outcome: "success", stateStartedAt: 200 },
            },
          ],
        },
      ],
    });

    const preview = runHook(["preview-cleanup", "--worktree", "tools", "--orca-exe", mock.cliPath]);
    assert.equal(preview.exitCode, 0);
    assert.equal(preview.payload.dryRun, true);
    assert.equal(preview.payload.totalSessions, 2);
    assert.equal(preview.payload.wouldArchiveOrCloseCount, 2);
    assert.equal(preview.payload.liveMainPresent, false);
    assert.equal(preview.payload.failClosedAutoReleaseAllowed, false);
    assert.equal(preview.payload.failedBadgeSources.length, 1);
    assert.equal(preview.payload.failedBadgeSources[0].orcaSessionId, "21e66757-329f-45f0-8b4c-6df097bd8aa1");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("regression: broken/missing handoff link, 670ms startup burst duplicate launch, and ok:false JSON stdout fail closed", () => {
  const dir = mkTmpDir("cb-handoff-regressions-");
  try {
    const mock = writeMockOrcaCli(dir);
    mock.setState({
      agents: [
        {
          orcaSessionId: "src-sess-1",
          kind: "chat",
          agent: "codex",
          state: "done",
          worktreeId: `wt-reg::${dir}`,
          workspace: "reg",
          title: "Regression project",
        },
      ],
    });

    // 1. Broken/missing handoff artifact link refuses `on-rollover` BEFORE calling `orca agent launch`
    const missingHo = path.join(dir, "broken-handoff-link.md");
    const brokenLaunch = runHook([
      "on-rollover",
      missingHo,
      "{}",
      "--orca-exe",
      mock.cliPath,
      "--cwd",
      dir,
    ]);
    assert.equal(brokenLaunch.exitCode, 1);
    assert.equal(brokenLaunch.payload.ok, false);
    assert.equal(brokenLaunch.payload.error, "MISSING_HANDOFF_ARTIFACT");
    assert.equal(brokenLaunch.payload.handoffConfirmed, false);
    assert.equal(
      mock.readCalls().some((c) => c[0] === "agent" && c[1] === "launch"),
      false
    );

    // 2. `watch.mjs` fails closed (`rollover_failed`, never calling `archiveOld`) when `onRollover`
    //    exits 0 with `{ "ok": false }` JSON (reproducing pre-fix false-positive `successorOk=true`)
    const pid = { pid: 3131, name: "node.exe", createdAtMs: 1700000000000 };
    let prematureArchive = false;
    const softFailTick = runWatchTick({
      session: { sessionId: "src-sess-1", tokens: 205000, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      apply: true,
      freeRamBytes: 8 * GiB,
      expectedPid: pid,
      currentPid: pid,
      onRollover: [
        process.execPath,
        "-e",
        'process.stdout.write(JSON.stringify({ ok: false, mode: "on-rollover", error: "WORKTREE_NOT_FOUND" }))',
      ],
      archiveOld: () => {
        prematureArchive = true;
        return { ok: true };
      },
    });
    assert.equal(softFailTick.action, "rollover_failed");
    assert.equal(softFailTick.reason, "SUCCESSOR_LAUNCH_FAILED");
    assert.equal(softFailTick.archived, false);
    assert.equal(prematureArchive, false);

    // 3. Duplicate launch & 670ms startup burst regression (2026-12-23T07:36:14Z):
    //    Passing rotation history blocks both re-rolling an already handed-off source AND
    //    launching a second session within the 45s burst cooldown window.
    const t0 = Date.parse("2026-12-23T07:36:14.294Z");
    const history = [
      {
        ts: new Date(t0).toISOString(),
        oldSessionId: "rollout-01a29e91",
        newSessionId: "succ-01a29e91",
      },
    ];
    const burstTick = runWatchTick({
      session: { sessionId: "rollout-01a29fcb", tokens: 235446, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      apply: true,
      history,
      freeRamBytes: 8 * GiB,
      now: t0 + 670,
      onRollover: () => ({ ok: true, supersededBy: "succ-01a29fcb" }),
    });
    assert.equal(burstTick.action, "blocked");
    assert.equal(burstTick.reason, "ROTATION_GUARD_BLOCKED");
    assert.match(burstTick.error, /cooldown/i);

    const dupSourceTick = runWatchTick({
      session: { sessionId: "rollout-01a29e91", tokens: 205338, output: IDLE_OUTPUT },
      cwd: dir,
      handoffDir: path.join(dir, ".handoff"),
      apply: true,
      history,
      freeRamBytes: 8 * GiB,
      now: t0 + 120_000,
      onRollover: () => ({ ok: true, supersededBy: "succ-dup" }),
    });
    assert.equal(dupSourceTick.action, "blocked");
    assert.equal(dupSourceTick.reason, "ROTATION_GUARD_BLOCKED");
    assert.match(dupSourceTick.error, /already handed off/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("direct Orca hook refuses retired sources and duplicate launches after an uncertain receipt", (t) => {
  const { mock, source, run, file } = rolloverFixture(t);
  assert.equal(run({}, { agents: [{ ...source, title: "[DONE] prior" }] }).payload.error, "SOURCE_RETIRED");
  assert.equal(run({}, {}, { CONTEXT_BATON_MEMORY_LIMIT_PCT: "40" }).payload.error, "ROTATION_GUARD_BLOCKED");
  assert.equal(run({}, { launchError: "interrupted", launchExitCode: 1 }).payload.error, "ORCA_LAUNCH_FAILED");
  assert.equal(run().payload.error, "DUPLICATE_ROLLOVER_CLAIM");
  const other = path.join(path.dirname(file), "another-directory");
  fs.mkdirSync(other);
  fs.renameSync(file, path.join(other, "next.md"));
  const retry = runHook(["on-rollover", path.join(other, "next.md"), JSON.stringify({
    orcaSessionId: "orca_session_id:original", model: "gpt-6-astra", effort: "ultra",
  }), "--orca-exe", mock.cliPath, "--cwd", path.dirname(file)]);
  assert.equal(retry.payload.error, "DUPLICATE_ROLLOVER_CLAIM");
  assert.ok(mock.readCalls().every(args => args[1] !== "launch"));
});
