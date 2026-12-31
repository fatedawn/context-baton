import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectGitSnapshot } from "../src/rollover-core.mjs";

test("collectGitSnapshot returns git metadata", () => {
  const s = collectGitSnapshot(process.cwd());
  assert.equal(s.ok, true);
  assert.equal(s.isGitRepo, true);
  assert.equal(typeof s.dirtyCount, "number");
  assert.equal(typeof s.stagedCount, "number");
  assert.equal(typeof s.unstagedCount, "number");
  assert.equal(typeof s.untrackedCount, "number");
  assert.match(s.markdown, /Branch:/);
});

test("collectGitSnapshot keeps the leading index column for an unstaged edit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "baton-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init");
  writeFileSync(join(dir, "draft"), "before");
  git("add", "draft");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "base");
  writeFileSync(join(dir, "draft"), "after");

  const s = collectGitSnapshot(dir);
  assert.equal(s.stagedCount, 0);
  assert.equal(s.unstagedCount, 1);
  assert.equal(s.statusShort, " M draft");
});

test("collectGitSnapshot reports non-git directory honestly instead of Clean.", () => {
  const dir = mkdtempSync(join(tmpdir(), "baton-nongit-"));
  try {
    const s = collectGitSnapshot(dir);
    assert.equal(s.ok, false);
    assert.equal(s.isGitRepo, false);
    assert.equal(s.branch, null);
    assert.equal(s.head, null);
    assert.doesNotMatch(s.markdown, /\bClean\./);
    assert.match(s.markdown, /Not a git repository/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
