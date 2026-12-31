import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ERROR_CODES,
  TrustedCoreError,
  abortHandoff,
  ackHandoff,
  addDecision,
  addTranscriptEntry,
  collectRepoBinding,
  getTrustedStatus,
  initTrustedState,
  listDecisions,
  loadAndVerifyBaton,
  normalizeRemoteUrl,
  normalizeScope,
  prepareHandoff,
  reanchorFingerprint,
  rollbackFromPrev,
  searchTranscript,
  verifyFingerprintPolicy,
} from "../src/trusted-core.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLI_PATH = path.resolve(__dirname, "..", "bin", "context-baton.mjs");

function makeTempRepo(t, { branch = "main", remoteUrl = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-v11-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(["init", "-b", branch]);
  if (remoteUrl) {
    git(["remote", "add", "origin", remoteUrl]);
  }
  return { root, git };
}

function baseSections(label = "initial") {
  return {
    hard_constraints: [
      "Keep runtime dependencies at zero.",
      "Never overwrite CURRENT.md without a valid ack.",
    ],
    verified: [
      {
        claim: `verified ${label}`,
        evidence: { type: "test", ref: `ref-${label}` },
      },
    ],
    failed_attempts: [],
    next_step: `proceed after ${label}`,
  };
}

test("v1.1 (1) transcript-add redacts before persistence and transcript-search enforces budget", (t) => {
  const { root } = makeTempRepo(t);
  const fakeKey = ["sk", "TESTKEY00000000000000000001"].join("-");
  const fakeEmail = ["alice", "example.invalid"].join("@");

  const first = addTranscriptEntry({
    repoRoot: root,
    sessionId: "sess-a",
    text: `Keep relay token budget tight with key=${fakeKey} and contact ${fakeEmail}`,
  });
  const second = addTranscriptEntry({
    repoRoot: root,
    sessionId: "sess-b",
    text: "alpha beta gamma delta epsilon zeta eta theta iota kappa relay notes",
  });

  assert.equal(first.ok, true);
  assert.equal(first.entry.seq, 1);
  assert.equal(second.entry.seq, 2);
  assert.equal(first.entry.trust_boundary, "user_verbatim");
  assert.ok(!first.entry.text.includes(fakeKey));
  assert.ok(!first.entry.text.includes(fakeEmail));
  assert.ok(first.redaction_preview.length >= 1);
  assert.ok(!JSON.stringify(first.redaction_preview).includes(fakeKey));
  assert.ok(!JSON.stringify(first.redaction_preview).includes(fakeEmail));

  const persisted = fs.readFileSync(first.path, "utf8");
  assert.ok(!persisted.includes(fakeKey));
  assert.ok(!persisted.includes(fakeEmail));

  const search = searchTranscript({
    repoRoot: root,
    query: "relay",
    maxChars: 32,
    maxTokens: 5,
    limit: 10,
  });
  assert.equal(search.ok, true);
  assert.equal(search.trust_boundary, "user_verbatim");
  assert.ok(search.results.length >= 1);
  assert.ok(search.budget.used_chars <= 32);
  assert.ok(search.budget.used_tokens <= 5);
});

test("v1.1 (2) decision-add upserts redacted entries and decision-list filters cleanly", (t) => {
  const { root } = makeTempRepo(t);
  const fakeKey = ["sk", "DECISIONSECRET000000000001"].join("-");

  addDecision({
    repoRoot: root,
    topic: "Storage Format",
    status: "Deferred",
    source: "meeting-notes",
    sessionId: "sess-1",
    notes: `defer sqlite until later ${fakeKey}`,
  });
  const updated = addDecision({
    repoRoot: root,
    topic: "storage format",
    status: "Decided",
    source: "adr-001",
    sessionId: "sess-2",
    notes: "use JSONL for transcript archive",
  });
  addDecision({
    repoRoot: root,
    topic: "External Telemetry",
    status: "Rejected",
    source: "security-policy",
    sessionId: "sess-2",
    notes: "zero network calls",
  });

  assert.equal(updated.updated, true);
  const ledgerRaw = fs.readFileSync(updated.path, "utf8");
  assert.ok(!ledgerRaw.includes(fakeKey));

  const all = listDecisions({ repoRoot: root });
  assert.equal(all.entries.length, 2);

  const rejected = listDecisions({ repoRoot: root, status: "Rejected" });
  assert.equal(rejected.entries.length, 1);
  assert.equal(rejected.entries[0].topic, "External Telemetry");

  const filtered = listDecisions({ repoRoot: root, topic: "storage" });
  assert.equal(filtered.entries.length, 1);
  assert.equal(filtered.entries[0].status, "Decided");
  assert.equal(filtered.entries[0].session_id, "sess-2");
});

test("v1.1 (3) tiered git fingerprint normalizes remotes, warns on branch switch, and reanchors", (t) => {
  assert.equal(
    normalizeRemoteUrl(["git", "github.com:org/repo.git"].join("@")),
    normalizeRemoteUrl("https://github.com/org/repo/")
  );

  const { root, git } = makeTempRepo(t, {
    branch: "main",
    remoteUrl: "https://github.com/example/context-baton-fixture.git",
  });
  initTrustedState({
    repoRoot: root,
    sessionId: "sess-fp-1",
    batonId: "baton-fp-1",
    prdContent: "# PRD\n",
    sections: baseSections("fp"),
    requireCleanWorktree: false,
  });

  const owner = getTrustedStatus(root).owner;
  const wrongRemote = {
    ...owner.binding,
    remote_url: "https://github.com/other/different-repo.git",
  };
  assert.throws(
    () => verifyFingerprintPolicy(owner.binding, wrongRemote),
    (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.FOREIGN_REPOSITORY
  );

  git(["switch", "-c", "feat/hardening"]);
  const live = collectRepoBinding(root, {
    session_id: "sess-fp-1",
    baton_id: "baton-fp-1",
  }).binding;

  assert.throws(
    () => reanchorFingerprint({ repoRoot: root, acceptBranchChange: false }),
    (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.FINGERPRINT_MISMATCH
  );

  const reanchored = reanchorFingerprint({
    repoRoot: root,
    acceptBranchChange: true,
  });
  assert.equal(reanchored.ok, true);
  assert.equal(reanchored.reanchored, true);
  assert.equal(reanchored.binding.branch, "feat/hardening");
  assert.equal(getTrustedStatus(root).owner.binding.branch, live.branch);
});

test("v1.1 (4) --scope isolates parallel monorepo tasks and rejects path traversal", (t) => {
  const { root } = makeTempRepo(t);
  assert.throws(() => normalizeScope("../escape"), TrustedCoreError);
  assert.throws(() => normalizeScope("a/b"), TrustedCoreError);

  initTrustedState({
    repoRoot: root,
    scope: "frontend",
    sessionId: "fe-1",
    batonId: "baton-fe-1",
    prdContent: "# Frontend PRD\n",
    sections: baseSections("frontend"),
    requireCleanWorktree: false,
  });
  initTrustedState({
    repoRoot: root,
    scope: "backend",
    sessionId: "be-1",
    batonId: "baton-be-1",
    prdContent: "# Backend PRD\n",
    sections: baseSections("backend"),
    requireCleanWorktree: false,
  });

  assert.equal(getTrustedStatus(root, { scope: "frontend" }).owner.active_session_id, "fe-1");
  assert.equal(getTrustedStatus(root, { scope: "backend" }).owner.active_session_id, "be-1");

  addDecision({
    repoRoot: root,
    scope: "frontend",
    topic: "UI Kit",
    status: "Decided",
    sessionId: "fe-1",
  });
  assert.equal(listDecisions({ repoRoot: root, scope: "frontend" }).entries.length, 1);
  assert.equal(listDecisions({ repoRoot: root, scope: "backend" }).entries.length, 0);
});

test("v1.1 (5) abort-handoff enforces timeout, keeps CURRENT.md intact, and lists workspace changes", (t) => {
  const { root } = makeTempRepo(t);
  const init = initTrustedState({
    repoRoot: root,
    sessionId: "owner-old",
    batonId: "baton-old",
    prdContent: "# PRD\n",
    sections: baseSections("old"),
    requireCleanWorktree: false,
  });
  const currentPath = path.join(root, ".context-baton", "CURRENT.md");
  const currentBefore = fs.readFileSync(currentPath, "utf8");

  prepareHandoff({
    repoRoot: root,
    expectedGeneration: init.owner.generation,
    fromBinding: init.owner.binding,
    toSessionId: "owner-new",
    newBatonId: "baton-new",
    sections: baseSections("pending"),
    requireCleanWorktree: false,
  });

  fs.writeFileSync(path.join(root, "dirty.txt"), "uncommitted\n", "utf8");

  assert.throws(
    () => abortHandoff({ repoRoot: root, timeoutMs: 60_000, force: false }),
    (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.HANDOFF_TIMEOUT
  );

  const aborted = abortHandoff({
    repoRoot: root,
    force: true,
    reason: "successor failed to launch",
  });
  assert.equal(aborted.ok, true);
  assert.equal(aborted.phase, "aborted");
  assert.equal(aborted.active_owner_unchanged, "owner-old");
  assert.ok(aborted.workspace_changes.some((line) => line.includes("dirty.txt")));
  assert.equal(fs.readFileSync(currentPath, "utf8"), currentBefore);
  assert.equal(getTrustedStatus(root).pending, null);
});

test("v1.1 (6) redact.ignore allowlist preserves fixture literals while redaction preview hides secrets", (t) => {
  const { root } = makeTempRepo(t);
  const allowToken = ["sk", "FIXTURE_ALLOWLIST_0000000001"].join("-");
  const secretToken = ["sk", "REALSECRET000000000000000099"].join("-");
  const batonDir = path.join(root, ".context-baton");
  fs.mkdirSync(batonDir, { recursive: true });
  fs.writeFileSync(
    path.join(batonDir, "redact.ignore"),
    `# allowed test fixture token\n${allowToken}\n\n`,
    "utf8"
  );

  const res = addTranscriptEntry({
    repoRoot: root,
    sessionId: "sess-redact",
    text: `fixture=${allowToken} real=${secretToken}`,
  });
  assert.equal(res.ok, true);
  assert.ok(res.entry.text.includes(allowToken));
  assert.ok(!res.entry.text.includes(secretToken));
  assert.ok(res.redaction_preview.length >= 1);
  assert.ok(!JSON.stringify(res.redaction_preview).includes(secretToken));
});

test("v1.1 (7) 20-round continuous relay stress test retains constraints, PRD hash, and rollback", (t) => {
  const { root } = makeTempRepo(t);
  const init = initTrustedState({
    repoRoot: root,
    sessionId: "relay-0",
    batonId: "relay-baton-0",
    prdContent: "# Locked PRD v1.1\n",
    sections: baseSections("round-0"),
    requireCleanWorktree: false,
  });
  const prdHash = init.prdHash;
  const expectedConstraints = baseSections("round-0").hard_constraints;
  let owner = init.owner;
  let previous = init.baton;
  let retained = 0;
  let hashesIntact = 0;
  let maxBytes = 0;
  const rollbackCheckpoints = [];

  for (let round = 1; round <= 20; round++) {
    const prep = prepareHandoff({
      repoRoot: root,
      expectedGeneration: owner.generation,
      fromBinding: owner.binding,
      toSessionId: `relay-${round}`,
      newBatonId: `relay-baton-${round}`,
      sections: { ...baseSections(`round-${round}`), hard_constraints: previous.sections.hard_constraints },
      requireCleanWorktree: false,
    });
    const ack = ackHandoff({
      repoRoot: root,
      batonId: prep.pending.baton_id,
      generation: prep.pending.generation,
      prdHash,
      toBinding: prep.pending.binding,
      requireCleanWorktree: false,
    });
    owner = ack.owner;

    const verified = loadAndVerifyBaton({ repoRoot: root, requireCleanWorktree: false });
    previous = verified.baton;
    assert.equal(fs.readdirSync(path.join(root, ".context-baton", "archive")).length, Math.min(8, round) * 2);
    if (
      verified.baton.sections.hard_constraints.length === expectedConstraints.length &&
      verified.baton.sections.hard_constraints.every((v, i) => v === expectedConstraints[i])
    ) {
      retained++;
    }
    if (owner.prd_hash === prdHash) {
      hashesIntact++;
    }
    const dir = path.join(root, ".context-baton");
    maxBytes = Math.max(
      maxBytes,
      fs.statSync(path.join(dir, "CURRENT.md")).size +
        fs.statSync(path.join(dir, "PREV.md")).size +
        fs.statSync(path.join(dir, "PRD.md")).size
    );
    if (round % 5 === 0) {
      const currentPath = path.join(dir, "CURRENT.md");
      const checkpoint = previous;
      fs.writeFileSync(currentPath, "corrupted\n", "utf8");
      const restored = rollbackFromPrev({ repoRoot: root });
      assert.equal(restored.owner.generation, owner.generation + 1);
      assert.equal(restored.owner.active_session_id, owner.active_session_id);
      owner = restored.owner;
      previous = loadAndVerifyBaton({ repoRoot: root }).baton;
      assert.deepEqual(previous.sections, checkpoint.sections);
      assert.equal(previous.generation, owner.generation);
      rollbackCheckpoints.push(round);
    }
  }

  assert.equal(retained, 20);
  const sessions = getTrustedStatus(root).sessions;
  assert.equal(sessions.length, 21);
  assert.equal(sessions.filter((s) => s.state === "superseded").length, 20);
  assert.equal(sessions.filter((s) => s.snapshot_sha256).length, 12);
  assert.throws(() => prepareHandoff({
    repoRoot: root, expectedGeneration: owner.generation, fromBinding: owner.binding,
    toSessionId: "relay-0", sections: previous.sections,
  }), { code: ERROR_CODES.SESSION_SUPERSEDED });
  assert.equal(hashesIntact, 20);
  assert.deepEqual(rollbackCheckpoints, [5, 10, 15, 20]);
  assert.ok(maxBytes < 64 * 1024);

  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-empty-"));
  t.after(() => fs.rmSync(cliDir, { recursive: true, force: true }));
  const raw = execFileSync(process.execPath, [CLI_PATH, "stress", "--rounds", "20", "--cwd", cliDir], {
    encoding: "utf8",
  });
  const parsed = JSON.parse(raw);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.isolated, true);
  assert.equal(parsed.rounds, 20);
  assert.equal(parsed.hard_constraint_retention_rate, 1);
  assert.equal(parsed.prd_hash_integrity_rate, 1);
  assert.equal(parsed.rollback_available, true);
  assert.deepEqual(parsed.rollback_checkpoints, [1, 5, 10, 15, 20]);
  assert.equal(parsed.archive_bounded, true);
  assert.equal(parsed.peak_archive_files, 16);
  assert.ok(parsed.avg_handoff_ms > 0);
  assert.equal(parsed.avg_overhead_bytes, (parsed.state_size_bytes - parsed.initial_state_bytes) / 20);
  assert.ok(parsed.state_size_bytes > 0);
  assert.deepEqual(fs.readdirSync(cliDir), []);
  console.log("Relay metrics", JSON.stringify(parsed));
});

function cli(root, args, input = "", exit = 0) {
  const result = spawnSync(process.execPath, [CLI_PATH, ...args, "--cwd", root], { encoding: "utf8", input });
  assert.equal(result.status, exit, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
}

function initialize(root, options = {}) {
  return initTrustedState({
    repoRoot: root, sessionId: "source", batonId: "baton-a", sections: baseSections(),
    prdContent: "# Guardrails\n", ...options,
  });
}

function stage(root, owner, options = {}) {
  return prepareHandoff({
    repoRoot: root, expectedGeneration: owner.generation, fromBinding: owner.binding,
    toSessionId: "destination", newBatonId: "baton-b", sections: baseSections("relay"), ...options,
  }).pending;
}

function acknowledge(root, pending, options = {}) {
  return ackHandoff({
    repoRoot: root, batonId: pending.baton_id, generation: pending.generation,
    prdHash: pending.prd_hash, toBinding: pending.binding, ...options,
  });
}

test("dirty snapshots refuse directory links above tracked paths", (t) => {
  const { root, git } = makeTempRepo(t);
  const dir = path.join(root, "tree");
  const target = path.join(root, "other");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "file"), "local");
  git(["add", "tree/file"]);
  fs.renameSync(dir, target);
  fs.symlinkSync(target, dir, "junction");
  assert.throws(() => collectRepoBinding(root, { snapshot: true }), { code: ERROR_CODES.WORKTREE_DIRTY });
});

test("a tracked file replaced by a directory binds its new contents", (t) => {
  const { root, git } = makeTempRepo(t);
  const file = path.join(root, "entry");
  fs.writeFileSync(file, "file");
  git(["add", "entry"]);
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  const snapshot = () => collectRepoBinding(root, { snapshot: true }).worktree_sha256;
  fs.writeFileSync(path.join(file, "child"), "before");
  const before = snapshot();
  fs.writeFileSync(path.join(file, "child"), "after");
  assert.notEqual(snapshot(), before);
});

test("repo binding accepts over one MiB of Git status without truncation", (t) => {
  const { root, git } = makeTempRepo(t);
  const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "", encoding: "utf8" }).trim();
  const index = Array.from({ length: 6000 }, (_, i) => `100644 ${oid}\t${"a".repeat(90)}${i}\n`).join("");
  execFileSync("git", ["update-index", "--index-info"], { cwd: root, input: index });
  assert.equal(collectRepoBinding(root).dirtyFiles.length, 6000);
});

