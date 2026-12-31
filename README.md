<div align="center">

# context-baton

**帮 AI 编程省下 55.2%–96.8% 的 Token 消耗，不丢上下文、不丢约束、不丢未提交改动。**

*让 Orca 与 T3 Code 的长任务一直保持轻量高速，在上下文膨胀前自动安全切窗并交接。*

[![CI](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml/badge.svg)](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.7.0-blue.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)
[![Tests](https://img.shields.io/badge/tests-128%20passed-success.svg)](#实证与快速开始)

[简体中文](./README.md) · [English](./README.en.md) · [使用指南](./SETUP.md)

</div>

![context-baton v1.3.1 真实 Orca 分屏切窗交接演示](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/context-baton-v131-real.gif)

<p align="center"><sub>18 秒真实 Orca 隔离窗口分屏切窗录屏（0-PII，实跑 v1.3.1 CLI）</sub></p>

## 实测可复现的 Token 节省对比（估算模型）

直接运行 `node scripts/bench-model.mjs` 复现以下 **60 轮任务**（9 轮主控规划/验收 + 51 轮子代理执行；基座 `12,000` tokens，交接卡片 `3,000` tokens，90K 切窗阈值 vs. 200K 单窗口上限）：

| 对比维度 | 不切窗（单窗口 60 轮） | 90K 自动切窗（`context-baton`） | 节省幅度 |
|---|---|---|---|
| **总输入 Token（单模型基线）** | `6,435,200`（`6.44M`，1 次压缩） | `2,882,400`（`2.88M`，2 次切窗） | **-55.2%** |
| **主控高价配额（9 轮规划/验收）** | `6,435,200`（`6.44M`） | `207,000`（`0.21M`） | **-96.8%** |
| **子代理执行（51 轮）** | `4,855,200`（`4.86M`） | `2,545,800`（`2.55M`，2 次切窗） | **-47.6%** |
| **Prompt Cache 命中率 50% / 80% / 90%** | `3.539M / 1.802M / 1.223M` | `1.585M / 0.807M / 0.548M` | **均保持 -55.2%** |

![context-baton 如何省下 55%–97% AI 编程 Token](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/hero-relay.zh-CN.jpg)

## v1.7.0 资源巡检

运行 `context-baton resources --html resources.html` 查看本机内存、Orca 受管任务和释放回执。加上 `--watch` 每五分钟刷新文件，或用 `--json` 获取机器可读数据。巡检不关闭会话。请在 Orca 的 Settings → Orchestration 检查 Auto-close finished workers。已完成的受管任务由 Orca 在宽限期结束后回收，Keep open 和追加任务由宿主处理。

当内存使用率达到 85% 或可用量低于 3 GiB 时，`watch` 暂停启动接替会话，下次轮询重新判断。可用 `CONTEXT_BATON_MEMORY_LIMIT_PCT` 调整百分比。既有任务和从其他工具启动的任务不受限制。

释放完成不保证存在可恢复的归档。对逾期、等待释放或结果未知的任务，先看[核对与重试说明](./SETUP.md#orca-resource-checks)。

## v1.6.0 演练与交接确认

传给钩子的参数只由钩子处理。例如 `--on-rollover-arg --apply` 仍是演练，只有单独给 `watch` 加上 `--apply` 才会写文件并执行钩子。

宿主调用 `ack(state, input, committedAt, { timeoutMs: 60000 })` 可将确认期限设为一分钟。到期后原会话保留控制权。命令行的超时设置保持不变。手机看板支持横向滚动表格，也可按 Tab 聚焦后用方向键滚动。

`--on-rollover-cmd` 现在必须输出一条成功的 JSON 记录，例如 `{"ok":true,"supersededBy":"session-2"}`。跳过、演练、失败或无效输出都会保留原会话。启用 `--require-confirmed-successor` 后，归档前还要检查新会话 ID 与原 ID 不同。

状态文件无法读取时，`watch` 报告本轮错误，下轮自动重试。

## v1.4.0 更新亮点

自 `v1.3.1` 以来（含 8 个提交与本版稳定性修复）的核心更新：

- **按模型自动解析切窗阈值**：`watch`（新增 `--model` / `--driver`）与 T3 Code 适配器内置 `resolveRolloverThreshold`，默认 `200,000` tokens，AGY / Antigravity / `gemini-*` 模型默认 `400,000` tokens；显式传入 `--threshold` 时仍优先采用用户值。
- **真实 Orca 切窗钩子（`scripts/orca-rollover-hook.mjs`）**：零依赖支持 `on-rollover` 与 `archive-old`，提供 `--dry-run`、活跃会话（`running`/`streaming`）与受保护会话强门禁、精确会话 ID 匹配。
- **中文切窗命名与归档结果解析**：`src/watch.mjs` 解析归档钩子 stdout 返回的 JSON `{ ok, skipped, reason }`，钩子生成无重复前缀的中文接力会话命名。
- **可选中文项目显示名维护**：新增默认关闭的 `--rename-project`（或 `CONTEXT_BATON_RENAME_PROJECT=1`），仅维护 Orca 项目显示名与角色标签（`[主]/[副]/[备用]/[通用]`），不改动磁盘物理路径。
- **双语文档与演示更新**：顶部替换为真实隔离 Orca 分屏录屏 GIF，补充中文化 `hero-relay.zh-CN.jpg` 与 `token-savings.zh-CN.svg`，并将已实测宿主范围严格收口为 **Orca** 与 **T3 Code**。
- **Windows Git 绑定超时加固**：将 `collectRepoBinding` 单次 Git 命令超时从 `5s` 调整为 `15s`，减少高负载下的误报超时，不削弱任何校验逻辑。

## 小白一键启动（零配置）

Clone 或解压仓库后，不用记任何参数，直接双击或运行启动脚本即可体验：

```bash
# Windows（双击或命令行运行）
start-windows.cmd

# Linux / macOS
./start-linux.sh

# 或者免下载一行命令直接跑演示（0 副作用、0 外网）
npx --yes github:fatedawn/context-baton demo
```

> **小白友好默认：** 一键启动器与 Orca 预设默认**开启**安全自动归档/导出（始终经过 `verifyPidIdentity` 核验且仅导出脱敏文本），启动时会友好提示一行说明。如需关闭，传 `--no-auto-archive` 或设置 `CONTEXT_BATON_AUTO_ARCHIVE=0`。
>
> **可选钩子（safe-argv，无 shell）：** `watch` 支持 `--transcript-export-cmd`、`--on-rollover-cmd` 与 `--archive-old-cmd`（示例见 `scripts/orca-archive-adapter.example.mjs`）。
>
> **绝不碰什么：** 绝不读取或修改 `auth.json` 及任何服务商凭据 · **0** 外网请求 · 默认绝不杀掉活跃进程 · **0** 运行时依赖。

![各层 Token 节省对比](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/token-savings.zh-CN.svg)

## 已实测支持的宿主

| 工具 / 宿主 | 状态 | 适配 / 接入方式 | 说明 |
|---|---|---|---|
| **Orca** | 已实测支持 | Core FSM + Guard + Git 快照 | 主要生态宿主项目（[提案 #74696](https://github.com/stablyai/orca/issues/74696)） |
| **T3 Code** | 已实测支持 | `context-baton/adapters/t3-code` | 线程归一化、切窗门禁与原子化交接落盘 |

> `context-baton` 专为 **Orca** 与 **T3 Code** 构建并通过实测验证。

## 实现原理

通过 **会话状态门禁**、**零 Token Git 快照**、**落盘凭据脱敏与 6 段交接校验**、**PID 身份核验** 实现安全切窗。完全独立的原创工具集，**无任何第三方依赖或外部代码复用**。

```text
Live session -> session-fsm (IDLE/COMPLETED gate) -> collectGitSnapshot (0-tok)
            -> redactSecrets (scrub keys/tokens) -> 6-section handoff -> fresh window
            -> verifyPidIdentity (name + startTime + cmdLine) -> safe reap
```

**专为 [Orca](https://github.com/stablyai/orca) 与 T3 Code 构建并通过实测验证**（通过 `src/adapters/t3-code.mjs` 适配器接入）。

> **安全闲置回收 / 清理（可选，面向多窗口并行场景）：** 开启 PID 身份核验安全回收（`verifyPidIdentity` 同时校验 PID、进程名、启动时间与命令行）后，在 Windows 多窗口并行实测示例里回收了 **17 个闲置 `agy.exe`**（`18 -> 1`，释放 **+3.33 GB** 内存），并清理 **53 个闲置进程**（提交内存 **85.4% -> 73.0%**，`-5.76 GiB`）。单会话用户通常不会累积闲置 worker。

## CLI 命令（`context-baton`）

```bash
context-baton demo                 # 纯本地合成演示（无副作用、0 外网）
context-baton watch --status s.json --once --json  # 自动监测门禁与安全归档（默认 dry-run）
context-baton history --table      # 只读会话交接链与决策数表格
context-baton dashboard --out .handoff/dashboard.html  # 零依赖静态 HTML 会话总览看板
context-baton snapshot . --json    # 0 Token Git 快照
context-baton check --json         # 从 stdin 或文件判定终端会话状态
context-baton redact               # 从 stdin 或文件脱敏敏感凭据
context-baton bench                # 复现 Token 节省估算模型
```

## Watch 输出与性能复现

下面的状态文件只含合成数据；默认 dry-run，不启动/归档会话，也不写交接文件：

```bash
printf '%s\n' '{"sessionId":"example-1","tokens":205000,"output":"assistant: Done.\n──────────\n› \n──────────\n"}' > /tmp/context-baton-status.json
context-baton watch --status /tmp/context-baton-status.json --once --json
# JSONL: timestamp（ISO 8601）、level、sessionId、action、reason、tokens 等
context-baton watch --status /tmp/context-baton-status.json --once
# 人类可读日志也包含时间、级别和会话 ID
node scripts/bench-rollover.mjs 1000 300
node scripts/bench-rollover.mjs 10000 300
node --cpu-prof scripts/bench-rollover.mjs 1000 300
node scripts/bench-watch-rss.mjs 30  # 每分钟采样 RSS / heap，30 分钟
```

`watch` 读取指定状态文件或传入的单个会话对象，不扫描会话目录；1k/10k 指提供给重复启动门禁的会话数组规模，而非磁盘目录大小。截图来自合成会话看板，不含真实会话数据：

![会话看板桌面浅色](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/screenshots/dashboard-desktop-light.png)

其余视图：[桌面深色](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/screenshots/dashboard-desktop-dark.png) · [窄屏浅色](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/screenshots/dashboard-mobile-light.png) · [窄屏深色](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/screenshots/dashboard-mobile-dark.png)。

## T3 Code 接入示例

```js
import { evaluateT3Rollover, writeT3Handoff } from "context-baton/adapters/t3-code";

const check = evaluateT3Rollover({ thread, maxTokens: 90000 });
if (check.safeToRollover) {
  writeT3Handoff({
    outPath: ".handoff/next.md",
    thread,
    nextSteps: ["在新 T3 Code 线程继续"],
  });
}
```

## 实证与快速开始

| 指标 | 结果 | 来源 |
|---|---|---|
| 单元、CLI 与安全测试（含 T3 Code 适配器） | **128 / 128 通过**，0 失败 | `node --test` |
| 闲置 `agy.exe` 回收（多窗口并行） | `18 -> 1`，释放 **+3.33 GB** 内存 | Windows 实测（PID 核验安全回收） |
| 全面闲置清理（多窗口并行） | 停掉 **53** 个，提交内存 **85.4% -> 73.0%（-5.76 GiB）** | Windows 实测（PID 核验安全回收） |
| 60 轮单窗口 vs. 90K 切窗 | `6.44M -> 2.88M`（**-55.2%**） | `node scripts/bench-model.mjs` |

```bash
git clone https://github.com/fatedawn/context-baton.git && cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

完整 5 步手动接入、权限说明与不切窗边界见 [SETUP.md](./SETUP.md)，英文版文档见 [README.en.md](./README.en.md)，安全威胁模型见 [SECURITY.md](./SECURITY.md)，版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)。本项目采用 **MIT 开源协议**（见 [LICENSE](./LICENSE)）。

社区交流：欢迎在 [LINUX DO](https://linux.do) 交流与反馈。项目已在仓库中链接并认可 LINUX DO 社区。
