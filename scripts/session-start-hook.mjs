#!/usr/bin/env node
import fs from "node:fs";
import {
  DEFAULT_MAX_CONTEXT_CHARS,
  parseSessionStartPayload,
  runSessionStartHook,
} from "../src/session-start-hook.mjs";

function getFlagValue(args, name) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

function readStdinSync() {
  if (process.stdin.isTTY) return "";
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

const args = process.argv.slice(2);
const cwdFlag = getFlagValue(args, "--cwd");
const scopeFlag = getFlagValue(args, "--scope");
const maxCharsRaw = getFlagValue(args, "--max-chars");
const parsedMaxChars =
  maxCharsRaw !== null && /^\d+$/.test(maxCharsRaw) ? Number(maxCharsRaw) : DEFAULT_MAX_CONTEXT_CHARS;

const payload = parseSessionStartPayload(readStdinSync());
const result = runSessionStartHook({
  cwd: cwdFlag,
  scope: scopeFlag,
  payload,
  maxChars: parsedMaxChars,
});

if (result.hookOutput) {
  process.stdout.write(JSON.stringify(result.hookOutput) + "\n");
}
