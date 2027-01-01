#!/usr/bin/env node
/**
 * orca-rollover-hook.mjs
 *
 * Fail-closed Orca rollover, chat/terminal auto-archive & subagent cleanup hook for context-baton
 * (zero runtime dependencies; preserves session records/tombstones per HOST_CONTRACT.md).
 *
 * Modes:
 *   node scripts/orca-rollover-hook.mjs on-rollover <handoffPath> [summaryJson] [--dry-run] [--cwd <dir>] [--agent <id>] [--worktree <id>] [--rename-project] [--legacy-title]
 *   node scripts/orca-rollover-hook.mjs archive-old <sessionId> [summaryJson] [--dry-run] [--superseded-by <id>] [--handoff <path>] [--kind chat|terminal] [--session <orcaSessionId>] [--terminal <handle>] [--title <title>] [--next-gen <label>] [--require-successor-idle] [--no-subagent-cleanup]
 *   node scripts/orca-rollover-hook.mjs preview-cleanup [worktreeSelector] [--worktree <selector>]
 *
 * Safety & fail-closed rules:
 *   - NEVER physically deletes session records/tombstones (no `agentSession.delete`; history stays readable via `orca agent read`).
 *   - NEVER closes, renames, or releases protected session IDs (0d7d7028-fffb-4d33-b7b6-c5fa6fecfede by default).
 *   - NEVER closes, renames, or releases any session or subagent in an active/non-settled state
 *     ("running", "streaming", "working", "blocked", "waiting", "launching", "starting", "spawning", "pending", "queued").
 *   - NEVER closes the live active main session: `archive-old` fails closed unless a distinct successor
 *     session is confirmed launched, healthy, in the matching worktree, and backed by a verified handoff receipt.
 *   - Prevents home-directory (`~`) prefix hijacking when `cwd` falls back to `~/.context-baton` or other dot-state paths.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { safeReleaseIds, memoryStatus, stripOrcaSessionPrefix, claimOrcaLaunch, readRotationHistory } from "../src/handoff-guard.mjs";

export const DEFAULT_ORCA_EXE =
  process.env.ORCA_EXE_DEFAULT ||
  (process.platform === "win32" ? path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
    "Programs", "orca", "resources", "bin", "orca.exe"
  ) : "orca");

export const DEFAULT_PROTECTED_SESSION_IDS = Object.freeze([
  "0d7d7028-fffb-4d33-b7b6-c5fa6fecfede",
]);

export const ACTIVE_STATES = new Set([
  "running",
  "streaming",
  "working",
  "blocked",
  "waiting",
  "launching",
  "starting",
  "spawning",
  "pending",
  "queued",
  "opening",
  "unattached",
]);

export const LAUNCHING_STATES = new Set([
  "launching",
  "starting",
  "spawning",
  "pending",
  "queued",
  "opening",
  "unattached",
]);

export const UNHEALTHY_STATES = new Set([
  "failed",
  "error",
  "crashed",
  "dead",
  "stopped",
]);

export const SETTLED_STATES = new Set(["done", "idle", "completed", "settled"]);

export const UNHEALTHY_PROMPT_OUTCOMES = new Set([
  "failed",
  "failure",
  "refused",
  "rejected",
  "dropped",
  "unconfirmed",
  "not-delivered",
  "error",
  "fenced",
  "timed_out",
]);

export const ORCA_CLI_GAPS = Object.freeze({
  CHAT_CLOSE_UNAVAILABLE: {
    code: "ORCA_CHAT_CLOSE_UNAVAILABLE",
    summary:
      "Orca CLI exposes `orca chat rename` (`agentSession.rename`) only; closing a `structured-agent-session-*` tab (`agent_session_tabs`) is renderer-owned (`window.api.ui.onSessionTabCloseRequest`) with no non-destructive CLI/WebSocket RPC (`agentSession.delete.v1` permanently deletes history and is forbidden by HOST_CONTRACT.md).",
    fallback:
      "Non-destructively renames the retired chat tab with a compact `[已归档]` prefix via `orca chat rename` while keeping full transcript history intact.",
  },
  CHAT_DISMISS_FAILURE_UNAVAILABLE: {
    code: "ORCA_CHAT_DISMISS_FAILURE_UNAVAILABLE",
    summary:
      "Orca workspace cards aggregate `mainAgent.outcome === \"failure\"` (`lastTurn.outcome === \"failure\"`) across open rows in `agent_session_tabs` into a red `Failed` badge; Orca CLI exposes no `chat dismiss-failure`, `agent clear-status`, or `chat close` command (`worktree set --read` clears `isUnread` only).",
    fallback:
      "Flags retired `outcome === \"failure\"` chat tabs in dry-run/archive reports so the user can close those retired tabs once in Orca UI (closing the tab removes the `agent_session_tabs` row and clears the red `Failed` badge while preserving `agent_session_records` history).",
  },
});

const RETIRED_TITLE_RE =
  /^\[(?:已完结(?:-可关|->[^\]]*)?|已归档(?:·子|->[^\]]*)?|归档|DONE(?:\s*(?:->|→)[^\]]*)?)\]/i;

const DOT_STATE_SEGMENT_RE = /(?:^|\/)\.(?:context-baton|orca|codex|claude|gemini)(?:\/|$)/i;

export function getProtectedIds() {
  const ids = new Set(DEFAULT_PROTECTED_SESSION_IDS);
  const extra = String(process.env.ORCA_PROTECTED_SESSION_IDS || "")
    .split(",")
    .map((s) => stripOrcaSessionPrefix(s.trim()))
    .filter(Boolean);
  for (const id of extra) ids.add(id);
  return ids;
}

export { stripOrcaSessionPrefix };

export function normalizePath(p) {
  const raw = String(p || "").trim();
  if (!raw) return "";
  let norm = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  if (process.platform === "win32" || /^[a-zA-Z]:\//.test(norm)) {
    norm = norm.toLowerCase();
  }
  return norm;
}

export function extractWorktreePath(worktreeId) {
  const raw = String(worktreeId || "").trim();
  const idx = raw.indexOf("::");
  if (idx === -1) return "";
  return normalizePath(raw.slice(idx + 2));
}

export function normalizeWorktreeIdentity(worktreeId) {
  const raw = String(worktreeId || "").trim().replace(/^id:/i, "");
  if (!raw) return "";
  const idx = raw.indexOf("::");
  if (idx === -1) return raw.toLowerCase();
  const repoPart = raw.slice(0, idx).trim().toLowerCase();
  const pathPart = normalizePath(raw.slice(idx + 2));
  return `${repoPart}::${pathPart}`;
}

export function normalizeDriver(driver) {
  const d = String(driver || "").trim().toLowerCase();
  if (!d) return "antigravity";
  if (d === "agy") return "antigravity";
  return d;
}

export function isProtectedAgent(agent, protectedIds = getProtectedIds()) {
  if (!agent || typeof agent !== "object") return false;
  const sid = stripOrcaSessionPrefix(agent.orcaSessionId || agent.sessionId || agent.id || "");
  if (sid && protectedIds.has(sid)) return true;
  const state = String(agent.state || "").trim().toLowerCase();
  if (ACTIVE_STATES.has(state)) return true;
  return false;
}

export function isSettledAgentState(state) {
  const norm = String(state || "").trim().toLowerCase();
  return SETTLED_STATES.has(norm);
}

export function isRetiredSessionTitle(title) {
  return RETIRED_TITLE_RE.test(sanitizeSingleLine(title || ""));
}

export function sanitizeSingleLine(text) {
  return String(text || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseSessionTitleMeta(title, explicitGeneration = null) {
  let base = sanitizeSingleLine(title || "session") || "session";
  let detectedGen = null;

  // Strip stacked role/status/handover prefixes cleanly so titles never accumulate noise.
  while (true) {
    const mGen = base.match(/^\[接(\d+)\]\s*/);
    if (mGen) {
      if (detectedGen === null) detectedGen = Number(mGen[1]);
      base = base.slice(mGen[0].length);
      continue;
    }
    const mDone = base.match(
      /^\[(?:已完结(?:-可关|->[^\]]*)?|已归档(?:·子|->[^\]]*)?|归档|DONE(?:\s*(?:->|→)[^\]]*)?|主|子|待确认)\]\s*/i
    );
    if (mDone) {
      base = base.slice(mDone[0].length);
      continue;
    }
    break;
  }

  const mVer = base.match(/\s+\bv(\d+)\s*$/i);
  if (detectedGen === null && mVer) {
    detectedGen = Number(mVer[1]);
  }
  const cleanBase = (mVer ? base.slice(0, base.length - mVer[0].length) : base).trim() || "session";

  const genNum = Number(explicitGeneration);
  const currentGen =
    explicitGeneration !== null &&
    explicitGeneration !== undefined &&
    explicitGeneration !== "" &&
    Number.isFinite(genNum) &&
    genNum > 0
      ? genNum
      : detectedGen !== null && Number.isFinite(detectedGen) && detectedGen > 0
        ? detectedGen
        : 1;

  return {
    base: base.trim() || "session",
    cleanBase,
    currentGen,
    nextGen: currentGen + 1,
    hasVersionSuffix: Boolean(mVer),
  };
}

/**
 * Format a compact, non-stacking archived title for fallback chat tab renaming.
 */
export function formatArchivedTitle(
  title,
  generation = null,
  nextGenLabel = "next",
  { isSubagent = false } = {}
) {
  const raw = sanitizeSingleLine(title || "session") || "session";
  const { cleanBase } = parseSessionTitleMeta(raw, generation);
  if (isSubagent) {
    return `[已归档·子] ${cleanBase}`;
  }
  const label = sanitizeSingleLine(nextGenLabel || "");
  const useCustom = label && label.toLowerCase() !== "next" && generation === null;
  const tag = useCustom ? `[已归档->${label}]` : "[已归档]";
  return `${tag} ${cleanBase}`;
}

/**
 * Format active successor session title.
 * Calm, clean, human-readable by default (zero `[接N]` / `vN` clutter once retired sessions are tucked away).
 */
