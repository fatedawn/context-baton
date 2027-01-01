import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import crypto from "node:crypto";
import {
  collectGitSnapshot,
  evaluateRollover,
  redactSecrets,
} from "../rollover-core.mjs";
import { hostBlocksRollover, resolveRolloverThreshold } from "../watch.mjs";

const ACTIVE_ITEM_STATUSES = new Set([
  "pending", "preparing", "queued", "starting", "running", "in_progress", "in-progress", "streaming", "waiting",
  "working", "busy", "executing", "thinking", "spawning",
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
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function itemRole(item) {
  return String(item?.role || item?.createdBy || item?.type || "").trim().toLowerCase();
}

function itemIsActive(item) {
  if (!item || typeof item !== "object") return false;
  if (item.pending === true || item.requiresApproval === true || item.streaming === true || item.isStreaming === true) return true;
  return [item.status, item.state, item.activity].some(state =>
    ACTIVE_ITEM_STATUSES.has(String(state).trim().toLowerCase()));
}

/**
 * Normalize a T3 Code thread snapshot (object or JSON string) into a compact shape.
 */
export function normalizeT3Thread(input) {
  const snapshot = readSnapshot(input);
  const transcript = snapshot.items
    .map((item) => {
      const role = item?.role || item?.createdBy || item?.type || "assistant";
      const text = extractItemText(item).trim();
      return text ? `[${role}] ${text}` : "";
    })
    .filter(Boolean)
    .join("\n");
  return { ...snapshot, transcript, lastOutput: extractItemText(snapshot.items.at(-1)).trim() };
}

function readSnapshot(input) {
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
  const layers = raw === envelope ? [raw] : [raw, envelope];
  const lists = layers.flatMap(layer => [layer.items, layer.messages, layer.turns])
    .filter(list => Array.isArray(list) && list.length);
  let items = lists[0] ?? [];
  // A run may contain multiple replies. A run ID alone cannot prove which end is newest.
  const pages = layers.flatMap(layer => [layer, layer.pagination, layer.pageInfo, typeof layer.page === "object" && layer.page]).filter(Boolean);
  const orders = pages.flatMap(page => [page.order, page.sortOrder, page.direction,
    page.newestFirst == null ? null : page.newestFirst === true ? "desc" : "asc",
  ]).filter(value => value != null);
  let descending = /^desc(ending)?$/i.test(orders[0]);
  let orderConflict = pages.some(page => page.newestFirst != null && typeof page.newestFirst !== "boolean");
  if (items.some(item => item?.position != null)) {
    let previous;
    for (const [index, item] of items.entries()) {
      const value = item?.position;
      const position = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
      if (index === 1) descending = position < previous;
      if (!Number.isSafeInteger(position) || position < 0 ||
          (index && (descending ? position >= previous : position <= previous))) {
        orderConflict = true;
        break;
      }
      previous = position;
    }
  } else if (items.length > 1 && items.every(item => item?.createdAt != null)) {
    const times = items.map(({ createdAt }) => typeof createdAt === "number" ? createdAt : Date.parse(createdAt));
    descending = times[0] > times.at(-1);
    orderConflict = times.some((time, i) => !Number.isFinite(time) ||
      (i > 0 && (descending ? time >= times[i - 1] : time <= times[i - 1])));
  }
  orderConflict ||= orders.some(order => !(descending ? /^desc(ending)?$/i : /^asc(ending)?$/i).test(order));
  if (descending) items = [...items].reverse();

  const id = raw.threadId ?? raw.id;
  const status = raw.status ?? raw.state ?? "unknown";
  const cwd = raw.cwd || raw.worktreePath || raw.repoPath;
  const finalItem = items.at(-1);
  const lastType = String(finalItem?.type ?? "").trim().toLowerCase();
  const lastRole = itemRole(finalItem);
  // Older pages are safe only if the last item is proven to be from the latest run.
  const latestRuns = layers.map(layer => layer.latestRunId).filter(id => id != null);
  const blocked = orderConflict || lists.some(list => list !== lists[0]) ||
    hostBlocksRollover(raw, status) || layers.some(layer =>
      layer.readOnly || layer.movedTo || (layer !== raw && hostBlocksRollover(layer)) ||
      (layer.latestMessageId != null && layer.latestMessageId !== (finalItem?.messageId ?? finalItem?.id)) ||
      (layer.latestTurnId != null && layer.latestTurnId !== finalItem?.turnId)) ||
    pages.some(page => page.beforePosition != null || page.offset > 0 || page.page > 1 ||
      page.hasPreviousPage || page.hasNextPage || page.previousCursor != null || page.prevCursor != null ||
      page.nextPageToken != null || page.pageToken != null || page.total > items.length || page.totalCount > items.length ||
      ((page.hasMore || page.nextCursor != null) && (!latestRuns.length || !descending))) ||
    latestRuns.some(run => !run || run !== finalItem?.runId) ||
    items.some(itemIsActive) || (lastRole && !["assistant", "agent", "assistant_message"].includes(lastRole)) ||
    (lastType && !["assistant_message", "assistant", "agent", "message", "text"].includes(lastType)) ||
    !finalItem || hostBlocksRollover(finalItem) || [finalItem.status, finalItem.state, finalItem.activity].some(
      value => value != null && !["completed", "done", "idle"].includes(String(value).trim().toLowerCase())
    ) ||
    layers.some(layer => layer.latestAssistantMessageId != null && layer.latestAssistantMessageId !== (finalItem?.messageId ?? finalItem?.id)) ||
    (Array.isArray(finalItem.content) && finalItem.content.some(part => ["tool_use", "tool_call", "function_call"].includes(String(part?.type).toLowerCase())));
  const tokenCount = parseNonNegativeTokenCount(Object.hasOwn(raw, "currentContextTokens") ? raw.currentContextTokens : raw.inputTokens);

  const turnCount =
    typeof raw.turnCount === "number" && Number.isFinite(raw.turnCount) && raw.turnCount >= 0
      ? raw.turnCount
      : parseNonNegativeTokenCount(raw.runCount) ?? items.length;

  return {
    id: typeof id === "string" && id.trim() ? id.trim() : "unknown",
    title: String(raw.title || "Untitled T3 Code thread"),
    cwd: typeof cwd === "string" && cwd.trim() ? cwd : null,
    model: raw.model ?? raw.modelName ?? null,
    driver: raw.driver ?? raw.providerInstanceId ?? raw.provider ?? raw.agent ?? null,
    blocked,
    status: typeof status === "string" ? status.toLowerCase() : "unknown",
    turnCount,
    tokenCount,
    items,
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
  const norm = readSnapshot(thread);
  const resolvedMaxTokens = resolveRolloverThreshold({
    model: model ?? norm.model,
    driver: driver ?? norm.driver,
    threshold: maxTokens,
  });
  const idle = norm.id !== "unknown" && !norm.blocked;
  const latest = norm.items.at(-1);
  const overBudget = norm.tokenCount !== null && norm.tokenCount >= resolvedMaxTokens;
  const core = evaluateRollover({
    output: idle && overBudget ? extractItemText(latest).trim() : "",
    state: state != null || freeRamBytes !== undefined ? { ...state, oldSessionId: norm.id } : null,
    freeRamBytes,
  });
  // Native T3 messages end with a completed agent item, without a terminal prompt.
  const completedReply = ["assistant_message", "assistant", "agent"].includes(String(latest?.type ?? latest?.role ?? "").toLowerCase()) &&
    [latest.status, latest.state].some(value => /^(completed|done)$/i.test(String(value).trim())) &&
    core.classification.reason === "unrecognized_tail_no_idle_prompt";
  const classification = completedReply
    ? { ...core.classification, state: "COMPLETED", reason: "t3_completed_reply", safeToRollover: true }
    : core.classification;

  const rotationGuard = state?.oldSessionId && state.oldSessionId !== norm.id
    ? { ok: false, reason: "source_session_mismatch" } : core.rotationGuard;
  let reason;
  if (!idle) {
    reason = "NOT_IDLE";
  } else if (rotationGuard?.ok === false) {
    reason = "GUARD_BLOCKED";
  } else if (norm.tokenCount === null) {
    reason = "TOKEN_COUNT_UNKNOWN";
  } else if (!overBudget) {
    reason = "BELOW_THRESHOLD";
  } else if (!classification.safeToRollover) {
    reason = "FSM_BLOCKED";
  } else {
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
    classification,
    rotationGuard,
    gitSnapshot: reason === "OVER_BUDGET" && includeGitSnapshot && norm.cwd ? collectGitSnapshot(norm.cwd) : null,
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
  const norm = readSnapshot(thread);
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
