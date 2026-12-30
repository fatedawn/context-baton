import test from "node:test";
import assert from "node:assert/strict";
import { classifySessionOutput, isSafeToRollover, extractLastAssistantMessage } from "../src/session-fsm.mjs";

test("PROCESSING with bullet spinner • takes precedence over trailing idle prompt", () => {
  const out = "Assistant: Working.\n• Thinking (12s • esc to interrupt)\n────────────────────\n› \n────────────────────\n";
  const r = classifySessionOutput(out);
  assert.equal(r.state, "PROCESSING");
  assert.equal(isSafeToRollover(r), false);
});
test("PROCESSING with hollow spinner ◦ is detected", () => {
  const r = classifySessionOutput("◦ Running tests...\n› \n");
  assert.equal(r.state, "PROCESSING");
  assert.equal(isSafeToRollover(r), false);
});
test("WAITING_USER_ANSWER detects approval and [y/N] prompts", () => {
  const r = classifySessionOutput("Allow this command to modify config.toml? [y/N]\n");
  assert.equal(r.state, "WAITING_USER_ANSWER");
  assert.equal(isSafeToRollover(r), false);
});
test("WAITING_USER_ANSWER survives Markdown blockquotes", () => {
  const r = classifySessionOutput("assistant: Done\n> Approve this change? [y/N]\n>\n");
  assert.equal(r.state, "WAITING_USER_ANSWER");
  assert.equal(isSafeToRollover(r), false);
});
test("ERROR distinguishes usage_limit (429), auth_error (401), and transient_error", () => {
  const rLimit = classifySessionOutput("HTTP 429: Rate limit exceeded, please retry later.");
  assert.equal(rLimit.state, "ERROR"); assert.equal(rLimit.errorKind, "usage_limit"); assert.equal(isSafeToRollover(rLimit), false);
  const rAuth = classifySessionOutput("HTTP 401: Unauthorized - authentication failed");
  assert.equal(rAuth.state, "ERROR"); assert.equal(rAuth.errorKind, "auth_error"); assert.equal(isSafeToRollover(rAuth), false);
  const rNet = classifySessionOutput("Error: ECONNRESET stream disconnected unexpectedly");
  assert.equal(rNet.state, "ERROR"); assert.equal(rNet.errorKind, "transient_error"); assert.equal(isSafeToRollover(rNet), false);
});
test("IDLE detects horizontal ─ boxed empty prompt", () => {
  const r = classifySessionOutput("────────────────────\n› \n────────────────────\n");
  assert.equal(r.state, "IDLE"); assert.equal(r.promptStyle, "boxed"); assert.equal(isSafeToRollover(r), true);
});
test("COMPLETED extracts last assistant message cleanly before boxed prompt", () => {
  const out = "› run tests\nAssistant: All 7 guard tests passed in 178ms.\nNo regressions.\n────────────────────\n› \n────────────────────\n";
  const r = classifySessionOutput(out);
  assert.equal(r.state, "COMPLETED"); assert.equal(isSafeToRollover(r), true);
  assert.equal(extractLastAssistantMessage(out), "All 7 guard tests passed in 178ms.\nNo regressions.");
});
test("UNKNOWN fails closed on empty or unrecognized output", () => {
  assert.equal(classifySessionOutput("").state, "UNKNOWN");
  assert.equal(isSafeToRollover(classifySessionOutput("partial stdout without prompt")), false);
  assert.equal(isSafeToRollover(null), false);
});
test("CRLF Windows line endings classify identically to LF", () => {
  const r = classifySessionOutput("Assistant: Done!\r\n────────────────────\r\n› \r\n────────────────────\r\n");
  assert.equal(r.state, "COMPLETED"); assert.equal(r.promptStyle, "boxed"); assert.equal(r.lastMessage, "Done!"); assert.equal(isSafeToRollover(r), true);
});

test("ANSI and CRLF transcript still classifies completed without changing last message", () => {
  const out = "\x1b[32massistant: Verified.\x1b[0m\r\n──────────\r\n› \r\n──────────\r\n";
  const r = classifySessionOutput(out);
  assert.equal(r.state, "COMPLETED");
  assert.equal(r.lastMessage, "Verified.");
});

test("unclosed fences fail closed even when an idle prompt follows", () => {
  assert.equal(classifySessionOutput("```text\nassistant: Done.\n› \n").state, "UNKNOWN");
});
