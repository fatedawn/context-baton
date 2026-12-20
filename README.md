<div align="center">

# context-baton

**Pass the baton cleanly before your AI coding session hits context rot.**

Standalone, zero-dependency session-state gating, deterministic git snapshots, secret-scrubbed 6-section handoffs, and PID-identity-verified cleanup for **Orca & T3 Code** (and other multi-agent coding CLIs).

[![CI](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml/badge.svg)](https://github.com/fatedawn/context-baton/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](./package.json)
[![Tests](https://img.shields.io/badge/tests-33%20passed-success.svg)](#empirical-verification)

[English](./README.md) · [简体中文](./README.zh-CN.md) · [Setup](./SETUP.md)

</div>

## TL;DR (Conclusion First)

- **Coordinator quota saved (~96.8%, modeled)**: keeping a top reasoning model on 9 planning/review turns cuts input from `6.44M` to `0.21M` tokens vs. one 60-turn window.
- **Worker tokens saved (~47.6%, modeled)**: 90K auto-rollover cuts 51 execution turns from `4.86M` to `2.55M` tokens (`-55.2%` overall single-model baseline `6.44M -> 2.88M`).
- **33/33 tests passing, 0 dependencies, 0 API keys, 0 LLM tokens** (`npm run check && node --test`).
- **Verified real Windows recovery**: reaping 17 stale `agy.exe` PIDs freed **+3.33 GB** RAM (`18 -> 1`); cleaning 53 idle processes dropped commit charge **85.4% -> 73.0% (-5.76 GiB)**.

![Token Savings by Layer](./docs/token-savings.svg)

## Architecture

```text
Live session -> session-fsm (IDLE/COMPLETED gate) -> collectGitSnapshot (0-tok)
            -> redactSecrets (scrub keys/tokens) -> 6-section handoff -> fresh window
            -> verifyPidIdentity (name + startTime + cmdLine) -> safe reap
```

Independent standalone toolkit with **zero third-party runtime dependencies** and no copied upstream code. **Built for [Orca](https://github.com/stablyai/orca)** (upstream host; see enhancement proposal [#74696](https://github.com/stablyai/orca/issues/74696)) **and T3 Code** via `./src/adapters/t3-code.mjs`, and compatible with any multi-agent CLI.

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
| Unit & security tests (incl. T3 Code adapter) | **33 / 33 passed**, 0 failed | `node --test` |
| Stale `agy.exe` reap (Windows) | `18 -> 1`, **+3.33 GB** free RAM | Real run |
| Full idle cleanup (Windows) | **53** stopped, commit **85.4% -> 73.0%** (`-5.76 GiB`) | Real run |
| 60-turn single vs. 90K rollover | `6.44M -> 2.88M` (**-55.2%**) | `node scripts/bench-model.mjs` |

```bash
git clone https://github.com/fatedawn/context-baton.git && cd context-baton
npm run check && node --test
node scripts/bench-model.mjs
```

Licensed under [MIT](./LICENSE). See [SETUP.md](./SETUP.md) for setup, permissions & FAQ, [SECURITY.md](./SECURITY.md) for our threat model, and [CHANGELOG.md](./CHANGELOG.md) for release notes.
