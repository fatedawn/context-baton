import test from "node:test";
import assert from "node:assert/strict";
import { evaluateRollover } from "../src/rollover-core.mjs";

const GiB = 1024 ** 3;
const IDLE_OUTPUT = "Assistant: Ready.\n────────────────────\n› \n────────────────────\n";

test("evaluateRollover returns ok:false instead of throwing when checkRotation blocks", () => {
  const lowRam = evaluateRollover({
    output: IDLE_OUTPUT,
    state: { oldSessionId: "s1", history: [] },
    freeRamBytes: 1 * GiB,
  });
  assert.equal(lowRam.state, "COMPLETED");
  assert.equal(lowRam.safeToRollover, false);
  assert.equal(lowRam.rotationGuard.ok, false);
  assert.equal(lowRam.rotationGuard.reason, "rotation_guard_blocked");
  assert.match(lowRam.rotationGuard.error, /memory/i);

  const now = 1700000000000;
  const alreadyHandedOff = evaluateRollover({
    output: IDLE_OUTPUT,
    state: {
      oldSessionId: "s1",
      history: [{ ts: new Date(now - 60000).toISOString(), oldSessionId: "s1", newSessionId: "s2" }],
      now,
    },
    freeRamBytes: 8 * GiB,
  });
  assert.equal(alreadyHandedOff.safeToRollover, false);
  assert.equal(alreadyHandedOff.rotationGuard.ok, false);
  assert.match(alreadyHandedOff.rotationGuard.error, /already handed off/i);

  const cooldown = evaluateRollover({
    output: IDLE_OUTPUT,
    state: {
      oldSessionId: "s3",
      history: [{ ts: new Date(now - 5000).toISOString(), oldSessionId: "s1", newSessionId: "s2" }],
      now,
    },
    freeRamBytes: 8 * GiB,
  });
  assert.equal(cooldown.safeToRollover, false);
  assert.equal(cooldown.rotationGuard.ok, false);
  assert.match(cooldown.rotationGuard.error, /cooldown/i);
});

test("evaluateRollover passes when session is idle and rotation guard allows", () => {
  const res = evaluateRollover({
    output: IDLE_OUTPUT,
    state: { oldSessionId: "s-fresh", history: [] },
    freeRamBytes: 8 * GiB,
  });
  assert.equal(res.state, "COMPLETED");
  assert.equal(res.safeToRollover, true);
  assert.deepEqual(res.rotationGuard, { ok: true, reason: "ok" });
});

test("evaluateRollover works with null state and redacts secrets in guard errors", () => {
  const res = evaluateRollover({ output: IDLE_OUTPUT });
  assert.equal(res.safeToRollover, true);
  assert.equal(res.rotationGuard, null);

  const leaked = evaluateRollover({
    output: IDLE_OUTPUT,
    state: {
      oldSessionId: "s-leak",
      history: [
        {
          ts: new Date(Date.now() - 60000).toISOString(),
          oldSessionId: "s-leak",
          newSessionId: "sk-proj1234567890abcdef",
        },
      ],
    },
    freeRamBytes: 8 * GiB,
  });
  assert.equal(leaked.rotationGuard.ok, false);
  assert.ok(!leaked.rotationGuard.error.includes("sk-proj1234567890abcdef"));
  assert.match(leaked.rotationGuard.error, /<REDACTED_KEY>/);
});
