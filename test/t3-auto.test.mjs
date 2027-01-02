import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sqlite = process.getBuiltinModule?.("node:sqlite");
const prefix = "orchestration_v2_projection_";

async function fixture(t, launch) {
  const { createT3Tick, acceptT3 } = await import("../scripts/t3-auto.mjs");
  const baseDir = mkdtempSync(join(tmpdir(), "cb-t3-"));
  mkdirSync(join(baseDir, "userdata"));
  const db = new sqlite.DatabaseSync(join(baseDir, "userdata", "statev2.sqlite"));
  t.after(() => {
    db.close();
    rmSync(baseDir, { recursive: true, force: true });
  });
  db.exec(`
    CREATE TABLE projection_projects(project_id, workspace_root, deleted_at, archived_at);
    CREATE TABLE ${prefix}threads(thread_id, updated_at, deleted_at, archived_at, payload_json);
    CREATE TABLE ${prefix}runs(thread_id, run_id, ordinal, status, completed_at, payload_json);
    CREATE TABLE ${prefix}provider_turns(thread_id, run_attempt_id, status, payload_json);
    CREATE TABLE ${prefix}runtime_requests(thread_id, status);
    CREATE TABLE ${prefix}subagents(thread_id, status);
    CREATE TABLE ${prefix}turn_items(thread_id, run_id, type, status, ordinal, payload_json);
  `);
  const now = Date.now();
  const at = new Date(now - 60_000).toISOString();
  const providerInstanceId = "codex_custom";
  const modelSelection = { instanceId: providerInstanceId, model: "gpt-test", options: [
    { id: "reasoningEffort", value: "high" }, { id: "serviceTier", value: "priority" },
  ] };
  db.prepare("INSERT INTO projection_projects VALUES ('project', ?, NULL, NULL)").run(process.cwd());
  function session(id, runId, status, text) {
    const completed = status === "completed";
    const thread = { id, projectId: "project", providerInstanceId, modelSelection, runtimeMode: "full-access",
      interactionMode: "default", branch: null, worktreePath: null, lineage: { parentThreadId: null } };
    const run = { id: runId, threadId: id, activeAttemptId: runId + "-attempt", status,
      providerInstanceId, modelSelection, ordinal: 1, completedAt: completed ? at : null };
    db.prepare(`INSERT INTO ${prefix}threads VALUES (?, ?, NULL, NULL, ?)`).run(id, at, JSON.stringify(thread));
    db.prepare(`INSERT INTO ${prefix}runs VALUES (?, ?, 1, ?, ?, ?)`).run(id, runId, status, run.completedAt, JSON.stringify(run));
    db.prepare(`INSERT INTO ${prefix}provider_turns VALUES (?, ?, ?, ?)`).run(id, run.activeAttemptId, status,
      JSON.stringify({ model: modelSelection.model, tokenUsage: { inputTokens: 100 } }));
    const item = db.prepare(`INSERT INTO ${prefix}turn_items VALUES (?, ?, ?, 'completed', ?, ?)`);
    item.run(id, runId, "user_message", 1, JSON.stringify({ type: "user_message", status: "completed", text,
      createdBy: completed ? "user" : "agent", creationSource: completed ? "web" : "mcp" }));
    if (completed) item.run(id, runId, "assistant_message", 2, JSON.stringify({ type: "assistant_message",
      status: "completed", phase: "final_answer", text: "Ready." }));
  }
  session("source", "run", "completed", "private task");
  const opts = { baseDir, stateDir: join(baseDir, "state"), cli: process.execPath,
    since: now - 90_000, threshold: 100, launch, freeBytes: 8 * 1024 ** 3, log: () => {} };
  return { db, session, tick: (overrides) => createT3Tick({ ...opts, ...overrides })(now),
    accept: key => acceptT3({ stateDir: opts.stateDir, threadId: "new", key }) };
}

test("T3 only starts an idle over-budget thread once and preserves its full selection", { skip: !sqlite }, async t => {
  const calls = [];
  const { db, tick } = await fixture(t, request => {
    calls.push(request);
    return { threadId: "new", projectId: "project", runId: "next" };
  });
  await tick({ threshold: 101 });
  await tick({ freeBytes: 1 });
  db.exec(`UPDATE ${prefix}threads SET payload_json =
    json_set(payload_json, '$.modelSelection.options[0].value', 'low')`);
  await tick();
  db.exec(`UPDATE ${prefix}threads SET payload_json =
    json_set(payload_json, '$.modelSelection.options[0].value', 'high');
    INSERT INTO ${prefix}runtime_requests VALUES ('source', 'pending')`);
  await tick();
  assert.equal(calls.length, 0);
  db.exec(`DELETE FROM ${prefix}runtime_requests`);
  await tick();
  await tick(); // New watcher, same state directory.
  assert.equal(calls.length, 1);
  const { args, message } = calls[0];
  assert.equal(args[args.indexOf("--provider") + 1], "codex_custom");
  assert.equal(args[args.indexOf("--model") + 1], "gpt-test");
  assert.deepEqual(args.flatMap((v, i) => v === "--option" ? [args[i + 1]] : []),
    ["reasoningEffort=high", "serviceTier=priority"]);
  assert.doesNotMatch(message, /private task/);
});

