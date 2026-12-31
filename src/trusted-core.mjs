import fs from "node:fs";
import os from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { withRotationLock } from "./handoff-guard.mjs";
import { USER_HOME, redactionPreview, redactWithPreview, scanSecretsAndPii, redactSecretsAndPii } from "./redaction.mjs";
export { redactWithPreview, scanSecretsAndPii, redactSecretsAndPii };

const TRUST_BOUNDARIES = new Set(["user_verbatim", "external_log", "untrusted"]);

function transcriptRecords(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, "utf8");
  const records = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || typeof parsed.text !== "string") {
      throw new Error("Malformed transcript record");
    }
    records.push({
      ...parsed,
      trust_boundary: parsed.trust_boundary || "untrusted",
    });
  }
  return records;
}

function nextSequence(filePath) {
  return transcriptRecords(filePath).reduce(
    (max, record) => Math.max(max, Number(record.seq) || 0),
    0
  ) + 1;
}

function boundedSnippet(text, matchIndex, maxChars, maxTokens) {
  const chars = Math.max(0, Number(maxChars) || 0);
  const bytes = Math.max(0, Number(maxTokens) || 0);
  if (chars === 0 || bytes === 0) return "";
  const source = String(text ?? "");
  const start = Math.max(0, Math.min(Number(matchIndex) || 0, source.length));
  const slice = source.length <= chars && Buffer.byteLength(source) <= bytes
    ? source
    : source.slice(start, start + chars);
  let out = "";
  for (const ch of slice) {
    if (out.length + ch.length > chars || Buffer.byteLength(out) + Buffer.byteLength(ch) > bytes) {
      break;
    }
    out += ch;
  }
  return out;
}

function parseDecisions(raw) {
  const text = String(raw ?? "");
  if (!/^# Discussion & Decision Ledger\r?\n/.test(text)) {
    throw new Error("Malformed decision ledger header");
  }
  const entries = [];
  const chunks = text.split(/^##\s+/m).slice(1);
  const fieldMap = {
    status: "status",
    source: "source",
    session: "session_id",
    updated: "updated_at",
    notes: "notes",
  };
  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const topic = lines.shift().trim();
    if (!topic) continue;
    const entry = { topic };
    for (const line of lines) {
      const match = /^-\s+(Status|Source|Session|Updated|Notes):\s*(.*)$/i.exec(line.trim());
      if (match) {
        entry[fieldMap[match[1].toLowerCase()]] = match[2].trim();
      }
    }
    entries.push(entry);
  }
  return entries;
}

function serializeDecisionLedger(entries) {
  return [
    "# Discussion & Decision Ledger",
    "",
    ...entries.flatMap((entry) => [
      `## ${entry.topic}`,
      `- Status: ${entry.status}`,
      `- Source: ${entry.source || "unspecified"}`,
      `- Session: ${entry.session_id || "unspecified"}`,
      `- Updated: ${entry.updated_at}`,
      `- Notes: ${entry.notes || ""}`,
      "",
    ]),
  ].join("\n");
}

export const TRUSTED_SCHEMA_VERSION = "1.1";
export const STATE_DIR_NAME = ".context-baton";

export const ERROR_CODES = Object.freeze({
  FINGERPRINT_MISSING: "FINGERPRINT_MISSING",
  FINGERPRINT_INVALID: "FINGERPRINT_INVALID",
  FINGERPRINT_MISMATCH: "FINGERPRINT_MISMATCH",
  WORKTREE_DIRTY: "WORKTREE_DIRTY",
  NOT_A_GIT_REPO: "NOT_A_GIT_REPO",
  SCHEMA_INVALID: "SCHEMA_INVALID",
  PRD_MISSING: "PRD_MISSING",
  PRD_HASH_MISMATCH: "PRD_HASH_MISMATCH",
  PRD_UPDATE_UNCONFIRMED: "PRD_UPDATE_UNCONFIRMED",
  SECRET_DETECTED: "SECRET_DETECTED",
  UNVERIFIED_EVIDENCE: "UNVERIFIED_EVIDENCE",
  GENERATION_CONFLICT: "GENERATION_CONFLICT",
  SESSION_SUPERSEDED: "SESSION_SUPERSEDED",
  SESSION_DELETION_FORBIDDEN: "SESSION_DELETION_FORBIDDEN",
  HANDOFF_ALREADY_PENDING: "HANDOFF_ALREADY_PENDING",
  HANDOFF_PENDING_MISSING: "HANDOFF_PENDING_MISSING",
  HANDOFF_ACK_MISMATCH: "HANDOFF_ACK_MISMATCH",
  STATE_NOT_INITIALIZED: "STATE_NOT_INITIALIZED",
  CORRUPT_STATE: "CORRUPT_STATE",
  ROLLBACK_UNAVAILABLE: "ROLLBACK_UNAVAILABLE",
  HANDOFF_TIMEOUT: "HANDOFF_TIMEOUT",
  INVALID_SCOPE: "INVALID_SCOPE",
  FOREIGN_REPOSITORY: "FOREIGN_REPOSITORY",
  REDACTION_ALLOWLIST_INVALID: "REDACTION_ALLOWLIST_INVALID",
});

const REQUIRED_BINDING_FIELDS = Object.freeze([
  "repo_root",
  "worktree",
  "branch",
  "session_id",
  "baton_id",
]);

const ALLOWED_BINDING_KEYS = new Set([
  "repo_root",
  "worktree",
  "branch",
  "session_id",
  "baton_id",
  "remote_url",
  "repo_subpath",
  "head_sha",
]);

const ALLOWED_BATON_KEYS = new Set([
  "schema_version",
  "baton_id",
  "generation",
  "state",
  "binding",
  "prd",
  "sections",
  "updated_at",
]);

const ALLOWED_PRD_KEYS = new Set(["version", "sha256"]);

const ALLOWED_SECTIONS_KEYS = new Set([
  "hard_constraints",
  "verified",
  "failed_attempts",
  "next_step",
]);

const ALLOWED_VERIFIED_ENTRY_KEYS = new Set(["claim", "evidence", "grade", "status"]);
const ALLOWED_EVIDENCE_KEYS = new Set(["type", "ref", "summary"]);

const ALLOWED_OWNER_KEYS = new Set([
  "schema_version",
  "active_session_id",
  "active_baton_id",
  "generation",
  "binding",
  "prd_version",
  "prd_hash",
  "updated_at",
]);

const ALLOWED_PENDING_KEYS = new Set([
  "schema_version",
  "baton_id",
  "from_session_id",
  "from_baton_id",
  "to_session_id",
  "base_generation",
  "generation",
  "prd_version",
  "prd_hash",
  "binding",
  "prepared_at",
  "worktree_sha256",
  "timeout_ms",
  "expires_at",
  "state",
  "expired_at",
]);

function assertNoUnknownKeys(obj, allowedKeys, contextLabel, errorCode = ERROR_CODES.SCHEMA_INVALID) {
  const unknown = Object.keys(obj).filter((key) => !allowedKeys.has(key));
  if (unknown.length > 0) {
    throw new TrustedCoreError(
      errorCode,
      `Unknown property in ${contextLabel}: ${unknown.join(", ")}.`,
      { context: contextLabel, unknownKeys: unknown }
    );
  }
}

const VALID_EVIDENCE_TYPES = new Set(["command", "test", "diff"]);
const PLACEHOLDER_REFS = new Set([
  "",
  "none",
  "n/a",
  "na",
  "todo",
  "tbd",
  "pending",
  "unverified",
  "unknown",
  "-",
  "?",
]);
const VALID_BATON_STATES = new Set(["active", "pending", "superseded"]);
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_SCOPE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DECISION_STATUSES = new Set(["Decided", "Deferred", "Rejected"]);

export function validateScope(scope) {
  if (scope == null) return null;
  if (typeof scope !== "string" || !SAFE_SCOPE_RE.test(scope) || scope.endsWith(".") ||
      /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(scope)) {
    throw new TrustedCoreError(ERROR_CODES.INVALID_SCOPE, "Expected a portable scope name of 1–64 characters.");
  }
  return scope;
}

export const normalizeScope = validateScope;

const REQUIRED_MARKDOWN_HEADINGS = Object.freeze([
  "## 1. Uncompressed Hard Constraints",
  "## 2. Verified Facts",
  "## 3. Failed Attempts & Pitfalls",
  "## 4. Single Explicit Next Step",
]);

function bindingPath(input, field) {
  const absolute = normalizeAbsolutePath(input, field);
  // Keep distinct local accounts distinct without persisting the user name.
  return absolute.replace(USER_HOME, (home) => "/.local-" + computeSha256(home).slice(0, 24));
}

export class TrustedCoreError extends Error {
  constructor(code, message, details = {}) {
    super(redactSecretsAndPii(String(message || code)));
    this.name = "TrustedCoreError";
    this.code = code;
    this.details = JSON.parse(JSON.stringify(details, (_key, value) =>
      typeof value === "string" ? redactSecretsAndPii(value) : value));
  }

  toJSON() {
    return {
      ok: false,
      code: this.code,
      message: this.message,
      details: this.details,
    };
  }
}

export function computeSha256(content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content ?? ""), "utf8");
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function timingSafeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function normalizeAbsolutePath(input, fieldName = "path") {
  if (typeof input !== "string" || input.trim() === "") {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      `Missing required absolute path for ${fieldName}.`,
      { field: fieldName }
    );
  }
  const trimmed = input.trim();
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  const isPosixAbs = trimmed.startsWith("/");
  if (process.platform === "win32" && isPosixAbs && !trimmed.startsWith("//")) {
    return path.posix.normalize(trimmed);
  }
  if (!path.isAbsolute(trimmed) && !isWinAbs && !isPosixAbs) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_INVALID,
      `Field ${fieldName} must be an absolute path.`,
      { field: fieldName }
    );
  }
  let resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed;
  try {
    if (fs.existsSync(resolved)) {
      resolved = fs.realpathSync.native ? fs.realpathSync.native(resolved) : fs.realpathSync(resolved);
    }
  } catch {
    // Keep path.resolve value if realpath is unavailable.
  }
  let normalized = resolved.replace(/\\/g, "/");
  if (/^[a-z]:\//.test(normalized)) {
    normalized = normalized[0].toUpperCase() + normalized.slice(1);
  }
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return normalized;
}

function comparePaths(a, b) {
  if (process.platform === "win32") {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

export function normalizeBinding(binding) {
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      "Fingerprint binding object is required.",
      { missing: [...REQUIRED_BINDING_FIELDS] }
    );
  }
  const missing = [];
  for (const field of REQUIRED_BINDING_FIELDS) {
    if (typeof binding[field] !== "string" || binding[field].trim() === "") {
      missing.push(field);
    }
  }
  if (missing.length > 0) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      `Fingerprint binding missing required fields: ${missing.join(", ")}.`,
      { missing }
    );
  }
  if (Object.hasOwn(Object.prototype, binding.session_id.trim())) {
    throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_INVALID, "Reserved session identifier.");
  }
  const branch = binding.branch.trim();
  if (/[\r\n]/.test(branch)) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_INVALID,
      "Fingerprint branch must be a single-line non-empty string.",
      { field: "branch" }
    );
  }
  const normalized = {
    repo_root: bindingPath(binding.repo_root, "repo_root"),
    worktree: bindingPath(binding.worktree, "worktree"),
    branch,
    session_id: binding.session_id.trim(),
    baton_id: binding.baton_id.trim(),
  };
  if (binding.remote_url === null) normalized.remote_url = null;
  else if (binding.remote_url !== undefined) {
    if (typeof binding.remote_url !== "string") {
      throw new TrustedCoreError(
        ERROR_CODES.SCHEMA_INVALID,
        "binding.remote_url must be a string when provided.",
        { field: "binding.remote_url" }
      );
    }
    if (binding.remote_url.trim()) {
      normalized.remote_url = normalizeRemoteUrl(binding.remote_url);
    }
  }
  if (binding.repo_subpath !== undefined && binding.repo_subpath !== null) {
    if (typeof binding.repo_subpath !== "string") {
      throw new TrustedCoreError(
        ERROR_CODES.SCHEMA_INVALID,
        "binding.repo_subpath must be a string when provided.",
        { field: "binding.repo_subpath" }
      );
    }
    if (binding.repo_subpath.trim()) {
      const hint = binding.repo_subpath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
      if (/^(?:\/|[A-Za-z]:)/.test(hint) || hint.split("/").includes("..")) {
        throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_INVALID, "Expected a relative repository subpath.");
      }
      normalized.repo_subpath = path.posix.normalize(hint);
    }
  }
  if (binding.head_sha != null) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(binding.head_sha)) {
      throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_INVALID, "Invalid Git HEAD.");
    }
    normalized.head_sha = binding.head_sha;
  }
  return normalized;
}

/** Normalize SSH and HTTPS remotes to the same host/path identity. */
export function normalizeRemoteUrl(input) {
  if (typeof input !== "string" || !input.trim()) return null;
  let value = input.trim().replace(/^git\+/, "").replace(/\\/g, "/");
  if (/^(?:\/|\.{1,2}\/|[a-z]:\/|file:)/i.test(value)) {
    return value.replace(/\/+$/, "").replace(/\.git$/i, "");
  }
  value = value.replace(/^[^/@:\s]+@([^/:]+):/, "ssh://$1/");
  try {
    const url = new URL(value.includes("://") ? value : "https://" + value);
    const project = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
    if (!project || !url.hostname) throw new Error();
    const port = url.protocol === "ssh:" && url.port === "22" ? "" : url.port;
    return url.hostname.toLowerCase() + (port ? ":" + port : "") + "/" + project;
  } catch {
    throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_INVALID, "Malformed Git remote identity.");
  }
}

