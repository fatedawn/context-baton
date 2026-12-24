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
const ACTIVE_STATUSES = new Set(["running", "working", "in_progress", "streaming", "pending"]);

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

  const items = Array.isArray(raw.items)
    ? raw.items
    : Array.isArray(raw.messages)
      ? raw.messages
      : Array.isArray(raw.turns)
        ? raw.turns
        : [];

  const transcript = items
    .map((item) => {
      const role = item?.role || item?.type || "assistant";
      const text = extractItemText(item).trim();
      return text ? `[${role}] ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");

  const status = String(raw.status ?? raw.state ?? "unknown").toLowerCase();
  const cwd = raw.cwd || raw.worktreePath || raw.repoPath || process.cwd();
  const tokenCount =
    parseNonNegativeTokenCount(raw.inputTokens) ??
    parseNonNegativeTokenCount(raw.tokenCount) ??
    parseNonNegativeTokenCount(raw.usage?.input_tokens) ??
    parseNonNegativeTokenCount(raw.usage?.inputTokens);

  const turnCount =
    typeof raw.turnCount === "number" && Number.isFinite(raw.turnCount) && raw.turnCount >= 0
      ? raw.turnCount
      : items.length;

  return {
    id: String(raw.id || raw.threadId || "unknown"),
    title: String(raw.title || "Untitled T3 Code thread"),
    cwd: String(cwd),
    model: raw.model ?? raw.modelName ?? null,
    driver: raw.driver ?? raw.provider ?? raw.agent ?? null,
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
  const core = evaluateRollover({
    output: norm.lastOutput || norm.transcript,
    state,
    freeRamBytes,
  });

  const isStatusBlocked = ACTIVE_STATUSES.has(norm.status);
  const isStatusIdle = IDLE_STATUSES.has(norm.status);
  const overBudget = norm.tokenCount !== null ? norm.tokenCount >= resolvedMaxTokens : false;
  const guardOk = core.rotationGuard ? core.rotationGuard.ok !== false : true;
  const fsmOk = isStatusIdle ? true : !isStatusBlocked && core.classification.safeToRollover;

  let reason = "BELOW_THRESHOLD";
  if (isStatusBlocked) {
    reason = "NOT_IDLE";
  } else if (!guardOk) {
    reason = "GUARD_BLOCKED";
  } else if (!fsmOk) {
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
    safeToRollover: Boolean(!isStatusBlocked && guardOk && fsmOk && overBudget),
    reason,
    classification: core.classification,
    rotationGuard: core.rotationGuard,
    gitSnapshot: includeGitSnapshot ? collectGitSnapshot(norm.cwd) : null,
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
  const git = includeGitSnapshot ? collectGitSnapshot(norm.cwd) : null;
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
