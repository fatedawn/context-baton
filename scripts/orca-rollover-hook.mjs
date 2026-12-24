#!/usr/bin/env node
/**
 * orca-rollover-hook.mjs
 *
 * Real Orca rollover hook for context-baton (zero runtime dependencies).
 *
 * Modes:
 *   node scripts/orca-rollover-hook.mjs on-rollover <handoffPath> [summaryJson] [--dry-run] [--cwd <dir>] [--agent <id>] [--worktree <id>]
 *   node scripts/orca-rollover-hook.mjs archive-old <sessionId> [summaryJson] [--dry-run] [--kind chat|terminal] [--session <orcaSessionId>] [--terminal <handle>] [--title <title>] [--next-gen <label>]
 *
 * Safety rules:
 *   - NEVER kills, renames, or closes protected session IDs (0d7d7028-fffb-4d33-b7b6-c5fa6fecfede by default).
 *   - NEVER kills, renames, or closes any session in state "running" or "streaming".
 *   - In archive-old, refuses to guess a different Orca session when no exact orcaSessionId matches.
 *   - Supports --dry-run (or CONTEXT_BATON_ORCA_DRY_RUN=1) for safe smoke testing without mutating Orca.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const DEFAULT_ORCA_EXE =
  "C:\\Users\\Administrator\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe";

export const DEFAULT_PROTECTED_SESSION_IDS = Object.freeze([
  "0d7d7028-fffb-4d33-b7b6-c5fa6fecfede",
]);

export const ACTIVE_STATES = new Set(["running", "streaming"]);

function getProtectedIds() {
  const ids = new Set(DEFAULT_PROTECTED_SESSION_IDS);
  const extra = String(process.env.ORCA_PROTECTED_SESSION_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of extra) ids.add(id);
  return ids;
}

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

export function normalizeDriver(driver) {
  const d = String(driver || "").trim().toLowerCase();
  if (!d) return "codex";
  if (d === "agy") return "antigravity";
  return d;
}

export function isProtectedAgent(agent, protectedIds = getProtectedIds()) {
  if (!agent || typeof agent !== "object") return false;
  const sid = String(agent.orcaSessionId || agent.id || "").trim();
  if (sid && protectedIds.has(sid)) return true;
  const state = String(agent.state || "").trim().toLowerCase();
  if (ACTIVE_STATES.has(state)) return true;
  return false;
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

  // Strip stacked role/status prefixes cleanly to avoid "[已完结] [已完结]" duplicates.
  while (true) {
    const mGen = base.match(/^\[接(\d+)\]\s*/);
    if (mGen) {
      if (detectedGen === null) detectedGen = Number(mGen[1]);
      base = base.slice(mGen[0].length);
      continue;
    }
    const mDone = base.match(/^\[(?:已完结(?:-可关|->[^\]]*)?|DONE(?:\s*->[^\]]*)?|主|子|待确认)\]\s*/i);
    if (mDone) {
      base = base.slice(mDone[0].length);
      continue;
    }
    break;
  }

  const mVer = base.match(/\bv(\d+)\s*$/i);
  if (detectedGen === null && mVer) {
    detectedGen = Number(mVer[1]);
  }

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
    currentGen,
    nextGen: currentGen + 1,
    hasVersionSuffix: Boolean(mVer),
  };
}

