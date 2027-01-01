# Changelog

## 未发布

- T3 Code 可复用现有监听器自动接力。只读最新回合用量，核验模型和思考级别，启动结果不明时保留原窗口并阻止重复启动。

## 版本索引 · Release history

版本号链接到 GitHub Release。标为开发提交的版本没有独立标签或安装包。下方日期沿用项目开发记录，实际发布时间见 GitHub。

| 版本 | 主要变化 | 对使用者的影响 |
|---|---|---|
| [v1.8.9](https://github.com/fatedawn/context-baton/releases/tag/v1.8.9) | ?? T3 ???? | ???????????????????????????????????????? |
| [v1.8.8](https://github.com/fatedawn/context-baton/releases/tag/v1.8.8) | 保护已接管的会话 | 清理旧窗口时保留接收方和托管终端，校验等价工作树路径，拦截过期分页和活动回合。 |
| [v1.8.7](https://github.com/fatedawn/context-baton/releases/tag/v1.8.7) | 核对接收方与最新回复 | 防止原终端接替自己，校验用户目录下的工作树和模型档位，拦截过期的 T3 分页。 |
| [v1.8.6](https://github.com/fatedawn/context-baton/releases/tag/v1.8.6) | 防止并发换窗 | 长操作保留互斥锁，异常退出后可恢复。Orca 启动钩子跨目录识别已处理的来源。 |
| [v1.8.5](https://github.com/fatedawn/context-baton/releases/tag/v1.8.5) | 交接时机与有效性 | 拦截被截断或未结束的回复，隐藏过期的确认命令，支持跟踪目录变为普通文件。 |
| [v1.8.4](https://github.com/fatedawn/context-baton/releases/tag/v1.8.4) | 工作树校验与重复启动保护 | 支持更大的改动列表，防止接力时误读目录链接。Orca 核对启动记录，T3 拦截未完成回复。 |
| [v1.8.3](https://github.com/fatedawn/context-baton/releases/tag/v1.8.3) | 保留未提交改动 | 允许在同一工作树内接力，确认前复核文件内容、暂存区与未跟踪文件。 |
| [v1.8.2](https://github.com/fatedawn/context-baton/releases/tag/v1.8.2) | Orca 按原会话接力 | 按 ID 核实来源、工作树和窗口类型，传递原模型和思考级别，拦截缺失或冲突的设置。 |
| [v1.8.1](https://github.com/fatedawn/context-baton/releases/tag/v1.8.1) | 防止重复启动和跨分支交接 | 旧交接单阻止 CLI 再次启动同一来源。确认时比对准备阶段的仓库与分支。T3 拒绝不完整的末条回复，低于阈值跳过正文和 Git。 |
| [v1.8.0](https://github.com/fatedawn/context-baton/releases/tag/v1.8.0) | 交接复核与按需读取 | 确认时复核双方状态，拦截待回复、截断或忙碌的 T3 快照。低于阈值不读日志，交接后停止监听，避免重复启动。 |
| [v1.7.1](https://github.com/fatedawn/context-baton/releases/tag/v1.7.1) | 修复 T3 Code 线程识别 | 读取 CLI、MCP 返回的嵌套线程，识别待答、后台任务和活动运行。用量未知时仅供手动交接，工作目录缺失时跳过 Git 快照。 |
| [v1.7.0](https://github.com/fatedawn/context-baton/releases/tag/v1.7.0) | Orca 资源巡检与内存保护 | 按需查看受管任务、释放回执和归档状态。内存占用达到 85% 或可用量低于 3 GiB 时暂停接替启动，既有任务继续。 |
| [v1.6.0](https://github.com/fatedawn/context-baton/releases/tag/v1.6.0) | 隔离演练参数与确认时限 | 钩子的 `--apply` 不再触发监听器写入。宿主可限制确认时间，超时保留原会话。改进窄屏看板与键盘操作。 |
| [v1.5.0](https://github.com/fatedawn/context-baton/releases/tag/v1.5.0) | 校验启动回执，统一脱敏 | 启动钩子须返回 `ok: true`，失败保留原会话。状态文件异常下轮重试。加入纯函数交接接口，精简安装包，减少重复解析。 |
| [v1.4.1](https://github.com/fatedawn/context-baton/commit/3058397fe77417127c840f04868a13d06b3b67ef) · 开发提交 | Orca 可移植性修正 | 修正 Orca 可执行文件路径和 Antigravity 驱动回退。随 v1.5.0 交付。 |
| [v1.4.0](https://github.com/fatedawn/context-baton/releases/tag/v1.4.0) | 按模型选择阈值 | 默认阈值改为 20 万，AGY、Antigravity 和 Gemini 系列为 40 万，可显式覆盖。新增 Orca 切窗钩子、精确会话匹配和可选中文显示名。 |
| [v1.3.1](https://github.com/fatedawn/context-baton/releases/tag/v1.3.1) | 一键演示与双语文档 | 加入 Windows 和 Linux 启动脚本。无参数运行合成演示，文档提供 60 轮任务的 Token 估算与复现方式。 |
| [v1.3.0](https://github.com/fatedawn/context-baton/releases/tag/v1.3.0) | 历史记录与交接钩子 | 增加历史表格、静态看板和脱敏导出。启动与归档通过独立参数调用，支持关闭自动归档。 |
| [v1.2.1](https://github.com/fatedawn/context-baton/releases/tag/v1.2.1) | 让防护在命令行生效 | 将多行截断、重复启动和停滞检查接入 `watch`，新增 `guard-check`，统一会话状态名。 |
| [v1.2.0](https://github.com/fatedawn/context-baton/releases/tag/v1.2.0) | 启动时读取交接 | 新增 `SessionStart` 钩子，校验后注入摘要。提供 Windows 多行参数、重复启动和停滞检查函数，本版需自行调用。 |
| [v1.1.1](https://github.com/fatedawn/context-baton/releases/tag/v1.1.1) | 交接失败可恢复 | 用日志恢复中断的所有权变更。回滚生成新版本号，旧确认失效。加强正文一致性、凭据检查和归档保护。 |
| [v1.1.0](https://github.com/fatedawn/context-baton/commit/dc14d0518d2b88f2ff96f1bef6b6a9afa5955b27) · 开发提交 | 引入可信交接 | 绑定仓库与需求文档，加入所有权、准备与确认流程、决策和原文查询。随 v1.1.1 交付。 |
| [v1.0.2](https://github.com/fatedawn/context-baton/releases/tag/v1.0.2) | 增加自动监听 | 达到阈值后检查空闲状态、重复交接和内存，再生成六段交接。默认只演练，归档前核对接替结果和进程身份。 |
| [v0.2.0](https://github.com/fatedawn/context-baton/releases/tag/v0.2.0) | 提供命令行 | 加入 `demo`、`snapshot`、`check`、`redact` 和 `bench`。可在本地演示、检查会话和生成 Git 快照。 |
| [v0.1.0](https://github.com/fatedawn/context-baton/releases/tag/v0.1.0) | 建立基础库 | 识别会话状态，执行内存、冷却和进程身份检查，采集 Git 状态并脱敏。提供首版 T3 快照适配器。 |

## [1.8.8] - 2027-01-01

- Orca 清理旧会话关联的子任务时跳过接收方。托管终端的别名也受保护。列表不完整时按会话 ID 复核接收方，无法确认就保留旧窗口。
- watch 和 Orca 钩子按同一规则规范化工作树 ID，再计算脱敏摘要，避免合法的路径写法被误拒。
- T3 识别更多分页标记、排序方向、时间戳和活动回合。多个非空列表或互相矛盾的顺序仍会阻止自动交接。

## [1.8.7] - 2027-01-01

- Orca 在启动和归档时核对会话 ID 与终端句柄。原终端被复用、指定的关闭目标不符或来源仍在运行时保留旧窗口。
- 脱敏后的工作树通过原始 ID 的摘要校验。模型内嵌档位和独立思考级别不再因大小写差异冲突，非法档位会阻止启动。
- T3 检查分页位置、消息方向和最新消息或回合 ID。多个非空消息列表无法判明来源时等待宿主提供明确快照。

## [1.8.6] - 2026-12-31

- 只要持锁进程仍在运行，超过五分钟也不会被抢占。下次调用可回收已退出进程的锁，旧版遗留的回收锁不会阻塞换窗。
- Orca 启动钩子按本机来源会话独占启动资格，更换交接目录或丢失回执后不会重复启动。保留原窗，先核对宿主上的接收会话。
- 升级前请等待正在执行的换窗结束。新版可识别旧版锁文件，运行时使用锁目录。模型选择、默认阈值和终端保留策略不变。

## [1.8.5] - 2026-12-31

- 监听器和 T3 同时核对宿主忙闲状态、流式输出、停止原因与工具调用。T3 识别已完成的原生回复，分页方向不明时保留原会话。
- SessionStart 在同一把锁内读取当前任务和待交接记录。任务版本或所有者变化后，不再给出失效的确认命令，也不删除待交接记录。
- 使用 `--allow-dirty` 时支持普通文件替换原有跟踪目录。确认前仍复核替换文件内容，拒绝穿过目录链接。
- Rollover now waits for complete replies. SessionStart suppresses stale acknowledgements. Dirty handoffs support replacing a tracked directory with a regular file.

## [1.8.4] - 2026-12-31

- 工作树校验拒绝穿过目录符号链接或 Windows 联接点。跟踪文件替换为目录时，校验其中 Git 可见的改动。Git 状态输出上限增至 16 MiB，超限时停止。修正首行未暂存改动计数。
- SessionStart 为带摘要的交接显示正确的确认选项。默认仍要求干净的工作树。内存状态接口拦截自我接管、代数倒退和不一致的会话状态。
- 同一交接目录内，带启动回调的监听器和直接调用的 Orca 钩子分别防止重复启动。旧的成功记录优先于过时的待启动记录，历史损坏时停止。
- T3 复核宿主和消息中的错误、工具调用、分页和会话标识。保留原 README、Demo 和图表。
- Dirty handoffs reject linked parent directories and check file-to-directory replacements. Orca launch guards and T3 reply checks now cover additional retry and incomplete-state cases.

## [1.8.3] - 2026-12-31

- 可信交接使用 `--allow-dirty` 时，准备阶段记录 Git 可见改动的 SHA-256 摘要。确认时再次核对，文件内容、暂存区或未跟踪文件发生变化时，原会话保留控制权。
- 默认仍要求工作树干净。不会自动暂存、提交、清理或恢复文件。忽略的文件不参与校验。升级前已有未提交改动的待交接请重新准备。
- The opt-in dirty handoff checks the worktree and index again before acknowledging. The CLI still requires a clean tree by default.

## [1.8.2] - 2026-12-30

- Orca launch now requires a unique settled local source. Preserve the provider, surface, worktree, model and reasoning level, including levels encoded in a model selector. Reject missing or conflicting settings before launch.
- Require a confirmed prompt receipt for the selected surface. Use the stable Orca ID for duplicate checks across provider thread changes.
- In-memory watch calls with an explicit Orca ID also reserve the handoff file. A failed or uncertain launch leaves that reservation in place and exposes a bounded hook error code.
- Existing integrations must supply source metadata. A prior handoff file requires reconciliation with the host before retry. This release does not install a background service.

## [1.8.1] - 2026-12-30

- Compare both live bindings with the source binding saved at preparation. Replace pre-upgrade pending handoffs before acknowledging them.
- Stop after an uncertain launch. File-backed watchers with launch hooks publish the handoff exclusively, blocking a second launch on restart while the file remains.
- Prefer a valid `currentContextTokens`. Check memory and duplicate launches before reading transcript files. Skip the latest T3 reply text below threshold and collect Git status only on an eligible rollover.
- Reject failed or non-assistant tails, mismatched run IDs and pages without evidence of the latest run.

## [1.8.0] - 2026-12-30

- Reject acknowledgements dated before preparation. Recheck source activity and worktree cleanliness at handoff acknowledgement, and reject errored successors before ownership transfer.
- Make the T3 adapter fail closed on failed envelopes, active or pending items, unanswered user turns, unclosed FSM output, duplicate history, and ambiguous cumulative token usage. Read only the latest reply for evaluation and skip message text when building a handoff. Accept completed MCP assistant replies without a terminal prompt. Use `currentContextTokens` or `inputTokens` instead of `tokenCount` and `usage`.
- Skip transcript reads while below budget or blocked by host activity. Recognize quoted approval prompts. Stop watching the source after `rolled_over` to prevent duplicate launches.
- Keep the runtime dependency-free and preserve the existing host adapter APIs.

## [1.7.1] - 2026-12-30

- Accept T3 CLI `{thread, messages}` and MCP `{thread, items}` snapshots alongside flat objects. Respect MCP item positions and host activity even when the transcript looks idle.
- Return `TOKEN_COUNT_UNKNOWN` for an idle thread with no current context count. A free-memory sample now activates the guard even without a history object. Skip Git when the project path is absent.
- Document on-demand host integration. No new background service, automatic session reset or dependencies.

## [1.7.0] - 2026-12-30

- Add local Orca worker inventory, five-minute read-only checks, JSON output and an offline resource dashboard. Count confirmed releases separately from archive availability.
- Defer supervised worker closure to Orca. Close only the identified terminal pane during ordinary handoff. Require explicit run and dispatch IDs, a fresh idle observation and a verified receipt for a manual overdue retry.
- Pause watcher launches at 85% host memory usage by default. Keep the 3 GiB minimum free memory check.

## [1.6.0] - 2026-12-30

- Keep hook arguments separate from watch options. Passing `--apply` to a hook leaves the watcher in dry-run mode unless the watcher itself receives `--apply`.
- Add an optional `timeoutMs` to `context-baton/core` acknowledgements. An expired handoff keeps the original owner. Unregistered session names now return `SESSION_NOT_FOUND` even when they match inherited object properties.
- Fit dashboard filters to narrow screens and let keyboard users scroll the tables while keeping the first column visible on mobile.

## [1.5.0] - 2026-12-30

- Share the same redaction rules for handoff, dashboard and transcript data. Keep the v1 API and exclude demo media from npm packages.
- Ship the pure handoff core alongside the portable Orca adapter. Existing v1 exports remain available.
- Watch requires a positive launch result. Launch commands must print a JSON object with `ok: true`. Skipped, dry-run and malformed results leave the source session open.
- A bad status file blocks one tick. Watch reports the error and retries on the next tick.
- Reuse parsed transcript lines, add reproducible benchmarks and include timestamps and levels in watch output.
- Reject invalid worker cleanup limits and label the dashboard search field.

## [1.4.0] - 2026-12-24

### Added
- **Model-aware default rollover thresholds**: `watch` (plus `--model` / `--driver` CLI flags) and `evaluateT3Rollover` (`src/adapters/t3-code.mjs`) now resolve default rollover thresholds automatically via `resolveRolloverThreshold`: `200,000` tokens by default and `400,000` tokens for AGY/Antigravity/`gemini-*` models, while honoring explicit `--threshold` overrides.
- **Orca rollover hook (`scripts/orca-rollover-hook.mjs`)**: zero-dependency hook supporting `on-rollover` and `archive-old` with `--dry-run`, strict protection against touching active (`running`/`streaming`) or protected sessions, and exact session-ID matching.
- **Opt-in Chinese project display-name maintenance**: `--rename-project` (or `CONTEXT_BATON_RENAME_PROJECT=1`, disabled by default) maintains Orca project `displayName` with Chinese labels and role tags (`[主]/[副]/[备用]/[通用]`) without modifying physical disk paths.

### Fixed
- **Archive hook stdout JSON parsing & Chinese rollover naming**: `src/watch.mjs` now parses JSON `{ ok, skipped, reason }` from archive hook stdout, and `scripts/orca-rollover-hook.mjs` generates clean Chinese rollover session names without duplicate prefixes.
- **Windows Git subprocess timeout resilience**: raised the per-command Git timeout in `collectRepoBinding` (`src/trusted-core.mjs`) from `5s` to `15s` to avoid false `FINGERPRINT_INVALID` / `NOT_A_GIT_REPO` failures under heavy Windows I/O load without weakening any verification check.

### Changed
- **Documentation & visual polish**: replaced the top demo GIF with a real isolated Orca split-pane capture (`docs/context-baton-v131-real.gif`), added localized Chinese hero visuals (`docs/hero-relay.zh-CN.jpg`, `docs/token-savings.zh-CN.svg`), and scoped tested host claims strictly to Orca and T3 Code.

## [1.3.1] - 2026-12-22

### Added
- **Beginner one-click launchers**: added `start-windows.cmd` and `start-linux.sh` at repo root with safe auto-archive/export ON by default (`CONTEXT_BATON_AUTO_ARCHIVE=1`) and a friendly one-line notice explaining how to disable (`--no-auto-archive` / `CONTEXT_BATON_AUTO_ARCHIVE=0`).

### Changed
- **Chinese-first `README.md` for LINUX DO launch**: moved full English documentation to `README.en.md`, kept `README.zh-CN.md` as a compatibility pointer, put the verified `bench-model.mjs` token-savings comparison table near the top of both READMEs, and ensured the v1.2.1 dual-pane demo GIF leads both pages.

## [1.3.0] - 2026-12-22

### Added
- **Session History Table & Static Dashboard**: added `history --table` and `dashboard --out <path>` (zero-dependency static HTML overview in `src/dashboard.mjs`).
- **Pre-rollover Transcript Export & Archive Hooks**: added opt-in safe-argv hooks `--transcript-export-cmd`, `--on-rollover-cmd`, and `--archive-old-cmd` (redacted-only export, `verifyPidIdentity`-gated archive).
- **Beginner-friendly auto-archive/export default**: added `--no-auto-archive` (env: `CONTEXT_BATON_AUTO_ARCHIVE=0`) and a friendly one-line notice in `watch` text output and docs stating safe auto-archive/export is ON by default.
- **Reference Orca Archive Adapter**: added `scripts/orca-archive-adapter.example.mjs`.

## [1.2.1] - 2026-12-21

### Changed
- Wired **Windows multiline prompt truncation guard** (`assertSafeCliPrompt`, `validateHandoffPromptArg`) and **duplicate-launch & silent-stall guard** (`checkActiveRelayBeforeSpawn`, `detectSilentRelayStall`) directly into `runWatchTick` (`src/watch.mjs`) and the CLI (`bin/context-baton.mjs`).
- Added `context-baton guard-check` CLI subcommand and optional watch flags (`--active-sessions`, `--last-account-switch`, `--stall-threshold-ms`, `--prompt`, `--wrapper`, `--platform`).

## [1.2.0] - 2026-12-21

### Added
- **SessionStart auto-hook** (`src/session-start-hook.mjs`, `scripts/session-start-hook.mjs`) for automatic isolated handoff pickup on session startup.
- **Windows multiline prompt truncation guard** (`validateHandoffPromptArg`, `formatSingleLineHandoffPrompt`, `assertSafeCliPrompt` in `src/handoff-guard.mjs`) to catch and prevent silent newline truncation under `.cmd` / `.bat` wrappers.
- **Duplicate-launch & silent-stall guard** (`checkActiveRelayBeforeSpawn`, `detectSilentRelayStall` in `src/handoff-guard.mjs`) to enforce a post-account-switch grace window, block duplicate active/auto-respawned relays, and flag stalled relays missing a completion reply or marker.

## [1.1.1] - 2026-12-21

### Fixed
- Ownership changes use a recovery journal and commit when the session registry is atomically replaced. A failed acknowledgement keeps the old owner and can be retried.
- Rollback restores prior content at a fresh generation, invalidating stale writes and acknowledgements. Confirmed PRD updates refresh the recovery checkpoint under the new hash.
- Verification requires a single active session matching the owner and current baton. The entire visible Markdown body must match the validated data, allowing LF or CRLF line endings.

### Security
- Detect short credentials using the `Bearer` scheme and scan serialized state before writing, including temporary files, recovery data and archive records.
- Protect archived batons and session tombstones with read-only file permissions.

## [1.0.2] - 2026-12-19

### Added
- Zero-dependency automatic watcher (`src/watch.mjs`, exported as `context-baton/watch`) and `context-baton watch` CLI subcommand (`--status`, `--transcript`, `--cwd`, `--handoff-dir`, `--threshold`, `--interval`, `--once`, `--apply`, `--json`).
- Safe ordered rollover & archive pipeline: threshold gate -> `session-fsm` `IDLE`/`COMPLETED` verification -> `checkRotation` guardrails -> 0-token `collectGitSnapshot` -> atomic secret-scrubbed 6-section handoff -> safe `onRollover` launch -> `archiveOld`/`closeOld` **only after** successor succeeds AND `verifyPidIdentity` passes.
- Dry-run safe by default unless `--apply` is explicitly passed; zero shell interpolation (`execFileSync` argument arrays only).
- Unit test suite `test/watch.test.mjs` covering below-threshold, busy-blocked, dry-run safety, successful rollover + ordered archive, and failed-successor rollback protection (**44/44** tests passing).

## [0.2.0] - 2026-12-19

### Added
- Zero-dependency runnable CLI (`bin/context-baton.mjs`, registered in `package.json` `bin`) with `demo`, `snapshot`, `check`, `redact`, `bench`, and `--help` subcommands.
- Animated dark-mode terminal demo SVG (`docs/demo.svg`, pure SVG + CSS `@keyframes`, no JavaScript).
- CLI integration tests (`test/cli.test.mjs`) covering all subcommands via `execFileSync(process.execPath, ...)`.
- Prominent **"What it never touches"** trust guarantee block, one-line quickstart (`npx --yes github:fatedawn/context-baton demo`), and **Supported CLIs & Orchestrators** table in both `README.md` and `README.zh-CN.md`.

## [0.1.0] - 2026-12-19

### Added
- Zero-dependency session output state machine (`src/session-fsm.mjs`) supporting `IDLE`, `COMPLETED`, `PROCESSING`, `WAITING_USER_ANSWER`, `ERROR`, and `UNKNOWN` (fail-closed) states.
- Rotation guardrails (`src/handoff-guard.mjs`): duplicate-handoff prevention, pending-launch TTL recovery, low-RAM gate, 45s cooldown, stale lock reclamation with inode/mtime/content verification, PID identity verification (`verifyPidIdentity`), and safe-release filtering, verified on multi-window parallel Windows runs to cleanly reap accumulated stale workers (`18 -> 1`, `+3.33 GB` free RAM; `53` idle processes stopped, commit `85.4% -> 73.0%`).
- Deterministic git snapshot collector (`src/rollover-core.mjs`) with explicit `ok` / `isGitRepo` status, staged/unstaged/untracked counts, and redacted output.
- T3 Code adapter (`src/adapters/t3-code.mjs`) with `normalizeT3Thread`, `evaluateT3Rollover`, `buildT3HandoffMarkdown`, and atomic `writeT3Handoff`.
- Reproducible token-savings analytical model (`scripts/bench-model.mjs`) with per-tier coordinator/worker split matching `docs/token-savings.svg`.
- Cross-platform CI matrix (Ubuntu + Windows, Node 20 & 22), `.gitattributes` LF normalization, `SECURITY.md`, and bilingual documentation (`README.md` + `README.zh-CN.md`).

### Security
- Expanded `redactSecrets` coverage for PEM private key blocks, URL-embedded credentials, AWS (`AKIA`/`ASIA`), Slack (`xox*`), GitHub (`ghp_`/`gho_`/`ghs_`/`ghu_`/`ghr_`/`github_pat_`), GitLab (`glpat-`), Google (`AIza`), npm (`npm_`), PyPI (`pypi-`), bare JWTs, Bearer headers, and credential key/value pairs.
- Deep recursive secret redaction and immutable server-side timestamp in `appendMetricsLog`.
- Strict positive-integer PID parsing in `verifyPidIdentity` (rejecting `0`, negative, and non-integer PIDs).
- ST-terminated ANSI OSC stripping and tilde/backtick fenced code block parsing (failing closed on unclosed fences) in `src/session-fsm.mjs`.
- Safe `evaluateRollover` error handling (returns `{ ok: false, reason, error }` instead of throwing uncaught).
