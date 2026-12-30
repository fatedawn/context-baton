# Setup & Token-Saving Playbook

[English](#english) · [中文配置指南](#中文配置指南)

---

<a id="english"></a>

## 1. Recommended Orca Baseline (Quality First, Tokens Second)

- **Two-tier model hierarchy**: Top reasoning model *only* as coordinator (planning/architecture/review, ~15% of turns); faster workers at `high` effort for coding/tests (~85%).
- **One topic = one isolated worktree**: Never pile unrelated tasks into one chat.
- **Auto account switch** (if 2+ accounts): `Settings -> Accounts -> Switch accounts automatically`.
- **Lean context thresholds**: Warn at **80K**, roll over at **90K–100K** (before 200K auto-compaction).
- **Trim unused MCP servers** per workspace to shrink base prompt overhead.

## 2. Clone & Verify (Zero Deps, No Agent Needed)

```bash
git clone https://github.com/fatedawn/context-baton.git
cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

## 3. Wire into Orca (Manual 5-Step Flow)

Copy `src/` to `~/.orca/scripts/context-baton/`:
1. **State gate**: Run `classifySessionOutput()` + `isSafeToRollover()` — rotate only on `IDLE`/`COMPLETED`.
2. **6-section handoff** (outside git worktree, e.g. `~/.orca/handoffs/`): Goal, Active Workers, Verified Refs, Dead Ends, Pending TODOs, Pointers.
3. **Scrub secrets**: Run `redactSecrets()` before saving summaries/logs.
4. **PID guard**: Run `verifyPidIdentity(expected, current)` before stopping stale PIDs.
5. **Track savings**: Call `appendMetricsLog()` on each rollover.

## 4. Optional Coordinator Snippet

```text
Keep context lean: warn at 80K, roll over at 90K-100K via a 6-section handoff file outside git.
Gate rollover with session-fsm (IDLE/COMPLETED only) and scrub secrets before saving.
Keep planning/review on the coordinator and delegate coding/tests to high-effort workers.
Never spawn cross-provider subagents internally; let the host orchestrator launch external workers (e.g. `orca agent launch --agent antigravity ...`).
```

## 5. When NOT to Roll Over

Short tasks `<60K` tokens, tight cache-warm editing loops, or `UNKNOWN`/`WAITING_USER_ANSWER` states.

## 6. Cross-Provider Delegation Gotcha

- **Never** tell a Codex coordinator inside a handoff prompt to "spawn Antigravity/Claude/Gemini subagents internally." Codex's built-in subagent tool cannot switch providers, so it silently spawns parallel high-tier Codex threads (even if labeled `antigravity_*`), multiplying quota burn on the same ChatGPT Plus account until it hits a session limit.
- **Always** launch real cross-provider workers externally from the host orchestrator (e.g. `orca agent launch --agent antigravity ...`), keeping the top-tier coordinator strictly as a single low-token planner/reviewer.

## 7. Fail-Closed Orca Auto-Archive, Subagent Release & CLI Gap Fallback

- **Preview retired tabs & stuck `Failed` badges (read-only)**:
  ```bash
  node scripts/orca-rollover-hook.mjs preview-cleanup --worktree tools
  ```
- **Fail-closed retirement rules** (`scripts/orca-rollover-hook.mjs` & `scripts/orca-archive-adapter.example.mjs`):
  - **No physical deletion (`HOST_CONTRACT.md`)**: Never calls destructive session deletion; transcripts remain readable via `orca agent read <id>`.
  - **Confirmed healthy successor required**: Refuses to close/archive a retired session unless a distinct `supersededBy` session is confirmed open, healthy (`outcome !== "failure"`), not still launching, bound to the matching worktree, and backed by a verified handoff file.
  - Ordinary terminal cleanup targets one retired pane. The adapter defers supervised workers to Orca, which can honor a new turn or Keep open as the close begins.
  - **Documented Orca CLI gaps & clean fallback**:
    - `ORCA_CHAT_CLOSE_UNAVAILABLE`: Orca's CLI currently exposes `orca chat rename` (`agentSession.rename`) only; closing `structured-agent-session-*` tabs (`agent_session_tabs`) is renderer-owned. Until `orca chat close` / `orca chat archive` lands upstream, the adapter falls back non-destructively to a compact `[已归档] <title>` rename while keeping active session titles calm and clean (no `[接N]` clutter).
    - `ORCA_CHAT_DISMISS_FAILURE_UNAVAILABLE`: Orca workspace cards bubble up a red `Failed` badge from any open row in `agent_session_tabs` whose `lastTurn.outcome === "failure"`. `preview-cleanup` pinpoints the exact retired session IDs causing the badge so they can be closed once in the Orca UI without deleting history.

---

## Orca resource checks

On Orca 1.4.323, enable **Settings → Orchestration → Auto-close finished workers** for native two-minute cleanup. A worker can be kept open by policy or by the user. Closing the desktop window can leave terminals running.

Run `context-baton resources --watch --html resources.html --json` for a local scan every five minutes. Refresh the HTML file to see the latest successful snapshot. JSON lines include run and dispatch IDs for follow-up. Use `--run <id>` to select one run. Without it, Orca lists the bound run or all local runs outside a bound terminal. Each scan pages through the inventory and checks up to ten unresolved records within a time budget. A failed scan leaves the previous dashboard in place. Use `ORCA_EXE` for a nonstandard CLI location.

Only after checking that a completed worker is still idle and no one wants to keep it open, use `context-baton resources --run <run-id> --release <dispatch-id> --apply`. This one-shot command requires a local, owned worker with a deadline at least 60 seconds in the past. It checks the current owner, wait state and receipt. Orca treats an explicit release as an override, so avoid concurrent Keep open or reassignment during this command. A release can succeed with no readable archive. Save any needed output first. Pending and unknown states are reported for inspection and cannot trigger this retry.

中文提示：自动回收由 Orca 负责。巡检只读，记录数包含历史任务。手动重试前先保存需要的内容，确认无人继续使用该任务，避免同时选择保留或重新分派。若宿主没有提供可读归档，关闭后可能无法恢复输出。状态未知时请在 Orca 核实，勿按进程名批量关闭。

<a id="中文配置指南"></a>

## 一、先把 Orca 本体配好（保质量 + 源头省 Token）

- **主从分层**：强推理模型只做**主控**（规划/架构/验收，约 15% 轮次），编码和测试交给快模型 `high` 档**子代理**（约 85%）。
- **一任务一独立 worktree**：不要把不相关需求塞进同一个长对话。
- **多账号开自动切号**：`Settings -> Accounts -> Switch accounts automatically`。
- **切窗阈值**：**80K 预警、90K–100K 切窗**（赶在 200K 自动压缩前交接）。
- **精简 MCP**：关掉不用的工具服务，减少每轮固定上下文膨胀。

## 二、克隆并本地验证（零依赖，无需 Agent 帮忙）

```bash
git clone https://github.com/fatedawn/context-baton.git
cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

## 三、手动接入 Orca（5 步）

把 `src/` 放到 `~/.orca/scripts/context-baton/`：
1. **状态门禁**：先跑 `classifySessionOutput()` + `isSafeToRollover()`，仅 `IDLE`/`COMPLETED` 允许切窗。
2. **6 段交接单**（存仓库外 `~/.orca/handoffs/`）：目标与红线、在跑子代理、已验证引用、已排除死路、待办清单、源文档指针。
3. **脱敏**：落盘前调 `redactSecrets()`。
4. **PID 校验**：清旧进程前调 `verifyPidIdentity()`。
5. **计量**：每次切窗调 `appendMetricsLog()`。

## 四、可选：贴给主控 Agent 的一句话规则

```text
保持上下文精简：80K 预警、90K-100K 用 6 段交接单切窗（存仓库外）。
切窗前必须过 session-fsm 状态门禁（仅 IDLE/COMPLETED），落盘前脱敏。
主控只做规划与验收，编码和测试派给独立 worktree 的 high 档子代理。
不要在内部跨模型派子代理；跨模型 worker 一律由宿主编排器在外部拉起（如 `orca agent launch --agent antigravity ...`）。
```

## 五、什么时候不要切窗

预计 `<60K` 的短任务、高频命中热缓存的连续小改，以及 `UNKNOWN` / `WAITING_USER_ANSWER` 状态。

## 六、跨模型派单避坑

- **不要**在交接单里要求 Codex 主控“在内部拉起 Antigravity/Claude/Gemini 子代理”：Codex 内置子代理工具不能切换模型提供商，会静默开出多个并行高档 Codex 线程（哪怕命名成 `antigravity_*`），在同一 ChatGPT Plus 账号上成倍烧额度，直至触发会话限额。
- **务必**由宿主编排器在外部拉起真正的跨模型 worker（例如 `orca agent launch --agent antigravity ...`），让顶层主控严格保持为单个低 Token 消耗的规划/验收者。

---

## FAQ: Permissions, Cost & Idle Cleanup Rules (EN / 中文)

- **API keys or tokens required? / 需要配 API 或消耗 Token 吗？**
  - **No. 0 API keys, 0 LLM tokens.** Everything runs locally in deterministic Node.js scripts (no network calls, no model inference).
  - **不需要，零 API、零 Token 消耗。** 全部检测、脱敏、状态机判定和清理都是纯本地确定性脚本执行（不联网、不调大模型）。
- **Who runs the cleanup? / 是脚本自己执行还是模型执行？**
  - **Pure local script** (you run it manually, on a timer, or let your Orca hook invoke it). Never depends on an LLM guessing PIDs.
  - **纯本地脚本/插件自己执行**（手动触发、定时任务或 Orca 钩子调用），不让大模型去猜 PID。
- **What permissions are needed? / 需要什么系统权限？**
  - **Standard current-user permissions only** (no admin/sudo needed for your own agent processes): read/write `~/.orca/` and read local process metadata (`Get-CimInstance` on Windows / `ps` on macOS/Linux).
  - **仅需当前普通用户权限**（无需管理员/root）：读写 `~/.orca/`，以及查询自己名下的进程信息（Windows `Get-CimInstance` / POSIX `ps`）。
- **How does it decide what to clean? / 如何判定哪些进程可清理？**
  - 4 deterministic checks (fail-closed): ① zero live Orca session lease & idle past `--idle-min` (default `60m`); ② exact `(name, creationTime, commandLine)` match via `verifyPidIdentity()` right before stopping (prevents PID-reuse kills); ③ supports `--dry-run` preview first; ④ skips active workers and scrubs `cmdPreview` via `redactSecrets()`.
  - 4 条确定性硬规则（任一不满足直接跳过）：① 无存活会话租约且闲置超过 `--idle-min`（默认 60 分钟）；② 终止前再用 `verifyPidIdentity()` 核验 `(进程名, 启动时间, 命令行)` 防 PID 复用误杀；③ 支持 `--dry-run` 先预览；④ 绝不碰活跃任务，日志里的命令行先经 `redactSecrets()` 脱敏。
