# context-baton

> **Pass the baton cleanly before your AI coding session hits context rot.** Zero-dependency session-state gating, secret-scrubbed 6-section handoffs, and PID-identity-verified cleanup for multi-agent CLIs. **MIT Licensed.**

[English](#english) · [中文说明](#中文说明) · [Setup & Playbook](./SETUP.md)

---

<a id="english"></a>

## TL;DR (Conclusion First)

- **55.2% fewer input tokens** in a reproducible 60-turn analytical model (`6.44M -> 2.88M`, 2 rollovers vs. 1 compaction; `node scripts/bench-model.mjs`).
- **20/20 unit tests passing (`0` failed)** with zero external dependencies (`node --test`).
- **Verified Windows memory recovery**: reaping 17 stale `agy.exe` PIDs freed **+3.33 GB** RAM (`18 -> 1`); cleaning 53 idle processes/shells cut commit charge **85.4% -> 73.0% (-5.76 GiB)**.
- **Fail-closed safety**: never rolls over on `PROCESSING`, `WAITING_USER_ANSWER`, or `UNKNOWN`; scrubs secrets before persistence; verifies `(name, creationTime, commandLine)` before stopping stale PIDs.

![Token Savings Comparison](./docs/token-savings.svg)

## Protocols & Safety Guarantees

| Module | Guarantee | Purpose |
|---|---|---|
| `src/session-fsm.mjs` | `PROCESSING` -> `WAITING_USER_ANSWER` -> `ERROR` -> `IDLE`/`COMPLETED`/`UNKNOWN` | Strips code fences, blockquotes (`> `), and prioritizes `•`/`◦` spinners to prevent false-idle rollover |
| `src/handoff-guard.mjs` | Atomic `0o600` lock, 45s cooldown, >=3 GiB RAM gate, `redactSecrets()`, `verifyPidIdentity()` | Stops double-rollover, secret leaks in summaries, and TOCTOU PID-reuse kills |
| `src/rollover-core.mjs` | 6-section required schema + JSONL metrics | Prevents lossy prose handoffs |

## Quick Start & Verification

```bash
npm run check && node --test
node scripts/bench-model.mjs
```

| Strategy (60-Turn Model) | Input Tokens | Events | Eff. Cost @80% Cache | Savings |
|---|---:|---:|---:|---:|
| Single Window (200K cap) | `6,435,200` | 1 compaction | `1.802` | baseline |
| `context-baton` (90K cap) | `2,882,400` | 2 rollovers | `0.807` | **-55.2%** |

*Model is analytical and reproducible, not live API billing. Licensed under [MIT](./LICENSE). Upstream issue: [stablyai/orca#74696](https://github.com/stablyai/orca/issues/74696).*

---

<a id="中文说明"></a>

## 核心结论（结论优先）

- **预计节省 55.2% 输入 Token**：可复现 60 轮估算模型下，累计输入从 **6.44M** 降至 **2.88M**（`node scripts/bench-model.mjs`，非实时账单）。
- **20/20 单测全过（0 失败）**：零外部依赖，覆盖状态机、脱敏、锁恢复与 PID 校验。
- **Windows 实机回收实证**：回收 17 个闲置 `agy.exe` 释放 **+3.33 GB** 内存（`18 -> 1`）；清理 53 个闲置进程后提交内存从 **85.4% 降至 73.0%（-5.76 GiB）**。
- **安全 fail-closed**：`PROCESSING` / `WAITING_USER_ANSWER` / `UNKNOWN` 一律禁切；交接前强制脱敏；杀旧进程前核验 `(进程名, 启动时间, 命令行)`。

## 协议与复现

- `session-fsm.mjs`：过滤代码块、引用块 `> ` 与 `•`/`◦` 旋转帧，区分 `usage_limit`/`auth_error`/`transient_error`，支持 ANSI 与 CRLF。
- `handoff-guard.mjs`：原子锁（`0o600`）、45s 冷却、>=3 GiB 内存闸门、15m 挂起 TTL、自动脱敏与 PID 身份核验。
- `rollover-core.mjs`：强制校验 6 段交接模板与 Token 计量。

```bash
npm run check && node --test
node scripts/bench-model.mjs
```

采用 **MIT 开源协议**（见 [LICENSE](./LICENSE)）。上游提案：[stablyai/orca#74696](https://github.com/stablyai/orca/issues/74696)。
