import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  ERROR_CODES,
  addDecision,
  addTranscriptEntry,
  getTrustedStatus,
  initTrustedState,
  prepareHandoff,
  rollbackFromPrev,
  writeCurrentBaton,
} from "../src/trusted-core.mjs";
import {
  HOOK_EVENT_NAME,
  parseSessionStartPayload,
  runSessionStartHook,
  validateHooksConfig,
} from "../src/session-start-hook.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const HOOKS_JSON_PATH = path.join(REPO_ROOT, ".codex", "hooks.json");

function makeTempRepo(t, { branch = "main", remoteUrl = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-hook-repo-"));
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

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-hook-empty-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function baseSections(label = "initial") {
  return {
    hard_constraints: [
      "Zero runtime dependencies and 0-PII output.",
      "Never touch auth.json or provider credentials.",
    ],
    verified: [
      {
        claim: `verified ${label}`,
        evidence: { type: "test", ref: `suite-${label}`, summary: "all green" },
      },
    ],
    failed_attempts: ["Avoided blind overwrite of CURRENT.md"],
    next_step: `continue task after ${label}`,
  };
}

function invokeConfiguredHook({ stdin = "", extraArgs = [], env = {} } = {}) {
  const config = JSON.parse(fs.readFileSync(HOOKS_JSON_PATH, "utf8"));
  const cmd = config.hooks.SessionStart[0].hooks[0].command;
  const parts = cmd.trim().split(/\s+/);
  assert.equal(parts[0], "node");
  const scriptPath = path.resolve(REPO_ROOT, parts[1]);
  return spawnSync(process.execPath, [scriptPath, ...parts.slice(2), ...extraArgs], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    input: stdin,
    env: { ...process.env, CONTEXT_BATON_SCOPE: "", ...env },
  });
}

test("hooks.json satisfies Codex/Claude SessionStart schema and references an existing script", () => {
  assert.equal(fs.existsSync(HOOKS_JSON_PATH), true, ".codex/hooks.json must exist");
  const raw = fs.readFileSync(HOOKS_JSON_PATH, "utf8");
  const config = JSON.parse(raw);

  const validation = validateHooksConfig(config);
  assert.equal(validation.ok, true, validation.errors.join("; "));
  assert.equal(validation.errors.length, 0);

  const entry = config.hooks.SessionStart[0];
  const matcher = new RegExp(entry.matcher);
  for (const source of ["startup", "resume", "clear", "compact"]) {
    assert.equal(matcher.test(source), true, `matcher must match "${source}"`);
  }

  const handler = entry.hooks[0];
  assert.equal(handler.type, "command");
  assert.equal(handler.command, "node scripts/session-start-hook.mjs");
  assert.ok(handler.timeout > 0 && handler.timeout <= 30);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "scripts", "session-start-hook.mjs")), true);
});

test("validateHooksConfig rejects malformed schemas and forbidden credential commands", () => {
  assert.equal(validateHooksConfig(null).ok, false);
  assert.equal(validateHooksConfig({}).ok, false);
  assert.equal(validateHooksConfig({ hooks: { SessionStart: [] } }).ok, false);
  assert.equal(
    validateHooksConfig({
      hooks: {
        SessionStart: [{ matcher: "[invalid-regex", hooks: [{ type: "command", command: "node a.mjs" }] }],
      },
    }).ok,
    false
  );
  assert.equal(
    validateHooksConfig({
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "prompt", command: "node a.mjs" }] }],
      },
    }).ok,
    false
  );
  assert.equal(
    validateHooksConfig({
      hooks: {
        SessionStart: [
          { matcher: "startup", hooks: [{ type: "command", command: "cat auth.json", timeout: 10 }] },
        ],
      },
    }).ok,
    false
  );
  assert.equal(
    validateHooksConfig({
      hooks: {
        SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "node a.mjs", timeout: 0 }] }],
      },
    }).ok,
    false
  );
});

