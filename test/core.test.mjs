import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import { ack, prepare, schemas, validateInput } from "../src/core.mjs";

const require = createRequire(import.meta.url);
const pkg = require("../package.json");
const hash = "a".repeat(64);
const time = "2026-12-26T10:00:00.000Z";
const binding = (id) => ({ repo_root: "/repo", worktree: "/repo", branch: "main", session_id: id });
const session = (id, generation = 1) => ({
  session_id: id, lifecycle: "active", activity: "idle", generation,
  binding: binding(id), git: { head_sha: "abcd", is_clean: true, dirty_count: 0 },
});
const initial = () => ({ active_session_id: "old", sessions: { old: session("old") }, pending: null });
const prep = () => ({ from_session_id: "old", to_session_id: "new", baton_id: "baton", expected_generation: 1,
  artifact_sha256: hash, binding: binding("old") });
const acknowledgement = () => ({ to_session_id: "new", baton_id: "baton", generation: 2,
  artifact_sha256: hash, binding: binding("new") });
const staged = () => {
  const { state } = prepare(initial(), prep(), time);
  state.sessions.new = session("new");
  return state;
};

test("four contract schemas match the published host schemas and preserve v1 exports", () => {
  assert.deepEqual(Object.keys(schemas).sort(), ["error", "export_user_turnsInput", "export_user_turnsOutput",
    "get_session_bindingInput", "get_session_bindingOutput", "handoff_ackInput", "handoff_ackOutput",
    "handoff_prepareInput", "handoff_prepareOutput"].sort());
  assert.equal(pkg.exports["."], "./src/rollover-core.mjs");
  assert.equal(pkg.exports["./trusted-core"], "./src/trusted-core.mjs");
  assert.equal(pkg.exports["./core"], "./src/core.mjs");
  assert.ok(Object.isFrozen(schemas.handoff_ackInput.properties.binding));
  const contract = fs.readFileSync(new URL("../HOST_CONTRACT.md", import.meta.url), "utf8");
  const blocks = [...contract.matchAll(/### (Input Schema|Output Schema)\s*```json\s*([\s\S]*?)\s*```/g)];
  for (let i = 0; i < 8; i++) {
    const primitive = ["get_session_binding", "export_user_turns", "handoff_prepare", "handoff_ack"][Math.floor(i / 2)];
    assert.deepEqual(schemas[`${primitive}${i % 2 ? "Output" : "Input"}`], JSON.parse(blocks[i][2]));
  }
});

test("strict schemas reject coercion, extra keys, malformed hashes and bindings", () => {
  for (const primitive of ["get_session_binding", "export_user_turns"]) {
    assert.deepEqual(validateInput(primitive, { session_id: "s" }), { ok: true });
    assert.equal(validateInput(primitive, { session_id: "s", extra: 1 }).code, "INVALID_ARGUMENT");
  }
  const bad = [
    { ...prep(), expected_generation: "1" }, { ...prep(), expected_generation: 1.5 },
    { ...prep(), expected_generation: Number.MAX_SAFE_INTEGER + 1 },
    { ...prep(), artifact_sha256: hash.toUpperCase() },
    { ...prep(), binding: { ...binding("old"), unexpected: true } },
    { ...prep(), require_clean_worktree: 1 }, { ...prep(), unknown: "value" },
  ];
  for (const input of bad) assert.equal(validateInput("handoff_prepare", input).code, "INVALID_ARGUMENT");
  assert.equal(validateInput("handoff_ack", { ...acknowledgement(), generation: 1 }).code, "INVALID_ARGUMENT");
  assert.equal(validateInput("missing", {}).code, "INVALID_ARGUMENT");
  assert.equal(validateInput("handoff_prepare", JSON.parse('{"__proto__":1}')).code, "INVALID_ARGUMENT");
  assert.equal(validateInput("handoff_prepare", { ...prep(), binding: null }).code, "INVALID_ARGUMENT");
});

test("prepare leaves owner active, stages generation and never mutates inputs", () => {
  const before = initial();
  const snapshot = structuredClone(before);
  const result = prepare(before, prep(), time);
  assert.deepEqual(before, snapshot);
  assert.notStrictEqual(result.state, before);
  assert.equal(result.state.active_session_id, "old");
  assert.equal(result.state.sessions.old.lifecycle, "active");
  assert.equal(result.state.pending.generation, 2);
  assert.deepEqual(result.response, { ok: true, phase: "prepared", active_session_id: "old",
    pending_baton_id: "baton", next_generation: 2, artifact_sha256: hash, prepared_at: time });
});

test("prepare fails closed without changing state", () => {
  const cases = [
    [() => ({ ...prep(), from_session_id: "missing", binding: binding("missing") }), "SESSION_NOT_FOUND"],
    [() => ({ ...prep(), expected_generation: 2 }), "GENERATION_CONFLICT"],
    [() => ({ ...prep(), binding: { ...binding("old"), branch: "other" } }), "FINGERPRINT_MISMATCH"],
    [() => ({ ...prep(), to_session_id: "old" }), "INVALID_ARGUMENT"],
  ];
  for (const [input, code] of cases) {
    const state = initial();
    const result = prepare(state, input(), time);
    assert.strictEqual(result.state, state);
    assert.equal(result.response.code, code);
  }
  for (const [change, code] of [
    [(s) => { s.sessions.old.activity = "busy"; }, "SESSION_NOT_IDLE"],
    [(s) => { s.sessions.old.git = { head_sha: null, is_clean: false, dirty_count: 1 }; }, "WORKTREE_DIRTY"],
  ]) {
    const state = initial(); change(state);
    assert.equal(prepare(state, prep(), time).response.code, code);
  }
  const dirty = initial(); dirty.sessions.old.git.is_clean = false; dirty.sessions.old.git.dirty_count = 1;
  assert.equal(prepare(dirty, { ...prep(), require_clean_worktree: false }, time).response.ok, true);
  assert.equal(prepare(initial(), prep(), "yesterday").response.code, "INVALID_ARGUMENT");
  const overflow = initial(); overflow.sessions.old.generation = Number.MAX_SAFE_INTEGER;
  assert.equal(prepare(overflow, { ...prep(), expected_generation: Number.MAX_SAFE_INTEGER }, time).response.code, "GENERATION_CONFLICT");
});

test("pending requires explicit replacement and cannot reuse superseded successors", () => {
  const state = prepare(initial(), prep(), time).state;
  const rejected = prepare(state, prep(), time);
  assert.equal(rejected.response.code, "HANDOFF_ALREADY_PENDING");
  assert.strictEqual(rejected.state, state);
  const replacement = prepare(state, { ...prep(), baton_id: "replacement", replace_pending: true }, time);
  assert.equal(replacement.state.pending.baton_id, "replacement");
  assert.equal(state.pending.baton_id, "baton");
  const reused = initial(); reused.sessions.new = { ...session("new"), lifecycle: "superseded" };
  assert.equal(prepare(reused, prep(), time).response.code, "SESSION_SUPERSEDED");
});

test("ack transfers owner atomically and keeps the retired tombstone", () => {
  const before = staged();
  const snapshot = structuredClone(before);
  const result = ack(before, acknowledgement(), time);
  assert.deepEqual(before, snapshot);
  assert.equal(result.response.phase, "acked");
  assert.equal(result.state.active_session_id, "new");
  assert.equal(result.state.pending, null);
  assert.equal(result.state.sessions.old.lifecycle, "superseded");
  assert.deepEqual(result.state.sessions.old.superseded_by, { session_id: "new", baton_id: "baton", generation: 2 });
  assert.equal(result.state.sessions.new.generation, 2);
  assert.equal(prepare(result.state, prep(), time).response.code, "SESSION_SUPERSEDED");
  assert.equal(ack(result.state, acknowledgement(), time).response.code, "HANDOFF_PENDING_MISSING");
});

test("ack mismatch, missing successor, binding drift and dirty git retain active owner", () => {
  const inputs = [
    [{ ...acknowledgement(), baton_id: "bad" }, "HANDOFF_ACK_MISMATCH"],
    [{ ...acknowledgement(), artifact_sha256: "b".repeat(64) }, "HANDOFF_ACK_MISMATCH"],
    [{ ...acknowledgement(), generation: 3 }, "HANDOFF_ACK_MISMATCH"],
    [{ ...acknowledgement(), to_session_id: "other", binding: binding("other") }, "HANDOFF_ACK_MISMATCH"],
    [{ ...acknowledgement(), binding: { ...binding("new"), branch: "other" } }, "FINGERPRINT_MISMATCH"],
  ];
  for (const [input, code] of inputs) {
    const state = staged(); const result = ack(state, input, time);
    assert.equal(result.response.code, code);
    assert.strictEqual(result.state, state);
    assert.equal(state.sessions.old.lifecycle, "active");
  }
  const absent = prepare(initial(), prep(), time).state;
  assert.equal(ack(absent, acknowledgement(), time).response.code, "SESSION_NOT_FOUND");
  const dirty = staged(); dirty.sessions.new.git.is_clean = false; dirty.sessions.new.git.dirty_count = 1;
  assert.equal(ack(dirty, acknowledgement(), time).response.code, "WORKTREE_DIRTY");
  assert.equal(ack(dirty, { ...acknowledgement(), require_clean_worktree: false }, time).response.ok, true);
  assert.equal(ack(staged(), acknowledgement(), "invalid").response.code, "INVALID_ARGUMENT");
});

test("ack rechecks source activity, source cleanliness, and successor health", () => {
  const waiting = staged();
  waiting.sessions.old.activity = "waiting_user";
  const waitingResult = ack(waiting, acknowledgement(), time);
  assert.equal(waitingResult.response.code, "SESSION_NOT_IDLE");
  assert.strictEqual(waitingResult.state, waiting);

  const dirty = staged();
  dirty.sessions.old.git = { head_sha: "abcd", is_clean: false, dirty_count: 1 };
  const dirtyResult = ack(dirty, acknowledgement(), time);
  assert.equal(dirtyResult.response.code, "WORKTREE_DIRTY");
  assert.strictEqual(dirtyResult.state, dirty);

  const unhealthy = staged();
  unhealthy.sessions.new.activity = "error";
  const unhealthyResult = ack(unhealthy, acknowledgement(), time);
  assert.equal(unhealthyResult.response.code, "SESSION_NOT_IDLE");
  assert.strictEqual(unhealthyResult.state, unhealthy);
});

test("ack rejects drift even when both live sessions and the caller moved together", () => {
  const state = staged();
  for (const session of Object.values(state.sessions)) session.binding.branch = "other";
  const input = { ...acknowledgement(), binding: state.sessions.new.binding };
  const result = ack(state, input, time);
  assert.equal(result.response.code, "FINGERPRINT_MISMATCH");
  assert.strictEqual(result.state, state);
  assert.equal(state.active_session_id, "old");

  const previous = staged();
  delete previous.pending.binding;
  assert.equal(ack(previous, acknowledgement(), time).response.code, "FINGERPRINT_MISMATCH");
  assert.ok(prepare(previous, { ...prep(), replace_pending: true }, time).response.ok);
});

test("ack deadline is inclusive, rejects invalid timeouts and never transfers on expiry", () => {
  const state = staged();
  const deadline = "2026-12-26T10:00:01.000Z";
  assert.equal(ack(state, acknowledgement(), "2026-12-26T09:59:59Z").response.code, "INVALID_ARGUMENT");
  const expired = ack(state, acknowledgement(), deadline, { timeoutMs: 1000 });
  assert.equal(expired.response.code, "HANDOFF_TIMEOUT");
  assert.strictEqual(expired.state, state);
  assert.equal(ack(state, acknowledgement(), deadline).response.ok, true);
  assert.equal(ack(state, acknowledgement(), deadline, null).response.code, "INVALID_ARGUMENT");
  for (const timeoutMs of [0, -1, 1.5, "1000", 1n, Number.MAX_SAFE_INTEGER]) {
    assert.equal(ack(state, acknowledgement(), time, { timeoutMs }).response.code, "INVALID_ARGUMENT");
  }
  assert.ok(schemas.error.properties.code.enum.includes("HANDOFF_TIMEOUT"));
  assert.equal(state.active_session_id, "old");
  assert.equal(state.pending.baton_id, "baton");
  const committed = ack(state, acknowledgement(), "2026-12-26T10:00:00.999Z", { timeoutMs: 1000 });
  assert.equal(committed.response.ok, true);
  assert.equal(ack(committed.state, acknowledgement(), time).response.code, "HANDOFF_PENDING_MISSING");
});

test("inherited session names are not treated as registered successors", () => {
  const input = { ...prep(), to_session_id: "toString" };
  const state = prepare(initial(), input, time).state;
  const response = ack(state, { ...acknowledgement(), to_session_id: "toString",
    binding: binding("toString") }, time);
  assert.strictEqual(response.state, state);
  assert.equal(response.response.code, "SESSION_NOT_FOUND");
  assert.equal(state.active_session_id, "old");
});

test("ack rejects self-transfer, a newer successor or an active tombstone", () => {
  const state = staged();
  state.pending.to_session_id = "old";
  const self = { ...acknowledgement(), to_session_id: "old", binding: binding("old") };
  assert.equal(ack(state, self, time).response.code, "INVALID_ARGUMENT");
  for (const change of [{ generation: 3 }, { superseded_by: { session_id: "old", baton_id: "b", generation: 2 } }]) {
    const current = staged();
    Object.assign(current.sessions.new, change);
    const result = ack(current, acknowledgement(), time);
    assert.equal(result.response.ok, false);
    assert.equal(result.state, current);
  }
});