test("T3 does not retry an uncertain launch after restart", { skip: !sqlite }, async t => {
  let calls = 0;
  const { tick } = await fixture(t, () => {
    calls++;
    throw new Error("Lost launch receipt");
  });
  await tick();
  await tick();
  assert.equal(calls, 1);
});

test("T3 retries a temporarily blocked source without requiring another database write", { skip: !sqlite }, async t => {
  let calls = 0;
  const { db, tick } = await fixture(t, () => { calls++; return { threadId: "new", projectId: "project", runId: "next" }; });
  db.prepare(`INSERT INTO ${prefix}runtime_requests VALUES ('source', 'pending')`).run();
  await tick();
  assert.equal(calls, 0);
  db.prepare(`DELETE FROM ${prefix}runtime_requests WHERE thread_id='source'`).run();
  await tick();
  assert.equal(calls, 1);
});

test("T3 releases the task only once to a successor with matching effort and model", { skip: !sqlite }, async t => {
  let key;
  const { db, session, tick, accept } = await fixture(t, request => {
    key = request.key;
    session("new", "next", "running", request.message);
    return { threadId: "new", projectId: "project", runId: "next" };
  });
  await tick();
  db.prepare(`UPDATE ${prefix}provider_turns SET status='completed' WHERE thread_id='new'`).run();
  function setEffort(value) {
    for (const table of ["threads", "runs"]) {
      db.prepare(`UPDATE ${prefix}${table} SET payload_json =
        json_set(payload_json, '$.modelSelection.options[0].value', ?) WHERE thread_id='new'`).run(value);
    }
  }
  setEffort("low");
  assert.throws(() => accept(key), /SESSION_CHANGED/);
  setEffort("high");
  const model = db.prepare(`UPDATE ${prefix}provider_turns SET payload_json =
    json_set(payload_json, '$.model', ?) WHERE thread_id='new'`);
  db.prepare(`UPDATE ${prefix}provider_turns SET payload_json =
    json_remove(payload_json, '$.model') WHERE thread_id='new'`).run();
  assert.throws(() => accept(key), /WRONG_MODEL/);
  model.run("other");
  assert.throws(() => accept(key), /WRONG_MODEL/);
  model.run("gpt-test");
  assert.deepEqual(accept(key), { ok: true, source: "source", runId: "run", request: "private task", lastAnswer: "Ready." });
  assert.throws(() => accept(key), { code: "EEXIST" });
});

test("T3 refuses ACK on provider turn failure and ambiguous completed turns", { skip: !sqlite }, async t => {
  let key;
  const { db, session, tick, accept } = await fixture(t, request => {
    key = request.key;
    session("new", "next", "running", request.message);
    return { threadId: "new", projectId: "project", runId: "next" };
  });
  await tick();
  db.prepare(`UPDATE ${prefix}runs SET status='running', completed_at=NULL WHERE thread_id='new'`).run();
  db.prepare(`UPDATE ${prefix}provider_turns SET status='failed' WHERE thread_id='new'`).run();
  assert.throws(() => accept(key), /WRONG_MODEL/);
  db.prepare(`UPDATE ${prefix}runs SET status='completed', completed_at=?, payload_json=json_set(payload_json, '$.status', 'completed') WHERE thread_id='new'`).run(new Date().toISOString());
  assert.throws(() => accept(key), /SESSION_CHANGED/);
  db.prepare(`UPDATE ${prefix}provider_turns SET status='completed' WHERE thread_id='new'`).run();
  assert.throws(() => accept(key), /SESSION_CHANGED/);
  const completedAt=new Date().toISOString();
  db.prepare(`UPDATE ${prefix}runs SET status='completed', completed_at=? WHERE thread_id='new'`).run(completedAt);
  db.prepare(`UPDATE ${prefix}runs SET payload_json=json_set(payload_json, '$.status', 'completed') WHERE thread_id='new'`).run();
  db.prepare(`UPDATE ${prefix}turn_items SET status='completed' WHERE thread_id='new' AND run_id='next'`).run();
  assert.throws(() => accept(key), /SESSION_CHANGED/);
  db.prepare(`UPDATE ${prefix}provider_turns SET status='completed' WHERE thread_id='new'`).run();
  db.prepare(`INSERT INTO ${prefix}provider_turns VALUES ('new', 'next-attempt', 'completed', '{\"model\":\"gpt-test\"}')`).run();
  assert.throws(() => accept(key), /SESSION_CHANGED/);
});
