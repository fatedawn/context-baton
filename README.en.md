<div align="center">

# context-baton

**Cut AI coding token burn by 55.2%–96.8% — without losing context or uncommitted code.**

*Keep long Orca & T3 Code sessions lean and fast. Save top-tier reasoning quota (~96.8% modeled) and cut worker input tokens (~47.6%–55.2% modeled) by rolling over cleanly before context rot hits.*

[![CI](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml/badge.svg)](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-1.7.0-blue.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)
[![Tests](https://img.shields.io/badge/tests-128%20passed-success.svg)](#empirical-verification)

[简体中文](./README.md) · [English](./README.en.md) · [Setup](./SETUP.md)

</div>

![context-baton v1.3.1 real Orca split-pane window-switch demo](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/context-baton-v131-real.gif)

<p align="center"><sub>18s real isolated Orca split-pane recording (0-PII, live v1.3.1 CLI output)</sub></p>

## Verified Modeled Token Savings (`node scripts/bench-model.mjs`)

Reproducible **60-turn workload** (9 coordinator turns + 51 worker turns; `12,000` base tokens, `3,000` handoff tokens, 90K rollover threshold vs. 200K single-window cap):

| Scenario | Single 60-Turn Window | 90K Rollover (`context-baton`) | Savings |
|---|---|---|---|
| **Single-model total input** | `6,435,200` (`6.44M`, 1 compaction) | `2,882,400` (`2.88M`, 2 rollovers) | **-55.2%** |
| **Coordinator quota (9 turns)** | `6,435,200` (`6.44M`) | `207,000` (`0.21M`) | **-96.8%** |
| **Worker execution (51 turns)** | `4,855,200` (`4.86M`) | `2,545,800` (`2.55M`, 2 rollovers) | **-47.6%** |
| **Prompt cache 50% / 80% / 90%** | `3.539M / 1.802M / 1.223M` | `1.585M / 0.807M / 0.548M` | **-55.2% at all rates** |

![How context-baton saves 55%-97% AI coding tokens](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/hero-relay.jpg)

## Resource checks in v1.7.0

Run `context-baton resources --html resources.html` to inspect memory and local Orca worker receipts. Add `--watch` to refresh the file every five minutes or `--json` for structured output. Scans are read-only. Orca owns automatic cleanup and Keep open. [Check the setup guide](./SETUP.md#orca-resource-checks) for missed deadlines and manual retries.

At 85% memory use or below 3 GiB free, `watch` pauses successor launches and checks again on the next tick. Adjust the percentage with `CONTEXT_BATON_MEMORY_LIMIT_PCT`. Other applications and running workers are unaffected.

## Dry runs and handoff confirmation in v1.6.0

Hook arguments belong to the hook. For example, `--on-rollover-arg --apply` keeps the watcher in dry-run mode. Pass `--apply` separately to `watch` to enable writes and hooks.

Hosts can use `ack(state, input, committedAt, { timeoutMs: 60000 })` to set a one-minute deadline. The original session retains ownership on expiry. CLI deadlines stay unchanged. On narrow screens, scroll dashboard tables by touch or focus a table with Tab and use the arrow keys.

Launch commands passed to `--on-rollover-cmd` must now print a JSON receipt such as `{"ok":true,"supersededBy":"session-2"}`. Skips, dry runs, failures and malformed output leave the source session open. Use `--require-confirmed-successor` to require a distinct new session ID before archiving.

If the status file is unreadable, `watch` reports the error and retries on its next tick.

## What's New in v1.4.0

Key changes across the 8 commits since `v1.3.1` plus a Windows Git timeout hardening fix:

- **Model-aware default rollover thresholds**: `watch` (new `--model` and `--driver` flags) and the T3 Code adapter now use `resolveRolloverThreshold` — `200,000` tokens by default and `400,000` tokens for AGY/Antigravity/`gemini-*` models, while preserving explicit `--threshold` overrides.
- **Real Orca rollover hook (`scripts/orca-rollover-hook.mjs`)**: zero-dependency `on-rollover` and `archive-old` hook with `--dry-run`, strict protection for active (`running`/`streaming`) and protected sessions, and exact session-ID matching.
- **Archive JSON parsing & Chinese rollover naming**: `src/watch.mjs` parses `{ ok, skipped, reason }` JSON from archive hook stdout, and `scripts/orca-rollover-hook.mjs` generates clean Chinese rollover titles without stacked prefixes.
- **Opt-in Chinese project display-name maintenance**: `--rename-project` (or `CONTEXT_BATON_RENAME_PROJECT=1`, OFF by default) updates Orca project display names with role tags (`[主]/[副]/[备用]/[通用]`) without touching physical disk paths.
- **Docs & demo refresh**: replaced the top demo GIF with a real isolated Orca split-pane capture, added localized Chinese visuals (`docs/hero-relay.zh-CN.jpg`, `docs/token-savings.zh-CN.svg`), and scoped tested host claims strictly to **Orca** and **T3 Code**.
- **Windows Git binding timeout hardening**: raised the per-command Git timeout in `collectRepoBinding` from `5s` to `15s` to prevent false `FINGERPRINT_INVALID` / `NOT_A_GIT_REPO` failures under heavy Windows load without weakening any verification check.

## One-Click Quickstart

Run with zero flag wrangling using the root launchers, or invoke directly via `npx`:

```bash
# Windows (double-click or run from terminal)
start-windows.cmd

# Linux / macOS
./start-linux.sh

# Or run the deterministic synthetic demo with zero side effects & zero network calls
npx --yes github:fatedawn/context-baton demo
```

> **Beginner default:** The one-click launchers and Orca presets enable safe auto-archive/export **ON by default** (PID-verified via `verifyPidIdentity` and redacted-only) with a friendly one-line notice at startup. Pass `--no-auto-archive` or set `CONTEXT_BATON_AUTO_ARCHIVE=0` to turn it off.
>
> **Hooks & Host note:** `watch` supports opt-in safe-argv hooks (no shell): `--transcript-export-cmd`, `--on-rollover-cmd`, and `--archive-old-cmd` (see `scripts/orca-archive-adapter.example.mjs`). `context-baton` itself does not invent provider-specific session APIs; your host script/orchestrator reads the `safeToRollover` JSON verdict and starts the new session pointing at the generated handoff file.
>
> **What it never touches:** Never touches `auth.json` or provider credentials · **0** outbound network calls · Never kills live processes by default · **0** runtime dependencies.

### 1. Automated New-Session Relay (Orca / Generic Host Hooks)

```bash
# 1) Gate on terminal output (fails closed: only IDLE/COMPLETED allow rollover)
npx --yes github:fatedawn/context-baton check transcript.txt --json

# 2) Dry-run evaluate a live session status file (add --apply to write handoff & archive)
npx --yes github:fatedawn/context-baton watch --status session.json --cwd . --handoff-dir .handoff --once --json

# 3) Capture a 0-token git snapshot before launching a fresh CLI session
npx --yes github:fatedawn/context-baton snapshot . --json
```

### 2. One-Click Handoff Continuation (Cursor / GUI Chat Panels)

```bash
# Scrub secrets/tokens from copied context and save a clean handoff note outside git
cat notes.txt | npx --yes github:fatedawn/context-baton redact > .handoff/next.md
npx --yes github:fatedawn/context-baton snapshot . >> .handoff/next.md
```

Open a fresh chat window and paste `.handoff/next.md` to continue with verified repo state and zero leaked secrets.

![Token Savings by Layer](https://raw.githubusercontent.com/fatedawn/context-baton/v1.5.0/docs/token-savings.svg)

## Tested & Supported Hosts

| Tool / Host | Status | Adapter / Integration | Note |
|---|---|---|---|
| **Orca** | Tested & Supported | Core FSM + Guard + Git Snapshot | Primary upstream host ([issue #74696](https://github.com/stablyai/orca/issues/74696)) |
| **T3 Code** | Tested & Supported | `context-baton/adapters/t3-code` | Thread normalization, rollover gating & atomic handoff |

> `context-baton` is built and verified for **Orca** and **T3 Code**.

## Architecture / How It Works

`context-baton` combines **session-state gating**, **0-token git snapshots**, **secret-scrubbed 6-section handoffs**, and **PID-identity-verified cleanup** with zero third-party runtime dependencies and no copied upstream code.

```text
Live session -> session-fsm (IDLE/COMPLETED gate) -> collectGitSnapshot (0-tok)
            -> redactSecrets (scrub keys/tokens) -> 6-section handoff -> fresh window
            -> verifyPidIdentity (name + startTime + cmdLine) -> safe reap
```

**Built and verified for [Orca](https://github.com/stablyai/orca)** and **T3 Code** (via `./src/adapters/t3-code.mjs`).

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
| Unit, CLI & security tests (incl. T3 Code adapter) | **128 / 128 passed**, 0 failed | `node --test` |
| Stale `agy.exe` reap (multi-window parallel runs, Windows) | `18 -> 1`, **+3.33 GB** free RAM | Real run (PID-verified safe reap) |
| Full idle cleanup (multi-window parallel runs, Windows) | **53** stopped, commit **85.4% -> 73.0%** (`-5.76 GiB`) | Real run (PID-verified safe reap) |
| 60-turn single vs. 90K rollover | `6.44M -> 2.88M` (**-55.2%**) | `node scripts/bench-model.mjs` |

```bash
git clone https://github.com/fatedawn/context-baton.git && cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

Licensed under [MIT](./LICENSE). See [README.md](./README.md) for the Chinese documentation, [SETUP.md](./SETUP.md) for setup, permissions & FAQ, [DESIGN_V1.1.md](./DESIGN_V1.1.md) for the v1.1 reliability & anti-drift design, [SECURITY.md](./SECURITY.md) for our threat model, and [CHANGELOG.md](./CHANGELOG.md) for release notes.

Community: Discuss and share feedback on [LINUX DO](https://linux.do) — this project links to and acknowledges the LINUX DO community.