export function formatSuccessorTitle(title, generation = null, { style = "clean" } = {}) {
  const { base, cleanBase, nextGen, hasVersionSuffix } = parseSessionTitleMeta(title, generation);
  if (style === "legacy") {
    const nextBase = hasVersionSuffix
      ? base.replace(/\bv(\d+)\s*$/i, `v${nextGen}`)
      : `${base} v${nextGen}`;
    return `[接${nextGen}] ${nextBase}`;
  }
  return cleanBase;
}

/**
 * Extract structured launch outcome from real `orca agent launch --json`
 * (`result.outcome` / `result.launch.outcome`) as well as legacy/flat mock shapes.
 */
export function extractLaunchOutcome(rawResult) {
  if (!rawResult || typeof rawResult !== "object") {
    return {
      orcaSessionId: null,
      terminalHandle: null,
      surfaceKind: null,
      worktreeId: null,
      operationId: null,
      promptOutcome: null,
      promptHealthy: false,
    };
  }

  const inner = rawResult.result && typeof rawResult.result === "object" ? rawResult.result : rawResult;
  const launchObj = inner.launch && typeof inner.launch === "object" ? inner.launch : inner;
  const outcome = launchObj.outcome && typeof launchObj.outcome === "object" ? launchObj.outcome : null;

  const outcomeKindRaw = String(outcome?.kind || "").trim().toLowerCase();
  const surfaceKind =
    outcomeKindRaw === "structured" || outcomeKindRaw === "chat"
      ? "chat"
      : outcomeKindRaw === "terminal"
        ? "terminal"
        : null;

  const rawHandle = String(outcome?.handle || inner.agentTerminalHandle || "").trim();
  const handleSessionId = rawHandle.startsWith("orca_session_id:")
    ? stripOrcaSessionPrefix(rawHandle)
    : null;

  const explicitSessionId = stripOrcaSessionPrefix(
    outcome?.sessionId ||
      outcome?.orcaSessionId ||
      launchObj?.orcaSessionId ||
      launchObj?.sessionId ||
      inner?.orcaSessionId ||
      inner?.sessionId ||
      rawResult?.orcaSessionId ||
      rawResult?.sessionId ||
      (surfaceKind !== "terminal" ? inner?.id : "") ||
      ""
  );

  const orcaSessionId = handleSessionId && explicitSessionId && explicitSessionId !== handleSessionId
    ? null : explicitSessionId || handleSessionId || null;
  const terminalHandle =
    surfaceKind === "terminal"
      ? rawHandle || null
      : inner.agentTerminalHandle
        ? String(inner.agentTerminalHandle).trim()
        : null;

  const promptObj = launchObj.prompt ?? inner.prompt ?? null;
  const promptOutcome =
    typeof promptObj === "string"
      ? promptObj.trim()
      : typeof promptObj?.outcome === "string"
        ? promptObj.outcome.trim()
        : null;

  const promptHealthy =
    // Older Orca chat releases reported "submitted" without a journal ID.
    (surfaceKind === "chat" && (promptOutcome === "submitted" ||
      (promptOutcome === "journaled" && typeof promptObj.messageId === "string" && promptObj.messageId.trim() !== ""))) ||
    (surfaceKind === "terminal" && promptOutcome === "handed-to-terminal");

  return {
    orcaSessionId,
    terminalHandle,
    surfaceKind: surfaceKind || (orcaSessionId ? "chat" : terminalHandle ? "terminal" : null),
    worktreeId: launchObj.worktreeId || inner.worktreeId || null,
    operationId: launchObj.operationId || inner.operationId || null,
    promptOutcome,
    promptHealthy,
  };
}

export const ROLE_TAG_RE = /\[(?:主|副|备用|通用)\]/;
export const CJK_RE = /[\u4e00-\u9fff]/;

export const DEFAULT_PROJECT_DISPLAY_NAMES = Object.freeze({
  "workbuddy-experts": "01-WorkBuddy专家与颜知 [主]",
  "qianwen-lite-skills": "01b-豆包千问Lite技能 [主]",
  hearthpilot: "02-炉石冲传说与竞技场 [主]",
  hearthhub: "02b-炉石HearthHub [备用]",
  "ai4s-2026": "03-AI4S竞赛-Lean证明 [主]",
  "frontieror-starter": "04-FrontierOR竞赛 [主]",
  competitions: "04b-竞赛总目录 [备用]",
  "context-baton": "05-切窗接力棒 [主]",
  "gemini-bridge": "06-Gemini桌面桥接 [主]",
  "win-mcp-bridge": "06b-WinMCP桥接开源版 [主]",
  tools: "07b-CutForge剪映工具 [主]",
  yingxiaogongziotai: "08-营销工作台 [主]",
  new: "09-小智儿童陪伴小程序 [主]",
  "cloak-pool": "10-指纹浏览器cloak-pool [备用]",
  crawlkit: "10b-爬虫工具crawlkit [备用]",
  "workbuddy-b2b-experts": "01-WorkBuddy-B2B专家 [主]",
  "workbuddy-annual-qa-20261215": "01b-WorkBuddy年终QA [备用]",
  "presales-workspace": "02-售前工作台 [主]",
  "se-agent": "03-SE-Agent主仓 [主]",
  "wt-hardening": "03b-SE-Agent审计加固 [副]",
  "packet-workbench-standalone": "04-Packet工作台独立版 [主]",
  "ops-prism": "05-OpsPrism主仓 [主]",
  "ops-prism-commercial": "05b-OpsPrism商业版 [副]",
});

export function needsProjectDisplayNameUpdate(displayName) {
  const raw = sanitizeSingleLine(displayName || "");
  if (!raw) return true;
  if (!CJK_RE.test(raw)) return true;
  if (!ROLE_TAG_RE.test(raw)) return true;
  return false;
}

