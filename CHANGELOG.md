# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.7.0] - 2026-12-30

- Add local Orca worker inventory, five-minute read-only checks, JSON output and an offline resource dashboard. Count confirmed releases separately from archive availability.
- Defer supervised worker closure to Orca. Close only the identified terminal pane during ordinary handoff. Require explicit run and dispatch IDs, a fresh idle observation and a verified receipt for a manual overdue retry.
- Pause watcher launches at 85% host memory usage by default. Keep the 3 GiB minimum free memory check.

## [1.6.0] - 2026-12-30

- Keep hook arguments separate from watch options. Passing `--apply` to a hook leaves the watcher in dry-run mode unless the watcher itself receives `--apply`.
- Add an optional `timeoutMs` to `context-baton/core` acknowledgements. An expired handoff keeps the original owner. Unregistered session names now return `SESSION_NOT_FOUND` even when they match inherited object properties.
- Fit dashboard filters to narrow screens and let keyboard users scroll the tables while keeping the first column visible on mobile.

## [1.5.0] - 2026-12-30

- Share the same redaction rules for handoff, dashboard and transcript data. Keep the v1 API and exclude demo media from npm packages.
- Ship the pure handoff core alongside the portable Orca adapter. Existing v1 exports remain available.
- Watch requires a positive launch result. Launch commands must print a JSON object with `ok: true`. Skipped, dry-run and malformed results leave the source session open.
- A bad status file blocks one tick. Watch reports the error and retries on the next tick.
- Reuse parsed transcript lines, add reproducible benchmarks and include timestamps and levels in watch output.
- Reject invalid worker cleanup limits and label the dashboard search field.

## [1.4.0] - 2026-12-24

### Added
- **Model-aware default rollover thresholds**: `watch` (plus `--model` / `--driver` CLI flags) and `evaluateT3Rollover` (`src/adapters/t3-code.mjs`) now resolve default rollover thresholds automatically via `resolveRolloverThreshold`: `200,000` tokens by default and `400,000` tokens for AGY/Antigravity/`gemini-*` models, while honoring explicit `--threshold` overrides.
- **Orca rollover hook (`scripts/orca-rollover-hook.mjs`)**: zero-dependency hook supporting `on-rollover` and `archive-old` with `--dry-run`, strict protection against touching active (`running`/`streaming`) or protected sessions, and exact session-ID matching.
- **Opt-in Chinese project display-name maintenance**: `--rename-project` (or `CONTEXT_BATON_RENAME_PROJECT=1`, disabled by default) maintains Orca project `displayName` with Chinese labels and role tags (`[主]/[副]/[备用]/[通用]`) without modifying physical disk paths.

### Fixed
- **Archive hook stdout JSON parsing & Chinese rollover naming**: `src/watch.mjs` now parses JSON `{ ok, skipped, reason }` from archive hook stdout, and `scripts/orca-rollover-hook.mjs` generates clean Chinese rollover session names without duplicate prefixes.
- **Windows Git subprocess timeout resilience**: raised the per-command Git timeout in `collectRepoBinding` (`src/trusted-core.mjs`) from `5s` to `15s` to avoid false `FINGERPRINT_INVALID` / `NOT_A_GIT_REPO` failures under heavy Windows I/O load without weakening any verification check.

### Changed
- **Documentation & visual polish**: replaced the top demo GIF with a real isolated Orca split-pane capture (`docs/context-baton-v131-real.gif`), added localized Chinese hero visuals (`docs/hero-relay.zh-CN.jpg`, `docs/token-savings.zh-CN.svg`), and scoped tested host claims strictly to Orca and T3 Code.

## [1.3.1] - 2026-12-22

### Added
- **Beginner one-click launchers**: added `start-windows.cmd` and `start-linux.sh` at repo root with safe auto-archive/export ON by default (`CONTEXT_BATON_AUTO_ARCHIVE=1`) and a friendly one-line notice explaining how to disable (`--no-auto-archive` / `CONTEXT_BATON_AUTO_ARCHIVE=0`).

### Changed
- **Chinese-first `README.md` for LINUX DO launch**: moved full English documentation to `README.en.md`, kept `README.zh-CN.md` as a compatibility pointer, put the verified `bench-model.mjs` token-savings comparison table near the top of both READMEs, and ensured the v1.2.1 dual-pane demo GIF leads both pages.

## [1.3.0] - 2026-12-22

### Added
- **Session History Table & Static Dashboard**: added `history --table` and `dashboard --out <path>` (zero-dependency static HTML overview in `src/dashboard.mjs`).
- **Pre-rollover Transcript Export & Archive Hooks**: added opt-in safe-argv hooks `--transcript-export-cmd`, `--on-rollover-cmd`, and `--archive-old-cmd` (redacted-only export, `verifyPidIdentity`-gated archive).
- **Beginner-friendly auto-archive/export default**: added `--no-auto-archive` (env: `CONTEXT_BATON_AUTO_ARCHIVE=0`) and a friendly one-line notice in `watch` text output and docs stating safe auto-archive/export is ON by default.
- **Reference Orca Archive Adapter**: added `scripts/orca-archive-adapter.example.mjs`.

