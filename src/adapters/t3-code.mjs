import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  collectGitSnapshot,
  evaluateRollover,
  redactSecrets,
} from "../rollover-core.mjs";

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

/**
 * Normalize a T3 Code thread snapshot (object or JSON string) into a compact shape.
 */
export function normalizeT3Thread(input) {
  const raw = typeof input === "string" ? JSON.parse(input) : input;
  if (!raw || typeof raw !== "object") {
    throw new TypeError("T3 Code thread must be an object or JSON string.");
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
  const tokenCount = Number.isFinite(raw.inputTokens)
    ? raw.inputTokens
    : Number.isFinite(raw.tokenCount)
      ? raw.tokenCount
      : Number.isFinite(raw.usage?.input_tokens)
        ? raw.usage.input_tokens
        : null;

  return {
    id: String(raw.id || raw.threadId || "unknown"),
    title: String(raw.title || "Untitled T3 Code thread"),
    cwd: String(cwd),
    status,
    turnCount: Number.isFinite(raw.turnCount) ? raw.turnCount : items.length,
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
  maxTokens = 90000,
  state = null,
  freeRamBytes = undefined,
  includeGitSnapshot = false,
} = {}) {
  const norm = normalizeT3Thread(thread);
  const core = evaluateRollover({
    output: norm.lastOutput || norm.transcript,
    state,
    freeRamBytes,
  });

  const isStatusBlocked = ACTIVE_STATUSES.has(norm.status);
  const isStatusIdle = IDLE_STATUSES.has(norm.status);
  const overBudget = norm.tokenCount !== null ? norm.tokenCount >= maxTokens : false;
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
    threadId: norm.id,
    title: norm.title,
    status: norm.status,
    tokenCount: norm.tokenCount,
    maxTokens,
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
    arr && arr.length > 0 ? arr.map((x) => `- ${x}`).join("\n") : "- None recorded.";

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

  const scrubbed = redactSecrets(rawMd);
  return typeof scrubbed === "string" ? scrubbed : scrubbed.text ?? rawMd;
}

/**
 * Write a scrubbed T3 Code handoff markdown file with owner-only permissions.
 */
export function writeT3Handoff({ outPath, ...opts }) {
  if (!outPath) {
    throw new Error("outPath is required.");
  }
  const markdown = buildT3HandoffMarkdown(opts);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, markdown, { encoding: "utf8", mode: 0o600 });
  return {
    path: outPath,
    bytes: Buffer.byteLength(markdown, "utf8"),
    markdown,
  };
}
