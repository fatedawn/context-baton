import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  listDecisions,
  listSessions,
  redactSecretsAndPii,
  searchTranscript,
} from "./trusted-core.mjs";

const DEFAULT_TRANSCRIPT_LIMIT = 500;
const DEFAULT_TRANSCRIPT_MAX_CHARS = 120000;
const DEFAULT_TRANSCRIPT_MAX_TOKENS = 240000;

/**
 * Escape HTML special characters for safe static rendering.
 */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Safely serialize JSON for embedding inside a <script type="application/json"> tag.
 * Prevents script breakout (</script>, <!--) and JS line-separator hazards.
 */
export function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function writeFileAtomic(outPath, content) {
  const resolved = path.resolve(outPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  return resolved;
}

function redactText(value) {
  if (value === null || value === undefined) return "";
  return redactSecretsAndPii(String(value));
}

function normalizeRowsWithDecisions(sessions, decisions) {
  const counts = new Map();
  for (const d of decisions) {
    const sid = String(d.session_id || "");
    if (!sid || sid === "unspecified") continue;
    counts.set(sid, (counts.get(sid) || 0) + 1);
  }
  return sessions
    .map((rec) => ({
      session_id: rec.session_id,
      state: rec.state,
      generation: rec.generation,
      baton_id: rec.baton_id ?? null,
      superseded_by: rec.superseded_by ?? null,
      superseded_at: rec.superseded_at ?? null,
      archive_path: rec.archive_path ?? null,
      snapshot_sha256: rec.snapshot_sha256 ?? null,
      decision_count: counts.get(rec.session_id) || 0,
    }))
    .sort((a, b) => (a.generation - b.generation) || a.session_id.localeCompare(b.session_id));
}

function filterSessionRows(rows, queryRaw) {
  const query = queryRaw ? String(queryRaw).trim().toLowerCase() : "";
  if (!query) return rows;
  return rows.filter((rec) => {
    const hay = [
      rec.session_id,
      rec.state,
      rec.baton_id ?? "",
      rec.superseded_by?.session_id ?? "",
      rec.archive_path ?? "",
      rec.snapshot_sha256 ?? "",
      String(rec.decision_count ?? 0),
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(query);
  });
}

function truncateCell(text, maxWidth) {
  const str = String(text ?? "");
  if (str.length <= maxWidth) return str;
  if (maxWidth <= 3) return str.slice(0, maxWidth);
  return str.slice(0, maxWidth - 3) + "...";
}

/**
 * Format session rows into a crisp aligned plain-text table for terminal output.
 */
export function formatSessionTable(rows) {
  const columns = [
    { header: "GEN", value: (r) => String(r.generation ?? "-"), align: "right" },
    { header: "SESSION", value: (r) => truncateCell(r.session_id, 28), align: "left" },
    { header: "STATE", value: (r) => String(r.state ?? "-"), align: "left" },
    {
      header: "SUPERSEDED_BY",
      value: (r) =>
        r.superseded_by
          ? truncateCell(`${r.superseded_by.session_id} (g${r.superseded_by.generation})`, 30)
          : "-",
      align: "left",
    },
    {
      header: "ARCHIVE_PATH",
      value: (r) => (r.archive_path ? truncateCell(r.archive_path, 38) : "-"),
      align: "left",
    },
    { header: "DECISIONS", value: (r) => String(r.decision_count ?? 0), align: "right" },
  ];

  const matrix = rows.map((r) => columns.map((c) => c.value(r)));
  const widths = columns.map((c, idx) =>
    Math.max(c.header.length, ...matrix.map((row) => row[idx].length))
  );

  const pad = (val, width, align) =>
    align === "right" ? val.padStart(width) : val.padEnd(width);

  const headerLine = columns.map((c, i) => pad(c.header, widths[i], c.align)).join("  ");
  const sepLine = widths.map((w) => "-".repeat(w)).join("  ");
  const bodyLines = matrix.map((row) =>
    row.map((cell, i) => pad(cell, widths[i], columns[i].align)).join("  ")
  );
  return [headerLine, sepLine, ...bodyLines].join("\n");
}

/**
 * Collect read-only, redacted session, decision, and transcript overview data.
 */
export function buildDashboardData({
  repoRoot,
  scope = null,
  query = null,
  transcriptLimit = DEFAULT_TRANSCRIPT_LIMIT,
  transcriptMaxChars = DEFAULT_TRANSCRIPT_MAX_CHARS,
  transcriptMaxTokens = DEFAULT_TRANSCRIPT_MAX_TOKENS,
  generatedAt = new Date().toISOString(),
} = {}) {
  const rawSessions = listSessions(repoRoot, { scope });
  const rawDecisions = listDecisions({ repoRoot, scope }).entries || [];
  const allRows = normalizeRowsWithDecisions(rawSessions, rawDecisions);
  const filteredRows = filterSessionRows(allRows, query);

  const transcriptRes = searchTranscript({
    repoRoot,
    query: "",
    limit: transcriptLimit,
    maxChars: transcriptMaxChars,
    maxTokens: transcriptMaxTokens,
    scope,
  });

  const safeSessions = filteredRows.map((r) => ({
    session_id: redactText(r.session_id),
    state: redactText(r.state),
    generation: Number(r.generation ?? 0),
    baton_id: r.baton_id ? redactText(r.baton_id) : null,
    superseded_by: r.superseded_by
      ? {
          session_id: redactText(r.superseded_by.session_id),
          generation: Number(r.superseded_by.generation ?? 0),
        }
      : null,
    superseded_at: r.superseded_at ? redactText(r.superseded_at) : null,
    archive_path: r.archive_path ? redactText(r.archive_path) : null,
    snapshot_sha256: r.snapshot_sha256 ? redactText(r.snapshot_sha256) : null,
    decision_count: Number(r.decision_count ?? 0),
  }));

  const safeDecisions = rawDecisions.map((d) => ({
    topic: redactText(d.topic),
    status: redactText(d.status),
    session_id: redactText(d.session_id),
    source: redactText(d.source),
    notes: redactText(d.notes),
    updated_at: redactText(d.updated_at),
  }));

  const safeTranscripts = (transcriptRes.results || []).map((t) => ({
    session_id: redactText(t.session_id),
    seq: Number(t.seq ?? 0),
    timestamp: redactText(t.timestamp),
    trust_boundary: redactText(t.trust_boundary),
    snippet: redactText(t.snippet),
  }));

  return {
    generated_at: redactText(generatedAt),
    scope: scope ? redactText(scope) : "default",
    query: query ? redactText(query) : null,
    totals: {
      sessions: safeSessions.length,
      active: safeSessions.filter((s) => s.state === "active").length,
      archived: safeSessions.filter((s) => s.state !== "active").length,
      decisions: safeDecisions.length,
      transcripts: safeTranscripts.length,
    },
    sessions: safeSessions,
    decisions: safeDecisions,
    transcripts: safeTranscripts,
    transcript_truncated: Boolean(transcriptRes.truncated),
  };
}

/**
 * Render a self-contained, 0-dep, 0-network, XSS-safe HTML overview page.
 */
export function renderDashboardHtml(data) {
  const safeTitle = `context-baton dashboard (${escapeHtml(data.scope || "default")})`;
  const payloadJson = safeJsonForScript(data);
  const generatedLabel = escapeHtml(data.generated_at || "");
  const scopeLabel = escapeHtml(data.scope || "default");
  const totals = data.totals || {
    sessions: (data.sessions || []).length,
    active: 0,
    archived: 0,
    decisions: (data.decisions || []).length,
    transcripts: (data.transcripts || []).length,
  };

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<title>${safeTitle}</title>
<style>
  :root {
    --bg: #f6f8fa;
    --card: #ffffff;
    --text: #1f2328;
    --muted: #656d76;
    --border: #d0d7de;
    --accent: #0969da;
    --active-bg: #dafbe1;
    --active-fg: #116329;
    --arch-bg: #eff1f3;
    --arch-fg: #57606a;
    --warn-bg: #fff8c5;
    --warn-fg: #6a5300;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0d1117;
      --card: #161b22;
      --text: #e6edf3;
      --muted: #8b949e;
      --border: #30363d;
      --accent: #58a6ff;
      --active-bg: #122d1e;
      --active-fg: #56d364;
      --arch-bg: #21262d;
      --arch-fg: #b1bac4;
      --warn-bg: #3b2f00;
      --warn-fg: #e3b341;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.5 var(--sans);
  }
  header {
    padding: 20px 24px 12px;
    border-bottom: 1px solid var(--border);
    background: var(--card);
  }
  header h1 { margin: 0 0 4px; font-size: 20px; }
  .meta { color: var(--muted); font-size: 12px; font-family: var(--mono); overflow-wrap: anywhere; }
  main { max-width: 1200px; margin: 0 auto; padding: 20px 24px 40px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 12px; }
  .kpi {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px 14px;
  }
  .kpi .label { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi .val { font-size: 22px; font-weight: 600; margin-top: 2px; font-family: var(--mono); }
  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: center;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px;
  }
  input[type="search"], select {
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 7px 10px;
    font: 13px var(--sans);
  }
  input[type="search"] { flex: 1 1 260px; min-width: 0; }
  select { max-width: 100%; }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  section {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
  }
  section h2 {
    margin: 0;
    padding: 12px 16px;
    font-size: 14px;
    border-bottom: 1px solid var(--border);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .count { color: var(--muted); font-size: 12px; font-family: var(--mono); font-weight: 400; }
  .table-wrap { overflow-x: auto; overscroll-behavior-inline: contain; }
  .table-wrap:focus-visible { outline-offset: -2px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 12px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; color: var(--muted); letter-spacing: 0.03em; }
  tr:last-child td { border-bottom: none; }
  code, .mono { font-family: var(--mono); font-size: 12px; }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    font-family: var(--mono);
  }
  .badge-active { background: var(--active-bg); color: var(--active-fg); }
  .badge-archived { background: var(--arch-bg); color: var(--arch-fg); }
  .badge-warn { background: var(--warn-bg); color: var(--warn-fg); }
  .transcript-list { display: grid; overflow-wrap: anywhere; }
  .tx-item { padding: 12px 16px; border-bottom: 1px solid var(--border); }
  .tx-item:last-child { border-bottom: none; }
  .tx-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 6px; font-size: 12px; color: var(--muted); font-family: var(--mono); }
  .tx-body { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--mono); font-size: 12px; }
  .empty { padding: 18px 16px; color: var(--muted); font-style: italic; }
  @media (max-width: 600px) {
    header { padding: 18px 16px; }
    main { padding: 16px; gap: 16px; }
    .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .controls { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .controls label, .controls input { grid-column: 1 / -1; }
    .controls select { min-width: 0; width: 100%; }
    .table-wrap th:first-child, .table-wrap td:first-child {
      position: sticky; left: 0; max-width: 35vw; overflow-wrap: anywhere; background: var(--card);
    }
  }
</style>
</head>
<body>
<header>
  <h1>context-baton session dashboard</h1>
  <div class="meta">scope=${scopeLabel} | generated_at=${generatedLabel} | offline self-contained snapshot (0 network)</div>
</header>
<main>
  <div class="kpis">
    <div class="kpi"><div class="label">Sessions</div><div class="val">${escapeHtml(totals.sessions)}</div></div>
    <div class="kpi"><div class="label">Active</div><div class="val">${escapeHtml(totals.active)}</div></div>
    <div class="kpi"><div class="label">Archived</div><div class="val">${escapeHtml(totals.archived)}</div></div>
    <div class="kpi"><div class="label">Decisions</div><div class="val">${escapeHtml(totals.decisions)}</div></div>
    <div class="kpi"><div class="label">Transcripts</div><div class="val">${escapeHtml(totals.transcripts)}</div></div>
  </div>

  <div class="controls">
    <label for="search">Search dashboard</label>
    <input id="search" type="search" placeholder="Search sessions, archive paths, decisions, or redacted transcripts..." autocomplete="off">
    <select id="stateFilter" aria-label="Filter by session state">
      <option value="all">All states</option>
      <option value="active">Active only</option>
      <option value="superseded">Archived / superseded</option>
    </select>
    <select id="sessionFilter" aria-label="Filter by session">
      <option value="">All sessions</option>
    </select>
  </div>

  <section>
    <h2><span>Succession Chain</span><span id="sessionCount" class="count">0</span></h2>
    <div class="table-wrap" tabindex="0" role="region" aria-label="Succession Chain">
      <table>
        <thead>
          <tr>
            <th>Gen</th>
            <th>Session</th>
            <th>State</th>
            <th>Superseded By</th>
            <th>Archive Path</th>
            <th>Decisions</th>
            <th>Snapshot SHA</th>
          </tr>
        </thead>
        <tbody id="sessionBody"></tbody>
      </table>
    </div>
  </section>

  <section>
    <h2><span>Redacted Transcript Entries</span><span id="transcriptCount" class="count">0</span></h2>
    <div id="transcriptList" class="transcript-list"></div>
  </section>

  <section>
    <h2><span>Decisions</span><span id="decisionCount" class="count">0</span></h2>
    <div class="table-wrap" tabindex="0" role="region" aria-label="Decisions">
      <table>
        <thead>
          <tr>
            <th>Topic</th>
            <th>Status</th>
            <th>Session</th>
            <th>Source</th>
            <th>Notes</th>
            <th>Updated</th>
          </tr>
        </thead>
        <tbody id="decisionBody"></tbody>
      </table>
    </div>
  </section>
</main>

<script id="baton-data" type="application/json">${payloadJson}</script>
<script>
(function () {
  var raw = document.getElementById("baton-data").textContent || "{}";
  var data = JSON.parse(raw);
  var sessions = Array.isArray(data.sessions) ? data.sessions : [];
  var transcripts = Array.isArray(data.transcripts) ? data.transcripts : [];
  var decisions = Array.isArray(data.decisions) ? data.decisions : [];

  var searchEl = document.getElementById("search");
  var stateEl = document.getElementById("stateFilter");
  var sessionEl = document.getElementById("sessionFilter");
  var sessionBody = document.getElementById("sessionBody");
  var decisionBody = document.getElementById("decisionBody");
  var transcriptList = document.getElementById("transcriptList");
  var sessionCount = document.getElementById("sessionCount");
  var decisionCount = document.getElementById("decisionCount");
  var transcriptCount = document.getElementById("transcriptCount");

  var seenIds = Object.create(null);
  sessions.concat(transcripts, decisions).forEach(function (item) {
    if (item && item.session_id && !seenIds[item.session_id]) {
      seenIds[item.session_id] = true;
      var opt = document.createElement("option");
      opt.value = item.session_id;
      opt.textContent = item.session_id;
      sessionEl.appendChild(opt);
    }
  });

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function td(text, cls) {
    var cell = document.createElement("td");
    if (cls) cell.className = cls;
    cell.textContent = text == null || text === "" ? "-" : String(text);
    return cell;
  }

  function badge(text, cls) {
    var el = document.createElement("span");
    el.className = "badge " + cls;
    el.textContent = String(text || "");
    return el;
  }

  function matches(haystack, q) {
    if (!q) return true;
    return String(haystack || "").toLowerCase().indexOf(q) !== -1;
  }

  function render() {
    var q = (searchEl.value || "").trim().toLowerCase();
    var stateFilter = stateEl.value;
    var sidFilter = sessionEl.value;

    var fSessions = sessions.filter(function (s) {
      if (stateFilter === "active" && s.state !== "active") return false;
      if (stateFilter === "superseded" && s.state === "active") return false;
      if (sidFilter && s.session_id !== sidFilter) return false;
      var hay = [
        s.session_id,
        s.state,
        s.baton_id || "",
        s.superseded_by ? s.superseded_by.session_id : "",
        s.archive_path || "",
        s.snapshot_sha256 || ""
      ].join(" ");
      return matches(hay, q);
    });

    clear(sessionBody);
    sessionCount.textContent = String(fSessions.length) + " / " + String(sessions.length);
    if (fSessions.length === 0) {
      var emptyRow = document.createElement("tr");
      var emptyCell = document.createElement("td");
      emptyCell.colSpan = 7;
      emptyCell.className = "empty";
      emptyCell.textContent = "No matching sessions.";
      emptyRow.appendChild(emptyCell);
      sessionBody.appendChild(emptyRow);
    } else {
      fSessions.forEach(function (s) {
        var tr = document.createElement("tr");
        tr.appendChild(td(s.generation, "mono"));
        tr.appendChild(td(s.session_id, "mono"));
        var stateTd = document.createElement("td");
        stateTd.appendChild(badge(s.state, s.state === "active" ? "badge-active" : "badge-archived"));
        tr.appendChild(stateTd);
        tr.appendChild(td(s.superseded_by ? (s.superseded_by.session_id + " (gen " + s.superseded_by.generation + ")") : "-", "mono"));
        tr.appendChild(td(s.archive_path || "-", "mono"));
        tr.appendChild(td(s.decision_count || 0, "mono"));
        tr.appendChild(td(s.snapshot_sha256 ? String(s.snapshot_sha256).slice(0, 12) : "-", "mono"));
        sessionBody.appendChild(tr);
      });
    }

    var fTranscripts = transcripts.filter(function (t) {
      if (sidFilter && t.session_id !== sidFilter) return false;
      return matches([t.session_id, t.trust_boundary, t.timestamp, t.snippet].join(" "), q);
    });

    clear(transcriptList);
    transcriptCount.textContent = String(fTranscripts.length) + " / " + String(transcripts.length);
    if (fTranscripts.length === 0) {
      var emptyTx = document.createElement("div");
      emptyTx.className = "empty";
      emptyTx.textContent = "No matching transcript entries.";
      transcriptList.appendChild(emptyTx);
    } else {
      fTranscripts.forEach(function (t) {
        var card = document.createElement("div");
        card.className = "tx-item";
        var head = document.createElement("div");
        head.className = "tx-head";
        head.appendChild(badge(t.session_id, "badge-archived"));
        head.appendChild(badge(t.trust_boundary || "untrusted", t.trust_boundary === "user_verbatim" ? "badge-active" : "badge-warn"));
        var seqSpan = document.createElement("span");
        seqSpan.textContent = "#" + String(t.seq || 0) + " · " + String(t.timestamp || "");
        head.appendChild(seqSpan);
        var body = document.createElement("pre");
        body.className = "tx-body";
        body.textContent = String(t.snippet || "");
        card.appendChild(head);
        card.appendChild(body);
        transcriptList.appendChild(card);
      });
    }

    var fDecisions = decisions.filter(function (d) {
      if (sidFilter && d.session_id !== sidFilter) return false;
      return matches([d.topic, d.status, d.session_id, d.source, d.notes].join(" "), q);
    });

    clear(decisionBody);
    decisionCount.textContent = String(fDecisions.length) + " / " + String(decisions.length);
    if (fDecisions.length === 0) {
      var emptyDec = document.createElement("tr");
      var emptyDecCell = document.createElement("td");
      emptyDecCell.colSpan = 6;
      emptyDecCell.className = "empty";
      emptyDecCell.textContent = "No matching decisions.";
      emptyDec.appendChild(emptyDecCell);
      decisionBody.appendChild(emptyDec);
    } else {
      fDecisions.forEach(function (d) {
        var tr = document.createElement("tr");
        tr.appendChild(td(d.topic));
        var st = document.createElement("td");
        st.appendChild(badge(d.status, d.status === "Decided" ? "badge-active" : "badge-warn"));
        tr.appendChild(st);
        tr.appendChild(td(d.session_id, "mono"));
        tr.appendChild(td(d.source, "mono"));
        tr.appendChild(td(d.notes));
        tr.appendChild(td(d.updated_at, "mono"));
        decisionBody.appendChild(tr);
      });
    }
  }

  searchEl.addEventListener("input", render);
  stateEl.addEventListener("change", render);
  sessionEl.addEventListener("change", render);
  render();
})();
</script>
</body>
</html>
`;
}

/**
 * Build overview data and atomically write a self-contained static HTML dashboard.
 */
export function writeDashboardHtml({ repoRoot, scope = null, query = null, outPath } = {}) {
  if (typeof outPath !== "string" || !outPath.trim()) {
    throw new Error("outPath is required to write dashboard HTML.");
  }
  const data = buildDashboardData({ repoRoot, scope, query });
  const html = renderDashboardHtml(data);
  const writtenPath = writeFileAtomic(outPath, html);
  return {
    ok: true,
    outPath: writtenPath,
    bytes: Buffer.byteLength(html, "utf8"),
    totals: data.totals,
    transcript_truncated: data.transcript_truncated,
  };
}

export function writeResourceDashboard(outPath, report) {
  const { memory, counts, orcaBytes, total, confirmed, unavailable, overdue, review, at } = report;
  const gib = bytes => bytes == null ? "暂无数据" : (bytes / 1024 ** 3).toFixed(1) + " GiB";
  const cards = [
    ["系统内存", memory.usedPct + "%"], ["可用内存", gib(memory.freeBytes)], ["Orca 及托管进程", gib(orcaBytes)],
    ["活跃", counts.active], ["可回收", counts.reclaimable], ["其中已到期", overdue],
    ["保留", counts.retained], ["释放中", counts.release_pending], ["释放结果未知", counts.release_unknown],
  ];
  const reason = { overdue: "已到期", release_pending: "释放中", release_unknown: "释放结果未知" };
  const checks = { not_checked: "待复查", waiting: "等待输入", live: "仍在线", released: "已释放", unverified: "身份未确认" };
  const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Context Baton · Orca 资源巡检</title><style>
*{box-sizing:border-box}body{margin:0 auto;max-width:960px;padding:4vw 20px 60px;background:#f4f6fa;color:#162643;font:16px/1.6 system-ui,sans-serif}
header{font-weight:700;color:#23635e}h1{margin:10px 0;font-size:clamp(24px,4vw,36px)}small,p{color:#475873}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:10px}
dl div,section{background:white;border:1px solid #d4deeb;padding:16px;border-radius:12px}dt{color:#475873}dd{margin:0;font-size:26px;font-weight:650}
progress{width:100%;accent-color:${memory.paused ? "#ad4316" : "#13766c"}}code{overflow-wrap:anywhere}li{margin:6px 0}
</style><header>CONTEXT BATON　/　ORCA</header><main><h1>本机资源巡检</h1>
<small>采集于 ${escapeHtml(new Date(at).toLocaleString("zh-CN"))} · 刷新文件查看最新快照</small>
<p>${memory.paused ? "内存保护已触发，暂停启动接替会话" : "内存检查通过"}。使用率达到 ${memory.limit}% 或可用内存低于 3 GiB 时暂停。</p>
<progress aria-label="系统内存使用率" max="100" value="${memory.usedPct}"></progress>
<dl>${cards.map(([key,val]) => `<div><dt>${key}</dt><dd>${escapeHtml(val)}</dd></div>`).join("")}</dl>
<section><strong>共 ${total} 条派发记录</strong><p>宿主标记已释放 ${counts.released} 条，具有完成回执 ${confirmed} 条，其中归档不可用 ${unavailable} 条。其余未分类 ${counts.other} 条。历史记录可能共用终端，不能据此推算进程数。</p>
<strong>待核对 · ${review.length}</strong><ul>${review.map(row => `<li>${reason[row.state]} · ${checks[row.check]}　<code>${escapeHtml(row.dispatchId)}</code></li>`).join("")}</ul>
<small>自动关闭由 Orca 执行。已保留、正在工作或等待输入的任务不会由巡检关闭。</small></section></main></html>`;
  return writeFileAtomic(outPath, html);
}

export { normalizeRowsWithDecisions, filterSessionRows };
