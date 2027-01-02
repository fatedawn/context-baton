import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  return { db, session, now, stateDir: opts.stateDir, watcher: overrides => createT3Tick({ ...opts, ...overrides }),
    tick: (overrides) => createT3Tick({ ...opts, ...overrides })(now),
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

test("one T3 watcher retries a temporarily blocked source within the handoff window", { skip: !sqlite }, async t => {
  let calls = 0;
  const { db, now, watcher } = await fixture(t, () => { calls++; return { threadId: "new", projectId: "project", runId: "next" }; });
  const tick = watcher();
  db.prepare(`INSERT INTO ${prefix}runtime_requests VALUES ('source', 'pending')`).run();
  await tick(now);
  assert.equal(calls, 0);
  db.prepare(`DELETE FROM ${prefix}runtime_requests WHERE thread_id='source'`).run();
  await tick(now + 180_000);
  await tick(now + 360_000);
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

test("T3 rejects failed, finished and ambiguous execution records before ACK", { skip: !sqlite }, async t => {
  let key;
  const { db, session, tick, accept } = await fixture(t, request => {
    key = request.key;
    session("new", "next", "running", request.message);
    return { threadId: "new", projectId: "project", runId: "next" };
  });
  await tick();
  const status = db.prepare(`UPDATE ${prefix}provider_turns SET status=? WHERE thread_id='new'`);
  for (const state of ["failed", "completed"]) {
    status.run(state);
    assert.throws(() => accept(key), /WRONG_MODEL/);
  }
  status.run("running");
  db.exec(`INSERT INTO ${prefix}provider_turns VALUES ('new', 'next-attempt', 'failed', '{}')`);
  assert.throws(() => accept(key), /WRONG_MODEL/);
  db.exec(`UPDATE ${prefix}runs SET status='completed', payload_json=json_set(payload_json, '$.status', 'completed')
    WHERE thread_id='new'`);
  assert.throws(() => accept(key), /SESSION_CHANGED/);
});

test("T3 confirms only a single completed execution after ACK", { skip: !sqlite }, async t => {
  for (const outcome of ["ok", "ambiguous", "replaced", "truncated"]) {
    let key;
    const logs = [];
    const { db, session, watcher, now, accept, stateDir } = await fixture(t, request => {
      key = request.key;
      session("new", "next", "running", request.message);
      return { threadId: "new", projectId: "project", runId: "next" };
    });
    const tick = watcher({ log: line => logs.push(line) });
    await tick(now);
    assert.equal(accept(key).ok, true);
    if (outcome === "truncated") writeFileSync(join(stateDir, key + ".ack"), "{");
    db.exec(`UPDATE ${prefix}runs SET status='completed', payload_json=json_set(payload_json, '$.status', 'completed')
      WHERE thread_id='new';
      UPDATE ${prefix}provider_turns SET status='completed' WHERE thread_id='new'`);
    if (outcome === "ambiguous") db.exec(`INSERT INTO ${prefix}provider_turns VALUES ('new', 'next-attempt', 'failed', '{}')`);
    if (outcome === "replaced") db.exec(`
      UPDATE ${prefix}runs SET payload_json=json_set(payload_json, '$.activeAttemptId', 'retry') WHERE thread_id='new';
      UPDATE ${prefix}provider_turns SET run_attempt_id='retry' WHERE thread_id='new'`);
    await tick(now + 60_000);
    assert.match(logs.at(-1), outcome === "ok" ? /^T3_CONFIRMED / : /^T3_UNCONFIRMED /);
  }
});