test("SessionStart hook performs a clean zero-side-effect no-op when no baton exists", (t) => {
  const { root } = makeTempRepo(t);
  const nonGitDir = makeTempDir(t);

  for (const targetDir of [root, nonGitDir]) {
    const res = invokeConfiguredHook({
      stdin: JSON.stringify({
        hook_event_name: HOOK_EVENT_NAME,
        source: "startup",
        session_id: "sess-empty-1",
        cwd: targetDir,
      }),
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, "");
    assert.equal(res.stderr, "");
    assert.equal(fs.existsSync(path.join(targetDir, ".context-baton")), false);
  }
});

test("SessionStart hook handles empty or malformed stdin and ignores non-SessionStart events", (t) => {
  const { root } = makeTempRepo(t);
  initTrustedState({
    repoRoot: root,
    sessionId: "sess-init",
    batonId: "baton-init",
    prdContent: "# Locked PRD\n",
    sections: baseSections("init"),
    requireCleanWorktree: false,
  });

  assert.deepEqual(parseSessionStartPayload(""), {});
  assert.deepEqual(parseSessionStartPayload("{not-json"), {});
  assert.deepEqual(parseSessionStartPayload("[]"), {});

  const wrongEvent = invokeConfiguredHook({
    stdin: JSON.stringify({
      hook_event_name: "PostToolUse",
      session_id: "sess-other",
      cwd: root,
    }),
  });
  assert.equal(wrongEvent.status, 0, wrongEvent.stderr);
  assert.equal(wrongEvent.stdout, "");

  const emptyDir = makeTempDir(t);
  const malformedStdin = invokeConfiguredHook({
    stdin: "{broken-json",
    extraArgs: ["--cwd", emptyDir],
  });
  assert.equal(malformedStdin.status, 0, malformedStdin.stderr);
  assert.equal(malformedStdin.stdout, "");
});

test("SessionStart hook injects verified baton context without dumping TRANSCRIPT.jsonl", (t) => {
  const { root } = makeTempRepo(t);
  const init = initTrustedState({
    repoRoot: root,
    sessionId: "sess-alpha",
    batonId: "baton-alpha",
    prdContent: "# Locked PRD v1\n\nKeep session handoffs deterministic.\n",
    prdVersion: "1.2.0",
    sections: baseSections("alpha"),
    requireCleanWorktree: false,
  });
  addDecision({
    repoRoot: root,
    topic: "Hook Transport",
    status: "Decided",
    sessionId: "sess-alpha",
    source: "turn-1",
    notes: "Use stdio JSON hookSpecificOutput",
  });
  const transcriptMarker = "UNIQUE_TRANSCRIPT_BODY_MUST_NOT_BE_DUMPED_IN_FULL";
  addTranscriptEntry({
    repoRoot: root,
    sessionId: "sess-alpha",
    text: transcriptMarker,
  });

  const res = invokeConfiguredHook({
    stdin: JSON.stringify({
      hook_event_name: HOOK_EVENT_NAME,
      source: "startup",
      session_id: "sess-beta",
      cwd: root,
    }),
  });
  assert.equal(res.status, 0, res.stderr);
  const output = JSON.parse(res.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, "SessionStart");
  const ctx = output.hookSpecificOutput.additionalContext;

  assert.match(ctx, /baton=baton-alpha/);
  assert.match(ctx, /gen=1/);
  assert.match(ctx, /Active session: sess-alpha/);
  assert.match(ctx, new RegExp(init.prdHash));
  assert.match(ctx, /## 1\. Uncompressed Hard Constraints/);
  assert.match(ctx, /Zero runtime dependencies and 0-PII output\./);
  assert.match(ctx, /## 2\. Verified Facts/);
  assert.match(ctx, /verified alpha \[evidence: test \| suite-alpha \| all green\]/);
  assert.match(ctx, /## 3\. Failed Attempts & Pitfalls/);
  assert.match(ctx, /## 4\. Single Explicit Next Step/);
  assert.match(ctx, /continue task after alpha/);
  assert.match(ctx, /DECISIONS\.md/);
  assert.match(ctx, /TRANSCRIPT\.jsonl/);
  assert.equal(ctx.includes(transcriptMarker), false, "TRANSCRIPT.jsonl must remain on-demand only");
  assert.equal(ctx.includes(os.homedir()), false, "Must not leak local user home path");
});

test("SessionStart hook surfaces staged pending handoff read-only without mutating ownership", (t) => {
  const { root } = makeTempRepo(t);
  const init = initTrustedState({
    repoRoot: root,
    sessionId: "sess-1",
    batonId: "baton-1",
    prdContent: "# PRD\n",
    sections: baseSections("s1"),
    requireCleanWorktree: false,
  });
  const prep = prepareHandoff({
    repoRoot: root,
    expectedGeneration: init.owner.generation,
    fromBinding: init.owner.binding,
    toSessionId: "sess-2",
    newBatonId: "baton-2",
    sections: baseSections("s2"),
    requireCleanWorktree: false,
  });

  const res = invokeConfiguredHook({
    stdin: JSON.stringify({
      hook_event_name: HOOK_EVENT_NAME,
      source: "startup",
      session_id: "sess-2",
      cwd: root,
    }),
  });
  assert.equal(res.status, 0, res.stderr);
  const output = JSON.parse(res.stdout);
  const ctx = output.hookSpecificOutput.additionalContext;

  assert.match(ctx, /Pending Handoff Staged/);
  assert.match(ctx, /baton_id=baton-2/);
  assert.match(ctx, /sess-1 -> sess-2/);
  assert.match(ctx, /Current session_id matches the staged successor/);
  assert.doesNotMatch(ctx, /--allow-dirty/);
  assert.match(ctx, new RegExp(`context-baton baton ack --session sess-2 --baton baton-2 --generation 2 --prd-hash ${prep.pending.prd_hash}`));

  // Ownership must remain on sess-1 until explicit ackHandoff.
  const statusAfter = getTrustedStatus(root);
  assert.equal(statusAfter.owner.active_session_id, "sess-1");
  assert.equal(statusAfter.pending.baton_id, "baton-2");
});

test("SessionStart suggests a usable ack for a scoped dirty handoff", (t) => {
  const { root } = makeTempRepo(t);
  const options = { repoRoot: root, scope: "ui", requireCleanWorktree: false };
  const { owner } = initTrustedState({
    ...options, sessionId: "sess-1", prdContent: "# PRD\n", sections: baseSections(),
  });
  fs.writeFileSync(path.join(root, "draft"), "local edits");
  prepareHandoff({
    ...options, expectedGeneration: owner.generation, fromBinding: owner.binding,
    toSessionId: "sess-2", newBatonId: "baton-2", sections: baseSections("next"),
  });
  const { hookOutput } = runSessionStartHook({ cwd: root, scope: "ui", payload: { session_id: "sess-2" } });
  const ctx = hookOutput.hookSpecificOutput.additionalContext;
  const [, command] = ctx.match(/`context-baton (baton ack [^`]+)`/);
  execFileSync(process.execPath, [path.join(REPO_ROOT, "bin/context-baton.mjs"), ...command.split(" ")], { cwd: root });
  assert.equal(getTrustedStatus(root, options).owner.active_session_id, "sess-2");
});

test("SessionStart hook recovers cleanly after rollback from corrupted CURRENT.md", (t) => {
  const { root } = makeTempRepo(t);
  const init = initTrustedState({
    repoRoot: root,
    sessionId: "sess-rec",
    batonId: "baton-rec",
    prdContent: "# PRD\n",
    sections: baseSections("recoverable"),
    requireCleanWorktree: false,
  });

  // Deliberately corrupt CURRENT.md while PREV.md remains valid.
  fs.writeFileSync(init.paths.current, "CORRUPTED_UNTRUSTED_CONTENT\n", "utf8");

  const warnRes = invokeConfiguredHook({
    stdin: JSON.stringify({
      hook_event_name: HOOK_EVENT_NAME,
      source: "resume",
      cwd: root,
    }),
  });
  assert.equal(warnRes.status, 0, warnRes.stderr);
  const warnOut = JSON.parse(warnRes.stdout);
  const warnCtx = warnOut.hookSpecificOutput.additionalContext;
  assert.match(warnCtx, /Fail-closed recovery notice \(CORRUPT_STATE\)/);
  assert.match(warnCtx, /context-baton baton rollback/);
  assert.equal(warnCtx.includes("CORRUPTED_UNTRUSTED_CONTENT"), false);

  // After rollback, SessionStart injects the verified recovered baton.
  rollbackFromPrev({ repoRoot: root });
  const recoveredRes = invokeConfiguredHook({
    stdin: JSON.stringify({
      hook_event_name: HOOK_EVENT_NAME,
      source: "resume",
      cwd: root,
    }),
  });
  assert.equal(recoveredRes.status, 0, recoveredRes.stderr);
  const recOut = JSON.parse(recoveredRes.stdout);
  const recCtx = recOut.hookSpecificOutput.additionalContext;
  assert.match(recCtx, /Verified active handoff recovered \(baton=baton-rec, gen=2\)/);
  assert.match(recCtx, /continue task after recoverable/);
});

test("SessionStart hook fails closed on branch drift, PRD tamper, foreign remote, and symlinked state", (t) => {
  const { root, git } = makeTempRepo(t, {
    branch: "main",
    remoteUrl: "https://git.invalid/org/project.git",
  });
  const init = initTrustedState({
    repoRoot: root,
    sessionId: "sess-guard",
    batonId: "baton-guard",
    prdContent: "# Immutable PRD\n",
    sections: baseSections("guard"),
    requireCleanWorktree: false,
  });

  // 1. Recoverable branch drift
  git(["switch", "-c", "feat/drifted"]);
  const drift = runSessionStartHook({ cwd: root });
  assert.equal(drift.action, "warn_recovery");
  assert.equal(drift.reason, ERROR_CODES.FINGERPRINT_MISMATCH);
  assert.match(drift.hookOutput.hookSpecificOutput.additionalContext, /expected=main actual=feat\/drifted/);
  assert.match(drift.hookOutput.hookSpecificOutput.additionalContext, /context-baton baton reanchor/);
  git(["symbolic-ref", "HEAD", "refs/heads/main"]);

  // 2. 1-byte PRD tamper
  const originalPrd = fs.readFileSync(init.paths.prd, "utf8");
  fs.writeFileSync(init.paths.prd, originalPrd + "!", "utf8");
  const prdTamper = runSessionStartHook({ cwd: root });
  assert.equal(prdTamper.action, "warn_recovery");
  assert.equal(prdTamper.reason, ERROR_CODES.PRD_HASH_MISMATCH);
  assert.equal(
    prdTamper.hookOutput.hookSpecificOutput.additionalContext.includes("continue task after guard"),
    false
  );
  fs.writeFileSync(init.paths.prd, originalPrd, "utf8");

  // 3. Foreign repository remote
  git(["remote", "set-url", "origin", "https://git.invalid/other/foreign.git"]);
  const foreign = runSessionStartHook({ cwd: root });
  assert.equal(foreign.action, "warn_recovery");
  assert.equal(foreign.reason, ERROR_CODES.FOREIGN_REPOSITORY);

  // 4. Scoped isolation & traversal rejection
  const { root: scopedRoot } = makeTempRepo(t);
  initTrustedState({
    repoRoot: scopedRoot,
    scope: "worker-a",
    sessionId: "wa-1",
    batonId: "baton-wa-1",
    prdContent: "# Scoped PRD\n",
    sections: baseSections("worker-a"),
    requireCleanWorktree: false,
  });
  assert.equal(runSessionStartHook({ cwd: scopedRoot, scope: "worker-b" }).action, "noop");
  const scopedOk = runSessionStartHook({ cwd: scopedRoot, scope: "worker-a" });
  assert.equal(scopedOk.action, "inject");
  assert.match(scopedOk.hookOutput.hookSpecificOutput.additionalContext, /Scope: worker-a/);

  const badScope = runSessionStartHook({ cwd: scopedRoot, scope: "../escape" });
  assert.equal(badScope.action, "warn_recovery");
  assert.equal(badScope.reason, ERROR_CODES.INVALID_SCOPE);

  // 5. Symlinked state directory rejection
  const { root: linkRoot } = makeTempRepo(t);
  const externalDir = makeTempDir(t);
  fs.symlinkSync(
    externalDir,
    path.join(linkRoot, ".context-baton"),
    process.platform === "win32" ? "junction" : "dir"
  );
  const linked = runSessionStartHook({ cwd: linkRoot });
  assert.equal(linked.action, "warn_recovery");
  assert.equal(linked.reason, ERROR_CODES.INVALID_SCOPE);
});

test("SessionStart hook enforces maxChars budget without splitting Unicode code points", (t) => {
  const { root } = makeTempRepo(t);
  initTrustedState({
    repoRoot: root,
    sessionId: "sess-budget",
    batonId: "baton-budget",
    prdContent: "# PRD\n",
    sections: {
      ...baseSections("budget"),
      next_step: "🧪".repeat(200),
    },
    requireCleanWorktree: false,
  });

  const res = invokeConfiguredHook({
    stdin: JSON.stringify({
      hook_event_name: HOOK_EVENT_NAME,
      source: "startup",
      cwd: root,
    }),
    extraArgs: ["--max-chars", "350"],
  });
  assert.equal(res.status, 0, res.stderr);
  const output = JSON.parse(res.stdout);
  const ctx = output.hookSpecificOutput.additionalContext;
  assert.ok(ctx.length <= 350);
  assert.match(ctx, /\[truncated to SessionStart budget/);
  // Verify valid UTF-16 without unpaired surrogates.
  assert.equal(ctx.isWellFormed(), true);
});

test("SessionStart does not offer a stale ack after the owner advances", (t) => {
  const { root } = makeTempRepo(t);
  const { owner } = initTrustedState({
    repoRoot: root, sessionId: "source", prdContent: "scope", sections: baseSections(),
  });
  prepareHandoff({
    repoRoot: root, expectedGeneration: owner.generation, fromBinding: owner.binding,
    toSessionId: "target", newBatonId: "staged", sections: baseSections("next"),
  });
  writeCurrentBaton({
    repoRoot: root, expectedGeneration: owner.generation, binding: owner.binding,
    sections: baseSections("updated"),
  });
  const result = runSessionStartHook({ cwd: root, payload: { session_id: "target" } });
  assert.equal(result.reason, "BATON_VERIFIED");
  assert.equal(result.hasPending, false);
  assert.doesNotMatch(result.hookOutput.hookSpecificOutput.additionalContext, /baton ack|Pending Handoff Staged/);
  assert.equal(getTrustedStatus(root).pending.baton_id, "staged");
});