export function verifyFingerprint(
  expectedBinding,
  actualBinding,
  { requireCleanWorktree = false, dirtyFiles = [] } = {}
) {
  const policy = verifyFingerprintPolicy(expectedBinding, actualBinding);
  if (!policy.ok) {
    throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_MISMATCH,
      "Repository anchor changed. Inspect the differences and reanchor explicitly.",
      { recoverable: true, needs_reanchor: true, warnings: policy.warnings });
  }

  if (requireCleanWorktree && Array.isArray(dirtyFiles) && dirtyFiles.length > 0) {
    throw new TrustedCoreError(
      ERROR_CODES.WORKTREE_DIRTY,
      `Worktree has ${dirtyFiles.length} uncommitted or untracked change(s); fail-closed.`,
      { dirtyCount: dirtyFiles.length, dirtyFiles: dirtyFiles.slice(0, 20) }
    );
  }

  return policy;
}

/**
 * Compare repository identity separately from volatile branch/worktree details.
 * A foreign remote is a hard reject. A same-repository branch/worktree move is a
 * recoverable warning and requires explicit acceptance before it can be reanchored.
 */
export function verifyFingerprintPolicy(
  expectedBinding,
  actualBinding,
  { acceptBranchChange = false, acceptWorktreeMove = false } = {}
) {
  const expected = normalizeBinding(expectedBinding);
  const actual = normalizeBinding(actualBinding);
  const sameRoot = comparePaths(expected.repo_root, actual.repo_root);
  // A pre-v1.1 anchor may lack remote data. It can only match its original root.
  const anchored = Object.hasOwn(expected, "remote_url");
  const sameRemote = Boolean(expected.remote_url && expected.remote_url === actual.remote_url);
  const remoteChanged = anchored && expected.remote_url !== (actual.remote_url ?? null);
  const subpathChanged = (expected.repo_subpath ?? ".") !== (actual.repo_subpath ?? ".");
  const identity = ["session_id", "baton_id"].filter((field) => expected[field] !== actual[field]);
  if (remoteChanged || subpathChanged || (!sameRoot && !sameRemote) || identity.length) {
    const fields = [...identity];
    if (remoteChanged) fields.push("remote_url");
    if (subpathChanged) fields.push("repo_subpath");
    if (!sameRoot && !sameRemote) fields.push("repo_root");
    throw new TrustedCoreError(
      remoteChanged || subpathChanged ? ERROR_CODES.FOREIGN_REPOSITORY : ERROR_CODES.FINGERPRINT_MISMATCH,
      "Repository or session identity differs. Reanchoring is forbidden.",
      { hard_reject: true, fields }
    );
  }
  const warnings = [];
  for (const field of ["repo_root", "worktree", "branch", "head_sha"]) {
    if (field === "head_sha" && !expected[field]) continue;
    const same = field === "repo_root" || field === "worktree"
      ? comparePaths(expected[field], actual[field]) : expected[field] === actual[field];
    if (!same) warnings.push({
      field, expected: redactSecretsAndPii(expected[field]),
      actual: actual[field] == null ? null : redactSecretsAndPii(actual[field]), recoverable: true,
    });
  }
  const ok = warnings.every(({ field }) =>
    field === "branch" || field === "head_sha" ? acceptBranchChange : acceptWorktreeMove);
  return { ok, binding: actual, warnings, recoverable: !ok, needs_reanchor: !ok, accepted: ok && warnings.length > 0 };
}

// Porcelain v2 includes the staged blob and mode. Git does not hash working
// copies or untracked files, so bind those bytes separately without writing objects.
function hashWorktreeEntry(hash, buf, root, record, name) {
  try {
    if (record.startsWith("u ") || /^1 .. S/.test(record) || name.endsWith("/")) {
      throw new Error();
    }
    // lstat and O_NOFOLLOW only protect the final component. A deleted
    // tracked path may now lie below a directory link or Windows junction.
    const parts = name.split("/");
    if (parts.some(part => !part || part === "." || part === ".." || path.basename(part) !== part)) throw new Error();
    let file = root;
    let stat;
    for (const [i, part] of parts.entries()) {
      file = path.join(file, part);
      stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) break;
      if (i < parts.length - 1 && !stat.isDirectory()) {
        // A regular file can replace a tracked directory. Git lists that
        // file separately and reports its former children as deleted.
        if (!stat.isFile()) throw new Error();
        stat = undefined;
        break;
      }
    }
    hash.update(record).update("\0");
    if (!stat) {
      if (!/^1 (D.|.D)/.test(record)) throw new Error();
      hash.update("deleted\0");
    } else if (stat.isDirectory() && /^1 (D.|.D)/.test(record)) {
      // Git reports the replacement directory's visible children separately.
      hash.update("directory\0");
    } else if (stat.isSymbolicLink()) {
      hash.update("link\0").update(fs.readlinkSync(file, { encoding: "buffer" })).update("\0");
    } else if (stat.isFile()) {
      hash.update("file " + stat.mode + " " + stat.size + "\0");
      const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        let count = 0;
        while (count < stat.size) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, stat.size - count));
          if (!n) throw new Error();
          hash.update(buf.subarray(0, n));
          count += n;
        }
        const after = fs.fstatSync(fd);
        if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ino !== stat.ino) throw new Error();
      } finally {
        fs.closeSync(fd);
      }
    } else throw new Error();
  } catch {
    throw new TrustedCoreError(ERROR_CODES.WORKTREE_DIRTY, "Cannot safely snapshot a changed path.");
  }
}

export function collectRepoBinding(cwd = process.cwd(), { session_id = "", baton_id = "", snapshot = false } = {}) {
  const targetCwd = normalizeAbsolutePath(path.resolve(cwd), "cwd");
  const runGit = (args, raw = false) => {
    try {
      const stdout = execFileSync("git", args, {
        cwd: targetCwd,
        encoding: raw ? "buffer" : "utf8",
        // -uall lists every untracked path. Never accept partial status.
        maxBuffer: raw ? 16 * 1024 * 1024 : 1024 * 1024,
        timeout: 15000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        ok: true,
        stdout: raw ? new TextDecoder("utf-8", { fatal: true }).decode(stdout) : stdout.trim(),
      };
    } catch (err) {
      return { ok: false, stdout: "", status: err.status };
    }
  };

  const top = runGit(["rev-parse", "--show-toplevel"]);
  if (!top.ok || !top.stdout) {
    throw new TrustedCoreError(
      ERROR_CODES.NOT_A_GIT_REPO,
      "Directory is not inside a git worktree; cannot establish trusted repo binding.",
      { cwd: targetCwd }
    );
  }

  const worktree = normalizeAbsolutePath(top.stdout, "worktree");
  const commonDirRes = runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  let repoRoot = worktree;
  if (commonDirRes.ok && commonDirRes.stdout) {
    const commonAbs = path.resolve(worktree, commonDirRes.stdout);
    repoRoot =
      path.basename(commonAbs) === ".git"
        ? normalizeAbsolutePath(path.dirname(commonAbs), "repo_root")
        : normalizeAbsolutePath(commonAbs, "repo_root");
  }

  const branchRes = runGit(["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const headRes = runGit(["rev-parse", "--verify", "HEAD"]);
  const remoteRes = runGit(["config", "--get", "remote.origin.url"]);
  if (!remoteRes.ok && remoteRes.status !== 1) {
    throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_INVALID, "Could not read the Git remote.");
  }
  const statusRes = runGit(["--no-optional-locks", "status", "--porcelain=v2", "-z",
    "--no-renames", "--ignore-submodules=none", "-uall"], true);
  if ((!branchRes.stdout && !headRes.ok) || !statusRes.ok || !commonDirRes.ok) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_INVALID,
      "Failed to read git branch or worktree status.",
      { worktree }
    );
  }

  const subpath = path.relative(worktree, targetCwd).split(path.sep).join("/") || ".";
  const internal = path.posix.join(subpath, STATE_DIR_NAME);
  const dirtyFiles = [];
  const hash = snapshot ? crypto.createHash("sha256") : null;
  let buffer;
  for (const record of statusRes.stdout.split("\0")) {
    if (!record) continue;
    // Fixed fields before the raw path: 8 for ordinary changes, 10 for conflicts.
    const fields = record[0] === "1" ? 8 : record[0] === "u" ? 10 : 1;
    const name = record.split(" ").slice(fields).join(" ");
    // Keep raw paths for hashing, but do not inject control characters into reports.
    if (!name || !["1", "u", "?"].includes(record[0])) {
      throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_INVALID, "Unexpected Git status record.");
    }
    if (name.startsWith(internal + "/")) continue;
    const xy = record[0] === "?" ? "??" : record.slice(2, 4).replaceAll(".", " ");
    dirtyFiles.push(xy + " " + (/[\x00-\x1f]/.test(name) ? JSON.stringify(name) : name));
    if (hash) hashWorktreeEntry(hash, buffer ??= Buffer.allocUnsafe(65536), worktree, record, name);
  }

  const binding = {
    repo_root: repoRoot,
    worktree,
    branch: branchRes.stdout || "HEAD",
    ...(headRes.ok ? { head_sha: headRes.stdout } : {}),
    repo_subpath: subpath,
    session_id: String(session_id || "").trim(),
    baton_id: String(baton_id || "").trim(),
    remote_url: remoteRes.ok ? normalizeRemoteUrl(remoteRes.stdout) : null,
  };

  return {
    binding,
    head: headRes.ok ? headRes.stdout : null,
    dirtyFiles,
    isClean: dirtyFiles.length === 0,
    ...(hash && dirtyFiles.length ? { worktree_sha256: hash.digest("hex") } : {}),
  };
}

function sanitizeDeep(value, policy, findingsAcc, seen = new WeakSet(), allowlist = []) {
  if (policy !== "block" && policy !== "redact") {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Invalid redaction policy.");
  }
  if (typeof value === "string") {
    const scan = redactWithPreview(value, { allowlist });
    if (scan.findings.length) {
      findingsAcc.push(...scan.findings);
      if (policy === "block") {
        throw new TrustedCoreError(
          ERROR_CODES.SECRET_DETECTED,
          `Blocked plaintext secret or PII before persistence (${scan.findings.map((f) => f.category).join(", ")}).`,
          { findings: scan.findings }
        );
      }
      return scan.value;
    }
    return value;
  }
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeep(item, policy, findingsAcc, seen, allowlist));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = sanitizeDeep(v, policy, findingsAcc, seen, allowlist);
  }
  return out;
}

export function verifyEvidenceGrading(verifiedItems) {
  if (!Array.isArray(verifiedItems)) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "sections.verified must be an array.",
      { field: "sections.verified" }
    );
  }
  const normalized = [];
  for (let i = 0; i < verifiedItems.length; i++) {
    const item = verifiedItems[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new TrustedCoreError(
        ERROR_CODES.UNVERIFIED_EVIDENCE,
        `Verified entry at index ${i} must be an object with claim and concrete evidence.`,
        { index: i }
      );
    }
    assertNoUnknownKeys(item, ALLOWED_VERIFIED_ENTRY_KEYS, `sections.verified[${i}]`);
    if (item.grade !== undefined && typeof item.grade !== "string") {
      throw new TrustedCoreError(
        ERROR_CODES.SCHEMA_INVALID,
        `sections.verified[${i}].grade must be a string when provided.`,
        { index: i, field: "grade" }
      );
    }
    if (item.status !== undefined && typeof item.status !== "string") {
      throw new TrustedCoreError(
        ERROR_CODES.SCHEMA_INVALID,
        `sections.verified[${i}].status must be a string when provided.`,
        { index: i, field: "status" }
      );
    }
    if (
      (typeof item.grade === "string" && item.grade.trim().toLowerCase() !== "verified") ||
      (typeof item.status === "string" && item.status.trim().toLowerCase() !== "verified")
    ) {
      throw new TrustedCoreError(
        ERROR_CODES.UNVERIFIED_EVIDENCE,
        `Unverified/pending item at index ${i} cannot enter sections.verified.`,
        { index: i }
      );
    }
    const claim = typeof item.claim === "string" ? item.claim.trim() : "";
    if (!claim) {
      throw new TrustedCoreError(
        ERROR_CODES.UNVERIFIED_EVIDENCE,
        `Verified entry at index ${i} is missing a non-empty claim.`,
        { index: i }
      );
    }
    const ev = item.evidence;
    if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
      throw new TrustedCoreError(
        ERROR_CODES.UNVERIFIED_EVIDENCE,
        `Verified entry "${claim.slice(0, 60)}" has no attached evidence object.`,
        { index: i }
      );
    }
    assertNoUnknownKeys(ev, ALLOWED_EVIDENCE_KEYS, `sections.verified[${i}].evidence`);
    if (ev.summary !== undefined && typeof ev.summary !== "string") {
      throw new TrustedCoreError(
        ERROR_CODES.SCHEMA_INVALID,
        `sections.verified[${i}].evidence.summary must be a string when provided.`,
        { index: i, field: "evidence.summary" }
      );
    }
    const type = typeof ev.type === "string" ? ev.type.trim().toLowerCase() : "";
    const ref = typeof ev.ref === "string" ? ev.ref.trim() : "";
    if (!VALID_EVIDENCE_TYPES.has(type)) {
      throw new TrustedCoreError(
        ERROR_CODES.UNVERIFIED_EVIDENCE,
        `Verified entry at index ${i} has invalid evidence.type "${type}" (expected command, test, or diff).`,
        { index: i, type }
      );
    }
    if (!ref || PLACEHOLDER_REFS.has(ref.toLowerCase())) {
      throw new TrustedCoreError(
        ERROR_CODES.UNVERIFIED_EVIDENCE,
        `Verified entry at index ${i} is missing a concrete evidence.ref.`,
        { index: i, type }
      );
    }
    normalized.push({
      claim,
      evidence: {
        type,
        ref,
        ...(typeof ev.summary === "string" && ev.summary.trim()
          ? { summary: ev.summary.trim() }
          : {}),
      },
    });
  }
  return normalized;
}

