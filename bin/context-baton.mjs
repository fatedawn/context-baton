#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  classifySessionOutput,
  collectGitSnapshot,
  redactSecrets,
} from "../src/rollover-core.mjs";
import { startWatcher } from "../src/watch.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PKG_PATH = path.resolve(__dirname, "..", "package.json");
const BENCH_PATH = path.resolve(__dirname, "..", "scripts", "bench-model.mjs");

function getVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, "utf8"));
    return String(pkg.version || "1.0.2");
  } catch {
    return "1.0.2";
  }
}

function getFlagValue(args, name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

function printHelp() {
  console.log(`context-baton v${getVersion()} — Zero-dependency session-state gating, watcher & secret-scrubbed handoffs

Usage:
  context-baton <command> [options]

Commands:
  demo              Run a deterministic synthetic showcase (no files touched, 0 network)
  watch             Poll session state and safely roll over / archive old window
  snapshot [cwd]    Collect a 0-token git snapshot (supports --json)
  check [file]      Classify terminal output from file or stdin (supports --json)
  redact [file]     Scrub secrets from file or stdin
  bench             Run the modeled token-savings benchmark
  help              Show this help message

Watch Options:
  --status <file>       JSON status file containing sessionId, tokens, output/transcript
  --transcript <file>   Optional terminal transcript file to classify
  --cwd <dir>           Repository directory for 0-token git snapshot
  --handoff-dir <dir>   Output directory for scrubbed 6-section handoff markdown
  --threshold <n>       Token threshold for rollover (default: 90000)
  --interval <ms>       Poll interval in milliseconds (default: 30000)
  --once                Evaluate once and exit (cron / Task Scheduler friendly)
  --apply               Enable writes & hooks (dry-run safe by default)
  --json                Output structured JSON

Guarantees:
  - Never touches auth.json or provider credentials
  - Zero outbound network calls
  - Never kills live processes by default
  - Zero runtime dependencies`);
}

function readInput(fileArg) {
  if (fileArg) {
    return fs.readFileSync(fileArg, "utf8");
  }
  return fs.readFileSync(0, "utf8");
}

function runDemo() {
  const version = getVersion();
  const activeTranscript = "⠋ Thinking (4s • esc to interrupt)\nRunning tests...";
  const completedTranscript =
    "assistant: Fixed parser edge case and verified tests pass.\n──────────\n› \n──────────\n";
  const fakeKey = "sk-DEMO00000000000000000000";
  const fakeBearer = "Bearer DEMO00000000000000000000";
  const rawSensitive = `export API_KEY=${fakeKey}\nAuthorization: ${fakeBearer}`;

  const activeGate = classifySessionOutput(activeTranscript);
  const doneGate = classifySessionOutput(completedTranscript);
  const scrubbed = redactSecrets(rawSensitive);

  const handoffPreview = [
    "# Handoff: Context Rollover Preview",
    "## 1. Goal",
    "Continue feature work in a clean context window.",
    "## 2. Verified Progress",
    "- Active gate blocked premature rollover while spinner was running.",
    "- Completed gate cleared rollover after idle prompt appeared.",
    "## 3. Hard Constraints",
    "- Zero runtime dependencies; never touch auth.json or live processes.",
    "## 4. Git State (0-token snapshot)",
    "Branch: `main` @ `8b52221` | Clean (synthetic demo)",
    "## 5. Key Files / Entrypoints",
    "- `src/session-fsm.mjs`, `src/handoff-guard.mjs`, `src/rollover-core.mjs`, `src/watch.mjs`",
    "## 6. Next Concrete Steps",
    "- Open a fresh window and resume from verified state.",
  ].join("\n");

  console.log(`context-baton v${version} — synthetic demo (no files touched, 0 network)\n`);
  console.log(`[GATE]    ${activeGate.state.padEnd(10)} spinner detected -> BLOCKED (safeToRollover=${activeGate.safeToRollover})`);
  console.log(`[GATE]    ${doneGate.state.padEnd(10)} idle prompt     -> SAFE TO ROLLOVER (safeToRollover=${doneGate.safeToRollover})`);
  console.log("[SCRUB]   before: synthetic key/Bearer strings (redacted in demo)");
  console.log(`[SCRUB]   after:\n${scrubbed.split("\n").map((l) => `          ${l}`).join("\n")}`);
  console.log("");
  console.log("[HANDOFF] 6-section markdown preview:");
  console.log(handoffPreview.split("\n").map((l) => `          ${l}`).join("\n"));
  console.log("");
  console.log("[SAVINGS] Modeled token reduction (60 turns, 90K rollover):");
  console.log("          Coordinator quota : -96.8% (6.44M -> 0.21M)");
  console.log("          Worker tokens     : -47.6% (4.86M -> 2.55M)");
  console.log("          Single-model base : -55.2% (6.44M -> 2.88M)");
}

function runSnapshot(args) {
  const jsonFlag = args.includes("--json");
  const positional = args.filter((a) => !a.startsWith("-"));
  const cwd = positional[0] ? path.resolve(positional[0]) : process.cwd();
  const snap = collectGitSnapshot(cwd);
  if (jsonFlag) {
    console.log(JSON.stringify(snap, null, 2));
  } else {
    console.log(snap.markdown);
  }
  if (!snap.ok && !snap.isGitRepo) {
    process.exitCode = 1;
  }
}

function runCheck(args) {
  const jsonFlag = args.includes("--json");
  const positional = args.filter((a) => !a.startsWith("-"));
  const input = readInput(positional[0]);
  const res = classifySessionOutput(input);
  if (jsonFlag) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    const verdict = res.safeToRollover ? "SAFE TO ROLLOVER" : "BLOCKED";
    console.log(`state=${res.state} safeToRollover=${res.safeToRollover} (${verdict})`);
    console.log(`reason=${res.reason}`);
  }
}