export function resolveProjectDisplayName(setup, overrides = null) {
  const rawName = sanitizeSingleLine(setup?.displayName || "");
  const rawPath = String(setup?.path || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const baseName = rawPath ? rawPath.split("/").pop() : "";
  const map = overrides && typeof overrides === "object" ? overrides : DEFAULT_PROJECT_DISPLAY_NAMES;

  for (const key of [baseName, rawName]) {
    if (!key) continue;
    const hit = map[key.toLowerCase()];
    if (hit) return hit;
  }

  if (rawName === "~") return "99-主目录 [通用]";
  if (rawName && ROLE_TAG_RE.test(rawName)) return rawName;
  const fallbackBase = rawName || baseName || "project";
  return `${fallbackBase} [主]`;
}

export function ensureProjectDisplayName(orcaExe, worktreeId, { dryRun = false, mockSetups = null } = {}) {
  const rawWt = String(worktreeId || "").trim();
  const sepIdx = rawWt.indexOf("::");
  const repoId = sepIdx >= 0 ? rawWt.slice(0, sepIdx).trim() : rawWt;
  const wtPath = sepIdx >= 0 ? normalizePath(rawWt.slice(sepIdx + 2)) : "";
  if (!repoId && !wtPath) {
    return { checked: false, updated: false, reason: "MISSING_WORKTREE_ID" };
  }

  try {
    let setups = [];
    if (Array.isArray(mockSetups)) {
      setups = mockSetups;
    } else {
      const parsed = runOrcaJson(orcaExe, ["project", "setups", "--json"]);
      setups = parsed?.result?.setups ?? parsed?.setups ?? [];
    }

    const setup = setups.find((s) => {
      if (!s || typeof s !== "object") return false;
      if (repoId && (s.id === repoId || s.repoId === repoId)) return true;
      if (wtPath && s.path && normalizePath(s.path) === wtPath) return true;
      return false;
    });

    if (!setup) {
      return { checked: true, updated: false, reason: "PROJECT_SETUP_NOT_FOUND", repoId: repoId || null };
    }

    const oldDisplayName = sanitizeSingleLine(setup.displayName || "");
    if (!needsProjectDisplayNameUpdate(oldDisplayName)) {
      return { checked: true, updated: false, reason: "ALREADY_LABELED", setupId: setup.id, displayName: oldDisplayName };
    }

    const newDisplayName = resolveProjectDisplayName(setup);
    if (dryRun) {
      return {
        checked: true,
        updated: false,
        dryRun: true,
        reason: "WOULD_RENAME",
        setupId: setup.id,
        oldDisplayName,
        newDisplayName,
      };
    }

    const res = runOrcaJson(orcaExe, [
      "project",
      "setup-update",
      "--setup",
      setup.id,
      "--display-name",
      newDisplayName,
      "--json",
    ]);
    const ok = !(res && res.ok === false);
    return {
      checked: true,
      updated: ok,
      reason: ok ? "RENAMED" : "SETUP_UPDATE_FAILED",
      setupId: setup.id,
      oldDisplayName,
      newDisplayName,
    };
  } catch (err) {
    return {
      checked: false,
      updated: false,
      reason: `ERROR:${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function formatWorktreeArg(worktreeId) {
  const raw = String(worktreeId || "").trim();
  if (!raw) return "";
  return raw.startsWith("id:") ? raw : `id:${raw}`;
}

function readSummary(positionalSummary) {
  const raw = positionalSummary || process.env.CONTEXT_BATON_SUMMARY || "{}";
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function parseArgs(argv) {
  const flags = {
    dryRun: process.env.CONTEXT_BATON_ORCA_DRY_RUN === "1",
    renameProject: process.env.CONTEXT_BATON_RENAME_PROJECT === "1",
    legacyTitle: process.env.CONTEXT_BATON_LEGACY_TITLE === "1",
    requireSuccessorIdle: process.env.CONTEXT_BATON_REQUIRE_SUCCESSOR_IDLE === "1",
    cleanupSubagents: process.env.CONTEXT_BATON_NO_SUBAGENT_CLEANUP !== "1",
    skipHandoffFileCheck: false,
    orcaExe: process.env.ORCA_EXE || DEFAULT_ORCA_EXE,
    cwd: null,
    agent: null,
    worktree: null,
    session: null,
    supersededBy: null,
    handoff: null,
    runId: null,
    terminal: null,
    kind: null,
    title: null,
    nextGen: "next",
    mockAgentsFile: null,
    mockWorktreePsFile: null,
    mockWorkersFile: null,
    help: false,
  };
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") {
      flags.dryRun = true;
    } else if (a === "--rename-project") {
      flags.renameProject = true;
    } else if (a === "--legacy-title") {
      flags.legacyTitle = true;
    } else if (a === "--require-successor-idle") {
      flags.requireSuccessorIdle = true;
    } else if (a === "--no-subagent-cleanup") {
      flags.cleanupSubagents = false;
    } else if (a === "--skip-handoff-file-check") {
      flags.skipHandoffFileCheck = true;
    } else if (a === "--help" || a === "-h") {
      flags.help = true;
    } else if (a === "--orca-exe" && i + 1 < argv.length) {
      flags.orcaExe = argv[++i];
    } else if (a === "--cwd" && i + 1 < argv.length) {
      flags.cwd = argv[++i];
    } else if (a === "--agent" && i + 1 < argv.length) {
      flags.agent = argv[++i];
    } else if (a === "--worktree" && i + 1 < argv.length) {
      flags.worktree = argv[++i];
    } else if (a === "--session" && i + 1 < argv.length) {
      flags.session = argv[++i];
    } else if (a === "--superseded-by" && i + 1 < argv.length) {
      flags.supersededBy = argv[++i];
    } else if (a === "--handoff" && i + 1 < argv.length) {
      flags.handoff = argv[++i];
    } else if (a === "--run" && i + 1 < argv.length) {
      flags.runId = argv[++i];
    } else if (a === "--terminal" && i + 1 < argv.length) {
      flags.terminal = argv[++i];
    } else if (a === "--kind" && i + 1 < argv.length) {
      flags.kind = argv[++i];
    } else if (a === "--title" && i + 1 < argv.length) {
      flags.title = argv[++i];
    } else if (a === "--next-gen" && i + 1 < argv.length) {
      flags.nextGen = argv[++i];
    } else if (a === "--mock-agents-file" && i + 1 < argv.length) {
      flags.mockAgentsFile = argv[++i];
    } else if (a === "--mock-worktree-ps-file" && i + 1 < argv.length) {
      flags.mockWorktreePsFile = argv[++i];
    } else if (a === "--mock-workers-file" && i + 1 < argv.length) {
      flags.mockWorkersFile = argv[++i];
    } else if (a.startsWith("--")) {
      throw new Error(`Unknown flag: ${a}`);
    } else {
      positionals.push(a);
    }
  }

  const mode = positionals[0] || "";
  const target = positionals[1] || "";
  const summaryRaw = positionals[2] || "";
  return { mode, target, summaryRaw, flags };
}

function execOrcaBinary(orcaExe, args, options) {
  const exe = String(orcaExe || "");
  if (/\.(?:mjs|cjs|js)$/i.test(exe)) {
    return execFileSync(process.execPath, [exe, ...args], options);
  }
  return execFileSync(exe, args, options);
}

function runOrcaJson(orcaExe, args, { timeoutMs = 30000 } = {}) {
  const stdout = execOrcaBinary(orcaExe, args, {
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw: trimmed };
  }
}

export function listOrcaAgents(orcaExe, mockAgentsFile = null) {
  let raw = "";
  if (mockAgentsFile) {
    raw = fs.readFileSync(mockAgentsFile, "utf8");
  } else {
    raw = execOrcaBinary(orcaExe, ["agent", "list", "--json"], {
      encoding: "utf8",
      timeout: 15000,
      stdio: ["ignore", "pipe", "pipe"],
    });
  }
  const parsed = JSON.parse(raw);
  const agents =
    parsed?.result?.agents ??
    parsed?.data?.agents ??
    parsed?.agents ??
    parsed?.result?.sessions ??
    [];
  return Array.isArray(agents) ? agents : [];
}

export function listOrcaWorktreePs(orcaExe, mockWorktreePsFile = null) {
  try {
    let parsed;
    if (mockWorktreePsFile) {
      parsed = JSON.parse(fs.readFileSync(mockWorktreePsFile, "utf8"));
    } else {
      parsed = runOrcaJson(orcaExe, ["worktree", "ps", "--limit", "100", "--json"], {
        timeoutMs: 15000,
      });
    }
    const items =
      parsed?.result?.worktrees ??
      parsed?.result?.items ??
      parsed?.worktrees ??
      (Array.isArray(parsed?.result) ? parsed.result : []);
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

export function listOrcaWorkers(orcaExe, mockWorkersFile = null, runId = null) {
  const workers = [];
  const ids = new Set();
  const cursors = new Set();
  const deadline = Date.now() + 15000;
  let cursor, total;
  do {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new Error("Worker inventory timed out");
    const parsed = mockWorkersFile ? JSON.parse(fs.readFileSync(mockWorkersFile, "utf8")) :
      runOrcaJson(orcaExe, ["orchestration", "worker-list", "--environment", "local", "--json", "--full",
        "--limit", "100", ...(runId ? ["--run", runId] : []), ...(cursor ? ["--cursor", cursor] : [])], {timeoutMs});
    const result = parsed?.result ?? parsed;
    if ((!mockWorkersFile && parsed?.ok !== true) || !Array.isArray(result?.workers) ||
        Object.keys(result.partialHostErrors ?? {}).length) {
      throw new Error("Invalid worker list");
    }
    for (const w of result.workers) {
      if (typeof w?.dispatchId !== "string" || !w.dispatchId.trim() || ids.has(w.dispatchId) || (runId && w.runId !== runId)) {
        throw new Error("Inconsistent worker identity");
      }
      ids.add(w.dispatchId);
      workers.push(w);
    }
    const page = result.page ?? result;
    total ??= page.total;
    cursor = page.nextCursor;
    if (page.total !== total || (page.hasMore != null && page.hasMore !== Boolean(cursor)) ||
        (cursor != null && (typeof cursor !== "string" || !cursor || cursors.has(cursor) || !result.workers.length))) {
      throw new Error("Inconsistent worker pagination");
    }
    cursors.add(cursor);
  } while (cursor);
  if (total != null && total !== workers.length) throw new Error("Incomplete worker list");
  return workers;
}

function inspectWorker(orcaExe, w) {
  const reply = runOrcaJson(orcaExe, ["orchestration", "worker-show", "--dispatch", w.dispatchId,
    "--environment", "local", "--json", "--full"], { timeoutMs: 4000 });
  const s = reply?.result;
  if (reply?.ok !== true || s?.dispatch?.id !== w.dispatchId || s.dispatch.runId !== w.runId ||
      s.worker?.dispatchId !== w.dispatchId || !w.resource?.id || s.terminalResource?.id !== w.resource.id ||
      s.terminalResource.ownerDispatchId !== w.dispatchId) return null;
  return s;
}

export function orcaResources(orcaExe = process.env.ORCA_EXE || DEFAULT_ORCA_EXE, runId = null) {
  const workers = listOrcaWorkers(orcaExe, null, runId);
  const now = Date.now();
  const counts = { active: 0, reclaimable: 0, retained: 0, release_pending: 0, release_unknown: 0, released: 0, other: 0 };
  let overdue = 0, confirmed = 0, unavailable = 0;
  const review = [];
  for (const w of workers) {
    const r = w.resource;
    const state = w.terminalState;
    counts[Object.hasOwn(counts, state) ? state : "other"]++;
    if (state === "released" && r?.releaseState === "released" && r.ownerDispatchId === w.dispatchId &&
        r.releaseCompletedAt && !r.releaseError) {
      confirmed++;
      if (r.archive?.status === "unavailable") unavailable++;
    }
    const due = state === "reclaimable" && r?.autoReleaseAt != null && Number(new Date(r.autoReleaseAt)) <= now;
    if (due) overdue++;
    if (due || state === "release_unknown" || state === "release_pending") review.push(w);
  }
  // ponytail: rotate at most ten readbacks per scan. Use a host batch endpoint if one becomes available.
  const offset = Math.floor(now / 300000) % Math.max(1, review.length);
  const checks = new Map();
  for (let i = 0; i < Math.min(10, review.length) && Date.now() - now < 8000; i++) {
    const w = review[(offset + i) % review.length];
    try {
      const current = inspectWorker(orcaExe, w);
      const obs = current?.observation;
      checks.set(w, !current ? "unverified" : current.terminalResource.releaseState === "released" ? "released" :
        obs?.agentWait ? "waiting" : obs?.status === "live" && obs.exactWorker ? "live" : "unverified");
    } catch { checks.set(w, "unverified"); }
  }
  // Only return accounting fields. A full CLI response can contain terminal text.
  let orcaBytes = null;
  try {
    const diag = runOrcaJson(orcaExe, ["diagnostics", "memory", "--environment", "local", "--json"], {timeoutMs: 10000});
    if (diag?.ok === true && Number.isSafeInteger(diag.result?.totalMemory) && diag.result.totalMemory >= 0) {
      orcaBytes = diag.result.totalMemory;
    }
  } catch { /* Older hosts may lack memory diagnostics. */ }
  return { at: new Date(now).toISOString(), memory: memoryStatus(os.freemem(), os.totalmem()), orcaBytes,
    total: workers.length, counts, overdue, confirmed, unavailable,
    review: review.map(w => ({ dispatchId: w.dispatchId, runId: w.runId,
      state: w.terminalState === "reclaimable" ? "overdue" : w.terminalState, check: checks.get(w) ?? "not_checked" })) };
}

// Manual retry only. Automatic expiration belongs to Orca, which can atomically honor Keep open.
export function retryOrcaRelease(orcaExe, runId, dispatchId) {
  if (!runId || !dispatchId || process.env.CONTEXT_BATON_NO_SUBAGENT_CLEANUP === "1" ||
      process.env.CONTEXT_BATON_ORCA_DRY_RUN === "1" || process.env.CONTEXT_BATON_AUTO_ARCHIVE === "0" ||
      process.env.CONTEXT_BATON_NO_AUTO_ARCHIVE === "1") return { ok: false, reason: "RELEASE_DISABLED" };
  const w = listOrcaWorkers(orcaExe, null, runId).find(row => row.dispatchId === dispatchId);
  const protectedIds = getProtectedIds();
  if (!w || !safeReleaseIds([w], runId, Date.now() - 60000).length || !w.resource.id || !w.resource.terminalHandle ||
      w.resource.retainedReason !== null || w.resource.releaseState !== "not_requested" ||
      w.agentTerminalHandle !== w.resource.terminalHandle || w.coordinatedFrom ||
      [w.orcaSessionId, w.sessionId, w.projection?.orcaSessionId, w.parentSessionId, w.coordinatorSessionId]
        .some(id => protectedIds.has(stripOrcaSessionPrefix(id)))) return { ok: false, reason: "NOT_ELIGIBLE" };
  const s = inspectWorker(orcaExe, w);
  if (!s || s.handedOnTo !== null || s.coordinatedFrom || s.observation?.exactWorker !== true ||
      s.observation.status !== "live" || s.observation.agentWait !== null ||
      s.terminal?.handle !== w.resource.terminalHandle || s.terminal.agentWait || s.terminal.orphaned ||
      s.terminalResource.retainedReason !== null || s.terminalResource.releaseState !== "not_requested" ||
      s.terminalResource.terminalHandle !== w.resource.terminalHandle ||
      s.terminalResource.autoReleaseAt !== w.resource.autoReleaseAt ||
      !safeReleaseIds([{ dispatchId, runId, workerState: s.worker.state, dispatchStatus: s.dispatch.status,
        terminalState: s.projection?.resource?.terminalState, projection: s.projection, resource: s.terminalResource }], runId).length) {
    return { ok: false, reason: "WORKER_CHANGED" };
  }
  const reply = runOrcaJson(orcaExe, ["orchestration", "worker-release", "--dispatch", dispatchId,
    "--environment", "local", "--json", "--full"]);
  const after = inspectWorker(orcaExe, w)?.terminalResource;
  if (reply?.ok !== true || reply.result?.dispatchId !== dispatchId ||
      !["released", "already_released"].includes(reply.result.state) ||
      after?.releaseState !== "released" || !after.releaseCompletedAt || after.releaseError) {
    return { ok: false, reason: "RELEASE_UNCONFIRMED" };
  }
  return { ok: true, reason: "RELEASED", archive: after.archive?.status ?? null };
}

const chatCommandCapabilityCache = new Map();

/**
 * Detect whether the target Orca CLI binary exposes a non-destructive `chat archive` or `chat close`
 * subcommand via `orca agent-context --json`. Never uses destructive `delete`.
 */
export function detectOrcaChatCloseCommand(orcaExe, { mockCommands = null } = {}) {
  if (Array.isArray(mockCommands)) {
    return pickChatClosePath(mockCommands);
  }
  const cacheKey = String(orcaExe || "");
  if (chatCommandCapabilityCache.has(cacheKey)) {
    return chatCommandCapabilityCache.get(cacheKey);
  }
  let detected = null;
  try {
    const schema = runOrcaJson(orcaExe, ["agent-context", "--json"], { timeoutMs: 10000 });
    const cmds = schema?.commands ?? schema?.result?.commands ?? [];
    if (Array.isArray(cmds)) {
      detected = pickChatClosePath(cmds);
    }
  } catch {
    detected = null;
  }
  chatCommandCapabilityCache.set(cacheKey, detected);
  return detected;
}

function pickChatClosePath(commands) {
  const paths = new Set();
  for (const c of commands) {
    if (!c) continue;
    const p = Array.isArray(c.path)
      ? c.path.join(" ").toLowerCase()
      : String(c.name || c.command || "").trim().toLowerCase();
    if (p) paths.add(p);
  }
  if (paths.has("chat archive")) return ["chat", "archive"];
  if (paths.has("chat close")) return ["chat", "close"];
  if (paths.has("chat hide")) return ["chat", "hide"];
  if (paths.has("chat collapse")) return ["chat", "collapse"];
  return null;
}

function isHomeWorktree(agent, wtPath, normHome) {
  if (normHome && wtPath === normHome) return true;
  if (String(agent?.workspace || "").trim() === "~") return true;
  return false;
}

/**
 * Match an Orca worktree by CWD without hijacking the user's home-directory (`~`) worktree
 * when `cwd` falls back to `~/.context-baton` or another dot-state directory.
 */
export function matchWorktreeByCwd(
  agents,
  cwd,
  protectedIds = getProtectedIds(),
  { homeDir = os.homedir() } = {}
) {
  const normCwd = normalizePath(cwd);
  if (!normCwd) return { worktreeId: null, matchedAgent: null, skippedProtected: [] };
  const normHome = normalizePath(homeDir);

  const skippedProtected = [];
  const exactMatches = [];
  const prefixMatches = [];

  for (const a of agents) {
    if (!a || !a.worktreeId) continue;
    const wtPath = extractWorktreePath(a.worktreeId);
    if (!wtPath) continue;

    if (wtPath === normCwd) {
      if (isProtectedAgent(a, protectedIds)) {
        skippedProtected.push({
          orcaSessionId: a.orcaSessionId,
          state: a.state,
          reason: protectedIds.has(stripOrcaSessionPrefix(a.orcaSessionId))
            ? "protected_id"
            : "active_state",
        });
      }
      exactMatches.push(a);
    } else if (normCwd.startsWith(wtPath + "/")) {
      // Prevent `~/.context-baton` or arbitrary subpaths under `~` from prefix-hijacking the home worktree.
      if (isHomeWorktree(a, wtPath, normHome)) {
        continue;
      }
      const relSuffix = normCwd.slice(wtPath.length);
      if (DOT_STATE_SEGMENT_RE.test(relSuffix)) {
        continue;
      }
      prefixMatches.push({ agent: a, len: wtPath.length });
    }
  }

  if (exactMatches.length > 0) {
    const safe = exactMatches.find((a) => !isProtectedAgent(a, protectedIds)) || exactMatches[0];
    return { worktreeId: safe.worktreeId, matchedAgent: safe, skippedProtected };
  }

  if (prefixMatches.length > 0) {
    prefixMatches.sort((x, y) => y.len - x.len);
    const topLen = prefixMatches[0].len;
    const best = prefixMatches.filter((m) => m.len === topLen).map((m) => m.agent);
    const uniqueWorktrees = [...new Set(best.map((a) => a.worktreeId))];
    if (uniqueWorktrees.length === 1) {
      const safe = best.find((a) => !isProtectedAgent(a, protectedIds)) || best[0];
      return { worktreeId: uniqueWorktrees[0], matchedAgent: safe, skippedProtected };
    }
  }

  return { worktreeId: null, matchedAgent: null, skippedProtected };
}

function buildPsAgentIndex(worktreePs) {
  const bySessionId = new Map();
  const byPaneKey = new Map();
  for (const wt of Array.isArray(worktreePs) ? worktreePs : []) {
    const wtId = wt?.worktreeId || wt?.id || null;
    for (const a of Array.isArray(wt?.agents) ? wt.agents : []) {
      const sid = stripOrcaSessionPrefix(a?.orcaSessionId || a?.address || "");
      const enriched = { ...a, worktreeId: a.worktreeId || wtId };
      if (sid) bySessionId.set(sid, enriched);
      if (a?.paneKey) byPaneKey.set(String(a.paneKey), enriched);
    }
  }
  return { bySessionId, byPaneKey };
}

function terminalHandles(agent) {
  if (agent?.kind !== "terminal") return [];
  return [agent.terminalHandle, agent.agentTerminalHandle, agent.handle, agent.terminal?.handle]
    .filter(value => typeof value === "string" && value.trim()).map(value => value.trim());
}

function settledSource(agent) {
  return isSettledAgentState(agent.state) && !agent.interrupted && !agent.mainAgent?.interrupted &&
    [agent.mainAgentState, agent.mainAgent?.state, agent.lastTurn?.state].every(s => s == null || isSettledAgentState(s));
}

function extractAgentOutcome(agent, psAgent = null) {
  const raw =
    agent?.outcome ??
    agent?.turnOutcome ??
    agent?.mainAgent?.outcome ??
    psAgent?.mainAgent?.outcome ??
    psAgent?.outcome ??
    null;
  return raw ? String(raw).trim().toLowerCase() : null;
}

/**
 * Fail-closed verification that the successor main session is launched, open, healthy,
 * bound to the expected worktree, and backed by a confirmed handoff receipt.
 */
export function verifySuccessorSession({
  orcaExe = null,
  successorId,
  retiredSessionId = null,
  expectedWorktreeId = null,
  handoffPath = null,
  handoffConfirmed = undefined,
  promptOutcome = null,
  requireHandoffFile = true,
  requireSuccessorIdle = false,
  agents = [],
  worktreePs = [],
} = {}) {
  const cleanSuccessorId = stripOrcaSessionPrefix(successorId || "");
  const cleanRetiredId = stripOrcaSessionPrefix(retiredSessionId || "");

  if (!cleanSuccessorId) {
    return {
      ok: false,
      reason: "MISSING_SUCCESSOR_ID",
      details: { message: "Refusing to release retired session without a confirmed successor session ID." },
    };
  }

  const retired = agents.find(a => cleanRetiredId && stripOrcaSessionPrefix(a.orcaSessionId || a.id) === cleanRetiredId);
  const retiredHandles = terminalHandles(retired);
  if (cleanSuccessorId === cleanRetiredId || retiredHandles.includes(cleanSuccessorId)) {
    return {
      ok: false,
      reason: "SELF_SUPERSESSION_FORBIDDEN",
      details: {
        orcaSessionId: cleanRetiredId,
        supersededBy: cleanSuccessorId,
        message: "Successor session ID matches retired session ID; refusing to close live session.",
      },
    };
  }

  if (handoffConfirmed === false) {
    return {
      ok: false,
      reason: "UNCONFIRMED_HANDOFF_RECEIPT",
      details: { supersededBy: cleanSuccessorId, handoffConfirmed: false },
    };
  }

  if (promptOutcome && UNHEALTHY_PROMPT_OUTCOMES.has(String(promptOutcome).trim().toLowerCase())) {
    return {
      ok: false,
      reason: "UNCONFIRMED_HANDOFF_RECEIPT",
      details: { supersededBy: cleanSuccessorId, promptOutcome },
    };
  }

  if (requireHandoffFile && handoffPath) {
    try {
      const st = fs.statSync(handoffPath);
      if (!st.isFile() || st.size === 0) {
        return {
          ok: false,
          reason: "MISSING_HANDOFF_RECEIPT",
          details: { handoffPath, message: "Handoff file is empty or not a regular file." },
        };
      }
    } catch {
      return {
        ok: false,
        reason: "MISSING_HANDOFF_RECEIPT",
        details: { handoffPath, message: "Handoff artifact does not exist on disk." },
      };
    }
  }

  const psIndex = buildPsAgentIndex(worktreePs);
  // A terminal handle may collide with a session ID. Resolve the full list before trying aliases.
  const sessions = agents.filter(a => stripOrcaSessionPrefix(a?.orcaSessionId || a?.id) === cleanSuccessorId);
  const matches = sessions.length ? sessions : agents.filter(a => terminalHandles(a).includes(cleanSuccessorId));
  if (matches.length > 1) return { ok: false, reason: "AMBIGUOUS_SUCCESSOR" };
  let [found] = matches;

  if (!found && orcaExe) {
    try {
      const showRes = runOrcaJson(
        orcaExe,
        ["agent", "show", "orca_session_id:" + cleanSuccessorId, "--environment", "local", "--json"],
        { timeoutMs: 10000 }
      );
      const places = showRes?.result?.places ?? showRes?.places ?? [];
      if (showRes?.ok === true && Array.isArray(places) && places.length === 1) {
        const id = stripOrcaSessionPrefix(places[0]?.orcaSessionId || showRes?.result?.orcaSessionId);
        if (id !== cleanSuccessorId) return { ok: false, reason: "SUCCESSOR_SESSION_MISMATCH" };
        found = {
          ...places[0],
          orcaSessionId: id,
          kind: places[0]?.kind || showRes?.result?.kind || "chat",
        };
      }
    } catch {
      found = null;
    }
  }

  if (!found) {
    return {
      ok: false,
      reason: "SUCCESSOR_NOT_FOUND",
      details: {
        supersededBy: cleanSuccessorId,
        message: "Successor session is not open or not visible in Orca.",
      },
    };
  }

  const resolvedId = stripOrcaSessionPrefix(found.orcaSessionId || found.id);
  if ((resolvedId && resolvedId === cleanRetiredId) || terminalHandles(found).some(h => retiredHandles.includes(h))) {
    return { ok: false, reason: "SELF_SUPERSESSION_FORBIDDEN" };
  }
  const psAgent = psIndex.bySessionId.get(resolvedId || cleanSuccessorId) || null;
  const state = String(found.state ?? psAgent?.state ?? "").trim().toLowerCase();
  const outcome = extractAgentOutcome(found, psAgent);
  const interrupted = Boolean(found.interrupted || psAgent?.interrupted);

  if (expectedWorktreeId && found.worktreeId) {
    const expWt = normalizeWorktreeIdentity(expectedWorktreeId);
    const curWt = normalizeWorktreeIdentity(found.worktreeId);
    if (expWt && curWt && expWt !== curWt) {
      return {
        ok: false,
        reason: "SUCCESSOR_WORKTREE_MISMATCH",
        details: {
          supersededBy: cleanSuccessorId,
          expectedWorktreeId,
          actualWorktreeId: found.worktreeId,
        },
      };
    }
  }

  if (!state || LAUNCHING_STATES.has(state)) {
    return {
      ok: false,
      reason: "SUCCESSOR_STILL_LAUNCHING",
      details: { supersededBy: cleanSuccessorId, state: state || "unknown" },
    };
  }

  if (UNHEALTHY_STATES.has(state) || outcome === "failure" || outcome === "error" || interrupted) {
    return {
      ok: false,
      reason: "SUCCESSOR_UNHEALTHY",
      details: {
        supersededBy: cleanSuccessorId,
        state,
        outcome,
        interrupted,
      },
    };
  }

  if (requireSuccessorIdle && !SETTLED_STATES.has(state)) {
    return {
      ok: false,
      reason: "SUCCESSOR_NOT_IDLE",
      details: { supersededBy: cleanSuccessorId, state },
    };
  }

  if (state !== "working" && !SETTLED_STATES.has(state)) {
    return {
      ok: false,
      reason: "SUCCESSOR_STATE_AMBIGUOUS",
      details: { supersededBy: cleanSuccessorId, state },
    };
  }

  return {
    ok: true,
    reason: "SUCCESSOR_CONFIRMED_HEALTHY",
    successor: {
      orcaSessionId: resolvedId || null,
      kind: found.kind || "chat",
      state,
      outcome,
      worktreeId: found.worktreeId || null,
      title: found.title || psAgent?.conversationName || null,
    },
  };
}

/**
 * Release/close/archive settled subagents & supervised workers belonging strictly to `retiredSessionId`.
 * Never touches protected IDs, running/streaming/working sessions, or user-retained workers.
 */
export function cleanupSubagentsForSession({
  orcaExe,
  retiredSessionId,
  retiredPaneKey = null,
  runId = null,
  dryRun = false,
  protectedIds = getProtectedIds(),
  agents = [],
  worktreePs = [],
  workers = [],
  chatCloseCmd = null,
} = {}) {
  const cleanParentId = stripOrcaSessionPrefix(retiredSessionId || "");
  if (!cleanParentId) {
    return { released: [], fallbackArchived: [], skipped: [] };
  }

  const released = [];
  const fallbackArchived = [];
  const skipped = [];
  const handledSessionIds = new Set();
  const psIndex = buildPsAgentIndex(worktreePs);

  // Only Orca can atomically honor Keep open or a new turn while closing a managed worker.
  const managedHandles = new Set();
  for (const w of workers) {
    if (!w?.dispatchId) continue;
    const sid = stripOrcaSessionPrefix(w.orcaSessionId || w.sessionId || w.projection?.orcaSessionId);
    if (sid) handledSessionIds.add(sid);
    if (w.agentTerminalHandle) managedHandles.add(w.agentTerminalHandle);
    if (w.resource?.terminalHandle) managedHandles.add(w.resource.terminalHandle);
    const owners = [w.parentSessionId, w.coordinatorSessionId, w.callerSessionId, w.fromSessionId, w.sourceSessionId];
    if (!owners.some(id => stripOrcaSessionPrefix(id) === cleanParentId) && !(runId && w.runId === runId)) continue;
    const reason = w.resource?.retainedReason || w.terminalState === "retained" ? "USER_RETAINED" :
      ACTIVE_STATES.has(w.workerState) || ACTIVE_STATES.has(w.projection?.stage?.activity) ? "ACTIVE_SUBAGENT_STATE" :
      "ORCA_MANAGED_WORKER";
    skipped.push({kind: "orchestration_worker", dispatchId: w.dispatchId, reason});
  }

  // 2. Child agent panes / subagent sessions linked strictly to the retired session
  const parentPs = psIndex.bySessionId.get(cleanParentId) || null;
  const psChildrenIds = new Set(
    (Array.isArray(parentPs?.children) ? parentPs.children : [])
      .map((c) => stripOrcaSessionPrefix(c?.orcaSessionId || c?.address || c?.id || ""))
      .filter(Boolean)
  );
  const effectiveParentPaneKey = retiredPaneKey || parentPs?.paneKey || null;

  const candidateChildren = [];
  const seenChildIds = new Set();

  for (const a of agents) {
    if (!a || typeof a !== "object") continue;
    const cid = stripOrcaSessionPrefix(a.orcaSessionId || a.id || "");
    if (!cid || cid === cleanParentId || handledSessionIds.has(cid) || seenChildIds.has(cid)) continue;

    const psChild = psIndex.bySessionId.get(cid) || null;
    const parentSid = stripOrcaSessionPrefix(
      a.parentSessionId || a.sourceSessionId || psChild?.parentSessionId || ""
    );
    const parentPane = a.parentPaneKey || psChild?.parentPaneKey || null;

    const isChild =
      parentSid === cleanParentId ||
      (effectiveParentPaneKey && parentPane === effectiveParentPaneKey) ||
      psChildrenIds.has(cid);

    if (isChild) {
      seenChildIds.add(cid);
      candidateChildren.push({ agent: a, psChild, cid });
    }
  }

  for (const { agent: child, psChild, cid } of candidateChildren) {
    if (protectedIds.has(cid)) {
      skipped.push({ kind: child.kind || "chat", orcaSessionId: cid, reason: "PROTECTED_SESSION_ID" });
      continue;
    }

    const cState = String(child.state ?? psChild?.state ?? "").trim().toLowerCase();
    if (ACTIVE_STATES.has(cState) || !isSettledAgentState(cState)) {
      skipped.push({
        kind: child.kind || "chat",
        orcaSessionId: cid,
        state: cState || "unknown",
        reason: "ACTIVE_SUBAGENT_STATE",
      });
      continue;
    }

    const cKind = String(child.kind || "chat").trim().toLowerCase();
    if (cKind === "terminal") {
      const handle = sanitizeSingleLine(
        child.terminalHandle || child.handle || (String(child.paneKey || "").startsWith("term_") ? child.paneKey : "")
      );
      if (!handle) {
        skipped.push({ kind: "terminal", orcaSessionId: cid, reason: "MISSING_TERMINAL_HANDLE" });
        continue;
      }
      if (managedHandles.has(handle)) {
        skipped.push({ kind: "terminal_subagent", orcaSessionId: cid, reason: "ORCA_MANAGED_WORKER" });
        continue;
      }
      const args = ["terminal", "close", "--terminal", handle, "--json"];
      if (dryRun) {
        released.push({ kind: "terminal_subagent", orcaSessionId: cid, terminalHandle: handle, dryRun: true, args });
      } else {
        try {
          const res = runOrcaJson(orcaExe, args);
          if (res && res.ok === false) {
            skipped.push({ kind: "terminal_subagent", orcaSessionId: cid, reason: "TERMINAL_CLOSE_FAILED", result: res });
          } else {
            released.push({ kind: "terminal_subagent", orcaSessionId: cid, terminalHandle: handle, args, result: res });
          }
        } catch (err) {
          skipped.push({
            kind: "terminal_subagent",
            orcaSessionId: cid,
            reason: `TERMINAL_CLOSE_ERROR:${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    } else {
      const childTitle = child.title || psChild?.conversationName || cid;
      const archivedChildTitle = formatArchivedTitle(childTitle, null, "next", { isSubagent: true });
      if (chatCloseCmd) {
        const closeArgs = [...chatCloseCmd, "--session", cid, "--json"];
        if (dryRun) {
          released.push({ kind: "chat_subagent", orcaSessionId: cid, dryRun: true, args: closeArgs });
          continue;
        }
        try {
          const closeRes = runOrcaJson(orcaExe, closeArgs);
          if (!(closeRes && closeRes.ok === false)) {
            released.push({ kind: "chat_subagent", orcaSessionId: cid, args: closeArgs, result: closeRes });
            continue;
          }
        } catch {
          // Fall through cleanly to non-destructive archive rename below.
        }
      }

      const renameArgs = ["chat", "rename", "--session", cid, "--name", archivedChildTitle, "--json"];
      if (dryRun) {
        fallbackArchived.push({
          kind: "chat_subagent",
          orcaSessionId: cid,
          renamedTitle: archivedChildTitle,
          cliGap: ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE.code,
          dryRun: true,
          args: renameArgs,
        });
      } else {
        try {
          const renRes = runOrcaJson(orcaExe, renameArgs);
          fallbackArchived.push({
            kind: "chat_subagent",
            orcaSessionId: cid,
            renamedTitle: archivedChildTitle,
            cliGap: ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE.code,
            args: renameArgs,
            ok: !(renRes && renRes.ok === false),
            result: renRes,
          });
        } catch (err) {
          skipped.push({
            kind: "chat_subagent",
            orcaSessionId: cid,
            reason: `CHAT_RENAME_ERROR:${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }
  }

  return { released, fallbackArchived, skipped };
}

// The agent list may be truncated and a worktree can host several unrelated chats.
function sourcePlaces(flags, sessionId) {
  if (flags.mockAgentsFile) {
    return listOrcaAgents(flags.orcaExe, flags.mockAgentsFile)
      .filter((a) => stripOrcaSessionPrefix(a.orcaSessionId) === sessionId);
  }
  const show = runOrcaJson(flags.orcaExe, [
    "agent", "show", "orca_session_id:" + sessionId, "--environment", "local", "--json",
  ], { timeoutMs: 10000 });
  const places = show?.result?.places;
  if (!show?.ok || !Array.isArray(places)) throw new Error("SOURCE_LOOKUP_FAILED");
  return places;
}

function handleOnRollover({ target, summary, flags, protectedIds }) {
  const handoffPath = sanitizeSingleLine(target || flags.handoff || summary.handoffPath || "");
  if (!handoffPath) {
    return {
      exitCode: 1,
      payload: { ok: false, mode: "on-rollover", error: "MISSING_HANDOFF_PATH" },
    };
  }

  const cwd = flags.cwd || summary.cwd || process.cwd();
  const resolvedHandoffPath = path.isAbsolute(handoffPath) ? handoffPath : path.resolve(cwd, handoffPath);

  if (!flags.dryRun && !flags.skipHandoffFileCheck) {
    try {
      const st = fs.statSync(resolvedHandoffPath);
      if (!st.isFile() || st.size === 0) {
        return {
          exitCode: 1,
          payload: {
            ok: false,
            mode: "on-rollover",
            handoffConfirmed: false,
            error: "MISSING_HANDOFF_ARTIFACT",
            handoffPath: resolvedHandoffPath,
          },
        };
      }
    } catch {
      return {
        exitCode: 1,
        payload: {
          ok: false,
          mode: "on-rollover",
          handoffConfirmed: false,
          error: "MISSING_HANDOFF_ARTIFACT",
          handoffPath: resolvedHandoffPath,
        },
      };
    }
  }

  const refuse = (error) => ({
    exitCode: flags.dryRun ? 0 : 1,
    payload: { ok: false, dryRun: flags.dryRun, mode: "on-rollover", handoffConfirmed: false, error },
  });
  const sessionId = stripOrcaSessionPrefix(summary.orcaSessionId || summary.sessionId || flags.session);
  if (!sessionId) return refuse("MISSING_SOURCE_SESSION");
  if (flags.session && stripOrcaSessionPrefix(flags.session) !== sessionId) return refuse("SOURCE_SESSION_MISMATCH");
  if (protectedIds.has(sessionId)) return refuse("PROTECTED_SOURCE_SESSION");
  let places;
  try {
    places = sourcePlaces(flags, sessionId);
  } catch {
    return refuse("SOURCE_LOOKUP_FAILED");
  }
  if (!places.length) return refuse("SOURCE_SESSION_NOT_FOUND");
  if (places.length !== 1) return refuse("AMBIGUOUS_SOURCE_SESSION");
  const [matchedAgent] = places;
  if (isRetiredSessionTitle(matchedAgent.title)) return refuse("SOURCE_RETIRED");
  if (stripOrcaSessionPrefix(matchedAgent?.orcaSessionId) !== sessionId) return refuse("SOURCE_SESSION_MISMATCH");
  if ((matchedAgent.hostId && matchedAgent.hostId !== "local") || !settledSource(matchedAgent) ||
      [matchedAgent.outcome, matchedAgent.turnOutcome, matchedAgent.mainAgent?.outcome, matchedAgent.lastTurn?.outcome]
        .some(outcome => outcome != null && !/^(success|completed|done)$/i.test(outcome))) return refuse("SOURCE_NOT_SETTLED");

  const { worktreeId, kind, agent } = matchedAgent;
  const root = extractWorktreePath(worktreeId);
  const dir = normalizePath(path.resolve(cwd));
  if (summary.worktreeIdHash != null && (typeof worktreeId !== "string" ||
      createHash("sha256").update(worktreeId).digest("hex") !== summary.worktreeIdHash)) {
    return refuse("SOURCE_WORKTREE_MISMATCH");
  }
  if (!worktreeId || (root && dir !== root && !dir.startsWith(root + "/")) || [flags.worktree, summary.worktreeId].some((wt) =>
    wt && normalizeWorktreeIdentity(wt) !== normalizeWorktreeIdentity(worktreeId)
  )) return refuse("SOURCE_WORKTREE_MISMATCH");
  if (!["chat", "terminal"].includes(kind) || [flags.kind, summary.kind].some((k) => k && k !== kind)) {
    return refuse("SOURCE_SURFACE_MISMATCH");
  }
  if (typeof agent !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(agent)) return refuse("INVALID_SOURCE_AGENT");
  const driver = normalizeDriver(agent);
  if ([flags.agent, summary.driver, summary.agent].some((d) => d && normalizeDriver(d) !== driver)) {
    return refuse("SOURCE_AGENT_MISMATCH");
  }
  const model = summary.model;
  const effort = summary.effort ?? summary.reasoningEffort;
  if (typeof model !== "string" || !model || /^-|[\s\x00-\x1f\x7f]/u.test(model)) return refuse("INVALID_SOURCE_MODEL");
  if (matchedAgent.model != null && matchedAgent.model !== model) return refuse("SOURCE_MODEL_MISMATCH");
  // Some providers encode the effort in the model selector itself.
  const embeddedEffort =
    (driver === "antigravity" && /[-:](none|minimal|low|medium|high|xhigh|max)$/i.exec(model)?.[1]) ||
    (["opencode", "opencode2"].includes(driver) ? /#([^#]*)$/.exec(model)?.[1] : undefined);
  if ([effort, embeddedEffort].some(value => value != null &&
      (typeof value !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(value)))) {
    return refuse("INVALID_SOURCE_EFFORT");
  }
  if (!effort && !embeddedEffort) return refuse("MISSING_SOURCE_EFFORT");
  if ([summary.reasoningEffort, matchedAgent.effort, matchedAgent.reasoningEffort, embeddedEffort]
    .some(value => value && String(value).toLowerCase() !== (effort ?? embeddedEffort).toLowerCase())) {
    return refuse("SOURCE_EFFORT_MISMATCH");
  }
  const prompt = sanitizeSingleLine(`Continue from ${handoffPath}`);

  const args = [
    "agent",
    "launch",
    "--environment",
    "local",
    "--agent",
    driver,
    "--surface",
    kind,
    "--model",
    model,
    ...(embeddedEffort ? [] : ["--effort", effort]),
    "--worktree",
    formatWorktreeArg(worktreeId),
    "--prompt",
    prompt,
    "--focus",
    "--json",
  ];

  const sourceTitle = flags.title || summary.title || matchedAgent?.title || "";
  const titleStyle = flags.legacyTitle ? "legacy" : "clean";
  const successorTitle = sourceTitle
    ? formatSuccessorTitle(sourceTitle, summary.generation, { style: titleStyle })
    : null;
  const projectLabel = flags.renameProject
    ? ensureProjectDisplayName(flags.orcaExe, worktreeId, { dryRun: flags.dryRun })
    : { checked: false, updated: false, reason: "OPT_IN_DISABLED" };

  if (flags.dryRun) {
    return {
      exitCode: 0,
      payload: {
        ok: true,
        dryRun: true,
        mode: "on-rollover",
        supersededBy: null,
        handoffConfirmed: false,
        successorTitle,
        titleStyle,
        projectLabel,
        worktreeId,
        driver,
        cwd,
        handoffPath,
        prompt,
        command: flags.orcaExe,
        args,
        renameArgs: successorTitle
          ? ["chat", "rename", "--session", "<new-session-id>", "--name", successorTitle, "--json"]
          : null,
      },
    };
  }

  // Honor old directory-local claims before reserving the source across entrypoints.
  try {
    if (memoryStatus(os.freemem(), os.totalmem()).paused) return refuse("ROTATION_GUARD_BLOCKED");
    const key = createHash("sha256").update(sessionId).digest("hex");
    const root = path.join(os.homedir(), ".orca", "handoffs");
    if (fs.existsSync(path.join(path.dirname(resolvedHandoffPath), ".orca-launch-" + key)) ||
        readRotationHistory(root).some(row => stripOrcaSessionPrefix(row.oldSessionId) === sessionId)) {
      return refuse("DUPLICATE_ROLLOVER_CLAIM");
    }
    claimOrcaLaunch(root, sessionId);
  } catch (err) {
    return refuse(err.code === "EEXIST" ? "DUPLICATE_ROLLOVER_CLAIM" : "ROTATION_GUARD_BLOCKED");
  }
  let result;
  try {
    result = runOrcaJson(flags.orcaExe, args);
  } catch {
    return refuse("ORCA_LAUNCH_FAILED");
  }
  const launch = extractLaunchOutcome(result);
  const supersededBy = launch.surfaceKind === "terminal" ? launch.terminalHandle : launch.orcaSessionId;
  if (supersededBy && launch.surfaceKind !== kind) return refuse("SUCCESSOR_SURFACE_MISMATCH");
  if (launch.orcaSessionId === sessionId || stripOrcaSessionPrefix(supersededBy) === sessionId ||
      terminalHandles(matchedAgent).includes(supersededBy) || protectedIds.has(supersededBy) ||
      protectedIds.has(launch.orcaSessionId)) return refuse("INVALID_SUCCESSOR_SESSION");
  if (launch.worktreeId && normalizeWorktreeIdentity(worktreeId) !== normalizeWorktreeIdentity(launch.worktreeId)) {
    return refuse("SUCCESSOR_WORKTREE_MISMATCH");
  }
  const launchOk = result?.ok === true && Boolean(supersededBy) && launch.promptHealthy;

  if (!launchOk) {
    const errCode =
      result && result.ok === false
        ? "ORCA_LAUNCH_FAILED"
        : !supersededBy
          ? "MISSING_LAUNCHED_SESSION_ID"
          : "SUCCESSOR_PROMPT_UNCONFIRMED";
    return {
      exitCode: 1,
      payload: {
        ok: false,
        dryRun: false,
        mode: "on-rollover",
        error: errCode,
        supersededBy,
        handoffConfirmed: false,
        promptOutcome: launch.promptOutcome,
        worktreeId,
        driver,
        cwd,
        handoffPath,
        command: flags.orcaExe,
        args,
        result,
      },
    };
  }

  let renamedSuccessor = false;
  if (launch.orcaSessionId && successorTitle && launch.surfaceKind !== "terminal") {
    try {
      const renRes = runOrcaJson(flags.orcaExe, [
        "chat",
        "rename",
        "--session",
        launch.orcaSessionId,
        "--name",
        successorTitle,
        "--json",
      ]);
      renamedSuccessor = !(renRes && renRes.ok === false);
    } catch {
      renamedSuccessor = false;
    }
  } else if (launch.terminalHandle && successorTitle && launch.surfaceKind === "terminal") {
    try {
      const renRes = runOrcaJson(flags.orcaExe, [
        "terminal",
        "rename",
        "--terminal",
        launch.terminalHandle,
        "--title",
        successorTitle,
        "--json",
      ]);
      renamedSuccessor = !(renRes && renRes.ok === false);
    } catch {
      renamedSuccessor = false;
    }
  }

  return {
    exitCode: 0,
    payload: {
      ok: true,
      dryRun: false,
      mode: "on-rollover",
      supersededBy,
      orcaSessionId: launch.orcaSessionId,
      terminalHandle: launch.terminalHandle,
      surfaceKind: launch.surfaceKind,
      operationId: launch.operationId,
      promptOutcome: launch.promptOutcome,
      handoffConfirmed: true,
      successorHealthy: true,
      successorTitle,
      titleStyle,
      renamedSuccessor,
      projectLabel,
      worktreeId: launch.worktreeId || worktreeId,
      driver,
      cwd,
      handoffPath,
      prompt,
      command: flags.orcaExe,
      args,
      result,
    },
  };
}

function handleArchiveOld({ target, summary, flags, protectedIds }) {
  const sessionId = stripOrcaSessionPrefix(
    sanitizeSingleLine(flags.session || summary.orcaSessionId || target || "")
  );
  if (!sessionId && !flags.terminal && !summary.terminalHandle) {
    return {
      exitCode: 1,
      payload: { ok: false, mode: "archive-old", error: "MISSING_SESSION_ID" },
    };
  }

  if (sessionId && protectedIds.has(sessionId)) {
    return {
      exitCode: 0,
      payload: {
        ok: false,
        skipped: true,
        dryRun: flags.dryRun,
        mode: "archive-old",
        reason: "PROTECTED_SESSION_ID",
        orcaSessionId: sessionId,
      },
    };
  }

  const agents = listOrcaAgents(flags.orcaExe, flags.mockAgentsFile);
  const worktreePs = listOrcaWorktreePs(flags.orcaExe, flags.mockWorktreePsFile);
  const psIndex = buildPsAgentIndex(worktreePs);

  const matched = sessionId
    ? agents.find((a) => stripOrcaSessionPrefix(a?.orcaSessionId || a?.id || "") === sessionId) || null
    : null;

  if (sessionId && !matched) {
    return {
      exitCode: 0,
      payload: {
        ok: false,
        skipped: true,
        dryRun: flags.dryRun,
        mode: "archive-old",
        reason: "ORCA_SESSION_NOT_FOUND",
        orcaSessionId: sessionId,
      },
    };
  }

  if (matched) {
    if (protectedIds.has(stripOrcaSessionPrefix(matched.orcaSessionId))) {
      return {
        exitCode: 0,
        payload: {
          ok: false,
          skipped: true,
          dryRun: flags.dryRun,
          mode: "archive-old",
          reason: "PROTECTED_SESSION_ID",
          orcaSessionId: stripOrcaSessionPrefix(matched.orcaSessionId),
          state: matched.state,
        },
      };
    }
    if (!settledSource(matched)) {
      return {
        exitCode: 0,
        payload: {
          ok: false,
          skipped: true,
          dryRun: flags.dryRun,
          mode: "archive-old",
          reason: "ACTIVE_SESSION_STATE",
          orcaSessionId: stripOrcaSessionPrefix(matched.orcaSessionId),
          state: matched.state || "unknown",
        },
      };
    }
  }

  // Strict fail-closed gate: NEVER release/close a retired session unless a distinct successor
  // main session is confirmed launched, healthy, in the matching worktree, with a valid handoff receipt.
  const supersededBy = stripOrcaSessionPrefix(
    sanitizeSingleLine(
      flags.supersededBy ||
        summary.supersededBy ||
        process.env.CONTEXT_BATON_SUPERSEDED_BY ||
        ""
    )
  );
  const handoffPath = sanitizeSingleLine(
    flags.handoff || summary.handoffPath || process.env.CONTEXT_BATON_HANDOFF_PATH || ""
  );
  const expectedWorktreeId = flags.worktree || summary.worktreeId || matched?.worktreeId || null;

  const successorCheck = verifySuccessorSession({
    orcaExe: flags.mockAgentsFile ? null : flags.orcaExe,
    successorId: supersededBy,
    retiredSessionId: sessionId,
    expectedWorktreeId,
    handoffPath: handoffPath || null,
    handoffConfirmed: summary.handoffConfirmed,
    promptOutcome: summary.promptOutcome ?? null,
    requireHandoffFile: Boolean(handoffPath) && !flags.skipHandoffFileCheck,
    requireSuccessorIdle: flags.requireSuccessorIdle,
    agents,
    worktreePs,
  });

  if (!successorCheck.ok) {
    return {
      exitCode: 0,
      payload: {
        ok: false,
        skipped: true,
        failClosed: true,
        dryRun: flags.dryRun,
        mode: "archive-old",
        reason: successorCheck.reason,
        orcaSessionId: sessionId || null,
        supersededBy: supersededBy || null,
        details: successorCheck.details,
      },
    };
  }

  const kind = String(flags.kind || summary.kind || matched?.kind || "chat")
    .trim()
    .toLowerCase();
  const workers = listOrcaWorkers(flags.orcaExe, flags.mockWorkersFile);
  const managed = workers.some(w =>
    (sessionId && stripOrcaSessionPrefix(w.orcaSessionId || w.sessionId || w.projection?.orcaSessionId) === sessionId) ||
    [w.agentTerminalHandle, w.resource?.terminalHandle].some(handle => handle &&
      [matched?.paneKey, matched?.terminalHandle, matched?.handle, flags.terminal, summary.terminalHandle].includes(handle)));
  if (managed) {
    return { exitCode: 0, payload: {ok: false, skipped: true, mode: "archive-old", reason: "ORCA_MANAGED_WORKER"} };
  }
  const chatCloseCmd = kind === "chat" || flags.cleanupSubagents
    ? detectOrcaChatCloseCommand(flags.orcaExe)
    : null;

  let args = null;
  let primaryAction = null;
  let meta = {};
  let cliGaps = [];

  if (kind === "terminal") {
    const handle = sanitizeSingleLine(
      flags.terminal ||
        summary.terminalHandle ||
        terminalHandles(matched)[0]
    );
    if (handle && (!matched || matched.kind !== "terminal" || !terminalHandles(matched).includes(handle))) {
      return { exitCode: 0, payload: { ok: false, skipped: true, reason: "SOURCE_TERMINAL_MISMATCH" } };
    }
    if (!handle) {
      return {
        exitCode: flags.dryRun ? 0 : 1,
        payload: {
          ok: false,
          skipped: true,
          failClosed: true,
          dryRun: flags.dryRun,
          mode: "archive-old",
          kind: "terminal",
          reason: "MISSING_TERMINAL_HANDLE",
          error: "MISSING_TERMINAL_HANDLE",
          orcaSessionId: sessionId || null,
        },
      };
    }
    primaryAction = "terminal_close";
    args = ["terminal", "close", "--terminal", handle, "--json"];
    meta = { orcaSessionId: sessionId || null, terminalHandle: handle };
  } else {
    const psMatched = psIndex.bySessionId.get(sessionId) || null;
    const turnOutcome = extractAgentOutcome(matched, psMatched);
    const failedBadgeStuck = turnOutcome === "failure";

    const baseTitle = flags.title || summary.title || matched?.title || psMatched?.conversationName || sessionId;
    const renamedTitle = formatArchivedTitle(baseTitle, summary.generation, flags.nextGen);

    if (chatCloseCmd) {
      primaryAction = "chat_close";
      args = [...chatCloseCmd, "--session", sessionId, "--json"];
      meta = { orcaSessionId: sessionId, renamedTitle, failedBadgeStuck };
    } else {
      primaryAction = "chat_rename_fallback";
      args = ["chat", "rename", "--session", sessionId, "--name", renamedTitle, "--json"];
      cliGaps.push(ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE);
      if (failedBadgeStuck) {
        cliGaps.push(ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE);
      }
      meta = {
        orcaSessionId: sessionId,
        renamedTitle,
        fallbackUsed: true,
        failedBadgeStuck,
      };
    }
  }

  let result = null;
  let primaryOk = true;

  if (!flags.dryRun) {
    try {
      result = runOrcaJson(flags.orcaExe, args);
      primaryOk = !(result && result.ok === false);
    } catch (err) {
      primaryOk = false;
      result = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    // If an advertised `chat close`/`chat archive` command failed at runtime, fall back cleanly to `orca chat rename`.
    if (!primaryOk && primaryAction === "chat_close") {
      const fallbackArgs = ["chat", "rename", "--session", sessionId, "--name", meta.renamedTitle, "--json"];
      const fallbackRes = runOrcaJson(flags.orcaExe, fallbackArgs);
      primaryOk = !(fallbackRes && fallbackRes.ok === false);
      primaryAction = "chat_rename_fallback";
      args = fallbackArgs;
      result = fallbackRes;
      meta.fallbackUsed = true;
      cliGaps.push(ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE);
      if (meta.failedBadgeStuck) {
        cliGaps.push(ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE);
      }
    }
  }

  const subagentCleanup =
    flags.cleanupSubagents && sessionId && primaryOk
      ? cleanupSubagentsForSession({
          orcaExe: flags.orcaExe,
          retiredSessionId: sessionId,
          retiredPaneKey: matched?.paneKey || null,
          runId: flags.runId || summary.runId || null,
          dryRun: flags.dryRun,
          protectedIds,
          agents,
          worktreePs,
          workers,
          chatCloseCmd,
        })
      : { released: [], fallbackArchived: [], skipped: [] };

  return {
    exitCode: primaryOk ? 0 : 1,
    payload: {
      ok: primaryOk,
      dryRun: flags.dryRun,
      mode: "archive-old",
      kind,
      primaryAction,
      supersededBy: successorCheck.successor.orcaSessionId,
      successorVerification: successorCheck,
      ...meta,
      cliGaps: cliGaps.map((g) => g.code),
      cliGapDetails: cliGaps,
      subagents: subagentCleanup,
      command: flags.orcaExe,
      args,
      ...(flags.dryRun ? {} : { result }),
    },
  };
}

function matchesWorktreeSelector(entry, selector) {
  const sel = sanitizeSingleLine(selector || "").replace(/^id:/i, "").toLowerCase();
  if (!sel) return true;
  const fields = [
    entry.worktreeId,
    entry.workspace,
    entry.displayName,
    entry.repo,
    entry.path,
    extractWorktreePath(entry.worktreeId),
  ]
    .map((v) => String(v || "").trim().toLowerCase())
    .filter(Boolean);

  return fields.some((f) => f === sel || f.includes(sel) || normalizePath(f) === normalizePath(sel));
}

/**
 * Read-only dry-run preview showing which retired (`[已完结-可关]` / `[已归档]` / `[DONE]`) sessions
 * and stuck `Failed` badges exist in a target Orca worktree without mutating any live session.
 */
function handlePreviewCleanup({ target, flags, protectedIds }) {
  const selector = sanitizeSingleLine(flags.worktree || target || "");
  const agents = listOrcaAgents(flags.orcaExe, flags.mockAgentsFile);
  const worktreePs = listOrcaWorktreePs(flags.orcaExe, flags.mockWorktreePsFile);
  const psIndex = buildPsAgentIndex(worktreePs);
  const chatCloseCmd = detectOrcaChatCloseCommand(flags.orcaExe);

  const matchingAgents = agents.filter((a) => matchesWorktreeSelector(a, selector));
  if (matchingAgents.length === 0) {
    return {
      exitCode: 0,
      payload: {
        ok: true,
        dryRun: true,
        mode: "preview-cleanup",
        selector: selector || null,
        totalSessions: 0,
        liveMainSessions: [],
        wouldArchiveOrClose: [],
        skippedProtectedOrActive: [],
        failedBadgeSources: [],
        cliGaps: chatCloseCmd
          ? [ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE.code]
          : [
              ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE.code,
              ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE.code,
            ],
      },
    };
  }

  // Sort oldest -> newest by updatedAt so newest unmarked session is easy to spot.
  const sorted = [...matchingAgents].sort(
    (a, b) => Number(a.updatedAt || 0) - Number(b.updatedAt || 0)
  );

  const liveMainSessions = [];
  const wouldArchiveOrClose = [];
  const skippedProtectedOrActive = [];
  const failedBadgeSources = [];

  for (const a of sorted) {
    const sid = stripOrcaSessionPrefix(a.orcaSessionId || a.id || "");
    const psAgent = psIndex.bySessionId.get(sid) || null;
    const state = String(a.state ?? psAgent?.state ?? "").trim().toLowerCase();
    const outcome = extractAgentOutcome(a, psAgent);
    const title = sanitizeSingleLine(a.title || psAgent?.conversationName || sid);
    const kind = String(a.kind || "chat").trim().toLowerCase();
    const causesFailedBadge = outcome === "failure";

    if (causesFailedBadge) {
      failedBadgeSources.push({
        orcaSessionId: sid,
        agent: a.agent || psAgent?.agentType || null,
        kind,
        state,
        outcome,
        title,
        updatedAt: a.updatedAt || psAgent?.updatedAt || null,
      });
    }

    if (sid && protectedIds.has(sid)) {
      skippedProtectedOrActive.push({
        orcaSessionId: sid,
        agent: a.agent || null,
        kind,
        state,
        outcome,
        title,
        reason: "PROTECTED_SESSION_ID",
      });
      continue;
    }

    if (ACTIVE_STATES.has(state) || !isSettledAgentState(state)) {
      skippedProtectedOrActive.push({
        orcaSessionId: sid,
        agent: a.agent || null,
        kind,
        state: state || "unknown",
        outcome,
        title,
        reason: "ACTIVE_SESSION_STATE",
      });
      liveMainSessions.push({
        orcaSessionId: sid,
        agent: a.agent || null,
        kind,
        state: state || "unknown",
        title,
        cleanTitle: formatSuccessorTitle(title),
      });
      continue;
    }

    if (!isRetiredSessionTitle(title)) {
      liveMainSessions.push({
        orcaSessionId: sid,
        agent: a.agent || null,
        kind,
        state,
        outcome,
        title,
        cleanTitle: formatSuccessorTitle(title),
      });
      continue;
    }

    const cleanArchivedTitle = formatArchivedTitle(title);
    const plannedAction =
      kind === "terminal"
        ? "terminal_close"
        : chatCloseCmd
          ? "chat_close"
          : "chat_rename_fallback";
    const plannedArgs =
      kind === "terminal"
        ? ["terminal", "close", "--terminal", String(a.terminalHandle || a.handle || "<handle>"), "--tab", "--json"]
        : chatCloseCmd
          ? [...chatCloseCmd, "--session", sid, "--json"]
          : ["chat", "rename", "--session", sid, "--name", cleanArchivedTitle, "--json"];

    wouldArchiveOrClose.push({
      orcaSessionId: sid,
      agent: a.agent || psAgent?.agentType || null,
      kind,
      state,
      outcome,
      causesWorkspaceFailedBadge: causesFailedBadge,
      currentTitle: title,
      cleanArchivedTitle,
      plannedAction,
      plannedArgs,
      cliGaps:
        kind === "chat" && !chatCloseCmd
          ? [
              ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE.code,
              ...(causesFailedBadge ? [ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE.code] : []),
            ]
          : [],
    });
  }

  const sample = sorted[sorted.length - 1];
  const liveMainPresent = liveMainSessions.length > 0;

  return {
    exitCode: 0,
    payload: {
      ok: true,
      dryRun: true,
      mode: "preview-cleanup",
      selector: selector || null,
      worktreeId: sample?.worktreeId || null,
      workspace: sample?.workspace || null,
      repo: sample?.repo || null,
      totalSessions: sorted.length,
      liveMainPresent,
      failClosedAutoReleaseAllowed: liveMainPresent,
      failClosedReason: liveMainPresent
        ? "LIVE_MAIN_CONFIRMED"
        : "NO_UNMARKED_LIVE_MAIN_SESSION_IN_WORKTREE",
      liveMainSessions,
      wouldArchiveOrCloseCount: wouldArchiveOrClose.length,
      wouldArchiveOrClose,
      skippedProtectedOrActive,
      failedBadgeSources,
      cliGapDetails: chatCloseCmd
        ? [ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE]
        : [ORCA_CLI_GAPS.CHAT_CLOSE_UNAVAILABLE, ORCA_CLI_GAPS.CHAT_DISMISS_FAILURE_UNAVAILABLE],
    },
  };
}

export function main(argv = process.argv.slice(2)) {
  const { mode, target, summaryRaw, flags } = parseArgs(argv);
  if (flags.help || !mode) {
    process.stdout.write(
      [
        "Usage:",
        "  orca-rollover-hook.mjs on-rollover <handoffPath> [summaryJson] [--dry-run] [--cwd <dir>] [--agent <id>] [--worktree <id>] [--rename-project] [--legacy-title]",
        "  orca-rollover-hook.mjs archive-old <sessionId> [summaryJson] [--dry-run] [--superseded-by <id>] [--handoff <path>] [--kind chat|terminal] [--session <id>] [--terminal <handle>] [--title <title>] [--next-gen <label>] [--require-successor-idle] [--no-subagent-cleanup]",
        "  orca-rollover-hook.mjs preview-cleanup [worktreeSelector] [--worktree <selector>]",
        "",
        "Fail-closed guarantees:",
        "  - on-rollover requires a local Orca session ID, model and effort in the summary. A model with an explicit level can omit effort.",
        "  - Preserves session history/tombstones (never calls destructive session delete).",
        "  - Refuses to release a retired session unless a distinct successor is confirmed launched & healthy.",
        "  - Never touches DEFAULT_PROTECTED_SESSION_IDS or running/streaming/working sessions or subagents.",
        "",
      ].join("\n")
    );
    return flags.help ? 0 : 1;
  }

  const summary = readSummary(summaryRaw);
  const protectedIds = getProtectedIds();

  let out;
  if (mode === "on-rollover") {
    out = handleOnRollover({ target, summary, flags, protectedIds });
  } else if (mode === "archive-old") {
    out = handleArchiveOld({ target, summary, flags, protectedIds });
  } else if (mode === "preview-cleanup" || mode === "cleanup-worktree") {
    out = handlePreviewCleanup({ target, flags: { ...flags, dryRun: true }, protectedIds });
  } else {
    out = {
      exitCode: 1,
      payload: { ok: false, error: `UNKNOWN_MODE:${mode}` },
    };
  }

  process.stdout.write(`${JSON.stringify(out.payload)}\n`);
  return out.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`
    );
    process.exitCode = 1;
  }
}