export function validateBatonSchema(baton) {
  if (!baton || typeof baton !== "object" || Array.isArray(baton)) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Baton payload must be a plain object.");
  }
  assertNoUnknownKeys(baton, ALLOWED_BATON_KEYS, "baton");

  if (baton.schema_version !== TRUSTED_SCHEMA_VERSION) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      `Unsupported or missing schema_version (expected "${TRUSTED_SCHEMA_VERSION}").`,
      { schema_version: baton.schema_version ?? null }
    );
  }

  if (typeof baton.baton_id !== "string" || baton.baton_id.trim() === "") {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "baton_id must be a non-empty string.", {
      field: "baton_id",
    });
  }

  if (!Number.isSafeInteger(baton.generation) || baton.generation < 1) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "generation must be a positive integer.",
      { field: "generation", value: baton.generation ?? null }
    );
  }

  if (!VALID_BATON_STATES.has(baton.state)) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      `Invalid baton state "${baton.state}".`,
      { field: "state" }
    );
  }

  if (
    baton.updated_at !== undefined &&
    (typeof baton.updated_at !== "string" || baton.updated_at.trim() === "")
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "updated_at must be a non-empty string when provided.",
      { field: "updated_at" }
    );
  }

  if (!baton.binding || typeof baton.binding !== "object" || Array.isArray(baton.binding)) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      "Fingerprint binding object is required.",
      { missing: [...REQUIRED_BINDING_FIELDS] }
    );
  }
  assertNoUnknownKeys(baton.binding, ALLOWED_BINDING_KEYS, "binding");
  const binding = normalizeBinding(baton.binding);
  if (binding.baton_id !== baton.baton_id.trim()) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISMATCH,
      "binding.baton_id must exactly match top-level baton_id.",
      { expected: baton.baton_id.trim(), actual: binding.baton_id }
    );
  }

  if (!baton.prd || typeof baton.prd !== "object" || Array.isArray(baton.prd)) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "prd anchor metadata is required.", {
      field: "prd",
    });
  }
  assertNoUnknownKeys(baton.prd, ALLOWED_PRD_KEYS, "prd");
  if (typeof baton.prd.version !== "string" || baton.prd.version.trim() === "") {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "prd.version must be a non-empty string.", {
      field: "prd.version",
    });
  }
  if (typeof baton.prd.sha256 !== "string" || !SHA256_HEX_RE.test(baton.prd.sha256)) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "prd.sha256 must be a valid 64-character lowercase SHA-256 hex digest.",
      { field: "prd.sha256" }
    );
  }

  if (!baton.sections || typeof baton.sections !== "object" || Array.isArray(baton.sections)) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "sections object is required.", {
      field: "sections",
    });
  }
  assertNoUnknownKeys(baton.sections, ALLOWED_SECTIONS_KEYS, "sections");

  const { hard_constraints, verified, failed_attempts, next_step } = baton.sections;
  if (
    !Array.isArray(hard_constraints) ||
    hard_constraints.length === 0 ||
    hard_constraints.some((c) => typeof c !== "string" || c.trim() === "")
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "sections.hard_constraints must be a non-empty array of non-empty strings.",
      { field: "sections.hard_constraints" }
    );
  }

  const normalizedVerified = verifyEvidenceGrading(verified);

  if (
    !Array.isArray(failed_attempts) ||
    failed_attempts.some((f) => typeof f !== "string" || f.trim() === "")
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "sections.failed_attempts must be an array of non-empty strings.",
      { field: "sections.failed_attempts" }
    );
  }

  if (typeof next_step !== "string" || next_step.trim() === "") {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "sections.next_step must be a non-empty string.",
      { field: "sections.next_step" }
    );
  }

  return {
    schema_version: TRUSTED_SCHEMA_VERSION,
    baton_id: baton.baton_id.trim(),
    generation: baton.generation,
    state: baton.state,
    binding,
    prd: {
      version: baton.prd.version.trim(),
      sha256: baton.prd.sha256,
    },
    sections: {
      hard_constraints: hard_constraints.map((c) => c.trim()),
      verified: normalizedVerified,
      failed_attempts: failed_attempts.map((f) => f.trim()),
      next_step: next_step.trim(),
    },
    updated_at:
      typeof baton.updated_at === "string" && baton.updated_at.trim()
        ? baton.updated_at.trim()
        : new Date().toISOString(),
  };
}

export function serializeBatonMarkdown(baton) {
  const valid = validateBatonSchema(baton);
  return ["---", JSON.stringify(valid, null, 2), "---", renderBody(valid)].join("\n");
}

function renderBody(valid) {
  const constraintsBody = valid.sections.hard_constraints.map((c) => `- ${c}`).join("\n");
  const verifiedBody =
    valid.sections.verified.length > 0
      ? valid.sections.verified
          .map(
            (v) =>
              `- ${v.claim} [evidence: ${v.evidence.type} | ${v.evidence.ref}${
                v.evidence.summary ? ` | ${v.evidence.summary}` : ""
              }]`
          )
          .join("\n")
      : "- None recorded yet.";
  const failedBody =
    valid.sections.failed_attempts.length > 0
      ? valid.sections.failed_attempts.map((f) => `- ${f}`).join("\n")
      : "- None recorded.";

  return [
    "",
    `# Context Baton: ${valid.baton_id} (gen ${valid.generation})`,
    "",
    REQUIRED_MARKDOWN_HEADINGS[0],
    constraintsBody,
    "",
    REQUIRED_MARKDOWN_HEADINGS[1],
    verifiedBody,
    "",
    REQUIRED_MARKDOWN_HEADINGS[2],
    failedBody,
    "",
    REQUIRED_MARKDOWN_HEADINGS[3],
    valid.sections.next_step,
    "",
  ].join("\n");
}

export function parseAndValidateBatonMarkdown(rawText) {
  if (typeof rawText !== "string" || rawText.trim().length === 0) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Baton markdown is empty or unreadable.");
  }

  const normalized = rawText.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(normalized);
  if (!match) {
    throw new TrustedCoreError(
      ERROR_CODES.CORRUPT_STATE,
      "Baton markdown is missing valid delimited JSON frontmatter."
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(match[1]);
  } catch (err) {
    throw new TrustedCoreError(
      ERROR_CODES.CORRUPT_STATE,
      `Corrupted baton frontmatter JSON: ${err.message}`
    );
  }

  const baton = validateBatonSchema(parsed);
  if (match[2] !== renderBody(baton).replace(/\r\n/g, "\n")) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Markdown body diverged from the validated baton.");
  }
  return baton;
}

function rejectLink(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new TrustedCoreError(ERROR_CODES.INVALID_SCOPE, "State paths cannot be links or junctions.");
  }
}

function getStatePaths(repoRoot, { scope = null } = {}) {
  const root = normalizeAbsolutePath(path.resolve(repoRoot), "repo_root");
  const safeScope = normalizeScope(scope);
  const baseDir = path.join(root, STATE_DIR_NAME);
  const dir = safeScope ? path.join(baseDir, "scopes", safeScope) : baseDir;
  rejectLink(baseDir);
  if (safeScope) {
    const parent = path.join(baseDir, "scopes");
    rejectLink(parent);
    rejectLink(dir);
    if (fs.existsSync(dir) && !fs.readdirSync(parent).includes(safeScope)) {
      throw new TrustedCoreError(ERROR_CODES.INVALID_SCOPE, "The scope name must match its on-disk casing.");
    }
  }
  const paths = {
    repoRoot: root,
    scope: safeScope,
    baseDir,
    dir,
    currentPath: path.join(dir, "CURRENT.md"),
    prevPath: path.join(dir, "PREV.md"),
    prdPath: path.join(dir, "PRD.md"),
    ownerPath: path.join(dir, "owner.lock"),
    sessionsPath: path.join(dir, "sessions.json"),
    journalPath: path.join(dir, ".owner-transaction.json"),
    transcriptPath: path.join(dir, "TRANSCRIPT.jsonl"),
    decisionsPath: path.join(dir, "DECISIONS.md"),
    pendingJsonPath: path.join(dir, "pending-handoff.json"),
    pendingMdPath: path.join(dir, "PENDING.md"),
    archiveDir: path.join(dir, "archive"),
    lockDir: path.join(dir, ".locks"),
  };
  for (const [key, file] of Object.entries(paths)) {
    if (key.endsWith("Path") || key === "archiveDir" || key === "lockDir") rejectLink(file);
  }
  return paths;
}

export function readRedactionAllowlist(repoRoot, { scope = null } = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  const local = path.join(paths.dir, "redact.ignore");
  rejectLink(local);
  const file = fs.existsSync(local) ? local : path.join(paths.baseDir, "redact.ignore");
  rejectLink(file);
  if (!fs.existsSync(file)) return { file, rules: [] };
  const rules = fs
    .readFileSync(file, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (rules.length > 128 || rules.some((rule) => rule.length > 512 || /^re:|[\x00-\x1f]/.test(rule))) {
    throw new TrustedCoreError(ERROR_CODES.REDACTION_ALLOWLIST_INVALID,
      "Use at most 128 single-line literal fixtures of at most 512 characters each.");
  }
  return { file, rules };
}

function renameAtomicWithRetry(tmpPath, outPath) {
  const maxAttempts = process.platform === "win32" ? 4 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(tmpPath, outPath);
      return;
    } catch (err) {
      const retryable =
        process.platform === "win32" &&
        attempt < maxAttempts &&
        (err?.code === "EPERM" || err?.code === "EACCES");
      if (!retryable) throw err;
    }
  }
}

function writeFileAtomicValidated(paths, outPath, content, validateFn = null) {
  assertFinalSerializedClean(content, paths);
  if (typeof content !== "string" || content.length === 0) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Refusing to write empty content.");
  }
  const dir = path.dirname(outPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(outPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", flag: "wx", mode: 0o600, flush: true });
    const onDisk = fs.readFileSync(tmpPath, "utf8");
    if (onDisk !== content || onDisk.length === 0) {
      throw new TrustedCoreError(
        ERROR_CODES.CORRUPT_STATE,
        "Temp file verification failed before rename."
      );
    }
    if (typeof validateFn === "function") {
      validateFn(onDisk);
    }
    renameAtomicWithRetry(tmpPath, outPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return outPath;
}

function writeImmutableArchiveFile(paths, archivePath, content) {
  assertFinalSerializedClean(content, paths);
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  fs.writeFileSync(archivePath, content, { encoding: "utf8", flag: "wx", mode: 0o400, flush: true });
  fs.chmodSync(archivePath, 0o400);
  if (fs.statSync(archivePath).mode & 0o222) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Failed to protect the archive.");
  }
}

function readJsonStrict(filePath, missingCode = ERROR_CODES.STATE_NOT_INITIALIZED) {
  if (!fs.existsSync(filePath)) {
    throw new TrustedCoreError(
      missingCode,
      `Required state file not found: ${path.basename(filePath)}`,
      { file: path.basename(filePath) }
    );
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new TrustedCoreError(
      ERROR_CODES.CORRUPT_STATE,
      `Corrupted JSON state file ${path.basename(filePath)}: ${err.message}`,
      { file: path.basename(filePath) }
    );
  }
}

export const ARCHIVE_LIMIT = 8;

function archiveFile(paths, relative, kind) {
  const filename = path.posix.basename(String(relative));
  const prefix = kind === "session" ? "session-" : "baton-";
  const ext = kind === "session" ? ".json" : ".md";
  if (relative !== "archive/" + filename || !filename.startsWith(prefix) || !filename.endsWith(ext) ||
      !/^[\w.-]+-gen\d+-[0-9a-f]{8}\.(?:md|json)$/.test(filename)) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Invalid archive reference.");
  }
  const file = path.join(paths.archiveDir, filename);
  rejectLink(file);
  return file;
}

// Keep the latest full snapshots. Older sessions remain immutable in sessions.json,
// with their succession pointer and a digest of the retired snapshot.
function compactSnapshots(paths, doc, keep) {
  const snapshots = Object.values(doc.sessions)
    .filter((rec) => rec.state === "superseded" && rec.archive_path)
    .sort((a, b) => b.generation - a.generation);
  const retired = [];
  for (const rec of snapshots.slice(keep)) {
    const file = archiveFile(paths, rec.archive_path, "session");
    const record = readJsonStrict(file);
    const snapshot = archiveFile(paths, record.archived_baton_path, "baton");
    const bytes = fs.readFileSync(snapshot);
    const baton = parseAndValidateBatonMarkdown(bytes.toString("utf8"));
    if (!record.readonly || record.session_id !== rec.session_id || record.baton_id !== rec.baton_id ||
        baton.binding.session_id !== rec.session_id || baton.baton_id !== rec.baton_id ||
        baton.generation !== rec.generation || record.generation !== rec.generation) {
      throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Refusing to retire an unrelated archive.");
    }
    doc.sessions[rec.session_id] = {
      session_id: rec.session_id, state: "superseded", readonly: true,
      baton_id: rec.baton_id, generation: rec.generation,
      superseded_at: rec.superseded_at, superseded_by: rec.superseded_by,
      snapshot_sha256: computeSha256(bytes), archive_path: null,
    };
    retired.push(file, snapshot);
  }
  return retired;
}

