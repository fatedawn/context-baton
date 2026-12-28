import { performance } from "node:perf_hooks";
import { runWatchTick } from "../src/watch.mjs";

const count = Number(process.argv[2] || 1000);
const iterations = Number(process.argv[3] || 100);
if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(iterations) || iterations < 1) {
  throw new Error("Usage: node scripts/bench-rollover.mjs <sessions> <iterations>");
}
const output = `${"assistant: Completed a verified step without any errors.\n".repeat(1000)}──────────\n› \n──────────\n`;
const activeSessions = Array.from({ length: count }, (_, i) => ({ id: `stale-${i}`, state: "completed" }));
const opts = {
  session: { sessionId: "source", tokens: 200001, output },
  activeSessions,
  freeRamBytes: 8 * 1024 ** 3,
  now: 1700000000000,
};
for (let i = 0; i < 10; i++) runWatchTick(opts);
const durations = [];
const startCpu = process.cpuUsage();
const start = performance.now();
for (let i = 0; i < iterations; i++) {
  const t = performance.now();
  const result = runWatchTick(opts);
  if (result.action !== "would_rollover") throw new Error(`Unexpected action: ${result.action} ${result.reason}`);
  durations.push(performance.now() - t);
}
const wallMs = performance.now() - start;
const cpu = process.cpuUsage(startCpu);
durations.sort((a, b) => a - b);
console.log(JSON.stringify({ sessions: count, iterations, wallMsPerTick: +(wallMs / iterations).toFixed(3), cpuMsPerTick: +((cpu.user + cpu.system) / iterations / 1000).toFixed(3), p50Ms: +durations[Math.floor(iterations * .5)].toFixed(3), p95Ms: +durations[Math.floor(iterations * .95)].toFixed(3) }));