test("dirty handoffs bind file bytes and staged blobs until ack", (t) => {
  const { root, git } = makeTempRepo(t);
  const { owner } = initialize(root);
  const opt = { requireCleanWorktree: false };
  const file = path.join(root, "待续 work.txt");
  fs.writeFileSync(file, "first");
  git(["add", "--", path.basename(file)]);
  fs.writeFileSync(file, "again");
  const extra = path.join(root, "new file");
  fs.writeFileSync(extra, "draft");
  assert.throws(() => stage(root, owner), { code: ERROR_CODES.WORKTREE_DIRTY });
  const pending = stage(root, owner, opt);
  assert.match(pending.worktree_sha256, /^[a-f0-9]{64}$/);
  const refuse = () => {
    assert.throws(() => acknowledge(root, pending, opt), { code: ERROR_CODES.WORKTREE_DIRTY });
    assert.equal(getTrustedStatus(root).owner.active_session_id, "source");
  };
  fs.writeFileSync(extra, "other");
  refuse();
  fs.writeFileSync(extra, "draft");
  fs.writeFileSync(file, "third");
  git(["add", "--", path.basename(file)]);
  fs.writeFileSync(file, "again");
  refuse();
  fs.writeFileSync(file, "first");
  git(["add", "--", path.basename(file)]);
  fs.writeFileSync(file, "again");
  acknowledge(root, pending, opt);
  assert.equal(getTrustedStatus(root).owner.active_session_id, "destination");
  assert.equal(fs.readFileSync(file, "utf8"), "again");
  assert.equal(git(["show", ":" + path.basename(file)]), "first");
});

