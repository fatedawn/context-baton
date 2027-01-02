# Setup & Token-Saving Playbook

[按宿主接入](#host-integration) · [English](#english) · [中文配置指南](#中文配置指南)

## 保留未提交改动 · Hand off local edits

默认要求工作树干净。如需在原工作树接力，请给 `baton init`、`baton verify`、`baton prepare` 和 `baton ack` 显式加 `--allow-dirty`。准备时暂停编辑，直至接收方确认。只记录 Git 可见改动的摘要，不复制文件。被忽略的文件不受保护。遇到冲突、已修改的子模块或无法读取的文件时停止。若准备后内容或暂存区发生变化，保留原窗口，核实后撤销待接力记录并重新准备。旧版带改动的待接力记录也要重新准备。

By default the CLI requires a clean checkout. To keep local edits, use `--allow-dirty` on init, verify, prepare and ack in the same working tree. Pause edits until ack. Only a digest of Git-visible changes is saved. Ignored files are outside the check. If the snapshot changes or an older dirty handoff lacks a digest, keep the source session, review the changes, abort the pending handoff and prepare again.

## 防止重复启动 · Duplicate launches

同一来源请始终使用同一交接目录。启用启动回调后，监听器不会覆盖已有的交接单。直接运行 Orca 的 `on-rollover` 时，实际启动前还会在交接目录内独占创建 `.orca-launch-<来源 ID 的 SHA-256>`。预演不会创建标记。回执丢失时先查 Orca 会话和启动记录，保留旧窗。仅在确认没有启动接替会话后，才移走对应的交接单和启动标记再重试。

Use the same handoff directory for each source. Watchers with a launch callback refuse to replace a handoff. The direct Orca hook also reserves a per-source `.orca-launch-<sha256>` file before starting. Dry runs do not reserve it. Check the host for an existing successor before moving any claim aside.

## Host integration

Start with one snapshot. The JavaScript adapter evaluates a supplied object and writes only when asked. It does not connect to a host or close a session. A Markdown summary and the verified state used by SessionStart are separate formats.

`watch --apply` 写出交接单后，成功或启动回执异常都会停止。未配置启动钩子时只写交接单。需要继续监听时，将状态源指向新会话再启动。

v1.8.1 起，文件状态源配合启动钩子使用时，通过硬链接原子发布交接单。请使用支持硬链接的本地目录，每个来源使用唯一的会话 ID。相同交接单已存在时返回 `HANDOFF_EXISTS` 并退出。遇到失败先检查宿主，只有确认没有接替会话时才移走旧交接单并重试。改换交接目录会失去这项防重保护。

### Orca

v1.8.8 起，watch 与 Orca 钩子需一起升级，以便按同一规范化规则核对工作树摘要。宿主列表不完整时，接收方必须可按会话 ID 核实。

从 v1.8.7 起，归档终端需提供原 Orca 会话 ID，终端句柄须属于该会话。请保留宿主返回的原始工作树 ID。路径需要脱敏时，watch 会传递工作树 ID 的 SHA-256 摘要供启动钩子校验。T3 快照请只提供一份非空消息列表，并保留分页位置和最新消息标识。

升级到 v1.8.6 前等待当前换窗完成，避免新旧监听器并行。新锁目录保护仍在运行的进程。Orca 钩子在 `~/.orca/handoffs/` 按来源会话记录启动请求。若回执丢失，先在 Orca 核对接收方并保留旧窗，不要删除记录后重试。

Orca 启动钩子需要真实的本地 Orca 会话 ID。若日志中的 sessionId 是提供商原生 ID，另传 orcaSessionId。把来源的 driver、kind、worktreeId、model 和 effort 一并传给 watch。使用原始模型选择器，保留路由前缀。只有已编码思考级别的受支持模型可以省略 effort。缺少设置、来源仍在运行或有冲突时停止，保留旧会话。内存状态源启用启动回调时也使用独占交接单。启动回执无法证明模型实际生效，宿主应再核对新会话设置。

### T3 Code 无人值守接力（可选）

在已有 Node.js 22.13+ 监听器初始化时创建一次 `createT3Tick`，从已有的 30 秒定时器调用它。传入 T3 数据根目录（包含 `userdata`）、用户私有回执目录和本机可信 T3 CLI 的绝对路径。两端需使用同一个 T3 环境。只有接力时才会启动 CLI 和新模型回合。

```js
import { createT3Tick } from "./scripts/t3-auto.mjs";
const checkT3 = createT3Tick({ baseDir, stateDir, cli, log: console.log });
// 在原有定时器回调内调用
void checkT3();
```

- 只读 T3 本地 SQLite 投影，按最新完成回合的 `tokenUsage.inputTokens` 判断。默认 200,000，Gemini / AGY 400,000。启动前的历史不补跑，完成后留 30 秒静默期。可用内存低于 3 GiB 时暂停，超过 15 分钟的回合不再自动接管。
- 当前 CLI 只支持保持项目根目录、`full-access` 与 `default` 模式。只接收用户从网页或移动端发起的主对话。挂起、工作树、模型不一致、用量未知等情况保留原线程。宿主数据库字段可能随版本变化，升级后先用隔离会话验证。
- 接收方必须在首回合运行期间取得唯一的执行记录和实际模型。若宿主只在回合结束后填写 `provider_turns.model`，自动接管会返回 `WRONG_MODEL` 并保留原线程。此时请使用下方手动检查流程。
- 先独占记录来源，再用 CLI 原样传递提供方、模型及全部选项。新窗口在校验双方身份与配置后，从本机读取经脱敏的最近一问一答（各最多 6,000 字符），需要时再按来源补读。回执只记录身份、配置和状态，不保存对话。旧线程保留。每个来源只尝试一次，出现 `T3_UNCONFIRMED` 时先人工核查，禁止盲目重发。移除定时器中的调用即可关闭。

### T3 Code 手动检查

适配器可直接接收 T3 CLI 的 JSON 或 MCP `t3_thread_read` 的 `structuredContent`。在已配置 T3 CLI 的环境中，可从本项目或解压目录运行以下命令。将 THREAD_ID 换成目标线程编号。只输出门禁结果，不保存聊天内容。

```sh
t3 thread show THREAD_ID --messages 1 --json | node --input-type=module -e "import fs from 'node:fs'; import {evaluateT3Rollover} from './src/adapters/t3-code.mjs'; const {status,reason,safeToRollover}=evaluateT3Rollover({thread:fs.readFileSync(0,'utf8')}); console.log({status,reason,safeToRollover})"
```

T3 v0.1.13 的线程快照不保证提供当前上下文用量。宿主有可靠读数时填入 `thread.currentContextTokens` 或 `thread.inputTokens`。v1.8.0 起不再把 `tokenCount` 和 `usage` 当作当前用量。缺少用量、只有元数据、末条消息被截断或仍待回复时，保留原会话。MCP 中完整且已完成的 `assistant_message` 无需附加终端提示符。分页结果需用 `latestRunId` 与最新回复的 `runId` 核实身份。如果还有更多记录，需通过递减的 `position` 或明确的 `order: "desc"` 证明当前页从最新消息开始。页序不明、宿主仍忙、回复被截断或等待工具结果时，保持原会话。仅放行时才按需采集 Git。自动交接前传入 `state: { oldSessionId, history, freeBytes, totalBytes }` 检查重复启动、冷却与内存。若只传快照，则仅作状态和阈值判断。

没有可靠读数时，等待空闲并人工核对目标，再用以下函数生成草稿。它不执行门禁，不读取聊天正文来推断进度。仅在已核实本机项目路径后才打开 Git 采集。

```js
import { buildT3HandoffMarkdown } from "./src/adapters/t3-code.mjs";
const note = buildT3HandoffMarkdown({
  thread: snapshot, includeGitSnapshot: false,
  goal: "修复导入失败", progress: ["已复现空文件报错"],
  constraints: ["保留原始文件"], nextSteps: ["补空文件回归测试"]
});
```

由用户确认后交给新会话。支持 `t3_thread_send` 的宿主也可显式使用 `freshContext: true` 在同一线程开始新上下文。应核对新 runId 和实际接收结果。线程 ID 没变，不能按跨线程归档处理。此选项不会由接力棒自动触发。

### Codex / Claude Code

按项目启用 [Codex hooks](https://developers.openai.com/codex/hooks) 或 [Claude Code hooks](https://code.claude.com/docs/en/hooks#sessionstart)。将 [.codex/hooks.json](./.codex/hooks.json) 中的 SessionStart 规则合并到目标项目的 `.codex/hooks.json` 或 `.claude/settings.local.json`，保留现有规则。命令使用可信安装目录中的脚本绝对路径，例如 `node "/opt/context-baton/scripts/session-start-hook.mjs" --max-chars 2000`。只需新会话接力时将 matcher 设为 `^startup$`。按宿主要求审核并信任钩子。

钩子从目标仓库根目录读取 `baton init` 建立的 `.context-baton` 可信状态。没有状态时无输出，校验失败时只给恢复提示。它通过 `hookSpecificOutput.additionalContext` 注入摘要，不会载入任意 Markdown、自动确认所有权或重启会话。注入的文字仍占模型上下文。

### Deva / DeepSeek Harness / other agents

在目标项目中按需运行 `context-baton snapshot . --json`，核对路径和变更，再用 `context-baton redact` 从标准输入过滤摘要。人工检查输出后只传目标、已验证进度、硬约束、关键文件、Git 状态和下一步。快照不备份文件内容。不要传原始聊天记录或密钥。

可将上述步骤写成一份可选技能。Deva 0.1.17 可通过技能导入使用，DeepSeek Harness 0.2.2-rc.5 可读取项目的 `.agents/skills/context-baton/SKILL.md`。这两种方式都不需要增加后台服务。宿主有原生压缩时优先沿用。需要自动化的 SDK 可接入 [prepare / ack](./HOST_CONTRACT.md)，只有新会话确认接收后才转移所有权。消息入队本身不足以确认交接。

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

Orca can keep a finished terminal connected. Match a live process to the current terminal owner before counting it as overdue. A reused terminal can still carry the previous dispatch ID in its command line. A retained terminal or a resumed conversation needs no automatic release.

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
