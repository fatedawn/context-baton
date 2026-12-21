import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as trustedCore from "../src/trusted-core.mjs";
import {
  ERROR_CODES,
  TrustedCoreError,
  ackHandoff,
  getTrustedStatus,
  initTrustedState,
  listSessions,
  loadAndVerifyBaton,
  prepareHandoff,
  rollbackFromPrev,
  updatePrd,
  writeCurrentBaton,
} from "../src/trusted-core.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, "..", "bin", "context-baton.mjs");

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-trusted-"));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(["init", "-b", "main"]);
  fs.writeFileSync(path.join(dir, "README.md"), "# temp fixture\n", "utf8");
  git(["add", "README.md"]);
  git(["-c", "user.name=fixture", "-c", "user.email=fixture", "commit", "-m", "init"]);
  return { dir, git };
}

function validSections(nextStep = "Implement deterministic validator") {
  return {
    hard_constraints: [
      "Zero runtime dependencies (Node.js built-ins only).",
      "Never physically delete session records.",
    ],
    verified: [
      {
        claim: "Baseline unit test suite passes",
        evidence: {
          type: "test",
          ref: "node --test (44/44 pass)",
          summary: "Exit code 0",
        },
      },
    ],
    failed_attempts: ["Rejected ad-hoc regex prompt hints without code-level schema check."],
    next_step: nextStep,
  };
}

