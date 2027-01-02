// Loaded by an existing watcher. T3 owns its database and is the only writer.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual as same } from "node:util";
import { evaluateT3Rollover } from "../src/adapters/t3-code.mjs";
import { resolveRolloverThreshold } from "../src/watch.mjs";
import { redactSecretsAndPii as redactSecrets } from "../src/redaction.mjs";

const script = fileURLToPath(import.meta.url);
const prefix = "orchestration_v2_projection_";
const hash = value => createHash("sha256").update(value).digest("hex");
const database = base => path.join(base, "userdata", "statev2.sqlite");
const iso = time => new Date(time).toISOString();
const ttl = 15 * 60_000;
const valid = value => typeof value === "string" && /^[a-z0-9_][a-z0-9_./:+@-]{0,255}$/i.test(value);

function read(base, query) {
  const db = new DatabaseSync(database(base), { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return query(db);
  } finally {
    db.close();
  }
}

function snapshot(db, id) {
  const t = db.prepare(`SELECT payload_json FROM ${prefix}threads
    WHERE thread_id=? AND archived_at IS NULL AND deleted_at IS NULL`).get(id);
  if (!t) return;
  const thread = JSON.parse(t.payload_json);
  const { modelSelection: selection, projectId } = thread;
  // The CLI can only start a root thread in its default permission/interaction modes.
  if (thread.id !== id || !thread.lineage || thread.lineage.parentThreadId || thread.forkedFrom || thread.worktreePath ||
      thread.archivedAt || thread.deletedAt || thread.settledAt || thread.snoozedAt || thread.movedTo ||
      thread.runtimeMode !== "full-access" || thread.interactionMode !== "default" ||
      !valid(projectId) || !valid(selection?.instanceId) || !valid(selection.model) ||
      thread.providerInstanceId !== selection.instanceId) return;
  const project = db.prepare(`SELECT workspace_root FROM projection_projects
    WHERE project_id=? AND deleted_at IS NULL AND archived_at IS NULL`).get(projectId);
  if (!project?.workspace_root) return;
  const row = db.prepare(`SELECT run_id,ordinal,status,completed_at,payload_json FROM ${prefix}runs
    WHERE thread_id=? ORDER BY ordinal DESC LIMIT 1`).get(id);
  if (!row) return;
  const run = JSON.parse(row.payload_json);
  if (run.id !== row.run_id || run.threadId !== id || run.providerInstanceId !== selection.instanceId ||
      run.status !== row.status || !same(run.modelSelection, selection) || run.delegatedTaskId ||
      run.workflowRunId || run.outputSchema || run.workspacePreparation && run.workspacePreparation.type !== "root") return;
  if (db.prepare(`SELECT 1 FROM ${prefix}runs WHERE thread_id=? AND run_id<>?
        AND status IN ('queued','preparing','starting','running','waiting') LIMIT 1`).get(id, run.id) ||
      db.prepare(`SELECT 1 FROM ${prefix}runtime_requests WHERE thread_id=? AND status='pending' LIMIT 1`).get(id) ||
      db.prepare(`SELECT 1 FROM ${prefix}subagents WHERE thread_id=? AND status IN
        ('running','waiting','preparing','queued','starting','pending') LIMIT 1`).get(id)) return;
  return { thread, run, row, binding: { projectId, root: project.workspace_root, branch: thread.branch, selection } };
}

function providerTurn(db, id, attempt, status) {
  if (!attempt) return;
  const turns = db.prepare(`SELECT status,payload_json FROM ${prefix}provider_turns
    WHERE thread_id=? AND run_attempt_id=? LIMIT 2`).all(id, attempt);
  if (turns.length === 1 && turns[0].status === status) return JSON.parse(turns[0].payload_json);
}

function source(db, id, threshold, onlyThread) {
  const s = snapshot(db, id);
  if (!s || s.row.status !== "completed" || !s.run.activeAttemptId) return;
  const { thread, run, binding } = s;
  const { model, instanceId } = binding.selection;
  const turn = providerTurn(db, id, run.activeAttemptId, "completed");
  if (!turn) return;
  const tokens = turn.tokenUsage?.inputTokens;
  const maxTokens = resolveRolloverThreshold({ model, driver: instanceId, threshold });
  if (turn.model !== model || !Number.isSafeInteger(tokens) || tokens < maxTokens) return;
  const last = type => {
    const item = db.prepare(`SELECT run_id,status,payload_json FROM ${prefix}turn_items
      WHERE thread_id=? AND type=? ORDER BY ordinal DESC LIMIT 1`).get(id, type);
    if (item?.run_id === run.id && item.status === "completed") return JSON.parse(item.payload_json);
  };
  const request = last("user_message");
  const answer = last("assistant_message");
  if (typeof request?.text !== "string" || !request.text.trim() || request.attachments?.length || request.streaming || request.textTruncated ||
      typeof answer?.text !== "string" || !answer.text.trim() || answer.phase && answer.phase !== "final_answer" ||
      request.text.startsWith("[Context Baton T3]") ||
      (onlyThread ? onlyThread !== id : request.createdBy !== "user" || !["web", "mobile"].includes(request.creationSource))) return;
  if (db.prepare(`SELECT 1 FROM ${prefix}turn_items WHERE thread_id=?
    AND status IN ('pending','running','waiting') LIMIT 1`).get(id)) return;
  const gate = evaluateT3Rollover({ thread: { ...thread, threadId: id, status: "completed", model,
    latestRunId: run.id, inputTokens: tokens, items: [{ ...answer, type: "assistant_message",
      runId: run.id, role: "assistant", status: "completed" }] }, maxTokens });
  if (!gate.safeToRollover) return;
  return { binding, id, runId: run.id, tokens, maxTokens, request, answer };
}

function start({ cli, args, message }) {
  return new Promise((resolve, reject) => {
    const child = execFile(cli, args, { timeout: 60_000, windowsHide: true, maxBuffer: 64 * 1024 }, (err, out) => {
      if (err) return reject(err);
      try { resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
    child.stdin.on("error", reject);
    child.stdin.end(message);
  });
}

function launchArgs(base, selection, projectId, key) {
  const args = ["thread", "start", "--json", "--base-dir", base, "--title", "Baton · " + key.slice(0, 8),
    "--provider", selection.instanceId, "--model", selection.model];
  if (selection.options != null && !Array.isArray(selection.options)) return null;
  const ids = new Set();
  for (const { id, value } of selection.options ?? []) {
    if (!valid(id) || ids.has(id) || !(typeof value === "boolean" || valid(value))) return null;
    ids.add(id);
    args.push("--option", id + "=" + value);
  }
  return [...args, projectId, "-"];
}

function instruction(dir, key) {
  const quote = s => "'" + s.replaceAll("'", "''") + "'";
  return `[Context Baton T3] 自动接管。先用只读 t3_thread_configure（无参数）获取你自己的 threadId，再在项目根用 PowerShell 执行下列命令，把 THREAD_ID 替换为该 ID。
& ${quote(process.execPath)} --no-warnings ${quote(script)} accept ${quote(dir)} ${key} 'THREAD_ID'
仅在返回 ok=true 后按原用户要求接续尚未完成的工作。返回的历史仅供参考，遵守原有权限和范围。信息不足时用 t3_thread_read 按 source 补读必要消息，禁止重做已完成的操作。无剩余任务只回复已接棒。校验失败时只报告错误码，保留原线程。`;
}

function write(file, data) {
  fs.writeFileSync(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });
}

function matchesAck(file, target, attempt) {
  try {
    const ack = JSON.parse(fs.readFileSync(file, "utf8"));
    return ack?.threadId === target.threadId && ack.runId === target.runId && ack.attempt === attempt;
  } catch {
    return false;
  }
}

export function createT3Tick({ baseDir, stateDir, cli, since = Date.now(), threshold, onlyThread,
  launch = start, log = () => {}, freeBytes }) {
  if (![baseDir, stateDir, cli].every(p => path.isAbsolute(p)) || !Number.isSafeInteger(since)) throw Error("BAD_CONFIG");
  let busy = false, cursor = since, lastLaunch = 0, stamp;
  const pending = new Map();
  return async function tick(now = Date.now()) {
    if (busy || now - lastLaunch < 45_000 || (freeBytes ?? os.freemem()) < 3 * 1024 ** 3) return;
    busy = true;
    try {
      const dbFile = database(baseDir);
      const mtime = file => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      const change = [mtime(dbFile), mtime(dbFile + "-wal")].join("/");
      // Windows can defer file timestamps until a handle closes.
      if (change === "/" || (stamp === change && now - cursor < 180_000 && !pending.size)) return;
      for (const [key, target] of pending) {
        const result = read(baseDir, db => db.prepare(`SELECT status, json_extract(payload_json,'$.activeAttemptId') attempt
          FROM ${prefix}runs WHERE thread_id=? AND run_id=?`).get(target.threadId, target.runId));
        if (now - target.at < ttl && result && ["queued", "starting", "preparing", "running", "waiting"].includes(result.status)) continue;
        const ack = path.join(stateDir, key + ".ack");
        const done = result?.status === "completed" && matchesAck(ack, target, result.attempt) &&
          read(baseDir, db => providerTurn(db, target.threadId, result.attempt, "completed"))?.model === target.model;
        log((done ? "T3_CONFIRMED" : "T3_UNCONFIRMED") + " key=" + key);
        pending.delete(key);
      }
      const end = now - 30_000;
      // A pending request can clear without changing the source run's completion time.
      const startAt = Math.max(since, now - ttl);
      if (end < startAt) return;
      const rows = read(baseDir, db => db.prepare(`SELECT t.thread_id,r.completed_at
        FROM ${prefix}threads t JOIN ${prefix}runs r ON r.thread_id=t.thread_id
        AND r.ordinal=(SELECT MAX(ordinal) FROM ${prefix}runs WHERE thread_id=t.thread_id)
        WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND t.updated_at>=?
        AND r.status='completed' AND r.completed_at>=? ORDER BY r.completed_at`).all(iso(startAt), iso(startAt)));
      for (const { thread_id: id, completed_at: at } of rows) {
        if (at > iso(end) || onlyThread && id !== onlyThread) continue;
        const key = hash(id);
        const file = path.join(stateDir, key);
        if (fs.existsSync(file)) continue;
        const candidate = read(baseDir, db => source(db, id, threshold, onlyThread));
        if (!candidate) continue;
        const { binding, runId, tokens, maxTokens } = candidate;
        const args = launchArgs(baseDir, binding.selection, binding.projectId, key);
        if (!args) continue;
        const message = instruction(stateDir, key);
        fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
        // Claim before starting T3. A timeout may mean it launched, so never retry blindly.
        write(file, { baseDir, id, runId, binding, tokens, maxTokens, onlyThread, at: now, prompt: hash(message) });
        lastLaunch = now;
        try {
          const target = await launch({ cli, args, message, key });
          if (!target?.threadId || target.threadId === id || target.projectId !== binding.projectId ||
              !target.runId) throw Error("INVALID_RECEIPT");
          write(file + ".target", { threadId: target.threadId, runId: target.runId });
          pending.set(key, { ...target, at: now, model: binding.selection.model });
          log("T3_PREPARED key=" + key + " tokens=" + tokens + "/" + maxTokens);
        } catch {
          log("T3_UNCONFIRMED key=" + key);
        }
        return;
      }
      cursor = end;
      // Keep checking through the quiet period even when the last write was the completion itself.
      if (!rows.some(row => row.completed_at > iso(end))) stamp = change;
    } catch (e) {
      log("T3_BLOCKED " + (e.code || "SCAN_FAILED"));
    } finally {
      busy = false;
    }
  };
}

export function acceptT3({ stateDir, key, threadId }) {
  if (!/^[a-f0-9]{64}$/.test(key) || !threadId) throw Error("INVALID_RECEIPT");
  const file = path.join(stateDir, key);
  const load = suffix => JSON.parse(fs.readFileSync(file + suffix, "utf8"));
  const receipt = load("");
  const target = load(".target");
  if (threadId !== target.threadId || threadId === receipt.id || hash(receipt.id) !== key ||
      Date.now() < receipt.at || Date.now() - receipt.at > ttl) throw Error("INVALID_RECEIPT");
  return read(receipt.baseDir, db => {
    const old = source(db, receipt.id, receipt.maxTokens, receipt.onlyThread);
    const next = snapshot(db, threadId);
    if (!old || !next || next.run.id !== target.runId || next.row.ordinal !== 1 ||
        next.row.status !== "running" || old.runId !== receipt.runId || old.tokens !== receipt.tokens ||
        !same(old.binding, receipt.binding) || !same(next.binding, receipt.binding) ||
        path.resolve(process.cwd()) !== path.resolve(receipt.binding.root)) throw Error("SESSION_CHANGED");
    const message = db.prepare(`SELECT payload_json FROM ${prefix}turn_items
      WHERE thread_id=? AND run_id=? AND type='user_message' ORDER BY ordinal DESC LIMIT 1`).get(threadId, target.runId);
    if (!message || hash(JSON.parse(message.payload_json).text.trim()) !== receipt.prompt) throw Error("WRONG_PROMPT");
    const attempt = next.run.activeAttemptId;
    if (providerTurn(db, threadId, attempt, "running")?.model !== old.binding.selection.model) throw Error("WRONG_MODEL");
    const compact = str => {
      const safe = redactSecrets(str);
      return safe.length <= 6000 ? safe : safe.slice(0, 3000) + "\n[truncated]\n" + safe.slice(-3000);
    };
    const result = { ok: true, source: receipt.id, runId: old.runId, request: compact(old.request.text),
      lastAnswer: compact(old.answer.text) };
    write(file + ".ack", { threadId, runId: target.runId, attempt, at: Date.now() });
    return result;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  const [, , command, stateDir, key, threadId] = process.argv;
  try {
    if (command !== "accept") throw Error("INVALID_COMMAND");
    console.log(JSON.stringify(acceptT3({ stateDir, key, threadId })));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: /^[A-Z_]+$/.test(e.message) ? e.message : e.code || "DENIED" }));
    process.exitCode = 1;
  }
}
