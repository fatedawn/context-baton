<div align="center">

# context-baton

**帮 AI 编程省下 55.2%–96.8% 的 Token 消耗，不丢上下文、不丢约束、不丢未提交改动。**

*让 Orca 与 T3 Code 的长任务一直保持轻量高速，在上下文膨胀前自动安全切窗并交接。*

[![CI](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml/badge.svg)](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.3.1-blue.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)
[![Tests](https://img.shields.io/badge/tests-106%20passed-success.svg)](#实证与快速开始)

[简体中文](./README.md) · [English](./README.en.md) · [使用指南](./SETUP.md) · [观看切窗演示（MP4）](./docs/context-baton-v121-window-switch.mp4)

</div>

[![context-baton v1.2.1 0-PII 切窗交接演示](./docs/context-baton-v121-window-switch.gif)](./docs/context-baton-v121-window-switch.mp4)

<p align="center"><sub>20 秒 0-PII 合成双栏切窗演示（基于 <code>context-baton v1.2.1</code> 真实 CLI 输出构建，非 Orca 实时 GUI 录屏） · <a href="./docs/context-baton-v121-window-switch.mp4">播放 1080p MP4（451 KB）</a> · <a href="./docs/context-baton-demo.mp4">旧版 28 秒终端演示</a></sub></p>

## 实测可复现的 Token 节省对比（估算模型）

直接运行 `node scripts/bench-model.mjs` 复现以下 **60 轮任务**（9 轮主控规划/验收 + 51 轮子代理执行；基座 `12,000` tokens，交接卡片 `3,000` tokens，90K 切窗阈值 vs. 200K 单窗口上限）：

| 对比维度 | 不切窗（单窗口 60 轮） | 90K 自动切窗（`context-baton`） | 节省幅度 |
|---|---|---|---|
| **总输入 Token（单模型基线）** | `6,435,200`（`6.44M`，1 次压缩） | `2,882,400`（`2.88M`，2 次切窗） | **-55.2%** |
| **主控高价配额（9 轮规划/验收）** | `6,435,200`（`6.44M`） | `207,000`（`0.21M`） | **-96.8%** |
| **子代理执行（51 轮）** | `4,855,200`（`4.86M`） | `2,545,800`（`2.55M`，2 次切窗） | **-47.6%** |
| **Prompt Cache 命中率 50% / 80% / 90%** | `3.539M / 1.802M / 1.223M` | `1.585M / 0.807M / 0.548M` | **均保持 -55.2%** |

![How context-baton saves 55%-97% AI coding tokens](./docs/hero-relay.jpg)

## 小白一键启动（零配置，v1.3.1 新增）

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

![Token Savings by Layer](./docs/token-savings.svg)

## 支持的 CLI 与编排器

| 工具 / 宿主 | 状态 | 适配 / 接入方式 | 说明 |
|---|---|---|---|
| **Orca** | 已支持 | Core FSM + Guard + Git 快照 | 主要生态宿主项目（[提案 #74696](https://github.com/stablyai/orca/issues/74696)） |
| **T3 Code** | 已支持 | `context-baton/adapters/t3-code` | 线程归一化、切窗门禁与原子化交接落盘 |
| **Codex CLI** | 兼容 | `check` / `snapshot` / `redact` CLI | 识别加载状态、`esc to interrupt` 与空闲提示符 |
| **Claude Code** | 兼容 | `check` / `snapshot` / `redact` CLI | 识别活跃状态与 `❯` / 框线提示符 |
| **Antigravity** | 兼容 | Core Guard + `verifyPidIdentity` | Windows 实测闲置 `agy.exe` PID 身份安全回收 |
| **Generic CLI** | 兼容 | `session-fsm` + `bin/context-baton.mjs` | 未识别输出一律 fail-closed 判为 `UNKNOWN` |

## 实现原理

通过 **会话状态门禁**、**零 Token Git 快照**、**落盘凭据脱敏与 6 段交接校验**、**PID 身份核验** 实现安全切窗。完全独立的原创工具集，**无任何第三方依赖或外部代码复用**。

```text
Live session -> session-fsm (IDLE/COMPLETED gate) -> collectGitSnapshot (0-tok)
            -> redactSecrets (scrub keys/tokens) -> 6-section handoff -> fresh window
            -> verifyPidIdentity (name + startTime + cmdLine) -> safe reap
```

**同时面向 [Orca](https://github.com/stablyai/orca) 与 T3 Code**（通过 `src/adapters/t3-code.mjs` 适配器接入），也可兼容任意多 Agent CLI。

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

![context-baton animated terminal demo](./docs/demo.svg?v=2)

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
| 单元、CLI 与安全测试（含 T3 Code 适配器） | **106 / 106 通过**，0 失败 | `node --test` |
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
