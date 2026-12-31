#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import {
  classifySessionOutput,
  collectGitSnapshot,
  redactSecrets,
} from "../src/rollover-core.mjs";
import { startWatcher, DEFAULT_THRESHOLD, resolveRolloverThreshold } from "../src/watch.mjs";
import {
  validateHandoffPromptArg,
  checkActiveRelayBeforeSpawn,
  detectSilentRelayStall,
} from "../src/handoff-guard.mjs";
import {
  TrustedCoreError,
  normalizeScope,
  readRedactionAllowlist,
  redactWithPreview,
  ackHandoff,
  collectRepoBinding,
  getTrustedStatus,
  initTrustedState,
  loadAndVerifyBaton,
  prepareHandoff,
  rollbackFromPrev,
  addTranscriptEntry,
  searchTranscript,
  addDecision,
  listDecisions,
  listSessions,
  abortHandoff,
  reanchorFingerprint,
  runRelayStressTest,
} from "../src/trusted-core.mjs";
import {
  formatSessionTable,
  normalizeRowsWithDecisions,
  filterSessionRows,
  writeDashboardHtml,
  writeResourceDashboard,
} from "../src/dashboard.mjs";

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
  guard-check       Check CLI prompt truncation, duplicate relay & silent-stall guards
  redact [file]     Scrub secrets from file or stdin
  baton <subcmd>    init | verify | status | prepare | ack | rollback | reanchor
  history           List session succession chain (alias: session-list)
  session-list      Read-only view of active & superseded sessions
  dashboard         Generate self-contained static HTML session overview
  resources         Inspect local Orca memory, workers and release receipts
  transcript-add    Redacted incremental user transcript archive
  transcript-search Search archived user transcript snippets within a strict budget
  decision-add      Append or update a discussion/decision ledger entry
  decision-list     List filtered discussion/decision ledger entries
  abort-handoff     Release a failed or timed-out handoff and show workspace changes
  reanchor          Accept same-repository branch, HEAD or worktree differences
  stress            Run the deterministic 20-round relay stress metrics
  bench             Run the modeled token-savings benchmark
  help              Show this help message

Trusted state options:
  --cwd <dir> [--scope <name>]   Isolate all state for a task
  transcript-add --session <id> [--text <text> | --input <file>] [--trust user_verbatim|external_log|untrusted]
  transcript-search --query <literal> [--session <id>] [--limit N] [--max-chars N] [--max-tokens N]
  decision-add --topic <text> --status Decided|Deferred|Rejected [--source <anchor>] [--session <id>] [--notes <text>]
  decision-list [--status <status>] [--topic <substring>] [--session <id>]
  history [--cwd <dir>] [--scope <name>] [--query <text>] [--table] [--html <outPath>] [--json]
  dashboard --out <path> [--cwd <dir>] [--scope <name>] [--query <text>] [--json]
  resources [--run <id>] [--watch] [--html <path>] [--json]   Read only, --watch repeats every 5 min
  resources --run <id> --release <dispatch> --apply           Retry one overdue worker
  baton prepare --generation N --to-session <id> [--timeout-ms N] [--input <file>]
  baton ack --session <id> --baton <id> --generation N --prd-hash <sha256>
  Add --allow-dirty to init, prepare and ack to hand off unchanged local edits.
  baton verify [--accept-branch-change] [--accept-worktree-move] [--allow-dirty]
  abort-handoff [--reason <text>] [--timeout-ms <minimum age>] [--force]
  stress [--rounds N]            Use a disposable fixture and report measured JSON
  redact [file] [--preview]      Report only matched rule names and counts in preview mode