/**
 * Code-level invariant: sessions may NEVER be physically deleted from sessions.json,
 * and a `superseded` session tombstone may NEVER revert to `active` or lose its archive record.
 */
function validateSessionTransition(paths, nextDoc) {
  const nextSessions = nextDoc.sessions;
  if (fs.existsSync(paths.sessionsPath)) {
    const prevDoc = readJsonStrict(paths.sessionsPath);
    const prevSessions = prevDoc?.sessions || {};
    for (const [id, prevRec] of Object.entries(prevSessions)) {
      const nextRec = nextSessions[id];
      if (!nextRec) {
        throw new TrustedCoreError(
          ERROR_CODES.SESSION_DELETION_FORBIDDEN,
          `Physical session deletion is forbidden; session "${id}" must remain in registry.`,
          { session_id: id }
        );
      }
      if (prevRec.state === "superseded") {
        if (nextRec.state !== "superseded" || !nextRec.superseded_by || !(nextRec.archive_path || nextRec.snapshot_sha256)) {
          throw new TrustedCoreError(
            ERROR_CODES.SESSION_SUPERSEDED,
            `Superseded session "${id}" is an immutable tombstone and cannot transition back to active.`,
            { session_id: id }
          );
        }
      }
    }
  }
}

function validateRegistry(owner, doc) {
  const sessions = doc?.sessions;
  if (doc?.schema_version !== TRUSTED_SCHEMA_VERSION || !sessions ||
      typeof sessions !== "object" || Array.isArray(sessions)) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Invalid session registry.");
  }
  const active = sessions[owner.active_session_id];
  if (active?.state !== "active" || active.baton_id !== owner.active_baton_id ||
      active.generation !== owner.generation || active.superseded_by !== null ||
      active.superseded_at !== null || active.archive_path !== null || active.readonly === true) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Active session diverged from owner.lock.");
  }
  verifyFingerprint(owner.binding, active.binding);
  assertNoUnknownKeys(active.binding, ALLOWED_BINDING_KEYS, "active session binding");
  const successors = new Set();
  for (const [id, record] of Object.entries(sessions)) {
    if (!id.trim() || record?.session_id !== id || !Number.isSafeInteger(record.generation) || record.generation < 1 ||
        typeof record.baton_id !== "string" || !record.baton_id.trim()) {
      throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Invalid session record.");
    }
    if (id === owner.active_session_id) continue;
    const pointer = record.superseded_by;
    const successor = sessions[pointer?.session_id];
    if (record.state !== "superseded" || !pointer || !successor || successors.has(pointer.session_id) ||
        pointer.session_id !== successor.session_id || !Number.isFinite(Date.parse(record.superseded_at)) ||
        pointer.baton_id !== successor.baton_id || !Number.isSafeInteger(pointer.generation) ||
        pointer.generation !== record.generation + 1 || pointer.generation > successor.generation ||
        !(record.archive_path || (record.readonly === true && SHA256_HEX_RE.test(record.snapshot_sha256)))) {
      throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Expected a single active owner and linked tombstones.");
    }
    successors.add(pointer.session_id);
  }
}

function readOwnership(paths) {
  const owner = validateOwnerLock(readJsonStrict(paths.ownerPath));
  const sessionsDoc = readJsonStrict(paths.sessionsPath, ERROR_CODES.CORRUPT_STATE);
  validateRegistry(owner, sessionsDoc);
  for (const rec of Object.values(sessionsDoc.sessions)) {
    if (!rec.archive_path) continue;
    const file = archiveFile(paths, rec.archive_path, "session");
    const archive = readJsonStrict(file, ERROR_CODES.CORRUPT_STATE);
    if (archive?.readonly !== true || archive.state !== "superseded" ||
        archive.session_id !== rec.session_id || archive.baton_id !== rec.baton_id ||
        archive.generation !== rec.generation || archive.superseded_at !== rec.superseded_at ||
        ["session_id", "baton_id", "generation"].some((key) => archive.superseded_by?.[key] !== rec.superseded_by[key]) ||
        !fs.existsSync(archiveFile(paths, archive.archived_baton_path, "baton"))) {
      throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Session registry diverged from its archive.");
    }
    verifyFingerprint(archive.binding, rec.binding);
  }
  return { owner, sessionsDoc };
}

// The registry rename commits ownership. Until then the journal holds the
// preimages needed to undo the other renames. A crash after the commit only
// leaves cleanup work. Readers and writers recover under the same scope lock.
function withStateLock(paths, fn) {
  return withRotationLock(paths.lockDir, () => {
    paths.allowlist = readRedactionAllowlist(paths.repoRoot, { scope: paths.scope }).rules;
    if (fs.existsSync(paths.journalPath)) recoverPublication(paths);
    return fn();
  });
}

function digestFile(file) {
  return fs.existsSync(file) ? computeSha256(fs.readFileSync(file)) : null;
}

function removeSnapshot(file) {
  if (!fs.existsSync(file)) return;
  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(err.code)) throw err;
    fs.chmodSync(file, 0o600);
    try {
      fs.unlinkSync(file);
    } catch (failure) {
      fs.chmodSync(file, 0o400);
      throw failure;
    }
  }
}

const OWNER_FILES = ["prdPath", "prevPath", "currentPath", "ownerPath"];

function recoverPublication(paths) {
  const journal = readJsonStrict(paths.journalPath, ERROR_CODES.CORRUPT_STATE);
  const tx = journal?.transaction;
  const registry = digestFile(paths.sessionsPath);
  if (!tx || journal.sha256 !== computeSha256(JSON.stringify(tx)) ||
      !SHA256_HEX_RE.test(tx.commit) || tx.commit === tx.base ||
      (registry !== tx.commit && registry !== tx.base) ||
      !Array.isArray(tx.files) || !Array.isArray(tx.created) || !Array.isArray(tx.retired)) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Cannot identify the ownership transaction.");
  }
  const committed = registry === tx.commit;
  if (!committed) {
    for (const { key, before, after } of tx.files.toReversed()) {
      if (!OWNER_FILES.includes(key) || !SHA256_HEX_RE.test(after) ||
          (before !== null && typeof before !== "string")) {
        throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Invalid recovery entry.");
      }
      const file = paths[key];
      const hash = digestFile(file);
      if (hash === (before === null ? null : computeSha256(before))) continue;
      if (hash !== after) {
        throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "State changed outside the transaction.");
      }
      if (before === null) fs.unlinkSync(file);
      else writeFileAtomicValidated(paths, file, before);
    }
  } else if (tx.created.length) {
    for (const file of [paths.pendingJsonPath, paths.pendingMdPath]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  }
  for (const rel of committed ? tx.retired : tx.created) {
    removeSnapshot(archiveFile(paths, rel, rel.endsWith(".md") ? "baton" : "session"));
  }
  fs.unlinkSync(paths.journalPath);
}

// Preflight the entire publication before creating even a temporary file.
// Snapshot data and undo records are subject to the same policy as CURRENT.
function publishState(paths, { owner, sessions, markdown, prev = markdown, prd, archives = [], retired = [] }) {
  validateRegistry(owner, sessions);
  validateSessionTransition(paths, sessions);
  const registry = JSON.stringify(sessions, null, 2) + "\n";
  const changes = [
    ...(prd === undefined ? [] : [["prdPath", prd]]),
    ["prevPath", prev, parseAndValidateBatonMarkdown],
    ["currentPath", markdown, parseAndValidateBatonMarkdown],
    ["ownerPath", JSON.stringify(owner, null, 2) + "\n", (s) => validateOwnerLock(JSON.parse(s))],
  ];
  assertFinalSerializedClean(registry, paths);
  for (const [rel, content] of archives) {
    assertFinalSerializedClean(content, paths);
    if (fs.existsSync(path.join(paths.dir, rel))) {
      throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Archive name already exists.");
    }
  }
  const files = changes.map(([key, content]) => {
    assertFinalSerializedClean(content, paths);
    const before = fs.existsSync(paths[key]) ? fs.readFileSync(paths[key], "utf8") : null;
    if (before !== null) assertFinalSerializedClean(before, paths);
    return { key, before, after: computeSha256(content) };
  });
  const tx = {
    base: digestFile(paths.sessionsPath), commit: computeSha256(registry), files,
    created: archives.map(([rel]) => rel),
    retired: retired.map((file) => "archive/" + path.basename(file)),
  };
  if (tx.base === tx.commit) {
    throw new TrustedCoreError(ERROR_CODES.GENERATION_CONFLICT, "Publication must advance ownership.");
  }
  const journal = { transaction: tx, sha256: computeSha256(JSON.stringify(tx)) };
  writeFileAtomicValidated(paths, paths.journalPath, JSON.stringify(journal), JSON.parse);
  try {
    for (const [rel, content] of archives) {
      writeImmutableArchiveFile(paths, path.join(paths.dir, rel), content);
    }
    for (const [key, content, validate] of changes) {
      writeFileAtomicValidated(paths, paths[key], content, validate);
    }
    writeFileAtomicValidated(paths, paths.sessionsPath, registry, (s) => validateRegistry(owner, JSON.parse(s)));
  } finally {
    // Idempotent even if recovery itself is interrupted.
    recoverPublication(paths);
  }
}

export function verifyPrdHash(repoRoot, expectedSha256, { scope = null } = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => checkPrdBytes(paths, expectedSha256));
}

function checkPrdBytes(paths, expectedSha256) {
  if (!fs.existsSync(paths.prdPath)) {
    throw new TrustedCoreError(ERROR_CODES.PRD_MISSING, "PRD.md anchor file is missing.", {
      path: paths.prdPath,
    });
  }
  const rawBytes = fs.readFileSync(paths.prdPath);
  const actualSha256 = computeSha256(rawBytes);
  if (typeof expectedSha256 !== "string" || !SHA256_HEX_RE.test(expectedSha256)) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "Expected PRD SHA-256 hash is invalid.",
      { expectedSha256: expectedSha256 ?? null }
    );
  }
  if (!timingSafeHexEqual(expectedSha256, actualSha256)) {
    throw new TrustedCoreError(
      ERROR_CODES.PRD_HASH_MISMATCH,
      "PRD.md SHA-256 hash mismatch detected; halt until explicit confirmed version update.",
      { expected: expectedSha256, actual: actualSha256 }
    );
  }
  return { ok: true, sha256: actualSha256 };
}

function assertFinalSerializedClean(serialized, { allowlist = [] } = {}) {
  const postScan = scanSecretsAndPii(serialized, { allowlist });
  if (!postScan.clean) {
    throw new TrustedCoreError(
      ERROR_CODES.SECRET_DETECTED,
      `Post-redaction verification failed; secrets/PII remained (${postScan.findings.map((f) => f.category).join(", ")}).`,
      { findings: postScan.findings }
    );
  }
}

function prepareSanitizedBaton(baton, secretPolicy, allowlist = []) {
  if (secretPolicy !== "redact" && secretPolicy !== "block") {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      `Invalid secretPolicy "${secretPolicy}" (expected "redact" or "block").`
    );
  }
  const findings = [];
  const sanitized = sanitizeDeep(baton, secretPolicy, findings, new WeakSet(), allowlist);
  const validated = validateBatonSchema(sanitized);
  const markdown = serializeBatonMarkdown(validated);
  assertFinalSerializedClean(markdown, { allowlist });
  return { baton: validated, markdown, redactions: findings };
}

function buildArchiveFilename(prefix, id, generation, ext) {
  const safeId = String(id || "unknown").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
  const nonce = crypto.randomBytes(4).toString("hex");
  return `${prefix}-${safeId}-gen${generation}-${nonce}.${ext}`;
}

export function validateOwnerLock(owner) {
  if (!owner || typeof owner !== "object" || Array.isArray(owner)) {
    throw new TrustedCoreError(
      ERROR_CODES.CORRUPT_STATE,
      "owner.lock must be a plain JSON object."
    );
  }
  assertNoUnknownKeys(owner, ALLOWED_OWNER_KEYS, "owner.lock", ERROR_CODES.SCHEMA_INVALID);
  if (owner.schema_version !== TRUSTED_SCHEMA_VERSION) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      `owner.lock has unsupported schema_version "${owner.schema_version ?? ""}".`,
      { field: "owner.lock.schema_version" }
    );
  }
  if (typeof owner.active_session_id !== "string" || owner.active_session_id.trim() === "") {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      "owner.lock is missing active_session_id.",
      { field: "owner.lock.active_session_id" }
    );
  }
  if (typeof owner.active_baton_id !== "string" || owner.active_baton_id.trim() === "") {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      "owner.lock is missing active_baton_id.",
      { field: "owner.lock.active_baton_id" }
    );
  }
  if (!Number.isSafeInteger(owner.generation) || owner.generation < 1) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "owner.lock generation must be a positive integer.",
      { field: "owner.lock.generation" }
    );
  }
  if (typeof owner.prd_version !== "string" || owner.prd_version.trim() === "") {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "owner.lock prd_version must be a non-empty string.",
      { field: "owner.lock.prd_version" }
    );
  }
  if (typeof owner.prd_hash !== "string" || !SHA256_HEX_RE.test(owner.prd_hash)) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "owner.lock prd_hash must be a valid 64-character lowercase SHA-256 hex digest.",
      { field: "owner.lock.prd_hash" }
    );
  }
  if (
    owner.updated_at !== undefined &&
    (typeof owner.updated_at !== "string" || owner.updated_at.trim() === "")
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "owner.lock updated_at must be a non-empty string when provided.",
      { field: "owner.lock.updated_at" }
    );
  }
  if (!owner.binding || typeof owner.binding !== "object" || Array.isArray(owner.binding)) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      "owner.lock binding object is required.",
      { field: "owner.lock.binding", missing: [...REQUIRED_BINDING_FIELDS] }
    );
  }
  assertNoUnknownKeys(owner.binding, ALLOWED_BINDING_KEYS, "owner.lock.binding");
  const normalizedBinding = normalizeBinding(owner.binding);
  if (normalizedBinding.session_id !== owner.active_session_id.trim()) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISMATCH,
      "owner.lock binding.session_id does not match owner.lock active_session_id.",
      { expected: owner.active_session_id.trim(), actual: normalizedBinding.session_id }
    );
  }
  if (normalizedBinding.baton_id !== owner.active_baton_id.trim()) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISMATCH,
      "owner.lock binding.baton_id does not match owner.lock active_baton_id.",
      { expected: owner.active_baton_id.trim(), actual: normalizedBinding.baton_id }
    );
  }
  return {
    schema_version: TRUSTED_SCHEMA_VERSION,
    active_session_id: owner.active_session_id.trim(),
    active_baton_id: owner.active_baton_id.trim(),
    generation: owner.generation,
    binding: normalizedBinding,
    prd_version: owner.prd_version.trim(),
    prd_hash: owner.prd_hash,
    ...(owner.updated_at !== undefined ? { updated_at: owner.updated_at.trim() } : {}),
  };
}