## [1.2.1] - 2026-12-21

### Changed
- Wired **Windows multiline prompt truncation guard** (`assertSafeCliPrompt`, `validateHandoffPromptArg`) and **duplicate-launch & silent-stall guard** (`checkActiveRelayBeforeSpawn`, `detectSilentRelayStall`) directly into `runWatchTick` (`src/watch.mjs`) and the CLI (`bin/context-baton.mjs`).
- Added `context-baton guard-check` CLI subcommand and optional watch flags (`--active-sessions`, `--last-account-switch`, `--stall-threshold-ms`, `--prompt`, `--wrapper`, `--platform`).

## [1.2.0] - 2026-12-21

### Added
- **SessionStart auto-hook** (`src/session-start-hook.mjs`, `scripts/session-start-hook.mjs`) for automatic isolated handoff pickup on session startup.
- **Windows multiline prompt truncation guard** (`validateHandoffPromptArg`, `formatSingleLineHandoffPrompt`, `assertSafeCliPrompt` in `src/handoff-guard.mjs`) to catch and prevent silent newline truncation under `.cmd` / `.bat` wrappers.
- **Duplicate-launch & silent-stall guard** (`checkActiveRelayBeforeSpawn`, `detectSilentRelayStall` in `src/handoff-guard.mjs`) to enforce a post-account-switch grace window, block duplicate active/auto-respawned relays, and flag stalled relays missing a completion reply or marker.

## [1.1.1] - 2026-12-21

### Fixed
- Ownership changes use a recovery journal and commit when the session registry is atomically replaced. A failed acknowledgement keeps the old owner and can be retried.
- Rollback restores prior content at a fresh generation, invalidating stale writes and acknowledgements. Confirmed PRD updates refresh the recovery checkpoint under the new hash.
- Verification requires a single active session matching the owner and current baton. The entire visible Markdown body must match the validated data, allowing LF or CRLF line endings.

### Security
- Detect short credentials using the `Bearer` scheme and scan serialized state before writing, including temporary files, recovery data and archive records.
- Protect archived batons and session tombstones with read-only file permissions.

## [1.0.2] - 2026-12-19

### Added
- Zero-dependency automatic watcher (`src/watch.mjs`, exported as `context-baton/watch`) and `context-baton watch` CLI subcommand (`--status`, `--transcript`, `--cwd`, `--handoff-dir`, `--threshold`, `--interval`, `--once`, `--apply`, `--json`).
- Safe ordered rollover & archive pipeline: threshold gate -> `session-fsm` `IDLE`/`COMPLETED` verification -> `checkRotation` guardrails -> 0-token `collectGitSnapshot` -> atomic secret-scrubbed 6-section handoff -> safe `onRollover` launch -> `archiveOld`/`closeOld` **only after** successor succeeds AND `verifyPidIdentity` passes.
- Dry-run safe by default unless `--apply` is explicitly passed; zero shell interpolation (`execFileSync` argument arrays only).
- Unit test suite `test/watch.test.mjs` covering below-threshold, busy-blocked, dry-run safety, successful rollover + ordered archive, and failed-successor rollback protection (**44/44** tests passing).

## [0.2.0] - 2026-12-19

### Added
- Zero-dependency runnable CLI (`bin/context-baton.mjs`, registered in `package.json` `bin`) with `demo`, `snapshot`, `check`, `redact`, `bench`, and `--help` subcommands.
- Animated dark-mode terminal demo SVG (`docs/demo.svg`, pure SVG + CSS `@keyframes`, no JavaScript).
- CLI integration tests (`test/cli.test.mjs`) covering all subcommands via `execFileSync(process.execPath, ...)`.
- Prominent **"What it never touches"** trust guarantee block, one-line quickstart (`npx --yes github:fatedawn/context-baton demo`), and **Supported CLIs & Orchestrators** table in both `README.md` and `README.zh-CN.md`.

## [0.1.0] - 2026-12-19

### Added
- Zero-dependency session output state machine (`src/session-fsm.mjs`) supporting `IDLE`, `COMPLETED`, `PROCESSING`, `WAITING_USER_ANSWER`, `ERROR`, and `UNKNOWN` (fail-closed) states.
- Rotation guardrails (`src/handoff-guard.mjs`): duplicate-handoff prevention, pending-launch TTL recovery, low-RAM gate, 45s cooldown, stale lock reclamation with inode/mtime/content verification, PID identity verification (`verifyPidIdentity`), and safe-release filtering — verified on multi-window parallel Windows runs to cleanly reap accumulated stale workers (`18 -> 1`, `+3.33 GB` free RAM; `53` idle processes stopped, commit `85.4% -> 73.0%`).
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