test("allow-dirty requires a live snapshot and rejects a first commit during handoff", (t) => {
  const { root, git } = makeTempRepo(t);
  const { owner } = initialize(root);
  const opt = { requireCleanWorktree: false };
  fs.writeFileSync(path.join(root, "draft"), "keep");
  assert.throws(() => stage(root, owner, { ...opt, bindingOverride: owner.binding }),
    { code: ERROR_CODES.WORKTREE_DIRTY });
  const pending = stage(root, owner, opt);
  git(["-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "first"]);
  assert.throws(() => acknowledge(root, pending, opt), { code: ERROR_CODES.FINGERPRINT_MISMATCH });
  assert.equal(getTrustedStatus(root).owner.active_session_id, "source");
});

test("allow-dirty cannot accept new changes after a clean prepare", (t) => {
  const { root } = makeTempRepo(t);
  const { owner } = initialize(root);
  const pending = stage(root, owner);
  fs.writeFileSync(path.join(root, "created"), "changed");
  assert.throws(() => acknowledge(root, pending, { requireCleanWorktree: false }),
    { code: ERROR_CODES.WORKTREE_DIRTY });
  assert.equal(getTrustedStatus(root).owner.active_session_id, "source");
});

test("dirty handoffs refuse missing snapshots and deletion changes in a nested project", (t) => {
  const { root, git } = makeTempRepo(t);
  const subdir = path.join(root, "nested");
  fs.mkdirSync(subdir);
  const file = path.join(root, "deleted");
  fs.writeFileSync(file, "base");
  git(["add", "deleted"]);
  fs.unlinkSync(file);
  const { owner } = initialize(subdir);
  const opt = { requireCleanWorktree: false };
  const pending = stage(subdir, owner, opt);
  const pathPending = path.join(subdir, ".context-baton", "pending-handoff.json");
  const original = fs.readFileSync(pathPending);
  const legacy = JSON.parse(original);
  delete legacy.worktree_sha256;
  fs.writeFileSync(pathPending, JSON.stringify(legacy));
  const reject = () => assert.throws(() => acknowledge(subdir, pending, opt), { code: ERROR_CODES.WORKTREE_DIRTY });
  reject();
  fs.writeFileSync(pathPending, original);
  fs.writeFileSync(file, "base");
  reject();
  fs.unlinkSync(file);
  acknowledge(subdir, pending, opt);
  assert.equal(fs.existsSync(file), false);
});

test("transcript CLI keeps original whitespace, provenance and a global Unicode-safe budget", (t) => {
  const { root } = makeTempRepo(t);
  const content = "prefix ".repeat(80) + "hit \n\t界🧪  end";
  const add = ["transcript-add", "--session", "worker", "--scope", "notes"];
  cli(root, [...add, "--trust", "external_log"], content);
  cli(root, add, "hit here");
  const search = ["transcript-search", "--query", "hit", "--scope", "notes"];
  const all = cli(root, search);
  assert.equal(all.results[0].snippet, content);
  assert.equal(all.trust_boundary, "mixed");
  assert.deepEqual(all.results.map((m) => m.trust_boundary), ["external_log", "user_verbatim"]);
  const small = cli(root, [...search, "--max-chars", "14", "--max-tokens", "10"]);
  const payload = small.results.map((m) => m.snippet).join("");
  assert.ok(small.truncated && payload.startsWith("hit \n\t界"));
  assert.ok(Buffer.byteLength(payload) <= 10 && payload.length <= 14);
  assert.equal(small.budget.used_tokens, Buffer.byteLength(payload));
  assert.deepEqual(cli(root, [...search, "--max-chars", "0"]).results, []);
  assert.equal(cli(root, [...search, "--max-tokens", "-2"], "", 1).ok, false);
  assert.equal(cli(root, [...add, "--trust", "forged"], "junk", 1).code, ERROR_CODES.SCHEMA_INVALID);
  assert.deepEqual(searchTranscript({ repoRoot: root, query: "hit" }).results, []);
});

test("transcript protects metadata, rejects torn tails and treats missing provenance as untrusted", (t) => {
  const { root } = makeTempRepo(t);
  const mail = ["person", "fixture.invalid"].join("@");
  const input = { repoRoot: root, sessionId: mail, text: "archive" };
  const saved = addTranscriptEntry(input);
  assert.ok(!fs.readFileSync(saved.path, "utf8").includes(mail));
  assert.deepEqual(saved.redaction_preview, [{ rule: "email", hits: 1 }]);
  const { trust_boundary, ...legacy } = saved.entry;
  fs.writeFileSync(saved.path, JSON.stringify(legacy) + "\n");
  assert.equal(searchTranscript({ repoRoot: root }).results[0].trust_boundary, "untrusted");
  fs.appendFileSync(saved.path, '{"seq":');
  const before = fs.readFileSync(saved.path);
  assert.throws(() => addTranscriptEntry(input), { code: ERROR_CODES.CORRUPT_STATE });
  assert.deepEqual(fs.readFileSync(saved.path), before);
});

test("decision CLI round-trips provenance and cannot inject headings or rewrite malformed ledgers", (t) => {
  const { root } = makeTempRepo(t);
  const mail = ["someone", "fixture.invalid"].join("@");
  const add = ["decision-add", "--session", "worker", "--topic", "Plan", "--status", "Decided", "--source", "turn-2"];
  const result = cli(root, [...add, "--notes", mail + "\n## Inject\n- Status: Rejected"]);
  assert.deepEqual(result.redaction_preview, [{ rule: "email", hits: 1 }]);
  assert.ok(!fs.readFileSync(result.path, "utf8").includes(mail));
  const { entries } = cli(root, ["decision-list", "--session", "worker", "--status", "Decided"]);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].source, "turn-2");
  assert.ok(Number.isFinite(Date.parse(entries[0].updated_at)));
  assert.equal(cli(root, ["decision-add", "--topic", "Missing", "--status", "Decided"], "", 1).ok, false);
  fs.writeFileSync(result.path, "truncated");
  assert.equal(cli(root, add, "", 1).code, ERROR_CODES.CORRUPT_STATE);
  assert.equal(fs.readFileSync(result.path, "utf8"), "truncated");
});