export function validatePendingHandoffSchema(pending) {
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff.json must be a plain JSON object."
    );
  }
  assertNoUnknownKeys(pending, ALLOWED_PENDING_KEYS, "pending-handoff");
  if (pending.schema_version !== TRUSTED_SCHEMA_VERSION) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      `Unsupported pending-handoff schema_version "${pending.schema_version ?? ""}".`,
      { field: "pending-handoff.schema_version" }
    );
  }
  for (const strField of [
    "baton_id",
    "from_session_id",
    "from_baton_id",
    "to_session_id",
    "prd_version",
    "prepared_at",
  ]) {
    if (typeof pending[strField] !== "string" || pending[strField].trim() === "") {
      throw new TrustedCoreError(
        ERROR_CODES.SCHEMA_INVALID,
        `pending-handoff.${strField} must be a non-empty string.`,
        { field: `pending-handoff.${strField}` }
      );
    }
  }
  if (pending.from_session_id.trim() === pending.to_session_id.trim()) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff to_session_id must differ from from_session_id."
    );
  }
  if (!Number.isSafeInteger(pending.base_generation) || pending.base_generation < 1) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff.base_generation must be a positive integer.",
      { field: "pending-handoff.base_generation" }
    );
  }
  if (
    !Number.isSafeInteger(pending.generation) ||
    pending.generation !== pending.base_generation + 1
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff.generation must equal base_generation + 1.",
      {
        base_generation: pending.base_generation,
        generation: pending.generation ?? null,
      }
    );
  }
  if (pending.worktree_sha256 !== undefined &&
      (typeof pending.worktree_sha256 !== "string" || !SHA256_HEX_RE.test(pending.worktree_sha256))) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Invalid pending worktree digest.");
  }
  if (typeof pending.prd_hash !== "string" || !SHA256_HEX_RE.test(pending.prd_hash)) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff.prd_hash must be a valid 64-character lowercase SHA-256 hex digest.",
      { field: "pending-handoff.prd_hash" }
    );
  }
  if (
    pending.timeout_ms !== undefined &&
    (!Number.isSafeInteger(pending.timeout_ms) || pending.timeout_ms <= 0)
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff.timeout_ms must be a positive integer when provided.",
      { field: "pending-handoff.timeout_ms" }
    );
  }
  if (
    pending.expires_at !== undefined &&
    (typeof pending.expires_at !== "string" || pending.expires_at.trim() === "")
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff.expires_at must be a non-empty string when provided.",
      { field: "pending-handoff.expires_at" }
    );
  }
  if (
    pending.expired_at !== undefined &&
    (typeof pending.expired_at !== "string" || pending.expired_at.trim() === "")
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "pending-handoff.expired_at must be a non-empty string when provided.",
      { field: "pending-handoff.expired_at" }
    );
  }
  if (
    pending.state !== undefined &&
    pending.state !== "pending" &&
    pending.state !== "expired"
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      `Invalid pending-handoff.state "${pending.state}".`,
      { field: "pending-handoff.state" }
    );
  }
  if (!pending.binding || typeof pending.binding !== "object" || Array.isArray(pending.binding)) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISSING,
      "pending-handoff.binding object is required.",
      { field: "pending-handoff.binding", missing: [...REQUIRED_BINDING_FIELDS] }
    );
  }
  assertNoUnknownKeys(pending.binding, ALLOWED_BINDING_KEYS, "pending-handoff.binding");
  const normalizedBinding = normalizeBinding(pending.binding);
  if (normalizedBinding.baton_id !== pending.baton_id.trim()) {
    throw new TrustedCoreError(
      ERROR_CODES.HANDOFF_ACK_MISMATCH,
      "pending-handoff.binding.baton_id does not match pending-handoff.baton_id.",
      { expected: pending.baton_id.trim(), actual: normalizedBinding.baton_id }
    );
  }
  if (normalizedBinding.session_id !== pending.to_session_id.trim()) {
    throw new TrustedCoreError(
      ERROR_CODES.HANDOFF_ACK_MISMATCH,
      "pending-handoff.binding.session_id does not match pending-handoff.to_session_id.",
      { expected: pending.to_session_id.trim(), actual: normalizedBinding.session_id }
    );
  }
  return {
    schema_version: TRUSTED_SCHEMA_VERSION,
    baton_id: pending.baton_id.trim(),
    from_session_id: pending.from_session_id.trim(),
    from_baton_id: pending.from_baton_id.trim(),
    to_session_id: pending.to_session_id.trim(),
    base_generation: pending.base_generation,
    generation: pending.generation,
    prd_version: pending.prd_version.trim(),
    prd_hash: pending.prd_hash,
    binding: normalizedBinding,
    prepared_at: pending.prepared_at.trim(),
    ...(pending.worktree_sha256 ? { worktree_sha256: pending.worktree_sha256 } : {}),
    ...(pending.timeout_ms !== undefined ? { timeout_ms: pending.timeout_ms } : {}),
    ...(pending.expires_at !== undefined ? { expires_at: pending.expires_at.trim() } : {}),
    ...(pending.state !== undefined ? { state: pending.state } : {}),
    ...(pending.expired_at !== undefined ? { expired_at: pending.expired_at.trim() } : {}),
  };
}

function getRepoBindingForMutation(repoRoot, { session_id, baton_id, bindingOverride = null, snapshot = false }) {
  if (bindingOverride) {
    if (snapshot) {
      throw new TrustedCoreError(ERROR_CODES.WORKTREE_DIRTY, "Local edits require a live worktree snapshot.");
    }
    const { dirtyFiles, ...rawBinding } = bindingOverride;
    return {
      binding: normalizeBinding(rawBinding),
      dirtyFiles: Array.isArray(dirtyFiles) ? dirtyFiles : [],
      isClean: !(Array.isArray(dirtyFiles) && dirtyFiles.length > 0),
    };
  }
  return collectRepoBinding(repoRoot, { session_id, baton_id, snapshot });
}

/**
 * Initialize a new trusted baton state under <repoRoot>/.context-baton/.
 */
export function initTrustedState({
  repoRoot,
  sessionId,
  batonId = `baton-${crypto.randomBytes(6).toString("hex")}`,
  prdContent,
  prdVersion = "1.0.0",
  sections,
  secretPolicy = "redact",
  requireCleanWorktree = false,
  bindingOverride = null,
  scope = null,
} = {}) {
  if (secretPolicy !== "redact" && secretPolicy !== "block") {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      `Invalid secretPolicy "${secretPolicy}" (expected "redact" or "block").`
    );
  }
  const paths = getStatePaths(repoRoot, { scope });
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.mkdirSync(paths.archiveDir, { recursive: true });

  return withStateLock(paths, () => {
    const { allowlist } = paths;
    let existingSessions = {};
    if (fs.existsSync(paths.sessionsPath)) {
      existingSessions = readJsonStrict(paths.sessionsPath).sessions || {};
      if (existingSessions[String(sessionId || "").trim()]?.state === "superseded") {
        throw new TrustedCoreError(
          ERROR_CODES.SESSION_SUPERSEDED,
          `Session "${String(sessionId).trim()}" is superseded and cannot be re-initialized.`
        );
      }
    }

    if (fs.existsSync(paths.ownerPath) || Object.keys(existingSessions).length > 0) {
      throw new TrustedCoreError(ERROR_CODES.GENERATION_CONFLICT, "This scope already has an owner.");
    }
    const live = getRepoBindingForMutation(paths.repoRoot, {
      session_id: sessionId,
      baton_id: batonId,
      bindingOverride,
    });
    const binding = normalizeBinding({
      ...live.binding,
      session_id: sessionId,
      baton_id: batonId,
    });

    verifyFingerprint(binding, binding, {
      requireCleanWorktree,
      dirtyFiles: live.dirtyFiles,
    });

    if (typeof prdContent !== "string" || prdContent.trim() === "") {
      throw new TrustedCoreError(
        ERROR_CODES.PRD_MISSING,
        "Initial prdContent must be a non-empty string."
      );
    }

    // Pre-validate & sanitize PRD + Baton in memory BEFORE touching disk so block/schema errors leave zero partial files.
    const prdFindings = [];
    const safePrdContent = sanitizeDeep(prdContent, secretPolicy, prdFindings, new WeakSet(), allowlist);
    assertFinalSerializedClean(safePrdContent, { allowlist });
    const prdHash = computeSha256(Buffer.from(safePrdContent, "utf8"));

    const now = new Date().toISOString();
    const rawBaton = {
      schema_version: TRUSTED_SCHEMA_VERSION,
      baton_id: batonId,
      generation: 1,
      state: "active",
      binding,
      prd: {
        version: prdVersion,
        sha256: prdHash,
      },
      sections,
      updated_at: now,
    };

    const { baton, markdown, redactions } = prepareSanitizedBaton(rawBaton, secretPolicy, allowlist);

    const owner = {
      schema_version: TRUSTED_SCHEMA_VERSION,
      active_session_id: baton.binding.session_id,
      active_baton_id: baton.baton_id,
      generation: baton.generation,
      binding: baton.binding,
      prd_version: baton.prd.version,
      prd_hash: baton.prd.sha256,
      updated_at: now,
    };

    const sessions = {
      schema_version: TRUSTED_SCHEMA_VERSION,
      sessions: {
        ...existingSessions,
        [baton.binding.session_id]: {
          session_id: baton.binding.session_id,
          state: "active",
          baton_id: baton.baton_id,
          generation: baton.generation,
          binding: baton.binding,
          created_at: now,
          superseded_at: null,
          superseded_by: null,
          archive_path: null,
        },
      },
    };
    publishState(paths, { owner, sessions, markdown, prd: safePrdContent });

    return {
      ok: true,
      baton,
      owner,
      prdHash,
      redactions: [...prdFindings, ...redactions],
      redaction_preview: redactionPreview([...prdFindings, ...redactions]),
      paths: {
        current: paths.currentPath,
        prev: paths.prevPath,
        prd: paths.prdPath,
        owner: paths.ownerPath,
        sessions: paths.sessionsPath,
      },
    };
  });
}

/**
 * Update CURRENT.md in place for the active owner using optimistic concurrency lock (generation)
 * and atomic write + PREV.md backup.
 */
export function writeCurrentBaton({
  repoRoot,
  expectedGeneration,
  binding,
  sections,
  secretPolicy = "redact",
  requireCleanWorktree = false,
  bindingOverride = null,
  scope = null,
} = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { allowlist } = paths;
    const { owner, sessionsDoc, raw: previousRaw } = readActiveState(paths);
    const callerBinding = normalizeBinding(binding);

    const sessionRecord = sessionsDoc.sessions?.[callerBinding.session_id];
    if (sessionRecord?.state === "superseded") {
      throw new TrustedCoreError(
        ERROR_CODES.SESSION_SUPERSEDED,
        `Session "${callerBinding.session_id}" is superseded and cannot write CURRENT.md.`,
        { session_id: callerBinding.session_id, superseded_by: sessionRecord.superseded_by }
      );
    }

    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== owner.generation) {
      throw new TrustedCoreError(
        ERROR_CODES.GENERATION_CONFLICT,
        `Optimistic concurrency conflict: expected generation ${expectedGeneration}, actual on-disk generation is ${owner.generation}.`,
        { expected: expectedGeneration ?? null, actual: owner.generation }
      );
    }

    verifyFingerprint(owner.binding, callerBinding);

    const live = getRepoBindingForMutation(paths.repoRoot, {
      session_id: callerBinding.session_id,
      baton_id: callerBinding.baton_id,
      bindingOverride,
    });
    verifyFingerprint(
      owner.binding,
      live.binding,
      {
        requireCleanWorktree,
        dirtyFiles: live.dirtyFiles,
      }
    );

    const nextGeneration = owner.generation + 1;
    const now = new Date().toISOString();
    const candidate = {
      schema_version: TRUSTED_SCHEMA_VERSION,
      baton_id: owner.active_baton_id,
      generation: nextGeneration,
      state: "active",
      binding: owner.binding,
      prd: {
        version: owner.prd_version,
        sha256: owner.prd_hash,
      },
      sections,
      updated_at: now,
    };

    const { baton, markdown, redactions } = prepareSanitizedBaton(candidate, secretPolicy, allowlist);

    const nextOwner = {
      ...owner,
      generation: nextGeneration,
      updated_at: now,
    };
    sessionsDoc.sessions[owner.active_session_id].generation = nextGeneration;
    publishState(paths, { owner: nextOwner, sessions: sessionsDoc, markdown, prev: previousRaw });

    return {
      ok: true,
      baton,
      owner: nextOwner,
      redactions,
      redaction_preview: redactionPreview(redactions),
      prevPreserved: true,
    };
  });
}

