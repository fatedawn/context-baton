# context-baton

> Pass the baton cleanly before your AI coding session hits context rot — deterministic session state gating, secret-scrubbed 6-section handoffs, and safe PID-identity process cleanup for multi-agent workflows.

Zero-dependency Node.js toolkit for **safe CLI agent session rollover**: deterministic terminal state classification, atomic rotation guards, PID-identity verification, secret redaction, and token-savings tracking.

## Modules

- `src/session-fsm.mjs` — Classifies raw terminal/session output into deterministic states (`PROCESSING`, `WAITING_USER_ANSWER`, `ERROR`, `IDLE`, `COMPLETED`, `UNKNOWN`). Strips fenced code blocks and markdown blockquotes before scanning to reduce prompt-injection and false-positive `IDLE`/`COMPLETED` matches, and redacts secrets from extracted messages.
- `src/handoff-guard.mjs` — Atomic lockfile handling (`wx` mode with stale-PID recovery), rotation cooldown/memory/pending-TTL guards, bounded release IDs, `redactSecrets()`, `verifyPidIdentity()` (TOCTOU PID-reuse protection), `estimateRolloverSavings()`, and `appendMetricsLog()`.
- `src/rollover-core.mjs` — Convenience entrypoint combining `classifySessionState`, `checkRotation`, `verifyPidIdentity`, and `redactSecrets` for orchestrator integrations.

## Quick Start

Requires Node.js >= 20.0.0.

```bash
npm run check
npm test
```

```js
import { evaluateRollover } from "./src/rollover-core.mjs";

const decision = evaluateRollover({
  output: "All checks passed.\n────────────────\n> \n────────────────",
  state: { lastRotateAt: 0 },
  freeRamBytes: 8 * 1024 ** 3,
});

console.log(decision.state, decision.safeToRollover);
```

## Security Design

- **No silent account rotation**: Distinguishes `usage_limit`, `transient_error`, and `auth_error` without swapping credentials.
- **TOCTOU PID-reuse guard**: `verifyPidIdentity(expected, current)` checks process name, command line, and creation timestamp drift before allowing forceful termination.
- **Secret redaction**: `redactSecrets()` scrubs API key prefixes, Bearer headers, and token assignments before persisting summaries or command previews.
- **Prompt-injection resistance**: Control-state matching ignores lines inside fenced code blocks (` ``` `) and markdown blockquotes (`>`).

## License

MIT
