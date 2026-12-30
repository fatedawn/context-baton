import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizeT3Thread,
  evaluateT3Rollover,
  buildT3HandoffMarkdown,
  writeT3Handoff,
} from "../src/adapters/t3-code.mjs";

test("normalizeT3Thread extracts metadata, transcript, and token count from JSON", () => {
  const thread = normalizeT3Thread(JSON.stringify({
    id: "t3-demo-01",
    title: "Refactor worker loop",
    cwd: process.cwd(),
    status: "idle",
    usage: { input_tokens: 94000 },
    items: [
      { role: "user", content: "Clean up worker pool" },
      { role: "assistant", content: [{ type: "text", text: "Done. All tests pass." }] },
    ],
  }));
  assert.equal(thread.id, "t3-demo-01");
  assert.equal(thread.tokenCount, 94000);
  assert.equal(thread.turnCount, 2);
  assert.match(thread.lastOutput, /All tests pass/);
});

test("T3 CLI and MCP snapshots keep host identity and fail closed on incomplete or busy threads", () => {
  const thread = { threadId: "real", status: "idle", settled: false, providerInstanceId: "agy", worktreePath: null };
  const messages = [{ role: "assistant", text: "assistant: Ready.\n› " }];
  const cli = { thread, messages, error: null };
  const norm = normalizeT3Thread(JSON.stringify(cli));
  assert.equal(norm.id, "real");
  assert.equal(norm.driver, "agy");
  assert.equal(norm.lastOutput, messages[0].text.trim());
  const check = evaluateT3Rollover({ thread: cli, includeGitSnapshot: true });
  assert.equal(check.reason, "TOKEN_COUNT_UNKNOWN");
  assert.equal(check.gitSnapshot, null);
  assert.match(buildT3HandoffMarkdown({ thread: cli }), /Git State .*\nSkipped\./);

  const ready = { ...thread, inputTokens: 410000 };
  const mcp = { thread: ready, items: [{ position: 2, createdBy: "agent", text: "Latest" },
    { position: 1, createdBy: "user", text: "Earlier" }] };
  assert.equal(normalizeT3Thread(mcp).lastOutput, "Latest");
  assert.equal(evaluateT3Rollover({ thread: mcp }).safeToRollover, true);
  for (const change of [{ status: "waiting" }, { status: "unrecognized" }, { activeRunId: "run" },
    { pendingRequestCount: 1 }, { blockedOnThreadWait: true }, { archived: true },
    { pendingBackgroundTasks: [{}] }, { threadId: "" }]) {
    const snapshot = { ...cli, inputTokens: 410000, thread: { ...ready, ...change } };
    assert.equal(evaluateT3Rollover({ thread: snapshot }).safeToRollover, false, JSON.stringify(change));
  }
  assert.equal(evaluateT3Rollover({ thread: { ...mcp, error: "read failed" } }).safeToRollover, false);
  assert.equal(evaluateT3Rollover({ thread: { ...ready, status: "waiting", messages } }).safeToRollover, false);
  assert.equal(evaluateT3Rollover({ thread: mcp, freeRamBytes: 1 }).reason, "GUARD_BLOCKED");
  assert.equal(evaluateT3Rollover({ thread: { ...ready, messages: ["Error: failed to connect"] } }).reason, "FSM_BLOCKED");
});

test("evaluateT3Rollover gates rollover on idle status and token budget", () => {
  const active = evaluateT3Rollover({
    thread: { id: "t1", status: "running", inputTokens: 120000, items: [] },
    maxTokens: 90000,
  });
  assert.equal(active.safeToRollover, false);
  assert.equal(active.reason, "NOT_IDLE");

  const ready = evaluateT3Rollover({
    thread: { id: "t2", status: "idle", inputTokens: 95000, items: [{ role: "assistant", content: "Done." }] },
    maxTokens: 90000,
  });
  assert.equal(ready.safeToRollover, true);
  assert.equal(ready.reason, "OVER_BUDGET");
});

test("evaluateT3Rollover keeps below-threshold idle threads open", () => {
  const res = evaluateT3Rollover({
    thread: { id: "t3", status: "completed", inputTokens: 42000, items: [{ role: "assistant", content: "Ready." }] },
    maxTokens: 90000,
  });
  assert.equal(res.safeToRollover, false);
  assert.equal(res.overBudget, false);
  assert.equal(res.reason, "BELOW_THRESHOLD");
});

test("buildT3HandoffMarkdown and writeT3Handoff redact secrets and emit 6 sections", () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-t3-"));
  const outPath = join(dir, "handoff.md");
  try {
    const result = writeT3Handoff({
      outPath,
      thread: { id: "t4", title: "Security pass", status: "idle", inputTokens: 91000, items: [] },
      goal: "Rotate token safely without leaking sk-1234567890abcdefghijklmnop",
      constraints: ["Zero external deps"],
      nextSteps: ["Open fresh T3 Code thread"],
      includeGitSnapshot: false,
    });
    const text = readFileSync(outPath, "utf8");
    assert.equal(result.bytes, Buffer.byteLength(text, "utf8"));
    assert.doesNotMatch(text, /sk-1234567890abcdefghijklmnop/);
    assert.match(text, /## 1\. Goal/);
    assert.match(text, /## 4\. Git State/);
    assert.match(text, /## 6\. Next Concrete Steps/);
    const files = readdirSync(dir);
    assert.deepEqual(files, ["handoff.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