test("foreign or missing remote fails closed during verification, ack, rollback and reanchor", (t) => {
  const { root, git } = makeTempRepo(t, { remoteUrl: "https://git.invalid/Org/project.git" });
  const { owner } = initialize(root);
  const pending = stage(root, owner);
  const before = fs.readFileSync(path.join(root, ".context-baton", "CURRENT.md"));
  git(["remote", "set-url", "origin", "https://git.invalid/Org/other.git"]);
  const options = { repoRoot: root, acceptBranchChange: true, acceptWorktreeMove: true };
  for (const fn of [loadAndVerifyBaton, reanchorFingerprint, rollbackFromPrev]) {
    assert.throws(() => fn(options), { code: ERROR_CODES.FOREIGN_REPOSITORY });
  }
  assert.throws(() => acknowledge(root, pending), { code: ERROR_CODES.FOREIGN_REPOSITORY });
  git(["remote", "remove", "origin"]);
  assert.throws(() => reanchorFingerprint(options), { code: ERROR_CODES.FOREIGN_REPOSITORY });
  assert.deepEqual(fs.readFileSync(path.join(root, ".context-baton", "CURRENT.md")), before);
  assert.equal(getTrustedStatus(root).owner.active_session_id, "source");
});

test("portable identity requires a matching subpath and remote, even when accepting all changes", (t) => {
  const { root } = makeTempRepo(t, { remoteUrl: "https://git.invalid/Org/project.git/" });
  const dir = path.join(root, "packages", "ui");
  fs.mkdirSync(dir, { recursive: true });
  const { owner } = initialize(dir);
  const original = { ...owner.binding, head_sha: "b".repeat(40) };
  assert.equal(original.repo_subpath, "packages/ui");
  const moved = {
    ...original, repo_root: "/other/checkout", worktree: "/different/tree",
    remote_url: "ssh://git" + "@git.invalid:22/Org/project.git", branch: "feature", head_sha: "a".repeat(40),
  };
  const changed = verifyFingerprintPolicy(original, moved);
  assert.deepEqual(changed.warnings.map((w) => w.field), ["repo_root", "worktree", "branch", "head_sha"]);
  const accept = { acceptWorktreeMove: true, acceptBranchChange: true };
  assert.ok(verifyFingerprintPolicy(original, moved, accept).ok);
  for (const diff of [{ repo_subpath: "other" }, { session_id: "other" }, { remote_url: null }]) {
    assert.throws(() => verifyFingerprintPolicy(original, { ...moved, ...diff }, accept),
      (e) => e.details.hard_reject === true);
  }
  assert.throws(() => verifyFingerprintPolicy({ ...original, remote_url: null }, { ...moved, remote_url: null }, accept));
  assert.ok(loadAndVerifyBaton({ repoRoot: dir }).ok);
});