Watch Options:
  --status <file>       JSON status file containing sessionId, tokens, output/transcript
  --transcript <file>   Optional terminal transcript file to classify
  --cwd <dir>           Repository directory for 0-token git snapshot
  --handoff-dir <dir>   Output directory for scrubbed 6-section handoff markdown
  --threshold <n>       Token threshold override (default: 200000; 400000 for AGY/Antigravity)
  --model <name>        Optional model name for tiered threshold resolution
  --driver <name>       Optional driver name (codex/claude/antigravity/agy)
  --interval <ms>       Poll interval in milliseconds (default: 30000)
  --once                Evaluate once and exit (cron / Task Scheduler friendly)
  --apply               Enable writes & hooks (dry-run safe by default)
  --no-auto-archive     Disable safe auto-archive/export hooks (ON by default; env: CONTEXT_BATON_AUTO_ARCHIVE=0)
  --on-rollover-cmd <bin>   Optional successor-launch executable (safe argv, no shell)
  --on-rollover-arg <arg>   Repeatable extra argument for --on-rollover-cmd
  --archive-old-cmd <bin>   Optional old-session archive executable (safe argv, PID-gated)
  --archive-old-arg <arg>   Repeatable extra argument for --archive-old-cmd
  --require-confirmed-successor  Fail closed on archive unless a distinct successor ID is confirmed
  --transcript-export-cmd <bin>  Optional pre-rollover transcript exporter (safe argv, redacted)
  --transcript-export-arg <arg>  Repeatable extra argument for --transcript-export-cmd
  --scope <name>                 Optional trusted-core scope for indexed transcripts
  --expected-pid-file <f>   JSON file describing expected PID identity for archive gate
  --current-pid-file <f>    JSON file describing live PID identity for archive gate
  --active-sessions <f> JSON file with active session list for duplicate-launch guard
  --last-account-switch <iso> Timestamp of last account switch for grace-window guard
  --stall-threshold-ms <ms>   Idle threshold while working for silent-stall guard
  --prompt <text>       CLI prompt text to validate for Windows multiline truncation
  --wrapper <path>      Optional wrapper path (e.g. tool.cmd) for prompt guard
  --platform <name>     Target platform override (win32/linux/darwin)
  --json                Output structured JSON