function runRedact(args) {
  const positional = args.filter((a) => !a.startsWith("-"));
  const input = readInput(positional[0]);
  process.stdout.write(redactSecrets(input));
}

function runBench() {
  const out = execFileSync(process.execPath, [BENCH_PATH], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  process.stdout.write(out);
}

async function runWatch(args) {
  const statusFile = getFlagValue(args, "--status");
  const transcriptFile = getFlagValue(args, "--transcript");
  const cwd = getFlagValue(args, "--cwd") || process.cwd();
  const handoffDir = getFlagValue(args, "--handoff-dir") || path.join(cwd, ".handoff");
  const thresholdRaw = getFlagValue(args, "--threshold");
  const intervalRaw = getFlagValue(args, "--interval");
  const threshold = thresholdRaw !== null ? Number(thresholdRaw) : 90000;
  const intervalMs = intervalRaw !== null ? Number(intervalRaw) : 30000;
  const once = args.includes("--once");
  const apply = args.includes("--apply");
  const jsonFlag = args.includes("--json");

  if (!statusFile && !transcriptFile) {
    console.error("watch requires --status <file> or --transcript <file>.");
    process.exit(1);
  }

  await startWatcher({
    statusFile,
    transcriptFile,
    cwd: path.resolve(cwd),
    handoffDir: path.resolve(handoffDir),
    threshold,
    intervalMs,
    once,
    apply,
    onTick(res) {
      if (jsonFlag) {
        console.log(JSON.stringify(res));
      } else {
        console.log(`[watch] action=${res.action} reason=${res.reason} tokens=${res.tokens}/${res.threshold} apply=${res.apply}`);
      }
    },
  });
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);

if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
  printHelp();
} else if (cmd === "--version" || cmd === "-v") {
  console.log(getVersion());
} else if (cmd === "demo") {
  runDemo();
} else if (cmd === "watch") {
  await runWatch(rest);
} else if (cmd === "snapshot") {
  runSnapshot(rest);
} else if (cmd === "check") {
  runCheck(rest);
} else if (cmd === "redact") {
  runRedact(rest);
} else if (cmd === "bench") {
  runBench();
} else {
  console.error(`Unknown command: ${cmd}\nRun "context-baton --help" for usage.`);
  process.exit(1);
}
