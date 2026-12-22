<div align="center">

# context-baton

**Cut AI coding token burn by 55%–97% — without losing context or uncommitted code.**

*Keep long Orca & T3 Code sessions lean and fast. Save top-tier reasoning quota (~96.8% modeled) and cut worker input tokens (~47.6%–55.2% modeled) by rolling over cleanly before context rot hits.*

[![CI](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml/badge.svg)](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.3.0-blue.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)
[![Tests](https://img.shields.io/badge/tests-106%20passed-success.svg)](#empirical-verification)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Setup](./SETUP.md) · [Watch Window-Switch Demo (MP4)](./docs/context-baton-v121-window-switch.mp4)

</div>

[![context-baton v1.2.1 0-PII window-switch handoff demo](./docs/context-baton-v121-window-switch.gif)](./docs/context-baton-v121-window-switch.mp4)

<p align="center"><sub>20s 0-PII synthetic dual-pane demo (built from real <code>context-baton v1.2.1</code> CLI outputs, not a live Orca GUI capture) · <a href="./docs/context-baton-v121-window-switch.mp4">Play 1080p MP4 (451 KB)</a> · <a href="./docs/context-baton-demo.mp4">Prior 28s terminal walkthrough</a></sub></p>

![How context-baton saves 55%-97% AI coding tokens](./docs/hero-relay.jpg)

## 10-Second Quickstart

Try the deterministic synthetic demo with zero side effects and zero network calls:

```bash
npx --yes github:fatedawn/context-baton demo
```

Pick the handoff mode that matches your tool (using only the CLI commands implemented in `bin/context-baton.mjs`):

### 1. Automated New-Session Relay (Orca / Claude Code CLI / Codex CLI)

Scripted orchestrators and CLI hosts can gate rollover on terminal state, collect a 0-token git snapshot, and launch a fresh window with the scrubbed handoff path:

```bash
# 1) Gate on terminal output (fails closed: only IDLE/COMPLETED allow rollover)
npx --yes github:fatedawn/context-baton check transcript.txt --json

# 2) Dry-run evaluate a live session status file (add --apply to write handoff & archive)
npx --yes github:fatedawn/context-baton watch --status session.json --cwd . --handoff-dir .handoff --once --json

# 3) Capture a 0-token git snapshot before launching a fresh CLI session
npx --yes github:fatedawn/context-baton snapshot . --json
```

> **Beginner default:** Safe auto-archive/export is **ON by default** in quickstart/Orca presets (PID-verified via `verifyPidIdentity` and redacted-only). Pass `--no-auto-archive` or set `CONTEXT_BATON_AUTO_ARCHIVE=0` to turn it off.
>
> **Hooks & Host note:** `watch` supports opt-in safe-argv hooks (no shell): `--transcript-export-cmd`, `--on-rollover-cmd`, and `--archive-old-cmd` (see `scripts/orca-archive-adapter.example.mjs`). `context-baton` itself does not invent provider-specific session APIs; your host script/orchestrator (e.g., Orca or a shell wrapper around Claude Code CLI / Codex CLI) reads the `safeToRollover` JSON verdict and starts the new session pointing at the generated handoff file.

### 2. One-Click Handoff Continuation (Cursor / GUI Chat Panels)

GUI editors and chat panels generally do **not** expose silent APIs to create or switch sessions programmatically. Instead, generate a scrubbed snapshot/handoff note locally and paste it into a new chat:

```bash
# Scrub secrets/tokens from copied context and save a clean handoff note outside git
cat notes.txt | npx --yes github:fatedawn/context-baton redact > .handoff/next.md
npx --yes github:fatedawn/context-baton snapshot . >> .handoff/next.md
```

Open a fresh chat window and paste `.handoff/next.md` to continue with verified repo state and zero leaked secrets.

> **0-PII / Redaction tip:** `redact` scrubs common secret patterns (API keys, Bearer tokens, JWTs, PEM blocks, URL credentials, and common token prefixes) locally with **0** outbound network calls. Always review handoff files before sharing externally, and store them outside tracked commits (or in `.gitignore`).

![context-baton clean session rollover demo](./docs/rollover-demo.gif)

> **What it never touches:** Never touches `auth.json` or provider credentials · **0** outbound network calls · Never kills live processes by default · **0** runtime dependencies.

## TL;DR (Conclusion First)

- **Coordinator quota saved (~96.8%, modeled)**: keeping a top reasoning model on 9 planning/review turns cuts input from `6.44M` to `0.21M` tokens vs. one 60-turn window.
- **Worker tokens saved (~47.6%, modeled)**: 90K auto-rollover cuts 51 execution turns from `4.86M` to `2.55M` tokens (`-55.2%` overall single-model baseline `6.44M -> 2.88M`).
- **106/106 tests passing, 0 dependencies, 0 API keys, 0 LLM tokens** (`npm run check && node --test`).

![Token Savings by Layer](./docs/token-savings.svg)

## Supported CLIs & Orchestrators

| Tool / Host | Status | Adapter / Integration | Note |
|---|---|---|---|
| **Orca** | Supported | Core FSM + Guard + Git Snapshot | Primary upstream host ([issue #74696](https://github.com/stablyai/orca/issues/74696)) |
| **T3 Code** | Supported | `context-baton/adapters/t3-code` | Thread normalization, rollover gating & atomic handoff |
| **Codex CLI** | Compatible | `check` / `snapshot` / `redact` CLI | Detects spinner, `esc to interrupt`, and idle prompts |
| **Claude Code** | Compatible | `check` / `snapshot` / `redact` CLI | Detects active indicators and `❯` / boxed prompts |
| **Antigravity** | Compatible | Core Guard + `verifyPidIdentity` | Verified stale `agy.exe` PID-identity cleanup on Windows |
| **Generic CLI** | Compatible | `session-fsm` + `bin/context-baton.mjs` | Fail-closed `UNKNOWN` on unrecognized output |

## Architecture / How It Works

`context-baton` combines **session-state gating**, **0-token git snapshots**, **secret-scrubbed 6-section handoffs**, and **PID-identity-verified cleanup** with zero third-party runtime dependencies and no copied upstream code.

```text
Live session -> session-fsm (IDLE/COMPLETED gate) -> collectGitSnapshot (0-tok)
            -> redactSecrets (scrub keys/tokens) -> 6-section handoff -> fresh window
            -> verifyPidIdentity (name + startTime + cmdLine) -> safe reap
```

**Built for [Orca](https://github.com/stablyai/orca)** and **T3 Code** via `./src/adapters/t3-code.mjs`, and compatible with any multi-agent CLI.

> **Safe Idle Reap / Cleanup (optional, multi-window parallel runs):** After enabling PID-verified safe reaping (`verifyPidIdentity` checks PID, process name, start time, and command line), an example heavy Windows parallel-run cleanup reaped **17 stale `agy.exe` PIDs** (`18 -> 1`, **+3.33 GB** free RAM) and stopped **53 idle processes** (commit charge **85.4% -> 73.0%**, `-5.76 GiB`). Single-session users do not typically hit accumulated stale workers.

### CLI Commands (`context-baton`)

```bash
context-baton demo                 # Deterministic synthetic showcase (0 side effects)
context-baton watch --status s.json --once --json  # Auto-gate & safe archive (dry-run default)
context-baton history --table      # Read-only session succession chain + decision counts
context-baton dashboard --out .handoff/dashboard.html  # Static 0-dep HTML session overview
context-baton snapshot . --json    # 0-token git snapshot
context-baton check --json         # Classify terminal text from stdin or file
context-baton redact               # Scrub secrets from stdin or file
context-baton bench                # Reproducible modeled token-savings benchmark
```

![context-baton animated terminal demo](./docs/demo.svg?v=2)

### T3 Code Adapter (`context-baton/adapters/t3-code`)

```js
import { evaluateT3Rollover, writeT3Handoff } from "context-baton/adapters/t3-code";

const check = evaluateT3Rollover({ thread, maxTokens: 90000 });
if (check.safeToRollover) {
  writeT3Handoff({
    outPath: ".handoff/next.md",
    thread,
    nextSteps: ["Resume in a fresh T3 Code thread"],
  });
}
```

<a id="empirical-verification"></a>

## Empirical Verification

| Metric | Result | Source |
|---|---|---|
| Unit, CLI & security tests (incl. T3 Code adapter) | **106 / 106 passed**, 0 failed | `node --test` |
| Stale `agy.exe` reap (multi-window parallel runs, Windows) | `18 -> 1`, **+3.33 GB** free RAM | Real run (PID-verified safe reap) |
| Full idle cleanup (multi-window parallel runs, Windows) | **53** stopped, commit **85.4% -> 73.0%** (`-5.76 GiB`) | Real run (PID-verified safe reap) |
| 60-turn single vs. 90K rollover | `6.44M -> 2.88M` (**-55.2%**) | `node scripts/bench-model.mjs` |

```bash
git clone https://github.com/fatedawn/context-baton.git && cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

Licensed under [MIT](./LICENSE). See [SETUP.md](./SETUP.md) for setup, permissions & FAQ, [DESIGN_V1.1.md](./DESIGN_V1.1.md) for the v1.1 reliability & anti-drift design, [SECURITY.md](./SECURITY.md) for our threat model, and [CHANGELOG.md](./CHANGELOG.md) for release notes.

Community: Discuss and share feedback on [LINUX DO](https://linux.do) — this project links to and acknowledges the LINUX DO community.
