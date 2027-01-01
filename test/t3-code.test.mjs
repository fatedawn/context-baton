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
    inputTokens: 94000,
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
  assert.equal(evaluateT3Rollover({ thread: mcp }).safeToRollover, false);
  assert.equal(evaluateT3Rollover({ thread: { ...mcp, items: [{ role: "assistant", text: "Latest\n>" }] } }).safeToRollover, true);
  for (const change of [{ status: "waiting" }, { status: "unrecognized" }, { activeRunId: "run" },
    { pendingRequestCount: 1 }, { blockedOnThreadWait: true }, { archived: true },
    { pendingBackgroundTasks: [{}] }, { threadId: "" }]) {
    const snapshot = { ...cli, inputTokens: 410000, thread: { ...ready, ...change } };
    assert.equal(evaluateT3Rollover({ thread: snapshot }).safeToRollover, false, JSON.stringify(change));
  }
  const reply = { ...mcp, items: [{ type: "assistant_message", status: "completed", text: "Done." }] };
  for (const change of [{ error: "read failed" }, { ok: false }, { pendingRequestCount: 1 }]) {
    assert.equal(evaluateT3Rollover({ thread: { ...reply, ...change } }).reason, "NOT_IDLE");
  }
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
    thread: { id: "t2", status: "idle", inputTokens: 95000, items: [{ role: "assistant", content: "Done.\n>" }] },
    maxTokens: 90000,
  });
  assert.equal(ready.safeToRollover, true);
  assert.equal(ready.reason, "OVER_BUDGET");
});

test("evaluateT3Rollover keeps below-threshold idle threads open", () => {
  const res = evaluateT3Rollover({
    thread: { id: "t3", status: "completed", inputTokens: 42000, items: [{ role: "assistant", content: "Ready.\n>" }] },
    maxTokens: 90000,
  });
  assert.equal(res.safeToRollover, false);
  assert.equal(res.overBudget, false);
  assert.equal(res.reason, "BELOW_THRESHOLD");
});

test("T3 normalization fails closed on unsafe items and preserves non-empty nested pages", () => {
  const nested = normalizeT3Thread({
    thread: { threadId: "nested", status: "idle", inputTokens: 100 },
    items: [],
    messages: [{ role: "assistant", text: "Nested latest" }],
  });
  assert.equal(nested.lastOutput, "Nested latest");

  const ordered = normalizeT3Thread({
    threadId: "ordered", status: "idle", inputTokens: 100,
    items: [{ position: "10", text: "latest" }, { position: "2", text: "older" }],
  });
  assert.equal(ordered.lastOutput, "latest");

  for (const item of [
    { role: "assistant", text: "still running", status: "running" },
    { role: "assistant", text: "awaiting approval", requiresApproval: true },
    { role: "user", text: "new request" },
  ]) {
    const result = evaluateT3Rollover({
      thread: { threadId: "unsafe-item", status: "idle", inputTokens: 410000, items: [item] },
      maxTokens: 90000,
    });
    assert.equal(result.safeToRollover, false, JSON.stringify(item));
    assert.equal(result.reason, "NOT_IDLE", JSON.stringify(item));
  }
  const failedEnvelope = evaluateT3Rollover({
    thread: { threadId: "failed-envelope", status: "idle", inputTokens: 410000, ok: false,
      items: [{ role: "assistant", text: "Done\n>" }] },
    maxTokens: 90000,
  });
  assert.equal(failedEnvelope.safeToRollover, false);
  assert.equal(failedEnvelope.reason, "NOT_IDLE");
});

test("T3 rollover blocks unknown FSM states, cumulative usage, and duplicate history", () => {
  const unclosed = evaluateT3Rollover({
    thread: { threadId: "fence", status: "idle", inputTokens: 410000,
      items: [{ role: "assistant", text: "```\npartial" }] },
    maxTokens: 90000,
  });
  assert.equal(unclosed.safeToRollover, false);
  assert.equal(unclosed.reason, "FSM_BLOCKED");

  const cumulative = evaluateT3Rollover({
    thread: { threadId: "usage", status: "idle", usage: { input_tokens: 410000 },
      items: [{ role: "assistant", text: "Done\n>" }] },
    maxTokens: 90000,
  });
  assert.equal(cumulative.tokenCount, null);
  assert.equal(cumulative.reason, "TOKEN_COUNT_UNKNOWN");

  const duplicate = evaluateT3Rollover({
    thread: { threadId: "duplicate", status: "idle", inputTokens: 410000,
      items: [{ role: "assistant", text: "Done\n>" }] },
    maxTokens: 90000,
    state: {
      history: [{ oldSessionId: "duplicate", newSessionId: "successor", ts: "2026-12-26T10:00:00.000Z" }],
      freeBytes: 8 * 1024 ** 3,
      totalBytes: 16 * 1024 ** 3,
    },
  });
  assert.equal(duplicate.safeToRollover, false);
  assert.equal(duplicate.reason, "GUARD_BLOCKED");
});