export function formatArchivedTitle(title, generation = null, nextGenLabel = "next") {
  const raw = sanitizeSingleLine(title || "session") || "session";
  if (/^\[已完结->/.test(raw)) return raw;
  const { base, nextGen } = parseSessionTitleMeta(raw, generation);
  const label = sanitizeSingleLine(nextGenLabel || "");
  const useCustom = label && label.toLowerCase() !== "next" && generation === null;
  const tag = useCustom ? `[已完结->${label}]` : `[已完结->接${nextGen}]`;
  return `${tag} ${base}`;
}

export function formatSuccessorTitle(title, generation = null) {
  const { base, nextGen, hasVersionSuffix } = parseSessionTitleMeta(title, generation);
  const nextBase = hasVersionSuffix
    ? base.replace(/\bv(\d+)\s*$/i, `v${nextGen}`)
    : `${base} v${nextGen}`;
  return `[接${nextGen}] ${nextBase}`;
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
    orcaExe: process.env.ORCA_EXE || DEFAULT_ORCA_EXE,
    cwd: null,
    agent: null,
    worktree: null,
    session: null,
    terminal: null,
    kind: null,
    title: null,
    nextGen: "next",
    mockAgentsFile: null,
    help: false,
  };
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") {
      flags.dryRun = true;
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

function listOrcaAgents(orcaExe, mockAgentsFile = null) {
  let raw = "";
  if (mockAgentsFile) {
    raw = fs.readFileSync(mockAgentsFile, "utf8");
  } else {
    raw = execFileSync(orcaExe, ["agent", "list", "--json"], {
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

function matchWorktreeByCwd(agents, cwd, protectedIds) {
  const normCwd = normalizePath(cwd);
  if (!normCwd) return { worktreeId: null, matchedAgent: null, skippedProtected: [] };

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
          reason: protectedIds.has(a.orcaSessionId) ? "protected_id" : "active_state",
        });
      }
      exactMatches.push(a);
    } else if (normCwd.startsWith(wtPath + "/")) {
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

function runOrcaJson(orcaExe, args) {
  const stdout = execFileSync(orcaExe, args, {
    encoding: "utf8",
    timeout: 30000,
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

function handleOnRollover({ target, summary, flags, protectedIds }) {
  const handoffPath = sanitizeSingleLine(target || summary.handoffPath || "");
  if (!handoffPath) {
    return {
      exitCode: 1,
      payload: { ok: false, mode: "on-rollover", error: "MISSING_HANDOFF_PATH" },
    };
  }

  const cwd = flags.cwd || summary.cwd || process.cwd();
  const agents = listOrcaAgents(flags.orcaExe, flags.mockAgentsFile);
  const { worktreeId: matchedWorktreeId, matchedAgent, skippedProtected } =
    matchWorktreeByCwd(agents, cwd, protectedIds);

  const worktreeId = flags.worktree || summary.worktreeId || matchedWorktreeId || null;
  const driver = normalizeDriver(
    flags.agent || summary.driver || summary.agent || matchedAgent?.agent || "codex"
  );
  const prompt = sanitizeSingleLine(`Continue from ${handoffPath}`);

  if (!worktreeId) {
    return {
      exitCode: flags.dryRun ? 0 : 1,
      payload: {
        ok: false,
        dryRun: flags.dryRun,
        mode: "on-rollover",
        error: "WORKTREE_NOT_FOUND",
        cwd,
        handoffPath,
        driver,
        skippedProtected,
      },
    };
  }

  const args = [
    "agent",
    "launch",
    "--agent",
    driver,
    "--worktree",
    formatWorktreeArg(worktreeId),
    "--prompt",
    prompt,
    "--focus",
    "--json",
  ];

  const sourceTitle = flags.title || summary.title || matchedAgent?.title || "";
  const successorTitle = sourceTitle ? formatSuccessorTitle(sourceTitle, summary.generation) : null;

  if (flags.dryRun) {
    return {
      exitCode: 0,
      payload: {
        ok: true,
        dryRun: true,
        mode: "on-rollover",
        supersededBy: null,
        successorTitle,
        worktreeId,
        driver,
        cwd,
        handoffPath,
        prompt,
        skippedProtected,
        command: flags.orcaExe,
        args,
        renameArgs: successorTitle
          ? ["chat", "rename", "--session", "<new-session-id>", "--name", successorTitle, "--json"]
          : null,
      },
    };
  }

  const result = runOrcaJson(flags.orcaExe, args);
  const supersededBy =
    result?.result?.orcaSessionId ||
    result?.result?.sessionId ||
    result?.result?.id ||
    result?.orcaSessionId ||
    result?.sessionId ||
    null;

  let renamedSuccessor = false;
  if (supersededBy && successorTitle) {
    try {
      const renRes = runOrcaJson(flags.orcaExe, [
        "chat",
        "rename",
        "--session",
        supersededBy,
        "--name",
        successorTitle,
        "--json",
      ]);
      renamedSuccessor = !(renRes && renRes.ok === false);
    } catch {
      renamedSuccessor = false;
    }
  }

  return {
    exitCode: result && result.ok === false ? 1 : 0,
    payload: {
      ok: !(result && result.ok === false),
      dryRun: false,
      mode: "on-rollover",
      supersededBy,
      successorTitle,
      renamedSuccessor,
      worktreeId,
      driver,
      cwd,
      handoffPath,
      prompt,
      skippedProtected,
      command: flags.orcaExe,
      args,
      result,
    },
  };
}

function handleArchiveOld({ target, summary, flags, protectedIds }) {
  const sessionId = sanitizeSingleLine(
    flags.session || summary.orcaSessionId || target || ""
  );
  if (!sessionId && !flags.terminal && !summary.terminalHandle) {
    return {
      exitCode: 1,
      payload: { ok: false, mode: "archive-old", error: "MISSING_SESSION_ID" },
    };
  }

  const agents = listOrcaAgents(flags.orcaExe, flags.mockAgentsFile);
  const matched = sessionId
    ? agents.find((a) => String(a.orcaSessionId || "").trim() === sessionId) || null
    : null;

  if (matched && isProtectedAgent(matched, protectedIds)) {
    return {
      exitCode: 0,
      payload: {
        ok: false,
        skipped: true,
        dryRun: flags.dryRun,
        mode: "archive-old",
        reason: protectedIds.has(matched.orcaSessionId)
          ? "PROTECTED_SESSION_ID"
          : "ACTIVE_SESSION_STATE",
        orcaSessionId: matched.orcaSessionId,
        state: matched.state,
      },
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

  const kind = String(flags.kind || summary.kind || matched?.kind || "chat")
    .trim()
    .toLowerCase();

  let args;
  let meta = {};

  if (kind === "terminal") {
    const handle = sanitizeSingleLine(
      flags.terminal ||
        summary.terminalHandle ||
        matched?.terminalHandle ||
        matched?.handle ||
        matched?.paneKey ||
        ""
    );
    if (!handle) {
      return {
        exitCode: flags.dryRun ? 0 : 1,
        payload: {
          ok: false,
          dryRun: flags.dryRun,
          mode: "archive-old",
          kind: "terminal",
          error: "MISSING_TERMINAL_HANDLE",
          orcaSessionId: sessionId || null,
        },
      };
    }
    args = ["terminal", "close", "--terminal", handle, "--tab", "--json"];
    meta = { terminalHandle: handle };
  } else {
    if (!sessionId) {
      return {
        exitCode: 1,
        payload: {
          ok: false,
          dryRun: flags.dryRun,
          mode: "archive-old",
          kind: "chat",
          error: "MISSING_ORCA_SESSION_ID",
        },
      };
    }
    if (!flags.dryRun && !matched && !flags.session) {
      return {
        exitCode: 0,
        payload: {
          ok: false,
          skipped: true,
          dryRun: false,
          mode: "archive-old",
          kind: "chat",
          reason: "ORCA_SESSION_NOT_FOUND",
          sessionId,
        },
      };
    }
    const baseTitle = flags.title || summary.title || matched?.title || sessionId;
    const renamedTitle = formatArchivedTitle(baseTitle, summary.generation, flags.nextGen);
    args = ["chat", "rename", "--session", sessionId, "--name", renamedTitle, "--json"];
    meta = { orcaSessionId: sessionId, renamedTitle };
  }

  if (flags.dryRun) {
    return {
      exitCode: 0,
      payload: {
        ok: true,
        dryRun: true,
        mode: "archive-old",
        kind,
        ...meta,
        command: flags.orcaExe,
        args,
      },
    };
  }

  const result = runOrcaJson(flags.orcaExe, args);
  return {
    exitCode: result && result.ok === false ? 1 : 0,
    payload: {
      ok: !(result && result.ok === false),
      dryRun: false,
      mode: "archive-old",
      kind,
      ...meta,
      command: flags.orcaExe,
      args,
      result,
    },
  };
}

export function main(argv = process.argv.slice(2)) {
  const { mode, target, summaryRaw, flags } = parseArgs(argv);
  if (flags.help || !mode) {
    process.stdout.write(
      [
        "Usage:",
        "  orca-rollover-hook.mjs on-rollover <handoffPath> [summaryJson] [--dry-run] [--cwd <dir>] [--agent <id>] [--worktree <id>]",
        "  orca-rollover-hook.mjs archive-old <sessionId> [summaryJson] [--dry-run] [--kind chat|terminal] [--session <id>] [--terminal <handle>] [--title <title>] [--next-gen <label>]",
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
