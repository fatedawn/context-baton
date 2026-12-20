# context-baton v1.1 Design Specification

This document defines the reliability, safety, anti-drift, and traceability architecture for `context-baton` v1.1. It is written for contributors and users adopting `context-baton` in real repositories. Every mechanism below is filesystem-local, zero-code-invasive, and works across both CLI agents and GUI chat workflows.

## Directory Layout

All runtime state lives under a single ignored directory inside the target repository:

```text
.context-baton/
├── CURRENT.md          # Single authoritative handoff state (latest baton)
├── PREV.md             # Previous snapshot for rollback after interrupted writes
├── PRD.md              # Protected immutable PRD anchor with version & checksum
├── DECISIONS.md        # Lightweight topic log: Decided / Deferred / Rejected
├── TRANSCRIPT.jsonl    # Append-only, redacted verbatim user instructions index
├── owner.lock          # Active baton owner metadata & generation counter
└── archive/            # Timestamped superseded batons (rolling retention)
```

## 1. Single Authoritative State (`.context-baton/CURRENT.md`)

- **One source of truth**: New sessions always read `.context-baton/CURRENT.md` first instead of guessing which chat note or scratch file is latest.
- **Ignore policy**: On initialization, `context-baton` appends `.context-baton/` to `.gitignore` (unless the user explicitly opts into tracking non-sensitive templates) so handoff files never pollute pull requests or commit history.
- **Rolling archive**: When a new baton replaces the current one, older snapshots move into `.context-baton/archive/` with a configurable retention cap (for example, keeping the most recent 20 files and pruning older entries).

## 2. Session Lifecycle Management

- **Single active owner**: Only one session may hold the baton owner lease (`owner.lock`) for a repository worktree at a time.
- **Superseded tombstones**: When handing off from Session A to Session B, Session A's record is marked `state: superseded` with a `superseded_by` pointer to Session B's ID and timestamp.
- **Close & archive rules**: Superseded sessions must not overwrite `CURRENT.md`. Once verified by the new owner, the previous baton moves to `archive/` as read-only history.

## 3. State Drift Guard

Before executing any substantive edit, the incoming session records and validates the repository state against the values stored in `CURRENT.md`:

- `git HEAD` commit hash
- Current branch name
- Dirty / untracked file list

If the live working tree diverges from the baton (for example, commits were amended, branch switched, or unexpected files were modified outside the session), `context-baton` warns the user and pauses for reconciliation before continuing.

## 4. Fixed Four-Part Handoff Structure

Every `CURRENT.md` follows a strict four-section schema so essential constraints never get lost in narrative summaries:

1. **Uncompressed Hard Constraints** — Explicit user rules, exclusions, security/privacy red lines, and formatting requirements copied verbatim without softening or reinterpretation.
2. **Verified Facts** — Only claims backed by concrete evidence (command output, test summary, file diff, or commit hash).
3. **Failed Attempts & Pitfalls** — Dead ends, errors encountered, and approaches already ruled out so the next session does not repeat them.
4. **Single Explicit Next Step** — One concrete, actionable immediate action with clear exit criteria.

## 5. Verbatim Source Lookup & Decision Ledger

Summaries serve as indexes, never as replacements for original user instructions.

### 5.1 Verbatim Instruction Archive (`.context-baton/TRANSCRIPT.jsonl`)

An append-only, redacted JSON Lines log stores each user instruction indexed by session ID, timestamp, and line anchor:

```json
{"id":"s04:u07","session_id":"s04","ts":"2026-01-15T10:22:00Z","role":"user","text":"<redacted verbatim instruction>"}
```

When an incoming session encounters an ambiguous constraint or wants to verify exact wording, it looks up the anchor ID directly instead of relying on paraphrased summaries.

### 5.2 Discussed Topics & Decision Ledger (`.context-baton/DECISIONS.md`)

A lightweight ledger prevents multi-turn teams from forgetting what was already discussed or re-litigating settled choices:

| Date | Topic | Status | Decision / Summary | Anchor |
| :--- | :--- | :--- | :--- | :--- |
| YYYY-MM-DD | Short topic label | `Decided` / `Deferred` / `Rejected` | Concise outcome and rationale | `s04:u07` |

