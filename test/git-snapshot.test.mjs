import test from "node:test";
import assert from "node:assert/strict";
import { collectGitSnapshot } from "../src/rollover-core.mjs";
test("collectGitSnapshot returns git metadata", () => { const s = collectGitSnapshot(process.cwd()); assert.equal(typeof s.dirtyCount, "number"); assert.match(s.markdown, /Branch:/); });
