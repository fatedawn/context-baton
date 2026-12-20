# Contributing to context-baton

Thank you for helping improve safe, deterministic CLI agent handoffs.

## Guidelines

1. **Zero dependencies**: Keep runtime modules (`src/*.mjs`) dependency-free using Node.js 20+ built-ins only.
2. **Security first**:
   - Never log, persist, or test with real API keys, tokens, cookies, or personal paths.
   - Always route extracted terminal text and command previews through `redactSecrets()`.
   - Re-verify PID identity (`verifyPidIdentity()`) immediately before any process termination.
3. **Deterministic FSM**:
   - Check active `PROCESSING` indicators before `IDLE`/`COMPLETED`.
   - Strip fenced code blocks and markdown blockquotes before matching control states.
4. **Tests**: Run `npm run check && npm test` before opening a pull request.