- **Topic**: What was discussed.
- **Status**: Explicitly one of `Decided`, `Deferred`, or `Rejected`.
- **Anchor**: Pointer to the exact session ID / line anchor in `TRANSCRIPT.jsonl` for verbatim verification.

## 6. Immutable PRD Anchor (`.context-baton/PRD.md`)

Long relay chains tend to drift away from the original goal. To prevent silent scope creep:

- The user-approved goal, scope, non-goals, and hard red lines are recorded in `.context-baton/PRD.md` with an explicit `version` and SHA-256 `checksum`.
- **No silent edits**: Agents must never silently modify `PRD.md` during a handoff.
- **Confirmed changelog only**: Any change to goals or scope requires explicit user confirmation, a version bump, and an appended changelog/diff entry.
- **Per-handoff check**: Every baton records the expected `prd_version` and `prd_checksum`; mismatches halt execution until the user confirms which version is authoritative.

## 7. Secret & PII Redaction

- Before writing `CURRENT.md`, `TRANSCRIPT.jsonl`, or `DECISIONS.md`, a built-in redaction pass scans for common secret and PII patterns (API keys, bearer tokens, passwords, private keys, connection strings, emails, and internal IP addresses) and masks matches.
- `.context-baton/` is protected by `.gitignore` by default so redacted or partial local context is not accidentally committed.
- Raw plaintext credentials must never be persisted to disk or echoed into handoff files.

## 8. Atomic Write & Rollback

- Updates follow a strict three-step protocol: **write to temp file** -> **validate non-empty and required schema headers** -> **atomic rename** onto `CURRENT.md`.
- Before replacing `CURRENT.md`, the prior valid copy is preserved as `.context-baton/PREV.md`.
- If a write is interrupted or validation fails, the previous authoritative state remains intact and can be rolled back immediately.

## 9. Concurrency Guard & Optimistic Versioning

- `CURRENT.md` carries a monotonically increasing integer `generation` field.
- Writers verify that the on-disk `generation` matches the version they originally read (optimistic concurrency check) while holding `owner.lock`.
- If another terminal or agent bumped `generation` in the meantime, the write is rejected instead of silently overwriting, prompting a manual review and merge.

## 10. Evidence Grading (`Verified` vs. `Pending`)

- Statements without attached evidence (command output, exit code, test run summary, file diff, or commit hash) **must not** enter the **Verified Facts** section.
- Unverified hypotheses, inferred causes, or assistant guesses must be tagged `Pending` (or `Unverified`) until checked. This keeps half-true assumptions from compounding across sessions.

## 11. Handoff Circuit Breaker

- `context-baton` tracks consecutive handoffs that occur without measurable progress (no new passing test, commit, or resolved blocker) or that repeat the same error signature.
- When the configured threshold is reached (default: 3 consecutive stalled handoffs), automatic relay pauses and escalates to the user instead of burning tokens re-reading context in a loop.

## 12. Trust Boundary & Retrieval Budget

- **Trust separation**: User instructions (`TRANSCRIPT.jsonl`) and the locked `PRD.md` are treated as trusted authority; external logs, web snippets, issue comments, and tool stdout are treated as untrusted data to defend against prompt injection.
- **On-demand retrieval budget**: `TRANSCRIPT.jsonl` is **never** dumped in full into every new session prompt. Only `CURRENT.md`, the `PRD.md` anchor metadata, and targeted lookup snippets from `DECISIONS.md` / `TRANSCRIPT.jsonl` are loaded on demand.

## 13. Environment Fingerprint & Escape Hatch

- **Environment fingerprint**: Beyond `git HEAD` and branch, the baton captures lightweight runtime identifiers (runtime version, lockfile hash, active worktree path identifier) to catch environment drift across machines or virtual environments.
- **Zero code intrusion**: `context-baton` does not require source-code modifications, runtime dependencies, or build-step changes in the host project. Deleting `.context-baton/` (and optionally removing the single `.gitignore` line) cleanly uninstalls it with zero leftover footprint.