Guarantees:
  - Never touches auth.json or provider credentials
  - Zero outbound network calls
  - Never kills live processes by default
  - Zero runtime dependencies`);
}

function checkedInputPath(file) {
  if (!file) return file;
  const forbidden = (name) => /(?:^|[\\/])auth\.json(?:[. ]*|:.*)$/i.test(name);
  if (forbidden(file) || forbidden(fs.realpathSync(file))) {
    throw new TrustedCoreError("INVALID_ARGUMENT", "Credential files are not accepted as input.");
  }
  return file;
}

function readInput(fileArg) {
  return fs.readFileSync(checkedInputPath(fileArg) || 0, "utf8");
}

function runDemo() {
  const version = getVersion();
  const activeTranscript = "⠋ Thinking (4s • esc to interrupt)\nRunning tests...";
  const completedTranscript =
    "assistant: Fixed parser edge case and verified tests pass.\n──────────\n› \n──────────\n";
  const fakeKey = ["sk", "DEMO00000000000000000000"].join("-");
  const fakeBearer = ["Bearer", "DEMO00000000000000000000"].join(" ");
  const rawSensitive = ["export API_KEY", fakeKey].join("=") + "\nAuthorization: " + fakeBearer;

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

function stateOptions(args) {
  const repoRoot = path.resolve(getFlagValue(args, "--cwd") || process.cwd());
  if (args.some((arg) => arg.startsWith("--scope=")) || args.filter((arg) => arg === "--scope").length > 1) {
    throw new TrustedCoreError("INVALID_SCOPE", "Use a single --scope <name>.");
  }
  const scope = args.includes("--scope") ? normalizeScope(getFlagValue(args, "--scope") ?? "") : null;
  return { repoRoot, scope };
}

function numberOption(args, name) {
  if (!args.includes(name)) return undefined;
  const raw = getFlagValue(args, name);
  if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new TrustedCoreError("SCHEMA_INVALID", "Expected a nonnegative integer for " + name);
  }
  return Number(raw);
}

function runRedact(args) {
  const { repoRoot, scope } = stateOptions(args);
  const file = args.find((a, i) => !a.startsWith("-") && !["--cwd", "--scope"].includes(args[i - 1]));
  const allowlist = readRedactionAllowlist(repoRoot, { scope }).rules;
  const { value, redaction_preview } = redactWithPreview(readInput(file), { allowlist });
  if (args.includes("--preview")) console.log(JSON.stringify(redaction_preview));
  else {
    if (redaction_preview.length) console.error(JSON.stringify(redaction_preview));
    process.stdout.write(value);
  }
}

function runBench() {
  const out = execFileSync(process.execPath, [BENCH_PATH], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  process.stdout.write(out);
}

function runBaton(args) {
  const sub = args[0];
  const restArgs = args.slice(1);
  const { repoRoot: cwd, scope } = stateOptions(restArgs);
  const requireCleanWorktree = !restArgs.includes("--allow-dirty");
  const secretPolicy = getFlagValue(restArgs, "--secret-policy") || "redact";
  const options = { repoRoot: cwd, scope, requireCleanWorktree };

  try {
    let result;
    if (sub === "status") {
      result = getTrustedStatus(cwd, { scope });
    } else if (sub === "verify" || sub === "reanchor") {
      const acceptBranchChange = sub === "reanchor" || restArgs.includes("--accept-branch-change");
      const acceptWorktreeMove = sub === "reanchor" || restArgs.includes("--accept-worktree-move");
      if (acceptBranchChange || acceptWorktreeMove) {
        result = reanchorFingerprint({ ...options, acceptBranchChange, acceptWorktreeMove });
      } else {
        result = loadAndVerifyBaton(options);
      }
    } else if (sub === "rollback") {
      result = rollbackFromPrev(options);
    } else if (sub === "abort-handoff") {
      result = abortHandoff({
        ...options, timeoutMs: numberOption(restArgs, "--timeout-ms"), force: restArgs.includes("--force"),
        reason: getFlagValue(restArgs, "--reason") || "aborted",
      });
    } else if (sub === "init") {
      const sessionId = getFlagValue(restArgs, "--session");
      const batonId = getFlagValue(restArgs, "--baton") || undefined;
      const prdFile = getFlagValue(restArgs, "--prd-file");
      const prdVersion = getFlagValue(restArgs, "--prd-version") || "1.0.0";
      const inputFile = getFlagValue(restArgs, "--input");
      const prdContent = prdFile ? readInput(prdFile) : "";
      const payload = JSON.parse(readInput(inputFile));
      result = initTrustedState({
        repoRoot: cwd,
        sessionId,
        batonId,
        prdContent,
        prdVersion,
        sections: payload.sections ?? payload,
        secretPolicy,
        requireCleanWorktree,
        scope,
      });
    } else if (sub === "prepare") {
      const toSessionId = getFlagValue(restArgs, "--to-session");
      const newBatonId = getFlagValue(restArgs, "--baton") || undefined;
      const expectedGeneration = Number(getFlagValue(restArgs, "--generation"));
      const inputFile = getFlagValue(restArgs, "--input");
      const replacePending = restArgs.includes("--replace-pending");
      const status = getTrustedStatus(cwd, { scope });
      const payload = JSON.parse(readInput(inputFile));
      result = prepareHandoff({
        repoRoot: cwd,
        expectedGeneration,
        fromBinding: status.owner.binding,
        toSessionId,
        newBatonId,
        sections: payload.sections ?? payload,
        secretPolicy,
        requireCleanWorktree,
        replacePending,
        scope,
        timeoutMs: numberOption(restArgs, "--timeout-ms"),
      });
    } else if (sub === "ack") {
      const batonId = getFlagValue(restArgs, "--baton");
      const generation = Number(getFlagValue(restArgs, "--generation"));
      const prdHash = getFlagValue(restArgs, "--prd-hash");
      const sessionId = getFlagValue(restArgs, "--session");
      const live = collectRepoBinding(cwd, { session_id: sessionId, baton_id: batonId });
      result = ackHandoff({
        repoRoot: cwd,
        batonId,
        generation,
        prdHash,
        toBinding: live.binding,
        requireCleanWorktree,
        scope,
      });
    } else {
      console.error(
        "Usage: context-baton baton <init|verify|status|prepare|ack|rollback|reanchor|abort-handoff> [--cwd <dir>] [--scope <name>]"
      );
      process.exit(1);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    if (err?.code === "FINGERPRINT_MISMATCH" && err.details?.recoverable && sub === "verify") {
      console.log(JSON.stringify({ ...err.toJSON(), severity: "warning", ...err.details }, null, 2));
      process.exitCode = 2;
      return;
    }
    throw err;
  }
}

function runLedger(cmd, args) {
  const options = {
    ...stateOptions(args), sessionId: getFlagValue(args, "--session"),
    secretPolicy: getFlagValue(args, "--secret-policy") ?? "redact",
  };
  let result;
  if (cmd === "transcript-add") {
    const trust = getFlagValue(args, "--trust") ?? getFlagValue(args, "--trust-boundary");
    if (!trust && (args.includes("--trust") || args.includes("--trust-boundary"))) {
      throw new TrustedCoreError("SCHEMA_INVALID", "Missing transcript trust label.");
    }
    result = addTranscriptEntry({
      ...options, text: getFlagValue(args, "--text") ?? readInput(getFlagValue(args, "--input")),
      trustBoundary: trust ?? "user_verbatim",
    });
  } else if (cmd === "transcript-search") {
    result = searchTranscript({
      ...options, query: getFlagValue(args, "--query") ?? getFlagValue(args, "--keyword") ?? "",
      limit: numberOption(args, "--limit"), maxChars: numberOption(args, "--max-chars"),
      maxTokens: numberOption(args, "--max-tokens"),
    });
  } else {
    const topic = getFlagValue(args, "--topic");
    const status = getFlagValue(args, "--status");
    result = cmd === "decision-list" ? listDecisions({ ...options, topic, status }) : addDecision({
      ...options, topic, status, sessionId: options.sessionId ?? "",
      source: getFlagValue(args, "--source") ?? getFlagValue(args, "--source-anchor") ?? "",
      notes: getFlagValue(args, "--notes") ?? "",
    });
  }
  console.log(JSON.stringify(result, null, 2));
}

function runHistory(args) {
  const { repoRoot, scope } = stateOptions(args);
  const queryRaw = getFlagValue(args, "--query");
  const jsonFlag = args.includes("--json");
  const tableFlag = args.includes("--table");
  const htmlOut = getFlagValue(args, "--html");
  if (args.includes("--html") && !htmlOut) {
    throw new TrustedCoreError("INVALID_ARGUMENT", "--html requires an output file path.");
  }

  if (htmlOut) {
    const written = writeDashboardHtml({ repoRoot, scope, query: queryRaw, outPath: htmlOut });
    if (jsonFlag) {
      console.log(JSON.stringify(written, null, 2));
    } else {
      console.log(`Dashboard written to ${written.outPath} (${written.bytes} bytes)`);
    }
    return;
  }

  const sessions = listSessions(repoRoot, { scope });
  const decisions = listDecisions({ repoRoot, scope }).entries || [];
  const rows = filterSessionRows(normalizeRowsWithDecisions(sessions, decisions), queryRaw);

  if (jsonFlag) {
    console.log(JSON.stringify({ ok: true, count: rows.length, query: queryRaw ?? null, sessions: rows }, null, 2));
    return;
  }
  if (rows.length === 0) {
    console.log(queryRaw ? `No sessions matching "${queryRaw}".` : "No sessions recorded.");
    return;
  }
  if (tableFlag) {
    console.log(formatSessionTable(rows));
    return;
  }
  for (const r of rows) {
    const next = r.superseded_by ? `${r.superseded_by.session_id} (gen ${r.superseded_by.generation})` : "-";
    const archive = r.archive_path ?? "-";
    const sha = r.snapshot_sha256 ? r.snapshot_sha256.slice(0, 12) : "-";
    console.log(
      `gen=${r.generation} session_id=${r.session_id} state=${r.state} superseded_by=${next} archive_path=${archive} snapshot_sha256=${sha} decisions=${r.decision_count}`
    );
  }
}

function runDashboard(args) {
  const { repoRoot, scope } = stateOptions(args);
  const outPath = getFlagValue(args, "--out") ?? getFlagValue(args, "--html");
  if (!outPath) {
    throw new TrustedCoreError("INVALID_ARGUMENT", "dashboard requires --out <path>.");
  }
  const queryRaw = getFlagValue(args, "--query");
  const jsonFlag = args.includes("--json");
  const written = writeDashboardHtml({ repoRoot, scope, query: queryRaw, outPath });
  if (jsonFlag) {
    console.log(JSON.stringify(written, null, 2));
  } else {
    console.log(`Dashboard written to ${written.outPath} (${written.bytes} bytes)`);
  }
}

function runStress(args) {
  stateOptions(args);
  const result = runRelayStressTest({ rounds: numberOption(args, "--rounds") });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

async function runResources(args) {
  const { values } = parseArgs({ args, options: {
    json: { type: "boolean" }, html: { type: "string" }, watch: { type: "boolean" },
    run: { type: "string" }, release: { type: "string" }, apply: { type: "boolean" },
  } });
  const { DEFAULT_ORCA_EXE, orcaResources, retryOrcaRelease } = await import("../scripts/orca-rollover-hook.mjs");
  const exe = process.env.ORCA_EXE || DEFAULT_ORCA_EXE;
  if (values.apply || values.release !== undefined) {
    if (!values.apply || !values.run?.trim() || !values.release?.trim() || values.watch || values.html !== undefined) {
      throw new Error("Use --run <id> --release <dispatch> --apply without --watch or --html");
    }
    let result;
    try { result = retryOrcaRelease(exe, values.run, values.release); }
    catch { result = {ok: false, reason: "RELEASE_UNCONFIRMED"}; }
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const scan = () => {
    try {
      const report = orcaResources(exe, values.run);
      if (values.html) writeResourceDashboard(values.html, report);
      if (values.json) console.log(JSON.stringify(report));
      else {
        console.log(`${report.at}  RAM ${report.memory.usedPct}%  launches=${report.memory.paused ? "paused" : "allowed"}  overdue=${report.overdue}  confirmed=${report.confirmed}`);
        console.table(report.counts);
        if (report.review.length) console.table(report.review);
      }
    } catch {
      console.error(JSON.stringify({at: new Date().toISOString(), ok: false, reason: "ORCA_SCAN_FAILED"}));
      if (!values.watch) process.exitCode = 1;
    }
  };
  scan();
  if (values.watch) setInterval(scan, 5 * 60 * 1000);
}

async function runWatch(args) {
  const value = { type: "string" };
  const repeated = { type: "string", multiple: true };
  // Hook arguments can start with "--". Consume them as values before reading watch switches.
  const options = {
    status: value, transcript: value, cwd: value, "handoff-dir": value,
    threshold: value, model: value, driver: value, interval: value,
    "active-sessions": value, "last-account-switch": value, "stall-threshold-ms": value,
    prompt: value, wrapper: value, platform: value, scope: value,
    "expected-pid-file": value, "current-pid-file": value,
    "on-rollover-cmd": value, "on-rollover-arg": repeated,
    "archive-old-cmd": value, "archive-old-arg": repeated,
    "transcript-export-cmd": value, "transcript-export-arg": repeated,
  };
  const { values: opts } = parseArgs({ args, strict: false, options });
  for (const [name, input] of Object.entries(opts)) {
    if (Object.hasOwn(options, name) && (input === true || (Array.isArray(input) && input.includes(true)))) {
      throw new Error(`--${name} requires a value`);
    }
  }
  const { status: statusFile, transcript: transcriptFile, model, driver } = opts;
  const cwd = opts.cwd || process.cwd();
  const handoffDir = opts["handoff-dir"] || path.join(cwd, ".handoff");
  const threshold = opts.threshold !== undefined ? Number(opts.threshold) : undefined;
  const effectiveThreshold = resolveRolloverThreshold({ model, driver, threshold });
  const intervalMs = Number(opts.interval ?? 30000);
  const once = opts.once === true;
  const apply = opts.apply === true;
  const jsonFlag = opts.json === true;
  const activeSessionsFile = opts["active-sessions"];
  const activeSessions = activeSessionsFile
    ? JSON.parse(readInput(activeSessionsFile))
    : [];
  const stallThresholdMs = opts["stall-threshold-ms"] !== undefined ? Number(opts["stall-threshold-ms"]) : undefined;
  const scope = opts.scope !== undefined ? normalizeScope(opts.scope) : null;
  const expectedPidFile = opts["expected-pid-file"];
  const currentPidFile = opts["current-pid-file"];
  const hook = (name) => opts[`${name}-cmd`] ? [opts[`${name}-cmd`], ...(opts[`${name}-arg`] ?? [])] : null;
  const onRollover = hook("on-rollover");
  const autoArchiveDisabled =
    opts["no-auto-archive"] === true ||
    process.env.CONTEXT_BATON_AUTO_ARCHIVE === "0" ||
    process.env.CONTEXT_BATON_NO_AUTO_ARCHIVE === "1";
  const archiveOld = autoArchiveDisabled ? null : hook("archive-old");
  const requireConfirmedSuccessor = opts["require-confirmed-successor"] === true;
  const transcriptExport = autoArchiveDisabled ? null : hook("transcript-export");
  const expectedPid = expectedPidFile ? JSON.parse(readInput(expectedPidFile)) : null;
  const currentPid = currentPidFile ? JSON.parse(readInput(currentPidFile)) : null;

  if (!statusFile && !transcriptFile) {
    console.error("watch requires --status <file> or --transcript <file>.");
    process.exit(1);
  }

  if (!jsonFlag) {
    console.log(
      autoArchiveDisabled
        ? "[watch] Safe auto-archive/export is OFF (--no-auto-archive / CONTEXT_BATON_AUTO_ARCHIVE=0)."
        : "[watch] Safe auto-archive/export is ON by default (PID-verified & redacted). Pass --no-auto-archive or set CONTEXT_BATON_AUTO_ARCHIVE=0 to turn off."
    );
    console.log(`[watch] Threshold resolved: ${effectiveThreshold} (default=${DEFAULT_THRESHOLD}, agy=400000${model ? `, model=${model}` : ""}${driver ? `, driver=${driver}` : ""})`);
  }

  await startWatcher({
    statusFile: checkedInputPath(statusFile),
    transcriptFile: checkedInputPath(transcriptFile),
    cwd: path.resolve(cwd),
    handoffDir: path.resolve(handoffDir),
    threshold,
    model,
    driver,
    intervalMs,
    once,
    apply,
    onRollover,
    archiveOld,
    requireConfirmedSuccessor,
    transcriptExport,
    scope,
    expectedPid,
    currentPid,
    activeSessions: Array.isArray(activeSessions) ? activeSessions : [],
    lastAccountSwitchAt: opts["last-account-switch"],
    stallThresholdMs,
    handoffPrompt: opts.prompt,
    wrapperPath: opts.wrapper || "",
    platform: opts.platform || process.platform,
    onTick(res) {
      const timestamp = new Date().toISOString();
      const level = res.action === "rollover_failed" || res.reason === "WATCH_TICK_ERROR"
        ? "error" : res.action === "blocked" ? "warn" : "info";
      if (jsonFlag) {
        console.log(JSON.stringify({ timestamp, level, ...res }));
      } else {
        console.log(`[watch] ${timestamp} level=${level} sessionId=${res.sessionId ?? "unknown"} action=${res.action} reason=${res.reason} tokens=${res.tokens}/${res.threshold} apply=${res.apply}`);
      }
    },
  });
}

function runGuardCheck(args) {
  const jsonFlag = args.includes("--json");
  const promptArg = getFlagValue(args, "--prompt");
  const promptFile = getFlagValue(args, "--prompt-file");
  const wrapperPath = getFlagValue(args, "--wrapper") || "";
  const platform = getFlagValue(args, "--platform") || process.platform;
  const sessionId = getFlagValue(args, "--session") || "";
  const activeSessionsFile = getFlagValue(args, "--active-sessions");
  const lastAccountSwitchAt = getFlagValue(args, "--last-account-switch");
  const state = getFlagValue(args, "--state");
  const lastUserMessage = getFlagValue(args, "--last-user") || "";
  const lastAssistantMessage = getFlagValue(args, "--last-assistant") || "";
  const marker = getFlagValue(args, "--marker");
  const idleRaw = getFlagValue(args, "--idle-ms");
  const stallRaw = getFlagValue(args, "--stall-threshold-ms");

  const checks = {};
  let ok = true;

  if (promptArg !== null || promptFile !== null) {
    const promptText = promptArg !== null ? promptArg : readInput(promptFile);
    const promptCheck = validateHandoffPromptArg(promptText, { platform, wrapperPath });
    checks.prompt = promptCheck;
    if (!promptCheck.ok) ok = false;
  }

  if (activeSessionsFile !== null || lastAccountSwitchAt !== null) {
    const parsed = activeSessionsFile ? JSON.parse(readInput(activeSessionsFile)) : [];
    const activeCheck = checkActiveRelayBeforeSpawn({
      sourceSessionId: sessionId,
      activeSessions: Array.isArray(parsed) ? parsed : [],
      lastAccountSwitchAt,
    });
    checks.activeRelay = activeCheck;
    if (!activeCheck.allowed) ok = false;
  }

  if (state !== null) {
    const stallCheck = detectSilentRelayStall({
      state,
      lastUserMessage,
      lastAssistantMessage,
      completionMarkers: marker ? [marker] : [],
      idleMs: idleRaw !== null ? Number(idleRaw) : 0,
      stallThresholdMs: stallRaw !== null ? Number(stallRaw) : 0,
    });
    checks.silentStall = stallCheck;
    if (stallCheck.stalled) ok = false;
  }

  const out = { ok, checks };
  if (jsonFlag) {
    console.log(JSON.stringify(out, null, 2));
  } else {
    console.log(`ok=${ok} checks=${Object.keys(checks).join(",") || "none"}`);
  }
  if (!ok) process.exitCode = 1;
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
} else if (cmd === "resources") {
  await runResources(rest);
} else if (cmd === "snapshot") {
  runSnapshot(rest);
} else if (cmd === "check") {
  runCheck(rest);
} else if (cmd === "guard-check") {
  runGuardCheck(rest);
} else if (["redact", "baton", "history", "session-list", "dashboard", "transcript-add", "transcript-search", "decision-add", "decision-list",
            "abort-handoff", "reanchor", "stress"].includes(cmd)) {
  try {
    if (cmd === "redact") runRedact(rest);
    else if (cmd === "baton") runBaton(rest);
    else if (cmd === "history" || cmd === "session-list") runHistory(rest);
    else if (cmd === "dashboard") runDashboard(rest);
    else if (cmd === "abort-handoff" || cmd === "reanchor") runBaton([cmd, ...rest]);
    else if (cmd === "stress") runStress(rest);
    else runLedger(cmd, rest);
  } catch (err) {
    console.log(JSON.stringify(err instanceof TrustedCoreError ? err.toJSON() : {
      ok: false, code: "INPUT_OR_STATE_ERROR", message: "Check input format, state files and repository access.",
    }));
    process.exitCode = 1;
  }
} else if (cmd === "bench") {
  runBench();
} else {
  console.error(`Unknown command: ${cmd}\nRun "context-baton --help" for usage.`);
  process.exit(1);
}