/**
 * Explicitly update PRD.md with mandatory user confirmation, version bump, and changelog.
 */
export function updatePrd({
  repoRoot,
  expectedGeneration,
  binding,
  confirmVersionBump = false,
  newVersion,
  changelogEntry,
  newContent,
  secretPolicy = "redact",
  scope = null,
} = {}) {
  if (confirmVersionBump !== true) {
    throw new TrustedCoreError(
      ERROR_CODES.PRD_UPDATE_UNCONFIRMED,
      "PRD.md updates require explicit confirmVersionBump: true."
    );
  }
  if (typeof newVersion !== "string" || newVersion.trim() === "") {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "newVersion must be a non-empty string.");
  }
  if (typeof changelogEntry !== "string" || changelogEntry.trim() === "") {
    throw new TrustedCoreError(
      ERROR_CODES.SCHEMA_INVALID,
      "changelogEntry must be a non-empty string."
    );
  }
  if (typeof newContent !== "string" || newContent.trim() === "") {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "newContent must be a non-empty string.");
  }

  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { allowlist } = paths;
    const { owner, sessionsDoc, baton: currentBaton } = readActiveState(paths, { confirmedUpdate: true });
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== owner.generation) {
      throw new TrustedCoreError(
        ERROR_CODES.GENERATION_CONFLICT,
        `Optimistic concurrency conflict on PRD update: expected generation ${expectedGeneration}, actual ${owner.generation}.`,
        { expected: expectedGeneration ?? null, actual: owner.generation }
      );
    }
    verifyFingerprint(owner.binding, binding);
    verifyFingerprint(owner.binding, collectRepoBinding(paths.repoRoot, owner.binding).binding);
    if (newVersion.trim() === owner.prd_version) {
      throw new TrustedCoreError(
        ERROR_CODES.PRD_UPDATE_UNCONFIRMED,
        `PRD version must change from "${owner.prd_version}" to a new version.`
      );
    }

    const findings = [];
    const safeBody = sanitizeDeep(
      `${newContent.trimEnd()}\n\n<!-- changelog ${newVersion.trim()}: ${changelogEntry.trim()} -->\n`,
      secretPolicy,
      findings,
      new WeakSet(),
      allowlist
    );
    assertFinalSerializedClean(safeBody, { allowlist });

    const nextPrdHash = computeSha256(Buffer.from(safeBody, "utf8"));
    const nextGen = owner.generation + 1;
    const now = new Date().toISOString();

    const updatedBaton = {
      ...currentBaton,
      generation: nextGen,
      prd: { version: newVersion.trim(), sha256: nextPrdHash },
      updated_at: now,
    };
    const { baton, markdown, redactions } = prepareSanitizedBaton(updatedBaton, secretPolicy, allowlist);
    findings.push(...redactions);

    const nextOwner = {
      ...owner,
      generation: nextGen,
      prd_version: baton.prd.version,
      prd_hash: nextPrdHash,
      updated_at: now,
    };
    sessionsDoc.sessions[owner.active_session_id].generation = nextGen;
    // The previous hash cannot authorize recovery under the newly confirmed PRD.
    publishState(paths, { owner: nextOwner, sessions: sessionsDoc, markdown, prd: safeBody });

    return { ok: true, baton, owner: nextOwner, prdHash: nextPrdHash, redactions: findings, redaction_preview: redactionPreview(findings) };
  });
}

/**
 * Load and strictly verify CURRENT.md (fail-closed on schema, fingerprint, dirty worktree,
 * or 1-byte PRD tamper).
 */
export function loadAndVerifyBaton(options = {}) {
  const paths = getStatePaths(options.repoRoot, options);
  return withStateLock(paths, () => {
    const verified = verifyLocked(paths, options);
    if (options.includePending) {
      verified.pending = fs.existsSync(paths.pendingJsonPath) ? readPending(paths) : null;
    }
    return verified;
  });
}

function readActiveState(paths, { confirmedUpdate = false } = {}) {
  if (!fs.existsSync(paths.currentPath)) {
    throw new TrustedCoreError(
      ERROR_CODES.STATE_NOT_INITIALIZED,
      "CURRENT.md does not exist in .context-baton/.",
      { path: paths.currentPath }
    );
  }

  let baton, raw;
  try {
    raw = fs.readFileSync(paths.currentPath, "utf8");
    baton = parseAndValidateBatonMarkdown(raw);
  } catch (err) {
    const canRollback = fs.existsSync(paths.prevPath);
    if (err instanceof TrustedCoreError) {
      throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, err.message, {
        ...err.details,
        canRollback,
      });
    }
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, String(err), { canRollback });
  }

  assertFinalSerializedClean(raw, paths);
  const { owner, sessionsDoc } = readOwnership(paths);
  verifyFingerprint(owner.binding, baton.binding);
  if (
    baton.state !== "active" ||
    owner.active_baton_id !== baton.baton_id ||
    owner.active_session_id !== baton.binding.session_id ||
    owner.generation !== baton.generation ||
    owner.prd_version !== baton.prd.version ||
    !timingSafeHexEqual(owner.prd_hash, baton.prd.sha256)
  ) {
    throw new TrustedCoreError(
      ERROR_CODES.CORRUPT_STATE,
      "CURRENT.md metadata diverged from owner.lock.",
      {
        owner: {
          session_id: owner.active_session_id,
          baton_id: owner.active_baton_id,
          generation: owner.generation,
          prd_version: owner.prd_version,
        },
        current: {
          session_id: baton.binding.session_id,
          baton_id: baton.baton_id,
          generation: baton.generation,
          prd_version: baton.prd.version,
        },
        canRollback: fs.existsSync(paths.prevPath),
      }
    );
  }

  if (!confirmedUpdate) checkPrdBytes(paths, owner.prd_hash);
  return { owner, baton, sessionsDoc, raw };
}

function verifyLocked(paths, {
  expectedBinding = null, requireCleanWorktree = true, bindingOverride = null,
  acceptBranchChange = false, acceptWorktreeMove = false,
}) {
  const { owner, baton } = readActiveState(paths);

  const live = getRepoBindingForMutation(paths.repoRoot, {
    session_id: baton.binding.session_id,
    baton_id: baton.binding.baton_id,
    bindingOverride,
  });

  const policy = verifyFingerprintPolicy(
    baton.binding,
    live.binding,
    { acceptBranchChange, acceptWorktreeMove }
  );
  if (!policy.ok) {
    throw new TrustedCoreError(
      ERROR_CODES.FINGERPRINT_MISMATCH,
      "Same-repository fingerprint changed. Inspect the warnings and run baton reanchor.",
      { warnings: policy.warnings, recoverable: true, needs_reanchor: true }
    );
  }
  if (requireCleanWorktree && Array.isArray(live.dirtyFiles) && live.dirtyFiles.length > 0) {
    throw new TrustedCoreError(
      ERROR_CODES.WORKTREE_DIRTY,
      `Worktree has ${live.dirtyFiles.length} uncommitted or untracked change(s); fail-closed.`,
      { dirtyCount: live.dirtyFiles.length, dirtyFiles: live.dirtyFiles.slice(0, 20) }
    );
  }

  if (expectedBinding !== null && expectedBinding !== undefined) {
    verifyFingerprint(expectedBinding, baton.binding);
  }

  return {
    ok: true,
    baton,
    owner,
    liveRepo: {
      ...policy.binding,
      isClean: live.isClean,
    },
    warnings: policy.warnings,
  };
}

/**
 * Recover the previous content as a new generation. Never reuse a writer's lease.
 */
export function rollbackFromPrev({ repoRoot, scope = null } = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { allowlist } = paths;
    if (!fs.existsSync(paths.prevPath)) {
      throw new TrustedCoreError(
        ERROR_CODES.ROLLBACK_UNAVAILABLE,
        "Cannot roll back: .context-baton/PREV.md does not exist."
      );
    }
    const prevRaw = fs.readFileSync(paths.prevPath, "utf8");
    let prevBaton;
    try {
      prevBaton = parseAndValidateBatonMarkdown(prevRaw);
      assertFinalSerializedClean(prevRaw, { allowlist });
    } catch (err) {
      throw new TrustedCoreError(
        ERROR_CODES.ROLLBACK_UNAVAILABLE,
        `Cannot roll back: PREV.md is corrupted (${err.message}).`
      );
    }

    const { owner, sessionsDoc } = readOwnership(paths);
    verifyFingerprint(owner.binding, prevBaton.binding);
    verifyFingerprint(owner.binding, collectRepoBinding(paths.repoRoot, owner.binding).binding);
    checkPrdBytes(paths, owner.prd_hash);
    if (prevBaton.state !== "active" || prevBaton.generation > owner.generation ||
        prevBaton.prd.version !== owner.prd_version || prevBaton.prd.sha256 !== owner.prd_hash) {
      throw new TrustedCoreError(ERROR_CODES.ROLLBACK_UNAVAILABLE, "PREV.md is outside the active PRD or generation.");
    }
    const generation = owner.generation + 1;
    const updated_at = new Date().toISOString();
    const baton = { ...prevBaton, generation, updated_at };
    const restoredOwner = { ...owner, generation, updated_at };
    sessionsDoc.sessions[owner.active_session_id].generation = generation;
    publishState(paths, {
      owner: restoredOwner, sessions: sessionsDoc, markdown: serializeBatonMarkdown(baton), prev: prevRaw,
    });
    return { ok: true, restored: true, baton, owner: restoredOwner };
  });
}

/**
 * Phase 1 of Two-Phase Handoff: write pending handoff state WITHOUT deactivating or overwriting
 * the active owner or CURRENT.md.
 */
export function prepareHandoff({
  repoRoot,
  expectedGeneration,
  fromBinding,
  toSessionId,
  newBatonId = `baton-${crypto.randomBytes(6).toString("hex")}`,
  sections,
  secretPolicy = "redact",
  requireCleanWorktree = true,
  replacePending = false,
  bindingOverride = null,
  scope = null,
  timeoutMs = 15 * 60 * 1000,
} = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { allowlist } = paths;
    const { owner, sessionsDoc } = readActiveState(paths);
    const callerBinding = normalizeBinding(fromBinding);

    const fromRec = sessionsDoc.sessions?.[callerBinding.session_id];
    if (fromRec?.state === "superseded") {
      throw new TrustedCoreError(
        ERROR_CODES.SESSION_SUPERSEDED,
        `Session "${callerBinding.session_id}" is already superseded.`,
        { session_id: callerBinding.session_id, superseded_by: fromRec.superseded_by }
      );
    }

    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== owner.generation) {
      throw new TrustedCoreError(
        ERROR_CODES.GENERATION_CONFLICT,
        `Optimistic concurrency conflict in prepare: expected generation ${expectedGeneration}, actual ${owner.generation}.`,
        { expected: expectedGeneration ?? null, actual: owner.generation }
      );
    }

    verifyFingerprint(owner.binding, callerBinding);

    if (!replacePending && fs.existsSync(paths.pendingJsonPath)) {
      const existingPending = readPending(paths);
      if (existingPending.state !== "expired" && existingPending.base_generation === owner.generation) {
        throw new TrustedCoreError(
          ERROR_CODES.HANDOFF_ALREADY_PENDING,
          `A pending handoff (${existingPending.baton_id}) is already staged for generation ${owner.generation}; pass replacePending: true to replace it.`,
          { pending_baton_id: existingPending.baton_id, to_session_id: existingPending.to_session_id }
        );
      }
    }

    if (typeof toSessionId !== "string" || toSessionId.trim() === "") {
      throw new TrustedCoreError(
        ERROR_CODES.FINGERPRINT_MISSING,
        "toSessionId is required for handoff prepare.",
        { field: "toSessionId" }
      );
    }
    if (toSessionId.trim() === owner.active_session_id) {
      throw new TrustedCoreError(
        ERROR_CODES.FINGERPRINT_INVALID,
        "Successor toSessionId must differ from the active session_id."
      );
    }
    if (sessionsDoc.sessions?.[toSessionId.trim()]?.state === "superseded") {
      throw new TrustedCoreError(
        ERROR_CODES.SESSION_SUPERSEDED,
        `Target session "${toSessionId.trim()}" was already superseded and cannot be reused.`
      );
    }

    const live = getRepoBindingForMutation(paths.repoRoot, {
      snapshot: !requireCleanWorktree,
      session_id: callerBinding.session_id,
      baton_id: callerBinding.baton_id,
      bindingOverride,
    });
    verifyFingerprint(
      owner.binding,
      live.binding,
      { requireCleanWorktree, dirtyFiles: live.dirtyFiles }
    );

    const nextGeneration = owner.generation + 1;
    const now = new Date().toISOString();
    const nextBinding = normalizeBinding({
      ...live.binding,
      session_id: toSessionId.trim(),
      baton_id: newBatonId,
    });

    const candidateBaton = {
      schema_version: TRUSTED_SCHEMA_VERSION,
      baton_id: nextBinding.baton_id,
      generation: nextGeneration,
      state: "pending",
      binding: nextBinding,
      prd: {
        version: owner.prd_version,
        sha256: owner.prd_hash,
      },
      sections,
      updated_at: now,
    };

    const { baton, markdown, redactions } = prepareSanitizedBaton(
      candidateBaton,
      secretPolicy,
      allowlist
    );

    if (baton.binding.session_id === owner.active_session_id) {
      throw new TrustedCoreError(
        ERROR_CODES.FINGERPRINT_INVALID,
        "Sanitized successor session_id must differ from the active session_id."
      );
    }
    if (sessionsDoc.sessions?.[baton.binding.session_id]?.state === "superseded") {
      throw new TrustedCoreError(
        ERROR_CODES.SESSION_SUPERSEDED,
        `Target session "${baton.binding.session_id}" was already superseded and cannot be reused.`
      );
    }

    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isFinite(new Date(Date.parse(now) + timeoutMs).getTime())) {
      throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Expected a positive handoff timeout in milliseconds.");
    }
    const pendingFindings = [];
    const sanitizedPending = sanitizeDeep(
      {
        schema_version: TRUSTED_SCHEMA_VERSION,
        baton_id: baton.baton_id,
        from_session_id: owner.active_session_id,
        from_baton_id: owner.active_baton_id,
        to_session_id: baton.binding.session_id,
        base_generation: owner.generation,
        generation: nextGeneration,
        prd_version: baton.prd.version,
        prd_hash: baton.prd.sha256,
        binding: baton.binding,
        prepared_at: now,
        ...(live.worktree_sha256 ? { worktree_sha256: live.worktree_sha256 } : {}),
        state: "pending",
        timeout_ms: timeoutMs,
        expires_at: new Date(Date.parse(now) + timeoutMs).toISOString(),
      },
      secretPolicy,
      pendingFindings,
      new WeakSet(),
      allowlist
    );
    const pendingRecord = validatePendingHandoffSchema(sanitizedPending);
    const pendingJson = JSON.stringify(pendingRecord, null, 2) + "\n";
    assertFinalSerializedClean(pendingJson, { allowlist });

    writeFileAtomicValidated(paths, paths.pendingMdPath, markdown, (diskText) => {
      parseAndValidateBatonMarkdown(diskText);
      assertFinalSerializedClean(diskText, { allowlist });
    });
    writeFileAtomicValidated(paths, paths.pendingJsonPath, pendingJson, (diskText) => {
      validatePendingHandoffSchema(JSON.parse(diskText));
      assertFinalSerializedClean(diskText, { allowlist });
    });

    const allRedactions = [...redactions, ...pendingFindings];
    return {
      ok: true,
      phase: "prepared",
      pending: pendingRecord,
      active_owner_unchanged: owner.active_session_id,
      redactions: allRedactions,
      redaction_preview: redactionPreview(allRedactions),
    };
  });
}

