import { startWatcher } from "../src/watch.mjs";

const minutes = Number(process.argv[2] || 30);
if (!Number.isFinite(minutes) || minutes <= 0) throw new Error("Usage: node scripts/bench-watch-rss.mjs [minutes]");
const activeSessions = Array.from({ length: 10000 }, (_, i) => ({ id: `stale-${i}`, state: "completed" }));
const signal = new AbortController();
const start = Date.now();
const sampler = setInterval(() => {
  const mem = process.memoryUsage();
  console.log(JSON.stringify({ elapsedMinutes: +((Date.now() - start) / 60000).toFixed(2), rssMiB: +(mem.rss / 1048576).toFixed(2), heapUsedMiB: +(mem.heapUsed / 1048576).toFixed(2), ticks }));
}, 60000);
let ticks = 0;
console.log(JSON.stringify({ elapsedMinutes: 0, rssMiB: +(process.memoryUsage().rss / 1048576).toFixed(2), heapUsedMiB: +(process.memoryUsage().heapUsed / 1048576).toFixed(2), ticks }));
const end = setTimeout(() => signal.abort(), minutes * 60000);
await startWatcher({ session: { sessionId: "source", tokens: 200001, output: "assistant: Done.\n──────────\n› \n──────────\n" }, activeSessions, intervalMs: 1000, signal: signal.signal, freeRamBytes: 8 * 1024 ** 3, onTick() { ticks++; } });
clearTimeout(end);
clearInterval(sampler);
console.log(JSON.stringify({ elapsedMinutes: +((Date.now() - start) / 60000).toFixed(2), rssMiB: +(process.memoryUsage().rss / 1048576).toFixed(2), heapUsedMiB: +(process.memoryUsage().heapUsed / 1048576).toFixed(2), ticks }));