test("scoped CLI verifies, accepts a branch change and relays without stealing default ownership", (t) => {
  const { root, git } = makeTempRepo(t);
  initialize(root);
  initialize(root, { scope: "one", sessionId: "one" });
  const scoped = (...args) => ["baton", ...args, "--scope", "one"];
  git(["switch", "-c", "topic"]);
  const warning = cli(root, scoped("verify"), "", 2);
  assert.equal(warning.severity, "warning");
  assert.deepEqual(warning.warnings[0], { field: "branch", expected: "main", actual: "topic", recoverable: true });
  const accepted = cli(root, scoped("verify", "--accept-branch-change"));
  assert.equal(accepted.owner.generation, 2);
  const { pending } = cli(root, scoped("prepare", "--generation", "2", "--to-session", "next"), JSON.stringify(baseSections()));
  assert.equal(cli(root, scoped("reanchor")).reanchored, false);
  cli(root, scoped("ack", "--generation", "3", "--session", "next", "--baton", pending.baton_id, "--prd-hash", pending.prd_hash));
  assert.equal(cli(root, scoped("verify")).owner.active_session_id, "next");
  assert.equal(getTrustedStatus(root).owner.active_session_id, "source");
  assert.equal(getTrustedStatus(root).owner.binding.branch, "main");
  assert.equal(cli(root, ["baton", "status", "--scope", "../no"], "", 1).code, ERROR_CODES.INVALID_SCOPE);
  for (const value of ["", "a.", "CON", "LPT1.txt", "/abs", "a\\b", "a:b", " leading"]) {
    assert.throws(() => normalizeScope(value), { code: ERROR_CODES.INVALID_SCOPE });
  }
});