test("T3 only reads the latest reply for evaluation and no messages for a handoff", () => {
  const prior = { position: 1, get text() { throw new Error("unexpected transcript read"); } };
  const latest = { position: 2, type: "assistant_message", createdBy: "agent", status: "completed", text: "Tests passed.", runId: "r2" };
  const thread = { threadId: "t", latestRunId: "r2", status: "idle", currentContextTokens: 240000 };
  const evaluate = (item, change = {}) => evaluateT3Rollover({
    thread: { thread: { ...thread, ...change }, items: [item, prior] },
  });
  assert.equal(evaluate(latest).safeToRollover, true);
  assert.equal(evaluate(prior, { status: "running" }).reason, "NOT_IDLE");
  assert.match(buildT3HandoffMarkdown({ thread: { thread, items: [prior] } }), /Turns: 1/);
  for (const change of [{ type: "user_message", text: "next\n>" }, { textTruncated: true }, { runId: "r1" }, { status: "failed" },
    { text: "Approve this? [Y/n]" }, { text: "~~~js" }, { text: "" }]) {
    assert.equal(evaluate({ ...latest, ...change }).safeToRollover, false, JSON.stringify(change));
  }
  for (const change of [{ readOnly: true }, { movedTo: {} }, { threadId: {} }, { status: ["idle"] }, { currentContextTokens: null, inputTokens: 410000 }, { currentContextTokens: 1, inputTokens: 410000 }]) {
    assert.equal(evaluate(latest, change).safeToRollover, false);
  }
});

