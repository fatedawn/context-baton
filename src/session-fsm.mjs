import { redactSecrets } from "./handoff-guard.mjs";
/**
 * session-fsm.mjs — Pure, zero-dependency CAO-style session output state machine.
 */
// Strip CSI sequences and OSC sequences terminated by either BEL (\x07) or ST (\x1b\\).
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})/;

function normalizeLines(input) {
  if (typeof input !== "string") return [];
  const clean = input.includes("\x1b") ? input.replace(ANSI_RE, "") : input;
  return (clean.includes("\r") ? clean.replace(/\r\n?/g, "\n") : clean).split("\n");
}

function stripFencedCodeBlocks(lines) {
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  let closeRe = null;

  for (const line of lines) {
    const match = FENCE_OPEN_RE.exec(line);
    if (!fenceChar) {
      if (match) {
        fenceChar = match[1][0];
        fenceLen = match[1].length;
        closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        continue;
      }
      out.push(line);
    } else {
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return { lines: out, unclosedFence: fenceChar !== null };
}

function isMarkdownBlockquote(line) {
  return /^\s*>\s+\S+/.test(line);
}

function isRuleLine(line) {
  const t = line.trim();
  return t.length >= 6 && /^[\u2500\u2501\-=_]{6,}$/.test(t);
}

function isEmptyPromptText(line) {
  const t = line.trim();
  return (
    t === "›" || t === ">" || t === "❯" ||
    /^[\u203a>❯]\s*$/.test(t) ||
    /^[\u203a>❯]\s*(Ask|Type|Enter)\b.*\.\.\.$/i.test(t) ||
    /^[\u2502│]\s*[\u203a>❯]?\s*[\u2502│]$/.test(t)
  );
}

function findTrailingIdlePrompt(lines) {
  let end = lines.length - 1;
  while (end >= 0 && lines[end].trim() === "") end--;
  if (end < 0) return { found: false, promptStartIndex: -1, style: null };
  if (isRuleLine(lines[end]) && end >= 2) {
    let i = end - 1;
    while (i >= 0 && lines[i].trim() === "") i--;
    if (i >= 1 && isEmptyPromptText(lines[i]) && isRuleLine(lines[i - 1]))
      return { found: true, promptStartIndex: i - 1, style: "boxed" };
    if (i >= 0 && isRuleLine(lines[i]))
      return { found: true, promptStartIndex: i, style: "boxed" };
  }
  if (isEmptyPromptText(lines[end])) {
    const idx = end > 0 && isRuleLine(lines[end - 1]) ? end - 1 : end;
    return { found: true, promptStartIndex: idx, style: "bare" };
  }
  if (end >= 2 && /^\?\s+for\s+shortcuts/i.test(lines[end].trim())) {
    const inner = findTrailingIdlePrompt(lines.slice(0, end));
    if (inner.found) return inner;
  }
  return { found: false, promptStartIndex: -1, style: null };
}

const PROCESSING_RE = [
  /^\s*[•◦⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏●○]\s*(Thinking|Working|Running|Streaming|Generating|Reasoning|Searching|Reading|Executing|Compiling|Waiting for|Esc to interrupt)/i,
  /\(\s*\d+[smh]?\s*•\s*esc\s+to\s+interrupt\s*\)/i,
  /\besc\s+to\s+(interrupt|cancel)\b/i,
  /^\s*[•◦]\s+\S+.*(\.\.\.|…)\s*$/,
  /^\s*Streaming response\b/i,
  /^\s*\[(thinking|working|running|streaming)\]/i,
];

const WAITING_USER_RE = [
  /\[[yY]\/[nN]\]/, /\([yY]\/[nN]\)/,
  /\b(Do you want to|Would you like to|Allow this|Approve this|Confirm|Proceed\?)/i,
  /\b(Press Enter to continue|Waiting for (your |user )?(input|approval|confirmation|answer))/i,
  /^\s*(Allow|Deny|Approve|Reject)\b.*\?/i,
  /\bPermission required\b/i,
  /\brequires? (your )?(approval|confirmation)\b/i,
];

const USAGE_LIMIT_RE = /\b(429|rate[ _-]?limit|usage[ _-]?limit|quota exceeded|too many requests|out of credits|hit your .*limit)\b/i;
const AUTH_ERROR_RE = /\b(401|403|unauthorized|invalid[ _-]?api[ _-]?key|authentication failed|not logged in|token expired|login required|requires authentication)\b/i;
const TRANSIENT_ERROR_RE = /\b(ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|502|503|504|bad gateway|service unavailable|network error|connection (lost|reset|refused|timed out)|stream disconnected|traceback \(most recent call last\)|unhandled (promise )?rejection|segmentation fault|panic:|fatal error)\b/i;
const GENERIC_ERROR_RE = /^\s*(error|failed|exception|fatal|crash)[:!]\s+\S+/i;

function extractLastAssistantMessageFromLines(lines) {
  if (lines.length === 0) return null;
  const prompt = findTrailingIdlePrompt(lines);
  const bodyEnd = prompt.found ? prompt.promptStartIndex : lines.length;
  const body = lines.slice(0, bodyEnd);
  let startIdx = 0;
  for (let i = body.length - 1; i >= 0; i--) {
    const t = body[i].trim();
    if (/^(assistant|codex|gemini|claude|agent)\s*[:：]\s*/i.test(t) || /^●\s+\S/.test(t) || /^⏺\s+\S/.test(t)) {
      startIdx = i; break;
    }
    if (/^[\u203a>❯]\s+\S+/.test(t) && i < body.length - 1) { startIdx = i + 1; break; }
  }
  let slice = body.slice(startIdx);
  while (slice.length && (slice[0].trim() === "" || isRuleLine(slice[0]))) slice.shift();
  while (slice.length && (slice[slice.length - 1].trim() === "" || isRuleLine(slice[slice.length - 1]))) slice.pop();
  if (slice.length === 0) return null;
  const cleaned = slice.join("\n").replace(/^(assistant|codex|gemini|claude|agent)\s*[:：]\s*/i, "").trim();
  return cleaned.length > 0 ? redactSecrets(cleaned) : null;
}

export function extractLastAssistantMessage(text) {
  return extractLastAssistantMessageFromLines(normalizeLines(text));
}

export function classifySessionOutput(text, opts = {}) {
  const tailSize = Number.isFinite(opts.tailLines) && opts.tailLines > 0 ? opts.tailLines : 30;
  const lines = normalizeLines(text);
  const stripped = stripFencedCodeBlocks(lines);
  if (stripped.unclosedFence) {
    return {
      state: "UNKNOWN",
      reason: "unclosed_code_fence",
      errorKind: null,
      promptStyle: null,
      safeToRollover: false,
    };
  }
  const rawNonEmpty = stripped.lines.filter((l) => l.trim() !== "");
  const rawLastFewText = rawNonEmpty.slice(-12).join("\n");
  const scanLines = stripped.lines.filter((l) => !isMarkdownBlockquote(l));
  const nonEmpty = scanLines.filter((l) => l.trim() !== "");
  if (nonEmpty.length === 0)
    return { state: "UNKNOWN", reason: "empty_output", errorKind: null, promptStyle: null, safeToRollover: false };
  const tailLines = nonEmpty.slice(-tailSize);
  const tailText = tailLines.join("\n");
  const lastFewText = nonEmpty.slice(-12).join("\n");
  for (const line of nonEmpty.slice(-10)) {
    for (const re of PROCESSING_RE) {
      if (re.test(line))
        return { state: "PROCESSING", reason: `active_indicator:${redactSecrets(line.trim()).slice(0, 60)}`, errorKind: null, promptStyle: null, safeToRollover: false };
    }
  }
  for (const re of WAITING_USER_RE) {
    if (re.test(rawLastFewText))
      return { state: "WAITING_USER_ANSWER", reason: `awaiting_user_prompt:${re.source.slice(0, 40)}`, errorKind: null, promptStyle: null, safeToRollover: false };
  }
  if (USAGE_LIMIT_RE.test(tailText))
    return { state: "ERROR", reason: "usage_or_rate_limit_detected", errorKind: "usage_limit", promptStyle: null, safeToRollover: false };
  if (AUTH_ERROR_RE.test(tailText))
    return { state: "ERROR", reason: "auth_error_detected", errorKind: "auth_error", promptStyle: null, safeToRollover: false };
  if (TRANSIENT_ERROR_RE.test(tailText) || tailLines.some((l) => GENERIC_ERROR_RE.test(l)))
    return { state: "ERROR", reason: "transient_or_runtime_error_detected", errorKind: "transient_error", promptStyle: null, safeToRollover: false };
  const prompt = findTrailingIdlePrompt(lines);
  if (prompt.found) {
    const lastMsg = extractLastAssistantMessageFromLines(lines);
    const hasSub = typeof lastMsg === "string" && lastMsg.length > 0 && !isRuleLine(lastMsg) && !isEmptyPromptText(lastMsg) && !/^[\u203a>❯]\s/.test(lastMsg);
    if (hasSub)
      return { state: "COMPLETED", reason: `assistant_message_then_${prompt.style}_prompt`, errorKind: null, promptStyle: prompt.style, lastMessage: lastMsg, safeToRollover: true };
    return { state: "IDLE", reason: `empty_${prompt.style}_prompt`, errorKind: null, promptStyle: prompt.style, safeToRollover: true };
  }
  return { state: "UNKNOWN", reason: "unrecognized_tail_no_idle_prompt", errorKind: null, promptStyle: null, safeToRollover: false };
}

export function isSafeToRollover(stateResult) {
  if (!stateResult || typeof stateResult !== "object") return false;
  return stateResult.state === "IDLE" || stateResult.state === "COMPLETED";
}