test("scope rejects links and junctions outside its own state directory", (t) => {
  const { root } = makeTempRepo(t);
  const parent = path.join(root, ".context-baton", "scopes");
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(parent, { recursive: true });
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, path.join(parent, "link"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => initialize(root, { scope: "link" }), { code: ERROR_CODES.INVALID_SCOPE });
  assert.deepEqual(fs.readdirSync(elsewhere), []);
});

test("late acknowledgement persists expiry and abort never changes old owner, registry or CURRENT", (t) => {
  const { root } = makeTempRepo(t);
  const { owner, paths } = initialize(root);
  const protectedFiles = [paths.owner, paths.current, paths.sessions, paths.prev];
  const before = protectedFiles.map((file) => fs.readFileSync(file));
  const pending = stage(root, owner, { timeoutMs: 10000 });
  const file = path.join(root, ".context-baton", "pending-handoff.json");
  const past = new Date(Date.now() - 60000);
  fs.writeFileSync(file, JSON.stringify({
    ...pending, prepared_at: past.toISOString(), expires_at: new Date(+past + 10000).toISOString(),
  }));
  assert.throws(() => acknowledge(root, pending), { code: ERROR_CODES.HANDOFF_TIMEOUT });
  assert.equal(JSON.parse(fs.readFileSync(file)).state, "expired");
  assert.equal(getTrustedStatus(root).pending.state, "expired");
  fs.writeFileSync(path.join(root, "unsaved.txt"), "local change\n");
  const aborted = cli(root, ["abort-handoff"]);
  assert.ok(aborted.workspace_changes.some((line) => line.includes("unsaved.txt")));
  assert.equal(aborted.active_owner_unchanged, "source");
  assert.deepEqual(protectedFiles.map((f) => fs.readFileSync(f)), before);
  assert.equal(getTrustedStatus(root).pending, null);
  assert.throws(() => acknowledge(root, pending), { code: ERROR_CODES.HANDOFF_PENDING_MISSING });
  stage(root, owner, { requireCleanWorktree: false });
  assert.equal(cli(root, ["baton", "abort-handoff", "--reason", "failed launch"]).phase, "aborted");
  assert.deepEqual(protectedFiles.map((f) => fs.readFileSync(f)), before);
});