test("T3 rejects stale pages and non-assistant tails before inspecting a prompt", () => {
  const thread = { threadId: "t", status: "idle", currentContextTokens: 250000, cwd: process.cwd() };
  const latest = { type: "assistant_message", createdBy: "agent", status: "completed", runId: "r", text: "Done.\n>" };
  const evaluate = (item, meta = {}, page = {}) => evaluateT3Rollover({
    thread: { thread: { ...thread, ...meta }, items: [item], ...page },
    includeGitSnapshot: true,
  });
  for (const change of [{ status: "FAILED" }, { status: "Cancelled" }, { type: "tool_result" }, { role: "system" }]) {
    assert.equal(evaluate({ ...latest, ...change }).reason, "NOT_IDLE");
  }
  assert.equal(evaluate({ ...latest, runId: undefined }, { latestRunId: "r" }).reason, "NOT_IDLE");
  assert.equal(evaluate(latest, {}, { hasMore: true }).reason, "NOT_IDLE");
  assert.equal(evaluate(latest, {}, { nextCursor: "more" }).reason, "NOT_IDLE");
  assert.ok(evaluate(latest, { latestRunId: "r" }, { hasMore: true, order: "desc" }).safeToRollover);
  for (const currentContextTokens of [undefined, 1]) {
    const result = evaluate({ ...latest, get text() { throw new Error("early read"); } }, { currentContextTokens });
    assert.equal(result.gitSnapshot, null);
    assert.equal(result.safeToRollover, false);
  }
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

test("T3 checks both layers of activity, errors, tool calls and pagination", () => {
  const thread = { threadId: "guard", status: "idle", currentContextTokens: 300000 };
  const latest = { type: "assistant_message", status: "completed", runId: "r", text: "Tests passed." };
  const evaluate = (item, meta, page, state) => evaluateT3Rollover({
    thread: { thread: { ...thread, ...meta }, items: [{ ...latest, ...item }], ...page }, state,
  });
  for (const item of [{ state: "failed" }, { activity: "running" }, { isError: true }, { ok: false },
    { error: "failed" }, { truncated: true }, { toolCalls: [{}] }, { content: [{ type: "tool_use" }] }]) {
    assert.equal(evaluate(item).reason, "NOT_IDLE", JSON.stringify(item));
  }
  for (const page of [{ state: "running" }, { latestRunId: "old" }, { pageInfo: { hasNextPage: true } },
    { totalCount: 2 }, { hasMore: true, order: "asc", latestRunId: "r" }]) {
    assert.equal(evaluate({}, {}, page).reason, "NOT_IDLE");
    assert.equal(evaluate({}, page).reason, "NOT_IDLE");
  }
  assert.equal(evaluate({ status: "COMPLETED" }).safeToRollover, true);
  assert.equal(evaluate({}, {}, {}, { oldSessionId: "other" }).rotationGuard.ok, false);
});

test("T3 blocks partial replies even with a completed status", () => {
  const item = { status: "completed", type: "assistant_message", text: "Done.\n>" };
  const thread = { id: "t", status: "idle", inputTokens: 240000 };
  for (const signal of [{ finish_reason: "length" }, { finishReason: "MAX_TOKENS" }, { stopReason: "tool_use" },
    { stop_reason: "max_tokens" }, { tool_calls: [{}] }, { streaming: true }, { isStreaming: true },
    { mainAgentState: "working" }, { isPartial: true }, { partial: true }]) {
    for (const snapshot of [{ thread, items: [{ ...item, ...signal }] }, { thread, items: [item], ...signal }]) {
      assert.equal(evaluateT3Rollover({ thread: snapshot }).reason, "NOT_IDLE", JSON.stringify(signal));
    }
  }
});

test("T3 blocks alternate active, incomplete, tool and non-first page signals", () => {
  const reply = { type: "assistant_message", status: "completed", runId: "r", messageId: "m2", text: "Done." };
  const base = { id: "t", status: "idle", inputTokens: 240000, latestRunId: "r" };
  const check = (items, metadata = {}) => evaluateT3Rollover({ thread: { ...base, items, ...metadata } });
  for (const signal of [
    { state: "working" }, { state: "busy" }, { state: "executing" }, { state: "thinking" },
    { state: "spawning" }, { streaming: true }, { isStreaming: true },
  ]) {
    assert.equal(check([{ type: "tool_result", ...signal }, reply]).reason, "NOT_IDLE", JSON.stringify(signal));
  }
  for (const signal of [{ incomplete: true }, { isComplete: false }, { done: false }]) {
    assert.equal(check([reply], signal).reason, "NOT_IDLE", JSON.stringify(signal));
  }
  for (const type of ["TOOL_USE", "tool_call", "function_call"]) {
    assert.equal(check([{ ...reply, content: [{ type }] }]).reason, "NOT_IDLE", type);
  }
  assert.equal(check([{ ...reply, type: undefined, role: "assistant" }]).safeToRollover, true);
  assert.equal(check([reply], { pageInfo: { pageToken: "older-page" } }).reason, "NOT_IDLE");
  assert.equal(check([reply], { latestAssistantMessageId: "older-reply" }).reason, "NOT_IDLE");
});

test("T3 completion signals admit finished messages without overriding the FSM", () => {
  for (const end of [{ status: "done" }, { state: "COMPLETED" }, { status: "completed", finish_reason: "stop" }]) {
    const evaluate = text => evaluateT3Rollover({ thread: { id: "t", status: "idle", inputTokens: 240000,
      items: [{ type: "assistant_message", text, ...end }] } });
    assert.ok(evaluate("Tests passed.").safeToRollover);
    assert.equal(evaluate("Approve? [Y/n]").safeToRollover, false);
  }
});

test("proof of the latest end of a T3 page needs direction and run identity", () => {
  const reply = { runId: "r", type: "assistant_message", status: "completed", text: "All done." };
  const input = { id: "t", status: "idle", inputTokens: 240000, latestRunId: "r" };
  const user = { role: "user", text: "One more thing", runId: "r" };
  const check = (items, meta) => evaluateT3Rollover({ thread: { ...input, items, ...meta } });
  for (const page of [
    { beforePosition: 10 }, { offset: 2 }, { page: 2 }, { pageInfo: { hasPreviousPage: true } },
    { prevCursor: "prior" }, { nextPageToken: "later" }, { page: { total: 4, hasMore: true } },
    { activeTurnId: "t" }, { currentRunId: "r" }, { currentTurnId: "t" },
    { pagination: { offset: 2 } }, { latestTurnId: "new" }, { latestMessageId: "new" },
    { messages: [user] }, { turns: [user] },
  ]) {
    assert.equal(check([reply], { order: "desc", ...page }).reason, "NOT_IDLE", JSON.stringify(page));
  }
  assert.equal(check([reply, user], { newestFirst: true, hasMore: true }).safeToRollover, true);
  assert.equal(check([user, reply], { newestFirst: true }).reason, "NOT_IDLE");
  assert.equal(check([user, reply], { direction: "desc" }).reason, "NOT_IDLE");
  assert.equal(check([{ ...user, createdAt: 20 }, { ...reply, createdAt: 10 }], {}).reason, "NOT_IDLE");
  assert.equal(check([user, reply], { order: "desc" }).reason, "NOT_IDLE");
  assert.ok(check([reply, user], { order: "desc", hasMore: true }).safeToRollover);
  assert.equal(check([user, reply], { hasMore: true }).reason, "NOT_IDLE");
  assert.equal(check([reply], { hasMore: true }).reason, "NOT_IDLE");
  assert.equal(check([{ ...reply, position: 2 }, { ...user, position: 3 },
    { ...user, position: 1 }], { hasMore: true }).reason, "NOT_IDLE");
  assert.equal(check([{ ...user, position: 1 }, { ...reply, position: 1 }], {}).reason, "NOT_IDLE");
  assert.ok(check([{ ...reply, position: 2 }, { ...user, position: 1 }], { hasMore: true }).safeToRollover);
});
