import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  escapeHtml,
  safeJsonForScript,
  formatSessionTable,
  buildDashboardData,
  renderDashboardHtml,
  writeDashboardHtml,
} from "../src/dashboard.mjs";
import {
  initTrustedState,
  prepareHandoff,
  ackHandoff,
  collectRepoBinding,
  addDecision,
  addTranscriptEntry,
} from "../src/trusted-core.mjs";

const CLI = path.resolve("bin/context-baton.mjs");

function runCli(args, opts = {}) {
  return execFileSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

function makeFixtureRepo(prefix = "cb-dash-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir, stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "README.md"), "# fixture\n");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });

  const sections = {
    hard_constraints: ["Zero runtime dependencies (Node.js built-ins only)."],
    verified: [
      {
        claim: "Fixture ready",
        evidence: {
          type: "test",
          ref: "dashboard.test.mjs",
          summary: "Synthetic test fixture",
        },
      },
    ],
    failed_attempts: [],
    next_step: "Verify dashboard output",
  };

  const initRes = initTrustedState({
    repoRoot: dir,
    sessionId: "sess-alpha",
    batonId: "baton-1",
    prdContent: "PRD v1",
    prdVersion: "1.0.0",
    sections,
    requireCleanWorktree: true,
  });

  const prep = prepareHandoff({
    repoRoot: dir,
    expectedGeneration: initRes.owner.generation,
    fromBinding: initRes.owner.binding,
    toSessionId: "sess-beta",
    newBatonId: "baton-2",
    sections,
    requireCleanWorktree: true,
  });
  const live = collectRepoBinding(dir, { session_id: "sess-beta", baton_id: "baton-2" });
  ackHandoff({
    repoRoot: dir,
    batonId: prep.pending.baton_id,
    generation: prep.pending.generation,
    prdHash: initRes.owner.prd_hash,
    toBinding: live.binding,
    requireCleanWorktree: true,
  });

  return dir;
}

test("escapeHtml and safeJsonForScript neutralize XSS vectors", () => {
  assert.equal(
    escapeHtml(`<script>alert("x" & 'y')</script>`),
    "&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;"
  );
  const raw = {
    text: `</script><img src=x onerror=alert(1)><!--\u2028\u2029`,
  };
  const encoded = safeJsonForScript(raw);
  assert.doesNotMatch(encoded, /<\/script>/i);
  assert.doesNotMatch(encoded, /<!--/);
  assert.equal(encoded.includes("\u2028"), false);
  assert.equal(encoded.includes("\u2029"), false);
  assert.deepEqual(JSON.parse(encoded), raw);
});

test("formatSessionTable renders crisp aligned columns with decision counts", () => {
  const table = formatSessionTable([
    {
      generation: 1,
      session_id: "sess-alpha",
      state: "superseded",
      superseded_by: { session_id: "sess-beta", generation: 2 },
      archive_path: ".context-baton/archive/sess-alpha.json",
      decision_count: 2,
    },
    {
      generation: 2,
      session_id: "sess-beta",
      state: "active",
      superseded_by: null,
      archive_path: null,
      decision_count: 1,
    },
  ]);

  const lines = table.split("\n");
  assert.equal(lines.length, 4);
  assert.match(lines[0], /GEN\s+SESSION\s+STATE\s+SUPERSEDED_BY\s+ARCHIVE_PATH\s+DECISIONS/);
  assert.match(lines[2], /1\s+sess-alpha\s+superseded\s+sess-beta \(g2\)\s+\.context-baton\/archive\/sess-alpha\.json\s+2/);
  assert.match(lines[3], /2\s+sess-beta\s+active\s+-\s+-\s+1/);
});

test("renderDashboardHtml is self-contained, 0-network, XSS-escaped, and redacts secrets", () => {
  const dir = makeFixtureRepo("cb-dash-html-");
  try {
    addDecision({
      repoRoot: dir,
      topic: "XSS check <script>alert(1)</script>",
      status: "Decided",
      sessionId: "sess-alpha",
      source: "review",
      notes: "Ensure output escapes HTML & script tags",
    });
    const fakeToken = ["sk", "TESTSECRET1234567890ABCDEF"].join("-");
    addTranscriptEntry({
      repoRoot: dir,
      sessionId: "sess-alpha",
      trustBoundary: "external_log",
      text: `Earlier conversation </script><svg onload=alert(1)> API_KEY=${fakeToken}`,
    });

    const data = buildDashboardData({ repoRoot: dir, generatedAt: "2026-12-22T09:00:00.000Z" });
    const html = renderDashboardHtml(data);

    assert.match(html, /<label for="search">Search dashboard<\/label>/);
    assert.equal(html.match(/class="table-wrap" tabindex="0" role="region" aria-label="[^"]+"/g)?.length, 2);

    // Self-contained, strict CSP, no external CDN references
    assert.match(html, /default-src 'none'/);
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.doesNotMatch(html, /fetch\(/i);

    // XSS payload neutralized inside JSON data block and never injected as raw HTML
    assert.doesNotMatch(html, /<svg onload=alert\(1\)>/i);
    assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/i);
    assert.match(html, /\\u003c\/script\\u003e/);
    assert.match(html, /document\.createElement/);
    assert.match(html, /\.textContent =/);

    // Secrets scrubbed
    assert.equal(html.includes(fakeToken), false);
    assert.match(html, /<REDACTED_[A-Z_]+>|\\u003cREDACTED_[A-Z_]+\\u003e/);

    // Atomic file write
    const outPath = path.join(dir, "reports", "dashboard.html");
    const res = writeDashboardHtml({ repoRoot: dir, outPath });
    assert.equal(res.ok, true);
    assert.equal(res.totals.sessions, 2);
    assert.equal(res.totals.active, 1);
    assert.equal(res.totals.archived, 1);
    assert.equal(res.totals.decisions, 1);
    assert.equal(res.totals.transcripts, 1);
    assert.equal(fs.existsSync(outPath), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI history --table, history --html, and dashboard --out work end-to-end", () => {
  const dir = makeFixtureRepo("cb-dash-cli-");
  try {
    addDecision({
      repoRoot: dir,
      topic: "Rollover safety",
      status: "Decided",
      sessionId: "sess-alpha",
      source: "cli.test",
      notes: "Keep dry-run default",
    });

    const tableOut = runCli(["history", "--cwd", dir, "--table"]);
    assert.match(tableOut, /GEN\s+SESSION\s+STATE\s+SUPERSEDED_BY\s+ARCHIVE_PATH\s+DECISIONS/);
    assert.match(tableOut, /sess-alpha/);
    assert.match(tableOut, /sess-beta/);

    const htmlPath1 = path.join(dir, "out", "history.html");
    const htmlOut1 = runCli(["history", "--cwd", dir, "--html", htmlPath1, "--json"]);
    const parsed1 = JSON.parse(htmlOut1);
    assert.equal(parsed1.ok, true);
    assert.equal(fs.existsSync(htmlPath1), true);

    const htmlPath2 = path.join(dir, "out", "dashboard.html");
    const htmlOut2 = runCli(["dashboard", "--cwd", dir, "--out", htmlPath2]);
    assert.match(htmlOut2, /Dashboard written to/);
    const content = fs.readFileSync(htmlPath2, "utf8");
    assert.match(content, /Rollover safety/);
    assert.match(content, /sess-alpha/);
    assert.match(content, /sess-beta/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