test("expired stage can be replaced and replay of the first ack is rejected", (t) => {
  const { root } = makeTempRepo(t);
  const { owner } = initialize(root);
  const first = stage(root, owner);
  const file = path.join(root, ".context-baton", "pending-handoff.json");
  fs.writeFileSync(file, JSON.stringify({ ...first, expires_at: new Date(0).toISOString() }));
  const second = stage(root, owner, { newBatonId: "replacement" });
  assert.throws(() => acknowledge(root, first), { code: ERROR_CODES.HANDOFF_ACK_MISMATCH });
  assert.equal(acknowledge(root, second).owner.active_baton_id, "replacement");
});

test("literal allowlist and preview are consistent across a scoped PRD, relay and rollback", (t) => {
  const { root } = makeTempRepo(t);
  const dir = path.join(root, ".context-baton");
  fs.mkdirSync(dir);
  const allow = ["sk", "fixture".repeat(3)].join("-");
  const other = allow + "suffix";
  const message = [allow, other, other].join(" ");
  const file = path.join(dir, "redact.ignore");
  fs.writeFileSync(file, "# fixture\n\n" + allow + "\n");
  const preview = cli(root, ["redact", "--preview", "--scope", "sandbox"], message);
  assert.deepEqual(preview, [{ rule: "provider_api_key", hits: 2 }]);
  const scope = "sandbox";
  const { owner, paths } = initialize(root, { scope, prdContent: message, sections: baseSections(message) });
  const pending = stage(root, owner, { scope, sections: baseSections(message) });
  acknowledge(root, pending, { scope });
  rollbackFromPrev({ repoRoot: root, scope });
  for (const f of [paths.current, paths.prev, paths.prd]) {
    const data = fs.readFileSync(f, "utf8");
    assert.ok(data.includes(allow) && !data.includes(other));
  }
  fs.writeFileSync(file, "re:.*\n");
  assert.equal(cli(root, ["redact", "--preview"], message, 1).code, ERROR_CODES.REDACTION_ALLOWLIST_INVALID);
});