test("Fault 1: half-written / corrupted CURRENT.md recovers cleanly via PREV.md rollback", () => {
  const { dir } = makeTempGitRepo();
  try {
    const init = initTrustedState({
      repoRoot: dir,
      sessionId: "sess-alpha",
      batonId: "baton-001",
      prdContent: "# PRD\nGoal: Build deterministic trusted core.\n",
      sections: validSections("Step 1 complete"),
    });
    assert.equal(init.baton.generation, 1);

    const gen2 = writeCurrentBaton({
      repoRoot: dir,
      expectedGeneration: 1,
      binding: init.owner.binding,
      sections: validSections("Step 2 complete"),
    });
    assert.equal(gen2.baton.generation, 2);

    const { pending } = prepareHandoff({
      repoRoot: dir, expectedGeneration: 2, fromBinding: init.owner.binding,
      toSessionId: "next", sections: validSections(),
    });
    // Simulate power-loss / half-written crash corrupting CURRENT.md mid-write.
    const currentPath = path.join(dir, ".context-baton", "CURRENT.md");
    fs.writeFileSync(currentPath, "---\n{\"schema_version\":\"1.1\",\"broken\":", "utf8");

    assert.throws(
      () => loadAndVerifyBaton({ repoRoot: dir }),
      (err) =>
        err instanceof TrustedCoreError &&
        err.code === ERROR_CODES.CORRUPT_STATE &&
        err.details.canRollback === true
    );

    const rolled = rollbackFromPrev({ repoRoot: dir });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.restored, true);
    assert.equal(rolled.baton.generation, 3);
    assert.equal(rolled.baton.sections.next_step, "Step 1 complete");

    const verifiedAfterRollback = loadAndVerifyBaton({ repoRoot: dir });
    assert.equal(verifiedAfterRollback.ok, true);
    assert.equal(verifiedAfterRollback.baton.generation, 3);
    for (const expectedGeneration of [1, 2]) {
      assert.throws(() => writeCurrentBaton({
        repoRoot: dir, expectedGeneration, binding: init.owner.binding, sections: validSections(),
      }), { code: ERROR_CODES.GENERATION_CONFLICT });
    }
    assert.throws(() => ackHandoff({
      repoRoot: dir, generation: pending.generation, batonId: pending.baton_id,
      prdHash: pending.prd_hash, toBinding: pending.binding,
    }), { code: ERROR_CODES.GENERATION_CONFLICT });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fault 2: concurrent write conflict (generation mismatch) is rejected with zero silent overwrite", () => {
  const { dir } = makeTempGitRepo();
  try {
    const init = initTrustedState({
      repoRoot: dir,
      sessionId: "sess-alpha",
      batonId: "baton-001",
      prdContent: "# PRD\nGoal: Concurrency lock verification.\n",
      sections: validSections("Initial step"),
    });

    // Terminal A updates gen 1 -> gen 2.
    const termA = writeCurrentBaton({
      repoRoot: dir,
      expectedGeneration: 1,
      binding: init.owner.binding,
      sections: validSections("Terminal A authoritative update"),
    });
    assert.equal(termA.baton.generation, 2);

    // Terminal B still holds stale generation 1 and attempts to write.
    assert.throws(
      () =>
        writeCurrentBaton({
          repoRoot: dir,
          expectedGeneration: 1,
          binding: init.owner.binding,
          sections: validSections("Terminal B stale overwrite attempt"),
        }),
      (err) =>
        err instanceof TrustedCoreError &&
        err.code === ERROR_CODES.GENERATION_CONFLICT &&
        err.details.expected === 1 &&
        err.details.actual === 2
    );

    // Verify Terminal A's state was not overwritten.
    const loaded = loadAndVerifyBaton({ repoRoot: dir });
    assert.equal(loaded.baton.generation, 2);
    assert.equal(loaded.baton.sections.next_step, "Terminal A authoritative update");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fault 3: dirty worktree or wrong repo/branch/worktree/session fingerprint fails closed", () => {
  const { dir, git } = makeTempGitRepo();
  const otherRepo = makeTempGitRepo();
  try {
    const init = initTrustedState({
      repoRoot: dir,
      sessionId: "sess-alpha",
      batonId: "baton-001",
      prdContent: "# PRD\nGoal: Fingerprint binding check.\n",
      sections: validSections(),
      requireCleanWorktree: true,
    });

    // 3a. Missing binding field rejected.
    assert.throws(
      () =>
        loadAndVerifyBaton({
          repoRoot: dir,
          expectedBinding: { ...init.owner.binding, session_id: "" },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.FINGERPRINT_MISSING
    );

    // 3b. Wrong repo_root / worktree rejected.
    assert.throws(
      () =>
        loadAndVerifyBaton({
          repoRoot: dir,
          expectedBinding: {
            ...init.owner.binding,
            repo_root: otherRepo.dir,
            worktree: otherRepo.dir,
          },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.FINGERPRINT_MISMATCH
    );

    // 3c. Dirty tracked file in worktree rejected (including unstaged leading-space porcelain entry).
    fs.appendFileSync(path.join(dir, "README.md"), "uncommitted edit\n", "utf8");
    assert.throws(
      () => loadAndVerifyBaton({ repoRoot: dir, requireCleanWorktree: true }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.WORKTREE_DIRTY
    );

    // Restore clean tree, then switch git branch -> live branch mismatch fails closed.
    git(["checkout", "--", "README.md"]);
    git(["checkout", "-b", "wrong-branch"]);
    assert.throws(
      () => loadAndVerifyBaton({ repoRoot: dir, requireCleanWorktree: true }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.FINGERPRINT_MISMATCH
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(otherRepo.dir, { recursive: true, force: true });
  }
});

test("Fault 4: 1-byte tamper in PRD.md triggers immediate PRD_HASH_MISMATCH until confirmed version bump", () => {
  const { dir } = makeTempGitRepo();
  try {
    const init = initTrustedState({
      repoRoot: dir,
      sessionId: "sess-alpha",
      batonId: "baton-001",
      prdContent: "# PRD\nScope: 4 primitives only.\n",
      prdVersion: "1.0.0",
      sections: validSections(),
    });

    const prdPath = path.join(dir, ".context-baton", "PRD.md");
    const originalBytes = fs.readFileSync(prdPath, "utf8");
    // Flip 1 character ("4" -> "5").
    fs.writeFileSync(prdPath, originalBytes.replace("4", "5"), "utf8");

    assert.throws(
      () => loadAndVerifyBaton({ repoRoot: dir }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.PRD_HASH_MISMATCH
    );

    assert.throws(
      () =>
        writeCurrentBaton({
          repoRoot: dir,
          expectedGeneration: 1,
          binding: init.owner.binding,
          sections: validSections("Attempt write despite tampered PRD"),
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.PRD_HASH_MISMATCH
    );

    // Unconfirmed PRD update is also blocked.
    fs.writeFileSync(prdPath, originalBytes, "utf8");
    assert.throws(
      () =>
        updatePrd({
          repoRoot: dir,
          expectedGeneration: 1,
          binding: init.owner.binding,
          confirmVersionBump: false,
          newVersion: "1.1.0",
          changelogEntry: "Attempt silent bump",
          newContent: "# PRD\nScope: updated.\n",
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.PRD_UPDATE_UNCONFIRMED
    );

    // Explicit confirmed version update succeeds and rotates hash + generation.
    const confirmed = updatePrd({
      repoRoot: dir,
      expectedGeneration: 1,
      binding: init.owner.binding,
      confirmVersionBump: true,
      newVersion: "1.1.0",
      changelogEntry: "User approved scope refinement",
      newContent: "# PRD\nScope: 4 host primitives.\n",
    });
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.owner.prd_version, "1.1.0");
    assert.equal(confirmed.baton.generation, 2);
    assert.equal(loadAndVerifyBaton({ repoRoot: dir }).ok, true);
    fs.writeFileSync(init.paths.current, "torn");
    const restored = rollbackFromPrev({ repoRoot: dir });
    assert.equal(restored.owner.generation, 3);
    assert.deepEqual(loadAndVerifyBaton({ repoRoot: dir }).baton.prd, confirmed.baton.prd);
    fs.appendFileSync(prdPath, "!");
    assert.throws(() => rollbackFromPrev({ repoRoot: dir }), { code: ERROR_CODES.PRD_HASH_MISMATCH });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fault 5: injected credentials, connection strings, JWTs, PEMs, emails & private IPs are scrubbed or blocked before persistence", () => {
  const { dir } = makeTempGitRepo();
  try {
    // Build synthetic patterns dynamically so static PII scans stay 0-hit on source files.
    const fakeSk = ["sk", "SYNTH00000000000000000000"].join("-");
    const fakeBearer = ["Authorization:", "Bearer", "SYNTHBEARERTOKEN0000000000"].join(" ");
    const fakeConn = [
      ["postgres://dbadmin", "S3cretPass99"].join(":"),
      "db.example.invalid:5432/prod",
    ].join("@");
    const fakeJwt = [
      "eyJhbGciOiJIUzI1NiJ9",
      "eyJzdWIiOiJzeW50aGV0aWMifQ",
      "c2lnbmF0dXJlMTIzNDU2Nzg5MA",
    ].join(".");
    const fakePem = [
      ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
      "MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8AgEAAkEAtest",
      ["-----END", "PRIVATE KEY-----"].join(" "),
    ].join("\n");
    const fakeMail = ["person.name", "corp-internal.invalid"].join("@");
    const fakeIp = ["192", "168", "44", "12"].join(".");

    const sensitiveStep = `Debug ${fakeSk} | ${fakeBearer} | ${fakeConn} | ${fakeJwt} | ${fakePem} | ${fakeMail} | ${fakeIp}`;

    // 5a. Block policy rejects before touching disk.
    assert.throws(
      () =>
        initTrustedState({
          repoRoot: dir,
          sessionId: "sess-block",
          batonId: "baton-block",
          prdContent: "# PRD\nClean PRD.\n",
          sections: validSections(sensitiveStep),
          secretPolicy: "block",
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.SECRET_DETECTED
    );
    assert.equal(fs.existsSync(path.join(dir, ".context-baton", "CURRENT.md")), false);

    // 5b. Redact policy scrubs every secret/PII pattern before writing to disk.
    const init = initTrustedState({
      repoRoot: dir,
      sessionId: "sess-redact",
      batonId: "baton-redact",
      prdContent: `# PRD\nContact ${fakeMail} on ${fakeIp}\n`,
      sections: validSections(sensitiveStep),
      secretPolicy: "redact",
    });
    assert.equal(init.ok, true);
    assert.ok(init.redactions.length >= 6);

    const diskCurrent = fs.readFileSync(path.join(dir, ".context-baton", "CURRENT.md"), "utf8");
    const diskPrd = fs.readFileSync(path.join(dir, ".context-baton", "PRD.md"), "utf8");
    for (const rawSecret of [
      fakeSk,
      "SYNTHBEARERTOKEN0000000000",
      "S3cretPass99",
      fakeJwt,
      "MIIBVgIBADANBgkqhkiG9w0BAQEFAASCAUAwggE8AgEAAkEAtest",
      fakeMail,
      fakeIp,
    ]) {
      assert.equal(diskCurrent.includes(rawSecret), false, `Leaked in CURRENT.md: ${rawSecret}`);
      assert.equal(diskPrd.includes(rawSecret), false, `Leaked in PRD.md: ${rawSecret}`);
    }
    assert.match(diskCurrent, /<REDACTED_KEY>/);
    assert.match(diskCurrent, /<REDACTED>/);
    assert.match(diskCurrent, /<REDACTED_JWT>/);
    assert.match(diskCurrent, /<REDACTED_PRIVATE_KEY>/);
    assert.match(diskCurrent, /<REDACTED_EMAIL>/);
    assert.match(diskCurrent, /<REDACTED_PRIVATE_IP>/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fault 6: missing or mismatched ack leaves old session active; valid ack marks old session superseded with read-only archive and zero delete API", () => {
  const { dir } = makeTempGitRepo();
  try {
    // Verify no session deletion operation is exposed anywhere on trusted-core.
    const exportedNames = Object.keys(trustedCore);
    assert.equal(
      exportedNames.some((n) => /delete|remove|purge|destroy/i.test(n)),
      false,
      `Unexpected deletion export found: ${exportedNames.join(", ")}`
    );

    const init = initTrustedState({
      repoRoot: dir,
      sessionId: "sess-old",
      batonId: "baton-old",
      prdContent: "# PRD\nTwo-phase handoff safety.\n",
      sections: validSections("Old session active step"),
    });

    // Ack before prepare -> fails closed, old session remains active.
    assert.throws(
      () =>
        ackHandoff({
          repoRoot: dir,
          batonId: "baton-new",
          generation: 2,
          prdHash: init.prdHash,
          toBinding: { ...init.owner.binding, session_id: "sess-new", baton_id: "baton-new" },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.HANDOFF_PENDING_MISSING
    );

    // Phase 1: prepare handoff to sess-new.
    const prep = prepareHandoff({
      repoRoot: dir,
      expectedGeneration: 1,
      fromBinding: init.owner.binding,
      toSessionId: "sess-new",
      newBatonId: "baton-new",
      sections: validSections("New session handoff step"),
    });
    assert.equal(prep.phase, "prepared");
    assert.equal(prep.active_owner_unchanged, "sess-old");

    // Without ack (missing ack), old session is STILL active and CURRENT.md is untouched.
    let status = getTrustedStatus(dir);
    assert.equal(status.owner.active_session_id, "sess-old");
    assert.equal(status.owner.generation, 1);
    assert.equal(
      listSessions(dir).find((s) => s.session_id === "sess-old")?.state,
      "active"
    );

    // Mismatched baton_id, generation, and prd_hash each fail closed and keep sess-old active.
    const toBinding = prep.pending.binding;
    assert.throws(
      () =>
        ackHandoff({
          repoRoot: dir,
          batonId: "wrong-baton-id",
          generation: 2,
          prdHash: init.prdHash,
          toBinding,
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.HANDOFF_ACK_MISMATCH
    );
    assert.throws(
      () =>
        ackHandoff({
          repoRoot: dir,
          batonId: "baton-new",
          generation: 99,
          prdHash: init.prdHash,
          toBinding,
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.HANDOFF_ACK_MISMATCH
    );
    assert.throws(
      () =>
        ackHandoff({
          repoRoot: dir,
          batonId: "baton-new",
          generation: 2,
          prdHash: "0".repeat(64),
          toBinding,
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.HANDOFF_ACK_MISMATCH
    );

    status = getTrustedStatus(dir);
    assert.equal(status.owner.active_session_id, "sess-old");
    assert.equal(
      listSessions(dir).find((s) => s.session_id === "sess-old")?.state,
      "active"
    );

    // Phase 2: exact matching ack atomically switches active owner & tombstones sess-old.
    const acked = ackHandoff({
      repoRoot: dir,
      batonId: "baton-new",
      generation: 2,
      prdHash: init.prdHash,
      toBinding,
    });
    assert.equal(acked.ok, true);
    assert.equal(acked.owner.active_session_id, "sess-new");
    assert.equal(acked.owner.generation, 2);

    const sessions = listSessions(dir);
    assert.equal(sessions.length, 2);
    const oldSession = sessions.find((s) => s.session_id === "sess-old");
    const newSession = sessions.find((s) => s.session_id === "sess-new");
    assert.equal(oldSession.state, "superseded");
    assert.deepEqual(oldSession.superseded_by, {
      session_id: "sess-new",
      baton_id: "baton-new",
      generation: 2,
    });
    assert.equal(newSession.state, "active");

    // Archive tombstone record exists on disk with readonly: true.
    const archiveRecord = JSON.parse(
      fs.readFileSync(path.join(dir, ".context-baton", oldSession.archive_path), "utf8")
    );
    assert.equal(archiveRecord.readonly, true);
    assert.equal(archiveRecord.state, "superseded");
    for (const rel of [acked.archive.session, acked.archive.baton]) {
      assert.equal(fs.statSync(path.join(dir, ".context-baton", rel)).mode & 0o222, 0);
    }

    // Superseded session cannot overwrite CURRENT.md afterwards.
    assert.throws(
      () =>
        writeCurrentBaton({
          repoRoot: dir,
          expectedGeneration: 2,
          binding: init.owner.binding,
          sections: validSections("Zombie write from superseded session"),
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.SESSION_SUPERSEDED
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Fault 7: schema violations and unbacked claims in verified section are rejected", () => {
  const { dir } = makeTempGitRepo();
  try {
    // 7a. Bare string in verified section rejected.
    assert.throws(
      () =>
        initTrustedState({
          repoRoot: dir,
          sessionId: "sess-schema",
          batonId: "baton-schema",
          prdContent: "# PRD\nSchema check.\n",
          sections: {
            ...validSections(),
            verified: ["Tests probably pass"],
          },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.UNVERIFIED_EVIDENCE
    );

    // 7b. Missing concrete evidence.ref ("todo" placeholder) rejected.
    assert.throws(
      () =>
        initTrustedState({
          repoRoot: dir,
          sessionId: "sess-schema",
          batonId: "baton-schema",
          prdContent: "# PRD\nSchema check.\n",
          sections: {
            ...validSections(),
            verified: [
              {
                claim: "Parser handles edge case",
                evidence: { type: "test", ref: "todo" },
              },
            ],
          },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.UNVERIFIED_EVIDENCE
    );

    // 7c. Unsupported evidence type ("guess") or pending grade rejected.
    assert.throws(
      () =>
        initTrustedState({
          repoRoot: dir,
          sessionId: "sess-schema",
          batonId: "baton-schema",
          prdContent: "# PRD\nSchema check.\n",
          sections: {
            ...validSections(),
            verified: [
              {
                claim: "Assumed fixed",
                evidence: { type: "guess", ref: "looks good" },
              },
            ],
          },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.UNVERIFIED_EVIDENCE
    );

    // 7d. Empty hard_constraints or missing next_step rejected with SCHEMA_INVALID.
    assert.throws(
      () =>
        initTrustedState({
          repoRoot: dir,
          sessionId: "sess-schema",
          batonId: "baton-schema",
          prdContent: "# PRD\nSchema check.\n",
          sections: {
            ...validSections(),
            hard_constraints: [],
          },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.SCHEMA_INVALID
    );

    assert.throws(
      () =>
        initTrustedState({
          repoRoot: dir,
          sessionId: "sess-schema",
          batonId: "baton-schema",
          prdContent: "# PRD\nSchema check.\n",
          sections: {
            ...validSections(""),
          },
        }),
      (err) => err instanceof TrustedCoreError && err.code === ERROR_CODES.SCHEMA_INVALID
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function publicationFixture(t) {
  const { dir } = makeTempGitRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { owner, paths, baton } = initTrustedState({
    repoRoot: dir, sessionId: "source", batonId: "initial",
    prdContent: "Original requirements", sections: validSections(),
  });
  const state = path.dirname(paths.current);
  const stage = () => prepareHandoff({
    repoRoot: dir, fromBinding: owner.binding, expectedGeneration: owner.generation,
    toSessionId: "destination", newBatonId: "next", sections: validSections("Next step"),
  }).pending;
  const ackArgs = (pending) => ({
    repoRoot: dir, batonId: pending.baton_id, generation: pending.generation,
    prdHash: pending.prd_hash, toBinding: pending.binding,
  });
  const verify = () => loadAndVerifyBaton({ repoRoot: dir });
  return { dir, state, owner, paths, baton, stage, ackArgs, verify };
}

test("Failed publication preserves every old file and allows the same ack to retry", (t) => {
  const { state, paths, stage, ackArgs, verify } = publicationFixture(t);
  const args = ackArgs(stage());
  const files = [...Object.values(paths), path.join(state, "pending-handoff.json"), path.join(state, "PENDING.md")];
  const snapshot = () => files.map((file) => fs.readFileSync(file));
  const before = snapshot();
  const rename = fs.renameSync;
  for (const target of [paths.prev, paths.current, paths.owner, paths.sessions]) {
    const mock = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === target) throw Object.assign(new Error("Injected I/O failure"), { code: "EIO" });
      return rename(from, to);
    });
    try {
      assert.throws(() => ackHandoff(args), { code: "EIO" });
    } finally {
      mock.mock.restore();
    }
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(fs.readdirSync(path.join(state, "archive")), []);
    assert.equal(verify().owner.active_session_id, "source");
  }
  assert.equal(ackHandoff(args).owner.active_session_id, "destination");
});

test("A process exit on either side of the registry rename recovers a single owner", (t) => {
  const { dir, state, stage, ackArgs, verify } = publicationFixture(t);
  const args = ackArgs(stage());
  const child = `
    import fs from "node:fs";
    import path from "node:path";
    import { ackHandoff } from "./src/trusted-core.mjs";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (path.basename(to) === process.argv[1]) process.exit(77);
    };
    ackHandoff(JSON.parse(process.argv[2]));
  `;
  for (const [at, expected] of [["owner.lock", "source"], ["sessions.json", "destination"]]) {
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", child, at, JSON.stringify(args)],
      { cwd: path.resolve(__dirname, ".."), encoding: "utf8" });
    assert.equal(result.status, 77, result.stderr);
    assert.equal(verify().owner.active_session_id, expected);
    const status = getTrustedStatus(dir);
    assert.equal(status.pending === null, expected === "destination");
    assert.deepEqual(status.sessions.filter((s) => s.state === "active").map((s) => s.session_id), [expected]);
    assert.equal(fs.readdirSync(path.join(state, "archive")).length, expected === "source" ? 0 : 2);
  }
});

test("Verification and mutations reject pending current or a contradictory registry", (t) => {
  const { paths, baton, verify, stage } = publicationFixture(t);
  const current = fs.readFileSync(paths.current);
  fs.writeFileSync(paths.current, trustedCore.serializeBatonMarkdown({ ...baton, state: "pending" }));
  assert.throws(verify, { code: ERROR_CODES.CORRUPT_STATE });
  assert.throws(stage, { code: ERROR_CODES.CORRUPT_STATE });
  fs.writeFileSync(paths.current, current);
  const doc = JSON.parse(fs.readFileSync(paths.sessions));
  const rec = doc.sessions.source;
  for (const sessions of [
    {}, { source: null }, { source: { ...rec, state: "superseded" } },
    { source: rec, second: { ...rec, session_id: "second" } },
    { source: { ...rec, generation: 7 } }, { source: { ...rec, baton_id: "other" } },
    { source: { ...rec, binding: { ...rec.binding, branch: "other" } } },
  ]) {
    fs.writeFileSync(paths.sessions, JSON.stringify({ ...doc, sessions }));
    assert.throws(verify, TrustedCoreError);
    assert.throws(stage, TrustedCoreError);
    assert.deepEqual(fs.readFileSync(paths.current), current);
  }
});

test("Only line-ending changes are accepted in the rendered Markdown body", (t) => {
  const { paths, verify } = publicationFixture(t);
  const text = fs.readFileSync(paths.current, "utf8");
  fs.writeFileSync(paths.current, text.replaceAll("\n", "\r\n"));
  assert.equal(verify().ok, true);
  for (const edit of [text.replace("## 2. Verified Facts", "## 2. Verified Facts\n- Unsupported"),
    text.trimEnd(), text + "extra\n", text.replace("## 4.", "## 3.")]) {
    fs.writeFileSync(paths.current, edit);
    assert.throws(verify, { code: ERROR_CODES.CORRUPT_STATE });
  }
});

test("A failed PRD publication preserves the old hash, owner and recovery snapshot", (t) => {
  const { dir, paths, owner, verify } = publicationFixture(t);
  const update = {
    repoRoot: dir, binding: owner.binding, expectedGeneration: owner.generation,
    newContent: "Confirmed changes", newVersion: "2", changelogEntry: "Revised requirements",
    confirmVersionBump: true,
  };
  const snapshot = () => Object.values(paths).map((file) => fs.readFileSync(file));
  const before = snapshot();
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (to === paths.sessions) throw Object.assign(new Error("Registry unavailable"), { code: "EIO" });
    return rename(from, to);
  });
  try {
    assert.throws(() => updatePrd(update), { code: "EIO" });
  } finally {
    mock.mock.restore();
  }
  assert.deepEqual(snapshot(), before);
  assert.equal(verify().owner.prd_hash, owner.prd_hash);
  assert.notEqual(updatePrd(update).owner.prd_hash, owner.prd_hash);
});

test("Verification rejects contradictory tombstones after a handoff", (t) => {
  const { paths, stage, ackArgs, verify } = publicationFixture(t);
  ackHandoff(ackArgs(stage()));
  const doc = JSON.parse(fs.readFileSync(paths.sessions));
  const old = doc.sessions.source;
  for (const corrupt of [
    { ...old, state: "active" },
    { ...old, superseded_by: { ...old.superseded_by, session_id: "missing" } },
    { ...old, archive_path: null },
    { ...old, binding: { ...old.binding, session_id: "different" } },
  ]) {
    doc.sessions.source = corrupt;
    fs.writeFileSync(paths.sessions, JSON.stringify(doc));
    assert.throws(verify, TrustedCoreError);
  }
});

test("Block short credentials and refuse to copy sensitive old bytes into backups or archives", (t) => {
  const { dir, state, owner, paths, baton, stage, ackArgs } = publicationFixture(t);
  const write = (step) => writeCurrentBaton({
    repoRoot: dir, expectedGeneration: 1, binding: owner.binding,
    sections: validSections(step), secretPolicy: "block",
  });
  const args = ackArgs(stage());
  const prev = fs.readFileSync(paths.prev);
  const mail = ["fixture", "example.invalid"].join("@");
  const short = ["Bearer", "abc123xyz"].join(" ");
  const observed = [];
  const writeFile = fs.writeFileSync;
  const spy = t.mock.method(fs, "writeFileSync", (file, data, options) => {
    if (typeof file === "string" && file.startsWith(state)) observed.push(String(data));
    return writeFile(file, data, options);
  });
  try {
    assert.throws(() => write(short), { code: ERROR_CODES.SECRET_DETECTED });
    // Keep the two representations consistent so the redaction gate itself must reject this.
    writeFile(paths.current, trustedCore.serializeBatonMarkdown({ ...baton, sections: validSections(mail) }));
    assert.throws(() => write("clean"), { code: ERROR_CODES.SECRET_DETECTED });
    assert.throws(() => ackHandoff(args), { code: ERROR_CODES.SECRET_DETECTED });
  } finally {
    spy.mock.restore();
  }
  assert.ok(observed.every((data) => !data.includes(mail) && !data.includes(short)));
  assert.deepEqual(fs.readFileSync(paths.prev), prev);
  assert.deepEqual(fs.readdirSync(path.join(state, "archive")), []);
});

test("CLI baton subcommands run init -> verify -> prepare -> ack deterministically", () => {
  const { dir } = makeTempGitRepo();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-input-"));
  try {
    const prdInput = path.join(scratch, "prd.md");
    const sectionsInput = path.join(scratch, "sections.json");
    fs.writeFileSync(prdInput, "# PRD\nCLI wiring check.\n", "utf8");
    fs.writeFileSync(sectionsInput, JSON.stringify({ sections: validSections("CLI step 1") }), "utf8");

    const runBatonCli = (args) =>
      JSON.parse(
        execFileSync(process.execPath, [BIN, "baton", ...args], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        })
      );

    const initOut = runBatonCli([
      "init",
      "--cwd",
      dir,
      "--session",
      "cli-s1",
      "--baton",
      "cli-b1",
      "--prd-file",
      prdInput,
      "--input",
      sectionsInput,
    ]);
    assert.equal(initOut.ok, true);
    assert.equal(initOut.baton.generation, 1);

    const verifyOut = runBatonCli(["verify", "--cwd", dir]);
    assert.equal(verifyOut.ok, true);
    assert.equal(verifyOut.owner.active_session_id, "cli-s1");

    const prepOut = runBatonCli([
      "prepare",
      "--cwd",
      dir,
      "--to-session",
      "cli-s2",
      "--baton",
      "cli-b2",
      "--generation",
      "1",
      "--input",
      sectionsInput,
    ]);
    assert.equal(prepOut.ok, true);
    assert.equal(prepOut.phase, "prepared");

    const ackOut = runBatonCli([
      "ack",
      "--cwd",
      dir,
      "--baton",
      "cli-b2",
      "--generation",
      "2",
      "--prd-hash",
      initOut.prdHash,
      "--session",
      "cli-s2",
    ]);
    assert.equal(ackOut.ok, true);
    assert.equal(ackOut.owner.active_session_id, "cli-s2");
    assert.equal(ackOut.superseded_session.state, "superseded");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(scratch, { recursive: true, force: true });
  }
});
