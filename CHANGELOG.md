# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-12-19

### Added
- Zero-dependency session output state machine (`src/session-fsm.mjs`) supporting `IDLE`, `COMPLETED`, `PROCESSING`, `WAITING_USER_ANSWER`, `ERROR`, and `UNKNOWN` (fail-closed) states.
- Rotation guardrails (`src/handoff-guard.mjs`): duplicate-handoff prevention, pending-launch TTL recovery, low-RAM gate, 45s cooldown, stale lock reclamation with inode/mtime/content verification, PID identity verification (`verifyPidIdentity`), and safe-release filtering.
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