/**
 * Phase 2 of Two-Phase Handoff: atomically switch active owner and mark old session `superseded`
 * ONLY when baton_id, generation, prd_hash, and binding all match.
 * Missing or mismatched ack leaves the old session `active`.
 */
export function ackHandoff({
  repoRoot,
  batonId,
  generation,
  prdHash,
  toBinding,
  requireCleanWorktree = true,
  bindingOverride = null,
  scope = null,
} = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { allowlist } = paths;
    if (!fs.existsSync(paths.pendingJsonPath) || !fs.existsSync(paths.pendingMdPath)) {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_PENDING_MISSING,
        "No pending handoff found to acknowledge; current owner remains active."
      );
    }

    const { owner, sessionsDoc, raw: oldCurrentRaw } = readActiveState(paths);
    const pending = readPending(paths);

    if (pending.state === "expired") {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_TIMEOUT,
        "Pending handoff is expired and cannot be acknowledged; old session remains active."
      );
    }

    if (
      owner.generation !== pending.base_generation ||
      owner.active_session_id !== pending.from_session_id
    ) {
      throw new TrustedCoreError(
        ERROR_CODES.GENERATION_CONFLICT,
        "Active owner or generation changed after prepare; aborting ack and preserving current active session.",
        {
          expectedBaseGeneration: pending.base_generation,
          actualGeneration: owner.generation,
        }
      );
    }

    if (owner.active_baton_id !== pending.from_baton_id) {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_ACK_MISMATCH,
        "Pending handoff from_baton_id does not match current active owner baton_id; old session remains active.",
        {
          expected: owner.active_baton_id,
          actual: pending.from_baton_id,
        }
      );
    }

    if (owner.prd_hash !== pending.prd_hash || owner.prd_version !== pending.prd_version ||
        sessionsDoc.sessions[pending.to_session_id]?.state === "superseded") {
      throw new TrustedCoreError(ERROR_CODES.HANDOFF_ACK_MISMATCH, "Stale successor or PRD anchor.");
    }
    verifyFingerprint(owner.binding, {
      ...pending.binding, session_id: owner.active_session_id, baton_id: owner.active_baton_id,
    });

    // Parse & cross-check PENDING.md against pending-handoff.json BEFORE any promotion.
    const pendingBaton = parseAndValidateBatonMarkdown(
      fs.readFileSync(paths.pendingMdPath, "utf8")
    );
    if (pendingBaton.state !== "pending") {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_ACK_MISMATCH,
        `Pending baton in PENDING.md must be in state "pending" (found "${pendingBaton.state}"); old session remains active.`,
        { expected: "pending", actual: pendingBaton.state }
      );
    }
    if (
      pending.baton_id !== pendingBaton.baton_id ||
      pending.generation !== pendingBaton.generation ||
      pending.prd_version !== pendingBaton.prd.version ||
      !timingSafeHexEqual(pending.prd_hash, pendingBaton.prd.sha256) ||
      pending.to_session_id !== pendingBaton.binding.session_id
    ) {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_ACK_MISMATCH,
        "pending-handoff.json metadata diverged from PENDING.md; old session remains active.",
        {
          pendingJson: {
            baton_id: pending.baton_id,
            generation: pending.generation,
            prd_version: pending.prd_version,
            prd_hash: pending.prd_hash,
            to_session_id: pending.to_session_id,
          },
          pendingMd: {
            baton_id: pendingBaton.baton_id,
            generation: pendingBaton.generation,
            prd_version: pendingBaton.prd.version,
            prd_hash: pendingBaton.prd.sha256,
            to_session_id: pendingBaton.binding.session_id,
          },
        }
      );
    }
    verifyFingerprint(pending.binding, pendingBaton.binding);
    if (
      (pending.binding.remote_url ?? null) !== (pendingBaton.binding.remote_url ?? null) ||
      (pending.binding.repo_subpath ?? null) !== (pendingBaton.binding.repo_subpath ?? null)
    ) {
      throw new TrustedCoreError(
        ERROR_CODES.FINGERPRINT_MISMATCH,
        "pending-handoff.json optional remote/subpath binding diverged from PENDING.md; old session remains active."
      );
    }

    if (typeof batonId !== "string" || batonId.trim() !== pending.baton_id) {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_ACK_MISMATCH,
        "Ack baton_id does not match pending handoff; old session remains active.",
        { expected: pending.baton_id, actual: batonId ?? null }
      );
    }

    if (!Number.isSafeInteger(generation) || generation !== pending.generation) {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_ACK_MISMATCH,
        "Ack generation does not match pending handoff; old session remains active.",
        { expected: pending.generation, actual: generation ?? null }
      );
    }

    if (typeof prdHash !== "string" || !timingSafeHexEqual(prdHash, pending.prd_hash)) {
      throw new TrustedCoreError(
        ERROR_CODES.HANDOFF_ACK_MISMATCH,
        "Ack prd_hash does not match pending handoff; old session remains active.",
        { expected: pending.prd_hash, actual: prdHash ?? null }
      );
    }

    // Re-verify live PRD.md bytes have not changed by even 1 byte since prepare.
    checkPrdBytes(paths, pending.prd_hash);

    // Verify caller's successor binding matches pending binding and live repo.
    const successorBinding = normalizeBinding(toBinding);
    verifyFingerprint(pending.binding, successorBinding);

    const live = getRepoBindingForMutation(paths.repoRoot, {
      snapshot: !requireCleanWorktree,
      session_id: successorBinding.session_id,
      baton_id: successorBinding.baton_id,
      bindingOverride,
    });
    verifyFingerprint(
      pending.binding,
      live.binding,
      { requireCleanWorktree, dirtyFiles: live.dirtyFiles }
    );

    if (pending.binding.head_sha !== live.binding.head_sha) {
      throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_MISMATCH, "Git HEAD changed since prepare.");
    }
    if (pending.worktree_sha256 !== live.worktree_sha256) {
      throw new TrustedCoreError(ERROR_CODES.WORKTREE_DIRTY,
        "Worktree changed since prepare. The original session remains active.");
    }
    if (expireIfDue(paths, pending).state === "expired") {
      throw new TrustedCoreError(ERROR_CODES.HANDOFF_TIMEOUT, "The handoff expired during verification.");
    }
    // Promote validated pending baton to active.
    const now = new Date().toISOString();
    const activeBaton = validateBatonSchema({
      ...pendingBaton,
      state: "active",
      updated_at: now,
    });
    const activeMarkdown = serializeBatonMarkdown(activeBaton);
    assertFinalSerializedClean(activeMarkdown, { allowlist });

    const archiveBatonName = buildArchiveFilename(
      "baton",
      owner.active_baton_id,
      owner.generation,
      "md"
    );
    const archiveSessionName = buildArchiveFilename(
      "session",
      owner.active_session_id,
      owner.generation,
      "json"
    );
    const archiveBatonRel = `archive/${archiveBatonName}`;
    const archiveSessionRel = `archive/${archiveSessionName}`;

    // Validate retirements before writing the next snapshot pair.
    const retired = compactSnapshots(paths, sessionsDoc, ARCHIVE_LIMIT - 1);

    const tombstoneRecord = {
      schema_version: TRUSTED_SCHEMA_VERSION,
      readonly: true,
      session_id: owner.active_session_id,
      state: "superseded",
      baton_id: owner.active_baton_id,
      generation: owner.generation,
      binding: owner.binding,
      superseded_at: now,
      superseded_by: {
        session_id: activeBaton.binding.session_id,
        baton_id: activeBaton.baton_id,
        generation: activeBaton.generation,
      },
      archived_baton_path: archiveBatonRel,
    };
    const nextOwner = {
      schema_version: TRUSTED_SCHEMA_VERSION,
      active_session_id: activeBaton.binding.session_id,
      active_baton_id: activeBaton.baton_id,
      generation: activeBaton.generation,
      binding: activeBaton.binding,
      prd_version: activeBaton.prd.version,
      prd_hash: activeBaton.prd.sha256,
      updated_at: now,
    };
    const oldRec = sessionsDoc.sessions[owner.active_session_id];
    sessionsDoc.sessions[owner.active_session_id] = {
      ...oldRec,
      state: "superseded",
      superseded_at: now,
      superseded_by: tombstoneRecord.superseded_by,
      archive_path: archiveSessionRel,
    };
    sessionsDoc.sessions[activeBaton.binding.session_id] = {
      session_id: activeBaton.binding.session_id,
      state: "active",
      baton_id: activeBaton.baton_id,
      generation: activeBaton.generation,
      binding: activeBaton.binding,
      created_at: now,
      superseded_at: null,
      superseded_by: null,
      archive_path: null,
    };
    publishState(paths, {
      owner: nextOwner, sessions: sessionsDoc, markdown: activeMarkdown, retired,
      archives: [
        [archiveBatonRel, oldCurrentRaw],
        [archiveSessionRel, JSON.stringify(tombstoneRecord, null, 2) + "\n"],
      ],
    });
    return {
      ok: true,
      phase: "acked",
      baton: activeBaton,
      owner: nextOwner,
      superseded_session: sessionsDoc.sessions[owner.active_session_id],
      archive: {
        baton: archiveBatonRel,
        session: archiveSessionRel,
      },
    };
  });
}

function isoTimestamp(input) {
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Invalid timestamp.");
  }
  return date.toISOString();
}

// Called only with this scope's rotation lock held. Old records without a
// deadline inherit the original 15-minute default. Never extend a deadline.
function expireIfDue(paths, pending) {
  const prepared = Date.parse(pending.prepared_at);
  const limit = prepared + (pending.timeout_ms ?? 900000);
  const deadline = pending.expires_at === undefined ? limit : Math.min(limit, Date.parse(pending.expires_at));
  if (!Number.isFinite(deadline)) {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Invalid handoff deadline.");
  }
  if (pending.state !== "expired" && Date.now() >= deadline) {
    pending = { ...pending, state: "expired", expired_at: new Date().toISOString() };
    writeFileAtomicValidated(paths, paths.pendingJsonPath, JSON.stringify(pending, null, 2) + "\n");
  }
  return pending;
}

function readPending(paths) {
  const pending = readJsonStrict(paths.pendingJsonPath, ERROR_CODES.HANDOFF_PENDING_MISSING);
  return expireIfDue(paths, validatePendingHandoffSchema(pending));
}

