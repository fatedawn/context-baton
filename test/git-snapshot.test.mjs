import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