test("long JSONL entries cross read boundaries without losing codepoints or sequence numbers", (t) => {
  const { root } = makeTempRepo(t);
  const text = "界".repeat(22000) + " 🧪 tail";
  const first = addTranscriptEntry({ repoRoot: root, sessionId: "first", text });
  const second = addTranscriptEntry({ repoRoot: root, sessionId: "second", text: "tail" });
  assert.equal(first.entry.seq, 1);
  assert.equal(second.entry.seq, 2);
  const results = searchTranscript({ repoRoot: root, query: "tail", maxChars: 70000, maxTokens: 70000 }).results;
  assert.equal(results[0].snippet, text);
  assert.equal(results[1].seq, 2);
  assert.deepEqual(searchTranscript({ repoRoot: root, query: "🧪", maxTokens: 1 }).results, []);
});

test("CLI never opens credential file inputs and block policy leaves both journals unwritten", (t) => {
  const { root } = makeTempRepo(t);
  const input = ["transcript-add", "--session", "a", "--scope", "private"];
  const filename = path.join(root, "auth.json");
  assert.equal(cli(root, [...input, "--input", filename], "", 1).code, "INVALID_ARGUMENT");
  const synthetic = ["token", "local-test-value"].join("=");
  const error = cli(root, [...input, "--secret-policy", "block"], synthetic, 1);
  assert.equal(error.code, ERROR_CODES.SECRET_DETECTED);
  assert.ok(!JSON.stringify(error).includes(synthetic));
  assert.equal(cli(root, ["decision-add", "--scope", "private", "--session", "a", "--topic", "choice",
    "--status", "Deferred", "--notes", synthetic, "--secret-policy", "block"], "", 1).code, ERROR_CODES.SECRET_DETECTED);
  for (const file of ["TRANSCRIPT.jsonl", "DECISIONS.md"]) {
    assert.equal(fs.existsSync(path.join(root, ".context-baton", "scopes", "private", file)), false);
  }
});

test("a tracked directory replaced by a file binds the replacement bytes", (t) => {
  const { root, git } = makeTempRepo(t);
  const entry = path.join(root, "tree");
  fs.mkdirSync(entry);
  fs.writeFileSync(path.join(entry, "child"), "old");
  git(["add", "tree/child"]);
  const { owner } = initialize(root);
  fs.unlinkSync(path.join(entry, "child"));
  fs.rmdirSync(entry);
  fs.writeFileSync(entry, "first");
  const opts = { requireCleanWorktree: false };
  const pending = stage(root, owner, opts);
  fs.writeFileSync(entry, "other");
  assert.throws(() => acknowledge(root, pending, opts), { code: ERROR_CODES.WORKTREE_DIRTY });
  assert.equal(getTrustedStatus(root).owner.active_session_id, "source");
  fs.writeFileSync(entry, "first");
  acknowledge(root, pending, opts);
  assert.equal(fs.readFileSync(entry, "utf8"), "first");
});
