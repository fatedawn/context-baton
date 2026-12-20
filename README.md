<div align="center">

# context-baton

**Pass the baton cleanly before your AI coding session hits context rot.**

Standalone, zero-dependency session-state gating, deterministic git snapshots, secret-scrubbed 6-section handoffs, and PID-identity-verified cleanup for multi-agent coding CLIs.

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen.svg)](./package.json)
[![Tests](https://img.shields.io/badge/tests-21%20passed-success.svg)](#empirical-verification)

[English](#english) · [中文说明](#中文说明) · [Setup & Playbook](./SETUP.md)

</div>

---

<a id="english"></a>

## TL;DR (Conclusion First)

- **Coordinator quota saved (~96.8%, modeled)**: keeping a top reasoning model on 9 planning/review turns cuts input from `6.44M` to `0.21M` tokens vs. one 60-turn window.
- **Worker tokens saved (~47.6%, modeled)**: 90K auto-rollover cuts 51 execution turns from `4.86M` to `2.55M` tokens (`-55.2%` overall single-model baseline `6.44M -> 2.88M`).
- **21/21 tests passing, 0 dependencies, 0 API keys, 0 LLM tokens** (`npm run check && node --test`).
- **Verified real Windows recovery**: reaping 17 stale `agy.exe` PIDs freed **+3.33 GB** RAM (`18 -> 1`); cleaning 53 idle processes dropped commit charge **85.4% -> 73.0% (-5.76 GiB)**.

![Token Savings by Layer](./docs/token-savings.svg)

## Architecture

```text
Live session -> session-fsm (IDLE/COMPLETED gate) -> collectGitSnapshot (0-tok)
            -> redactSecrets (scrub keys/tokens) -> 6-section handoff -> fresh window
            -> verifyPidIdentity (name + startTime + cmdLine) -> safe reap
```

Independent standalone toolkit with **zero third-party runtime dependencies** and no copied upstream code. **Built for [Orca](https://github.com/stablyai/orca)** (upstream host; see enhancement proposal [#74696](https://github.com/stablyai/orca/issues/74696)) and compatible with any multi-agent CLI.

<a id="empirical-verification"></a>

## Empirical Verification

| Metric | Result | Source |
|---|---|---|
| Unit & security tests | **21 / 21 passed**, 0 failed | `node --test` |
| Stale `agy.exe` reap (Windows) | `18 -> 1`, **+3.33 GB** free RAM | Real run |
| Full idle cleanup (Windows) | **53** stopped, commit **85.4% -> 73.0%** (`-5.76 GiB`) | Real run |
| 60-turn single vs. 90K rollover | `6.44M -> 2.88M` (**-55.2%**) | Analytical model |

```bash
git clone https://github.com/fatedawn/context-baton.git && cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

Licensed under [MIT](./LICENSE). Full setup, permissions & FAQ in [SETUP.md](./SETUP.md).

---

<a id="中文说明"></a>

## 核心结论（结论优先）

- **主控高价配额省约 96.8%（估算模型）**：强推理模型只跑 9 轮规划与验收，输入从 `6.44M` 降到 `0.21M`。
- **子代理自身再省约 47.6%（估算模型）**：51 轮执行加 90K 自动切窗后，从 `4.86M` 降到 `2.55M`（单模型总基线 `6.44M -> 2.88M`，**-55.2%**）。
- **21/21 单测全过、零依赖、零 API、零 Token 消耗**：纯本地确定性 Node.js 脚本，仅需普通用户权限。
- **Windows 实机回收实证**：回收 17 个闲置 `agy.exe` 释放 **+3.33 GB** 内存（`18 -> 1`）；清理 53 个闲置进程后提交内存 **85.4% -> 73.0%（-5.76 GiB）**。

## 定位与设计

完全独立的原创工具集，**无任何第三方依赖或外部代码复用**，仅按自己的工程实践实现终端状态门禁、零 Token Git 快照、落盘脱敏、6 段交接校验与 PID 身份核验，**面向 [Orca](https://github.com/stablyai/orca) 打造**（生态宿主项目，相关提案 [#74696](https://github.com/stablyai/orca/issues/74696)），也可兼容任意多 Agent CLI。

## 实证与快速开始

| 指标 | 结果 | 来源 |
|---|---|---|
| 单元与安全测试 | **21 / 21 通过**，0 失败 | `node --test` |
| 闲置 `agy.exe` 回收 | `18 -> 1`，释放 **+3.33 GB** 内存 | Windows 实测 |
| 全面闲置清理 | 停掉 **53** 个，提交内存 **85.4% -> 73.0%（-5.76 GiB）** | Windows 实测 |
| 60 轮单窗口 vs. 90K 切窗 | `6.44M -> 2.88M`（**-55.2%**） | 可复现估算模型 |

```bash
git clone https://github.com/fatedawn/context-baton.git && cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

完整 5 步手动接入、权限说明与不切窗边界见 [SETUP.md](./SETUP.md)。本项目采用 **MIT 开源协议**（见 [LICENSE](./LICENSE)）。