/** Append one redacted user-authored transcript record with a monotonic sequence. */
export function addTranscriptEntry({
  repoRoot, sessionId, text, timestamp = new Date(), scope = null,
  trustBoundary = "user_verbatim", secretPolicy = "redact",
} = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  if (typeof sessionId !== "string" || !sessionId.trim() || typeof text !== "string" || !text.trim()) {
    throw new TrustedCoreError(ERROR_CODES.FINGERPRINT_MISSING, "sessionId and non-empty transcript text are required.");
  }
  return withStateLock(paths, () => {
    const { allowlist } = paths;
    fs.mkdirSync(paths.dir, { recursive: true });
    if (!TRUST_BOUNDARIES.has(trustBoundary)) {
      throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Invalid transcript trust boundary.");
    }
    let seq;
    try {
      seq = nextSequence(paths.transcriptPath);
    } catch {
      throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Cannot safely continue TRANSCRIPT.jsonl.");
    }
    const findings = [];
    const entry = sanitizeDeep({
      session_id: sessionId.trim(), seq, timestamp: isoTimestamp(timestamp),
      trust_boundary: trustBoundary, text,
    }, secretPolicy, findings, new WeakSet(), allowlist);
    const line = JSON.stringify(entry) + "\n";
    assertFinalSerializedClean(line, paths);
    fs.appendFileSync(paths.transcriptPath, line, { encoding: "utf8", mode: 0o600 });
    return { ok: true, entry, redactions: findings, redaction_preview: redactionPreview(findings), path: paths.transcriptPath };
  });
}

/** Global budgets cover only the verbatim snippets, excluding JSON metadata. */
export function searchTranscript({
  repoRoot, query = "", sessionId = null, limit = 50, maxChars = 4000, maxTokens = 1000, scope = null,
} = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  if (![limit, maxChars, maxTokens].every((n) => Number.isSafeInteger(n) && n >= 0) || typeof query !== "string") {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Search limits must be nonnegative integers.");
  }
  const matcher = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const results = [];
  let usedChars = 0;
  let usedTokens = 0;
  let truncated = false;
  try {
    for (const record of transcriptRecords(paths.transcriptPath)) {
      if (sessionId && record.session_id !== sessionId) continue;
      const index = record.text.search(matcher);
      if (index === -1) continue;
      if (results.length >= limit || usedChars >= maxChars || usedTokens >= maxTokens) {
        truncated = true;
        break;
      }
      const snippet = boundedSnippet(record.text, index, maxChars - usedChars, maxTokens - usedTokens);
      if (snippet.length < record.text.length) truncated = true;
      if (!snippet) continue;
      const { session_id, seq, timestamp, trust_boundary } = record;
      results.push({ session_id, seq, timestamp, trust_boundary, snippet });
      usedChars += snippet.length;
      usedTokens += Buffer.byteLength(snippet);
    }
  } catch {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Cannot read TRANSCRIPT.jsonl safely.");
  }
  const labels = new Set(results.map((r) => r.trust_boundary));
  return {
    ok: true, results, truncated,
    trust_boundary: labels.size > 1 ? "mixed" : results[0]?.trust_boundary ?? "untrusted",
    budget: { max_chars: maxChars, max_tokens: maxTokens, used_chars: usedChars, used_tokens: usedTokens },
  };
}

function readDecisions(paths) {
  if (!fs.existsSync(paths.decisionsPath)) return [];
  try {
    return parseDecisions(fs.readFileSync(paths.decisionsPath, "utf8"));
  } catch {
    throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Malformed DECISIONS.md. No entries overwritten.");
  }
}

export function addDecision({
  repoRoot, topic, status, source = "", sessionId = "", notes = "",
  scope = null, updatedAt = new Date(), secretPolicy = "redact",
} = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  if (![topic, source, sessionId, notes].every((v) => typeof v === "string") ||
      !topic.trim() || !DECISION_STATUSES.has(status) || !(sessionId.trim() || source.trim())) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "A topic, valid status and source or session are required.");
  }
  return withStateLock(paths, () => {
    const { allowlist } = paths;
    const existing = readDecisions(paths);
    const findings = [];
    const safe = (value) => sanitizeDeep(value, secretPolicy, findings, new WeakSet(), allowlist)
      .trim().replace(/[\r\n\u2028\u2029]+/g, " ");
    const safeTopic = safe(topic);
    const entry = {
      topic: safeTopic, status, source: safe(source) || "unspecified",
      session_id: safe(sessionId) || "unspecified", notes: safe(notes), updated_at: isoTimestamp(updatedAt),
    };
    const index = existing.findIndex((item) => item.topic.toLowerCase() === safeTopic.toLowerCase());
    if (index >= 0) existing[index] = entry; else existing.push(entry);
    const markdown = serializeDecisionLedger(existing);
    assertFinalSerializedClean(markdown, { allowlist });
    writeFileAtomicValidated(paths, paths.decisionsPath, markdown, parseDecisions);
    return { ok: true, entry, updated: index >= 0, path: paths.decisionsPath, redaction_preview: redactionPreview(findings) };
  });
}

export function listDecisions({ repoRoot, status = null, topic = null, sessionId = null, scope = null } = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  if (status && !DECISION_STATUSES.has(status)) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Invalid decision status.");
  }
  const entries = readDecisions(paths);
  return { ok: true, entries: entries.filter((entry) => (!status || entry.status === status) && (!topic || entry.topic.toLowerCase().includes(String(topic).toLowerCase())) && (!sessionId || entry.session_id === sessionId)) };
}

/** An explicit abort can release a failed launch before the scheduled timeout. */
export function abortHandoff({ repoRoot, scope = null, timeoutMs = null, force = false, reason = "aborted" } = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { owner } = readActiveState(paths);
    const pending = readPending(paths);
    const ageMs = Date.now() - Date.parse(pending.prepared_at);
    if (timeoutMs != null && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
      throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Invalid timeout.");
    }
    if (!force && pending.state !== "expired" && ageMs < timeoutMs) {
      throw new TrustedCoreError(ERROR_CODES.HANDOFF_TIMEOUT, "Requested minimum age has not elapsed.", { age_ms: ageMs });
    }
    const live = collectRepoBinding(paths.repoRoot, owner.binding);
    verifyFingerprintPolicy(owner.binding, live.binding);
    const expired = { ...pending, state: "expired", expired_at: pending.expired_at ?? new Date().toISOString(),
      abort_reason: redactSecretsAndPii(String(reason)).slice(0, 240) };
    if (fs.existsSync(paths.pendingMdPath)) fs.unlinkSync(paths.pendingMdPath);
    fs.unlinkSync(paths.pendingJsonPath);
    return {
      ok: true, phase: "aborted", expired, active_owner_unchanged: owner.active_session_id,
      dirty_count: live.dirtyFiles.length,
      workspace_changes: live.dirtyFiles.slice(0, 100).map((line) => redactSecretsAndPii(line)),
    };
  });
}

export function reanchorFingerprint({
  repoRoot, scope = null, acceptBranchChange = false, acceptWorktreeMove = false, requireCleanWorktree = true,
} = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { owner, baton, liveRepo, warnings } = verifyLocked(paths, {
      repoRoot, scope, acceptBranchChange, acceptWorktreeMove, requireCleanWorktree,
    });
    const binding = normalizeBinding(liveRepo);
    if (!warnings.length && Object.hasOwn(owner.binding, "remote_url")) {
      return { ok: true, reanchored: false, warnings, binding, owner };
    }
    if (fs.existsSync(paths.pendingJsonPath)) {
      throw new TrustedCoreError(ERROR_CODES.HANDOFF_ALREADY_PENDING,
        "Abort the staged handoff before changing its anchor.");
    }
    const sessions = readJsonStrict(paths.sessionsPath);
    const active = sessions.sessions?.[owner.active_session_id];
    if (active?.state !== "active" || active.generation !== owner.generation) {
      throw new TrustedCoreError(ERROR_CODES.GENERATION_CONFLICT, "Session registry diverged from owner.");
    }
    const generation = owner.generation + 1;
    const updated_at = new Date().toISOString();
    const nextBaton = { ...baton, binding, generation, updated_at };
    const nextOwner = { ...owner, binding, generation, updated_at };
    const markdown = serializeBatonMarkdown(nextBaton);
    Object.assign(active, { binding, generation });
    publishState(paths, { owner: nextOwner, sessions, markdown });
    return { ok: true, reanchored: true, warnings, binding, owner: nextOwner, baton: nextBaton };
  });
}

function stateBytes(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).reduce((sum, item) => {
    const file = path.join(dir, item.name);
    return sum + (item.isDirectory() ? stateBytes(file) : fs.statSync(file).size);
  }, 0);
}

// Always exercise a disposable repository, even when invoked inside a live task.
export function runRelayStressTest({ rounds: count = 20 } = {}) {
  if (!Number.isSafeInteger(count) || count < 1 || count > 100) {
    throw new TrustedCoreError(ERROR_CODES.SCHEMA_INVALID, "Expected 1 to 100 rounds.");
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cb-cli-stress-"));
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const constraints = [
    "Keep relay constraints intact.",
    "Keep PRD hash stable.",
  ];
  const sections = {
    hard_constraints: [...constraints], verified: [], failed_attempts: [], next_step: "start round 1",
  };
  try {
    git(["init", "-b", "main"]);
    const init = initTrustedState({
      repoRoot: root,
      sessionId: "stress-0",
      batonId: "stress-baton-0",
      prdContent: "# Stable PRD\n",
      sections, requireCleanWorktree: true,
    });
    const prdHash = init.prdHash;
    let owner = init.owner;
    let retained = 0;
    let hashes = 0;
    const stateDir = path.join(root, STATE_DIR_NAME);
    const initialBytes = stateBytes(stateDir);
    let maxBytes = initialBytes;
    let previous = init.baton;
    let peakFiles = 0;
    let archiveBounded = true;
    const timings = [];
    const rollbackCheckpoints = [];
    for (let round = 1; round <= count; round++) {
      const started = performance.now();
      const prep = prepareHandoff({
        repoRoot: root,
        expectedGeneration: owner.generation,
        fromBinding: owner.binding,
        toSessionId: `stress-${round}`,
        newBatonId: `stress-baton-${round}`,
        sections: { ...previous.sections, next_step: "continue round " + (round + 1) },
      });
      const ack = ackHandoff({
        repoRoot: root,
        batonId: prep.pending.baton_id,
        generation: prep.pending.generation,
        prdHash,
        toBinding: prep.pending.binding,
      });
      timings.push(performance.now() - started);
      owner = ack.owner;
      const verified = loadAndVerifyBaton({ repoRoot: root });
      previous = verified.baton;
      if (verified.owner.active_session_id !== "stress-" + round || previous.generation !== round + 1 + rollbackCheckpoints.length) {
        throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Successor did not take ownership.");
      }
      if (JSON.stringify(previous.sections.hard_constraints) === JSON.stringify(constraints)) retained++;
      if (previous.prd.sha256 === prdHash && owner.prd_hash === prdHash &&
          computeSha256(fs.readFileSync(init.paths.prd)) === prdHash) hashes++;

      const files = fs.readdirSync(path.join(stateDir, "archive"));
      peakFiles = Math.max(peakFiles, files.length);
      const pairs = Math.min(ARCHIVE_LIMIT, round);
      archiveBounded &&= files.length === pairs * 2 &&
        files.filter((name) => name.startsWith("baton-")).length === pairs;
      maxBytes = Math.max(maxBytes, stateBytes(stateDir));
      if (round === 1 || round % 5 === 0 || round === count) {
        const before = parseAndValidateBatonMarkdown(fs.readFileSync(init.paths.prev, "utf8"));
        fs.writeFileSync(init.paths.current, "corrupted\n");
        const restored = rollbackFromPrev({ repoRoot: root });
        const recovered = loadAndVerifyBaton({ repoRoot: root });
        if (JSON.stringify(before.sections) !== JSON.stringify(recovered.baton.sections) ||
            recovered.owner.active_session_id !== owner.active_session_id ||
            recovered.owner.generation !== owner.generation + 1) {
          throw new TrustedCoreError(ERROR_CODES.CORRUPT_STATE, "Checkpoint recovery failed.");
        }
        previous = restored.baton;
        owner = restored.owner;
        rollbackCheckpoints.push(round);
      }
    }
    const finalBytes = stateBytes(stateDir);
    return {
      ok: retained === count && hashes === count && archiveBounded && rollbackCheckpoints.includes(count),
      isolated: true,
      rounds: count,
      hard_constraint_retention_rate: retained / count,
      prd_hash_integrity_rate: hashes / count,
      archive_bounded: archiveBounded,
      archive_limit_pairs: ARCHIVE_LIMIT,
      peak_archive_files: peakFiles,
      rollback_available: rollbackCheckpoints.length > 0,
      rollback_checkpoints: rollbackCheckpoints,
      avg_handoff_ms: Number(
        (timings.reduce((a, b) => a + b, 0) / timings.length).toFixed(3)
      ),
      avg_overhead_bytes: (finalBytes - initialBytes) / count,
      initial_state_bytes: initialBytes,
      state_size_bytes: finalBytes,
      peak_state_bytes: maxBytes,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Read-only inspection of session registry (active & superseded tombstones; no delete API exists).
 */
export function listSessions(repoRoot, { scope = null } = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => Object.values(readOwnership(paths).sessionsDoc.sessions));
}

export function getTrustedStatus(repoRoot, { scope = null } = {}) {
  const paths = getStatePaths(repoRoot, { scope });
  return withStateLock(paths, () => {
    const { owner, sessionsDoc } = readOwnership(paths);
    const sessions = Object.values(sessionsDoc.sessions);
    const pending = fs.existsSync(paths.pendingJsonPath) ? readPending(paths) : null;
    return { ok: true, owner, pending, sessions, hasPrev: fs.existsSync(paths.prevPath) };
  });
}
