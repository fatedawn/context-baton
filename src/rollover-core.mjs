import {
  redactSecrets,
  verifyPidIdentity,
  estimateRolloverSavings,
  appendMetricsLog,
  checkRotation,
} from "./handoff-guard.mjs";
import { classifySessionOutput } from "./session-fsm.mjs";

export {
  redactSecrets,
  verifyPidIdentity,
  estimateRolloverSavings,
  appendMetricsLog,
  checkRotation,
  classifySessionOutput,
};

/**
 * Evaluate whether an active CLI agent session can safely roll over.
 *
 * @param {object} params
 * @param {string} params.output - Raw terminal/session transcript text.
 * @param {object} [params.state] - Guard state passed to checkRotation.
 * @param {number} [params.freeRamBytes] - Available system RAM in bytes.
 * @returns {{
 *   state: string,
 *   safeToRollover: boolean,
 *   classification: object,
 *   rotationGuard: { ok: boolean, reason: string, error?: string } | null
 * }}
 */
export function evaluateRollover({
  output = "",
  state = null,
  freeRamBytes = undefined,
} = {}) {
  const classification = classifySessionOutput(output);
  let rotationGuard = null;

  if (state !== null && state !== undefined) {
    try {
      checkRotation({
        ...state,
        ...(freeRamBytes !== undefined ? { freeBytes: freeRamBytes } : {}),
      });
      rotationGuard = { ok: true, reason: "ok" };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      rotationGuard = {
        ok: false,
        reason: "rotation_guard_blocked",
        error: redactSecrets(errorMessage),
      };
    }
  }

  const guardAllows = rotationGuard ? rotationGuard.ok !== false : true;
  return {
    state: classification.state,
    safeToRollover: Boolean(classification.safeToRollover && guardAllows),
    classification,
    rotationGuard,
  };
}

import { execFileSync } from "node:child_process";

export function collectGitSnapshot(cwd = process.cwd()) {
  const runGit = (args) => {
    try {
      const stdout = execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, stdout: stdout.replace(/\r?\n$/, ""), error: null };
    } catch (err) {
      return {
        ok: false,
        stdout: "",
        error: redactSecrets(err instanceof Error ? err.message : String(err)),
      };
    }
  };

  const inside = runGit(["rev-parse", "--is-inside-work-tree"]);
  const isGitRepo = inside.ok && inside.stdout === "true";
  if (!isGitRepo) {
    const markdown = redactSecrets(
      "Not a git repository (or git unavailable); repository snapshot skipped."
    );
    return {
      ok: false,
      isGitRepo: false,
      branch: null,
      head: null,
      dirtyCount: 0,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      statusShort: "",
      diffStat: "",
      error: inside.error || "not_a_git_repository",
      markdown,
    };
  }

  const branchRes = runGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const headRes = runGit(["rev-parse", "--short", "HEAD"]);
  const statusRes = runGit(["status", "--porcelain=v1", "-uall"]);
  const diffRes = runGit(["diff", "--stat"]);
  const stagedDiffRes = runGit(["diff", "--cached", "--stat"]);

  const branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : "unknown";
  const head = headRes.ok && headRes.stdout ? headRes.stdout : "unknown";
  const rawStatus = statusRes.ok ? statusRes.stdout : "";
  const statusLines = rawStatus ? rawStatus.split(/\r?\n/).filter(Boolean) : [];

  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;
  for (const line of statusLines) {
    const x = line[0] || " ";
    const y = line[1] || " ";
    if (x === "?" && y === "?") {
      untrackedCount += 1;
    } else {
      if (x !== " ") stagedCount += 1;
      if (y !== " ") unstagedCount += 1;
    }
  }

  const statusShort = redactSecrets(rawStatus);
  const combinedDiff = [
    stagedDiffRes.ok && stagedDiffRes.stdout ? `Staged:\n${stagedDiffRes.stdout}` : "",
    diffRes.ok && diffRes.stdout ? `Unstaged:\n${diffRes.stdout}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const diffStat = redactSecrets(combinedDiff);

  const statusOk = statusRes.ok;
  const header = `Branch: \`${branch}\` @ \`${head}\``;
  const body = !statusOk
    ? `Status unavailable: ${statusRes.error || "git status failed"}`
    : statusShort
      ? `Uncommitted (${statusLines.length} total: ${stagedCount} staged, ${unstagedCount} unstaged, ${untrackedCount} untracked):\n${statusShort}`
      : "Clean.";
  const markdown = redactSecrets([header, body, diffStat].filter(Boolean).join("\n\n"));

  return {
    ok: statusOk,
    isGitRepo: true,
    branch,
    head,
    dirtyCount: statusLines.length,
    stagedCount,
    unstagedCount,
    untrackedCount,
    statusShort,
    diffStat,
    error: statusOk ? null : statusRes.error,
    markdown,
  };
}
