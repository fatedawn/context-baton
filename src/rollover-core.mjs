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
