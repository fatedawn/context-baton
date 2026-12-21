import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, "..", "bin", "context-baton.mjs");

function runCli(args, input) {
  return execFileSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    input,
    stdio: [input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
  });
}

test("CLI --help prints usage and guarantees", () => {
  const out = runCli(["--help"]);
  assert.equal(runCli(["--version"]).trim(), "1.1.1");
  assert.match(out, /context-baton v1\.1\.1/);
  assert.match(out, /demo/);
  assert.match(out, /snapshot/);
  assert.match(out, /check/);
  assert.match(out, /redact/);
  assert.match(out, /bench/);
  assert.match(out, /auth\.json/);
});

test("CLI demo runs self-contained showcase cleanly", () => {
  const out = runCli(["demo"]);
  assert.match(out, /PROCESSING/);
  assert.match(out, /BLOCKED/);
  assert.match(out, /COMPLETED/);
  assert.match(out, /SAFE TO ROLLOVER/);
  assert.match(out, /<REDACTED/);
  assert.match(out, /-96\.8%/);
  assert.match(out, /-47\.6%/);
  assert.match(out, /-55\.2%/);
});

test("CLI snapshot --json returns valid git snapshot object", () => {
  const repoRoot = path.resolve(__dirname, "..");
  const out = runCli(["snapshot", repoRoot, "--json"]);
  const snap = JSON.parse(out);
  assert.equal(typeof snap.ok, "boolean");
  assert.equal(snap.isGitRepo, true);
  assert.equal(typeof snap.branch, "string");
  assert.equal(typeof snap.head, "string");
  assert.equal(typeof snap.dirtyCount, "number");
});

test("CLI check --json classifies terminal output from stdin", () => {
  const out = runCli(
    ["check", "--json"],
    "assistant: Done.\n──────────\n› \n──────────\n"
  );
  const res = JSON.parse(out);
  assert.equal(res.state, "COMPLETED");
  assert.equal(res.safeToRollover, true);
});

test("CLI redact scrubs synthetic secrets from stdin", () => {
  const fakeKey = "sk-TESTKEY000000000000000000";
  const out = runCli(["redact"], `API_KEY=${fakeKey}\n`);
  assert.doesNotMatch(out, /sk-TESTKEY/);
  assert.match(out, /REDACTED/);
});

test("CLI bench outputs modeled savings JSON", () => {
  const out = runCli(["bench"]);
  const data = JSON.parse(out);
  assert.equal(data.savingsPct, 55.2);
  assert.equal(data.perTier.coordinator.quotaSavedVsSinglePct, 96.8);
  assert.equal(data.perTier.workerRoll.savingsPct, 47.6);
});
