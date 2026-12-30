import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import crypto from "node:crypto";
import {
  collectGitSnapshot,
  evaluateRollover,
  redactSecrets,
} from "../rollover-core.mjs";
import { resolveRolloverThreshold } from "../watch.mjs";

const IDLE_STATUSES = new Set(["idle", "completed", "done", "stopped", "ready"]);
const ACTIVE_ITEM_STATUSES = new Set([
  "pending", "running", "in_progress", "in-progress", "streaming", "waiting",
  "awaiting_approval", "awaiting-approval", "launching",
]);

function extractItemText(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string") return item.text;
  if (typeof item.content === "string") return item.content;
  if (Array.isArray(item.content)) {
    return item.content
      .map((part) => (typeof part === "string" ? part : part?.text ?? ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function parseNonNegativeTokenCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function itemRole(item) {
  return String(item?.role || item?.createdBy || item?.type || "").trim().toLowerCase();
}

function itemIsActive(item) {
  if (!item || typeof item !== "object") return false;
  if (item.pending === true || item.requiresApproval === true) return true;
  const state = String(item.status || item.state || item.activity || "").trim().toLowerCase();
  return ACTIVE_ITEM_STATUSES.has(state);
}

/**
 * Normalize a T3 Code thread snapshot (object or JSON string) into a compact shape.
 */
export function normalizeT3Thread(input) {
  let raw;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new TypeError(`Invalid T3 Code thread JSON: ${err.message}`);
    }
  } else {
    raw = input;
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("T3 Code thread must be a plain object or JSON object string.");
  }

  const envelope = raw;
  if ("thread" in envelope) {
    raw = envelope.thread;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError("Invalid T3 thread metadata.");
    }
  }
  const itemCandidates = [envelope.items, envelope.messages, raw.items, raw.messages, raw.turns];
  let items = itemCandidates.find((candidate) => Array.isArray(candidate) && candidate.length > 0) ??
    itemCandidates.find(Array.isArray) ?? [];
  // MCP pages can arrive newest first. Keep the caller's array intact and compare numeric positions.
  const position = (value) => {
    const number = typeof value === "number" ? value : Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const firstPosition = position(items[0]?.position);
  const lastPosition = position(items.at(-1)?.position);
  if (firstPosition !== null && lastPosition !== null && firstPosition > lastPosition) {
    items = [...items].reverse();
  }

  const transcript = items
    .map((item) => {
      const role = item?.role || item?.createdBy || item?.type || "assistant";
      const text = extractItemText(item).trim();
      return text ? `[${role}] ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");

  const status = String(raw.status ?? raw.state ?? "unknown").toLowerCase();
  const cwd = raw.cwd || raw.worktreePath || raw.repoPath;
  const finalItem = items.at(-1);
  const blocked = Boolean(envelope.error || raw.error || envelope.ok === false || raw.ok === false ||
    envelope.isError === true || raw.isError === true || raw.blocked || raw.archived || raw.activeRunId ||
    raw.blockedOnThreadWait || (raw.pendingRequestCount ?? 0) !== 0 ||
    (raw.pendingBackgroundTasks != null && (!Array.isArray(raw.pendingBackgroundTasks) || raw.pendingBackgroundTasks.length)) ||
    items.some(itemIsActive) || itemRole(finalItem) === "user" || itemRole(finalItem) === "human");
  const tokenCount =
    parseNonNegativeTokenCount(raw.inputTokens) ??
    parseNonNegativeTokenCount(raw.currentContextTokens);

  const turnCount =
    typeof raw.turnCount === "number" && Number.isFinite(raw.turnCount) && raw.turnCount >= 0
      ? raw.turnCount
      : parseNonNegativeTokenCount(raw.runCount) ?? items.length;

  return {
    id: String(raw.threadId || raw.id || "").trim() || "unknown",
    title: String(raw.title || "Untitled T3 Code thread"),
    cwd: typeof cwd === "string" && cwd.trim() ? cwd : null,
    model: raw.model ?? raw.modelName ?? null,
    driver: raw.driver ?? raw.providerInstanceId ?? raw.provider ?? raw.agent ?? null,
    blocked,
    status,
    turnCount,
    tokenCount,
    items,
    transcript,
    lastOutput: items.length > 0 ? extractItemText(items[items.length - 1]).trim() : "",
  };
}

/**
 * Evaluate whether a T3 Code thread is safe to roll over into a fresh window.
 */
export function evaluateT3Rollover({
  thread,
  maxTokens = undefined,
  model = null,
  driver = null,
  state = null,
  freeRamBytes = undefined,
  includeGitSnapshot = false,
} = {}) {
  const norm = normalizeT3Thread(thread);
  const resolvedMaxTokens = resolveRolloverThreshold({
    model: model ?? norm.model,
    driver: driver ?? norm.driver,
    threshold: maxTokens,
  });
  const guardState = state !== null && state !== undefined
    ? { ...state, oldSessionId: state.oldSessionId || (norm.id !== "unknown" ? norm.id : undefined) }
    : freeRamBytes === undefined
      ? null
      : { oldSessionId: norm.id !== "unknown" ? norm.id : undefined };
  const core = evaluateRollover({
    output: norm.lastOutput || norm.transcript,
    state: guardState,
    freeRamBytes,
  });

  const overBudget = norm.tokenCount !== null ? norm.tokenCount >= resolvedMaxTokens : false;

  let reason = "BELOW_THRESHOLD";
  if (norm.id === "unknown" || norm.blocked || !IDLE_STATUSES.has(norm.status)) {
    reason = "NOT_IDLE";
  } else if (core.rotationGuard?.ok === false) {
    reason = "GUARD_BLOCKED";
  } else if (norm.tokenCount === null) {
    reason = "TOKEN_COUNT_UNKNOWN";
  } else if (!overBudget) {
    reason = "BELOW_THRESHOLD";
  } else if (!core.classification?.safeToRollover || ["PROCESSING", "WAITING_USER_ANSWER", "ERROR"].includes(core.state)) {
    reason = "FSM_BLOCKED";
  } else if (overBudget) {
    reason = "OVER_BUDGET";
  }

  return {
    adapter: "t3-code",
    threadId: redactSecrets(norm.id),
    title: redactSecrets(norm.title),
    status: norm.status,
    tokenCount: norm.tokenCount,
    maxTokens: resolvedMaxTokens,
    overBudget,
    safeToRollover: reason === "OVER_BUDGET",
    reason,
    classification: core.classification,
    rotationGuard: core.rotationGuard,
    gitSnapshot: includeGitSnapshot && norm.cwd ? collectGitSnapshot(norm.cwd) : null,
  };
}

/**
 * Build a secret-scrubbed 6-section handoff document for a fresh T3 Code thread.
 */
export function buildT3HandoffMarkdown({
  thread,
  goal = "",
  progress = [],
  constraints = [],
  files = [],
  nextSteps = [],
  includeGitSnapshot = true,
} = {}) {
  const norm = normalizeT3Thread(thread);
  const git = includeGitSnapshot && norm.cwd ? collectGitSnapshot(norm.cwd) : null;
  const listOrDash = (arr) =>
    Array.isArray(arr) && arr.length > 0 ? arr.map((x) => `- ${x}`).join("\n") : "- None recorded.";

  const rawMd = [
    `# T3 Code Handoff: ${norm.title}`,
    "",
    "## 1. Goal",
    goal || `Continue thread \`${norm.id}\` from a clean context window.`,
    "",
    "## 2. Verified Progress",
    listOrDash(progress),
    "",
    "## 3. Hard Constraints",
    listOrDash(constraints),
    "",
    "## 4. Git State (0-token snapshot)",
    git ? git.markdown : "Skipped.",
    "",
    "## 5. Key Files / Entrypoints",
    listOrDash(files),
    "",
    "## 6. Next Concrete Steps",
    listOrDash(nextSteps),
    "",
    `> Source thread: \`${norm.id}\` | Turns: ${norm.turnCount} | Input tokens: ${norm.tokenCount ?? "unknown"}`,
  ].join("\n");

  return redactSecrets(rawMd);
}

/**
 * Write a scrubbed T3 Code handoff markdown file atomically with owner-only POSIX mode.
 * Note: on Windows NTFS, file mode 0o600 does not restrict ACLs for other local accounts.
 */
export function writeT3Handoff({ outPath, ...opts }) {
  if (!outPath) {
    throw new Error("outPath is required.");
  }
  const markdown = buildT3HandoffMarkdown(opts);
  const dir = dirname(outPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(outPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, markdown, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, outPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return {
    path: outPath,
    bytes: Buffer.byteLength(markdown, "utf8"),
    markdown,
  };
}
