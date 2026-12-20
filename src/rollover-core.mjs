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
 * @param {boolean} [params.extract] - Whether to extract the last assistant message.
 * @returns {{
 *   state: string,
 *   safeToRollover: boolean,
 *   classification: object,
 *   rotationGuard: object|null
 * }}
 */
export function evaluateRollover({
  output = "",
  state = null,
  freeRamBytes = undefined,
  extract = true,
} = {}) {
  const classification = classifySessionOutput(output, { extract });
  const rotationGuard = state
    ? checkRotation(state, { freeRamBytes })
    : null;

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
  const g = (a) => { try { return execFileSync("git", a, { cwd, encoding: "utf8", timeout: 5000 }).trim(); } catch { return ""; } };
  const branch = g(["rev-parse", "--abbrev-ref", "HEAD"]) || "unknown";
  const head = g(["rev-parse", "--short", "HEAD"]) || "unknown";
  const statusShort = g(["status", "-s"]);
  const diffStat = g(["diff", "--stat"]);
  return { branch, head, dirtyCount: statusShort ? statusShort.split(/\r?\n/).filter(Boolean).length : 0, statusShort, diffStat,
    markdown: [`Branch: \`${branch}\` @ \`${head}\``, statusShort ? `Uncommitted:\n${statusShort}` : "Clean.", diffStat].filter(Boolean).join("\n\n") };
}
