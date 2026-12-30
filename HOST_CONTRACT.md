# Host Session Handoff Contract (Draft v0.1)

This specification defines **four minimal, workflow-agnostic host primitives** that desktop/CLI agent hosts (such as Orca or T3 Code) can expose so external tools can coordinate safe context rollovers without scraping terminal output, touching provider credentials, or coupling the host to any higher-level workflow layout.

## Design Principles

1. **Workflow-agnostic**: The host tracks session identity, repository binding, user turns, and two-phase ownership transitions. Higher-level artifact formats remain opaque (`artifact_sha256`) outside the host.
2. **Fail-closed binding**. Hosts bind the repository, worktree, branch and session. The local CLI distinguishes a recoverable checkout change from an identity mismatch. See [Local v1.1 CLI](#local-v11-cli).
3. **Two-phase handoff (`prepare` -> `ack`)**: Preparing a handoff never deactivates or closes the current session. Ownership transfers only upon a matching acknowledgement.
4. **No physical session deletion**: Hosts transition retired sessions to `superseded` with a `superseded_by` pointer and preserve read-only history rather than deleting session records.

---

## Shared Error Envelope

All four primitives return `{ "ok": true, ... }` on success or a deterministic structured error on failure:

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["ok", "code", "message"],
  "additionalProperties": false,
  "properties": {
    "ok": { "const": false },
    "code": {
      "type": "string",
      "enum": [
        "SESSION_NOT_FOUND",
        "SESSION_NOT_IDLE",
        "SESSION_SUPERSEDED",
        "FINGERPRINT_MISSING",
        "FINGERPRINT_MISMATCH",
        "WORKTREE_DIRTY",
        "GENERATION_CONFLICT",
        "HANDOFF_ALREADY_PENDING",
        "HANDOFF_PENDING_MISSING",
        "HANDOFF_ACK_MISMATCH",
        "HANDOFF_TIMEOUT",
        "INVALID_ARGUMENT"
      ]
    },
    "message": { "type": "string", "minLength": 1 },
    "details": { "type": "object" }
  }
}
```

### Deterministic Error Codes

| Code | Meaning |
| :--- | :--- |
| `SESSION_NOT_FOUND` | Unknown `session_id`. |
| `SESSION_NOT_IDLE` | Source session is actively streaming, executing a tool, or awaiting user input. |
| `SESSION_SUPERSEDED` | Operation targeted a retired `superseded` session tombstone. |
| `FINGERPRINT_MISSING` | Required binding field (`repo_root`, `worktree`, `branch`, or `session_id`) is missing. |
| `FINGERPRINT_MISMATCH` | Caller binding diverges from the host's live repository/worktree/branch binding. |
| `WORKTREE_DIRTY` | `require_clean_worktree` was requested while uncommitted or untracked changes exist. |
| `GENERATION_CONFLICT` | Stale `expected_generation`; another handoff or state mutation already advanced `generation`. |
| `HANDOFF_ALREADY_PENDING` | A pending handoff is already staged for the current `generation` and `replace_pending` is `false`. |
| `HANDOFF_PENDING_MISSING` | `handoff_ack` was called with no staged pending handoff. |
| `HANDOFF_TIMEOUT` | A staged handoff reached its deadline before acknowledgement; old session remains active. |
| `HANDOFF_ACK_MISMATCH` | `baton_id`, `generation`, or `artifact_sha256` does not match the staged handoff; old session stays `active`. |
| `INVALID_ARGUMENT` | Input payload failed JSON Schema validation. |

---

## Primitive 1: `get_session_binding`

Returns the authoritative repository fingerprint, lifecycle status, and current ownership generation for a host session.

### Input Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["session_id"],
  "additionalProperties": false,
  "properties": {
    "session_id": { "type": "string", "minLength": 1 }
  }
}
```

### Output Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["ok", "session_id", "lifecycle", "activity", "generation", "binding", "git"],
  "additionalProperties": false,
  "properties": {
    "ok": { "const": true },
    "session_id": { "type": "string", "minLength": 1 },
    "lifecycle": { "type": "string", "enum": ["active", "superseded"] },
    "activity": { "type": "string", "enum": ["idle", "busy", "waiting_user", "error"] },
    "generation": { "type": "integer", "minimum": 1 },
    "superseded_by": {
      "type": ["object", "null"],
      "required": ["session_id", "baton_id", "generation"],
      "additionalProperties": false,
      "properties": {
        "session_id": { "type": "string", "minLength": 1 },
        "baton_id": { "type": "string", "minLength": 1 },
        "generation": { "type": "integer", "minimum": 2 }
      }
    },
    "binding": {
      "type": "object",
      "required": ["repo_root", "worktree", "branch", "session_id"],
      "additionalProperties": false,
      "properties": {
        "repo_root": { "type": "string", "minLength": 1 },
        "worktree": { "type": "string", "minLength": 1 },
        "branch": { "type": "string", "minLength": 1 },
        "session_id": { "type": "string", "minLength": 1 }
      }
    },
    "git": {
      "type": "object",
      "required": ["head_sha", "is_clean", "dirty_count"],
      "additionalProperties": false,
      "properties": {
        "head_sha": { "type": ["string", "null"] },
        "is_clean": { "type": "boolean" },
        "dirty_count": { "type": "integer", "minimum": 0 }
      }
    }
  }
}
```

---

## Primitive 2: `export_user_turns`

Exports paginated, verbatim user-authored turns for a bound session so downstream handoff tools can index or look up exact user instructions on demand without ingesting assistant/tool chatter.

### Input Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["session_id"],
  "additionalProperties": false,
  "properties": {
    "session_id": { "type": "string", "minLength": 1 },
    "after_turn_id": { "type": ["string", "null"] },
    "limit": { "type": "integer", "minimum": 1, "maximum": 500, "default": 100 },
    "redact_secrets": { "type": "boolean", "default": true }
  }
}
```

### Output Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["ok", "session_id", "turns", "next_cursor", "has_more"],
  "additionalProperties": false,
  "properties": {
    "ok": { "const": true },
    "session_id": { "type": "string", "minLength": 1 },
    "turns": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["turn_id", "index", "created_at", "text"],
        "additionalProperties": false,
        "properties": {
          "turn_id": { "type": "string", "minLength": 1 },
          "index": { "type": "integer", "minimum": 0 },
          "created_at": { "type": "string", "format": "date-time" },
          "text": { "type": "string" }
        }
      }
    },
    "next_cursor": { "type": ["string", "null"] },
    "has_more": { "type": "boolean" }
  }
}
```

---

## Primitive 3: `handoff_prepare`

Stages a pending handoff from an idle `active` session to a successor `to_session_id` without deactivating `from_session_id`. If the successor fails to launch or never calls `handoff_ack`, `from_session_id` remains the active owner.

### Input Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": [
    "from_session_id",
    "to_session_id",
    "baton_id",
    "expected_generation",
    "artifact_sha256",
    "binding"
  ],
  "additionalProperties": false,
  "properties": {
    "from_session_id": { "type": "string", "minLength": 1 },
    "to_session_id": { "type": "string", "minLength": 1 },
    "baton_id": { "type": "string", "minLength": 1 },
    "expected_generation": { "type": "integer", "minimum": 1 },
    "artifact_sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
    "require_clean_worktree": { "type": "boolean", "default": true },
    "replace_pending": { "type": "boolean", "default": false },
    "binding": {
      "type": "object",
      "required": ["repo_root", "worktree", "branch", "session_id"],
      "additionalProperties": false,
      "properties": {
        "repo_root": { "type": "string", "minLength": 1 },
        "worktree": { "type": "string", "minLength": 1 },
        "branch": { "type": "string", "minLength": 1 },
        "session_id": { "type": "string", "minLength": 1 }
      }
    }
  }
}
```

### Output Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": [
    "ok",
    "phase",
    "active_session_id",
    "pending_baton_id",
    "next_generation",
    "artifact_sha256",
    "prepared_at"
  ],
  "additionalProperties": false,
  "properties": {
    "ok": { "const": true },
    "phase": { "const": "prepared" },
    "active_session_id": { "type": "string", "minLength": 1 },
    "pending_baton_id": { "type": "string", "minLength": 1 },
    "next_generation": { "type": "integer", "minimum": 2 },
    "artifact_sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
    "prepared_at": { "type": "string", "format": "date-time" }
  }
}
```

---

## Primitive 4: `handoff_ack`

Atomically commits a staged handoff **only** when `baton_id`, `generation`, `artifact_sha256`, and the successor `binding` all match. Marks `from_session_id` as `superseded` (never deleted) with a `superseded_by` pointer and promotes `to_session_id` to `active`.

Since v1.8.1, `prepare` saves the source binding in `state.pending.binding`. Retain it when refreshing live records. A missing or changed binding returns `FINGERPRINT_MISMATCH`. For a pending record created before this upgrade, verify the source and prepare again with `replace_pending: true` and a new baton ID.

Refresh both session records before calling `ack`. The source must still be idle and the successor must be free of errors. Both worktrees must be clean unless `require_clean_worktree` is false. A timestamp before preparation is invalid. A failed check leaves ownership with the source.

Hosts using `context-baton/core` can pass `{ timeoutMs }` as the fourth argument to `ack(state, input, committedAt, options)`. The timeout must be a positive integer in milliseconds. An acknowledgement at or after `prepared_at + timeoutMs` returns `HANDOFF_TIMEOUT` with the original state. Omitting the option preserves the three-argument behavior. The local CLI continues to enforce its stored deadline.

### Input Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["to_session_id", "baton_id", "generation", "artifact_sha256", "binding"],
  "additionalProperties": false,
  "properties": {
    "to_session_id": { "type": "string", "minLength": 1 },
    "baton_id": { "type": "string", "minLength": 1 },
    "generation": { "type": "integer", "minimum": 2 },
    "artifact_sha256": { "type": "string", "pattern": "^[a-f0-9]{64}$" },
    "require_clean_worktree": { "type": "boolean", "default": true },
    "binding": {
      "type": "object",
      "required": ["repo_root", "worktree", "branch", "session_id"],
      "additionalProperties": false,
      "properties": {
        "repo_root": { "type": "string", "minLength": 1 },
        "worktree": { "type": "string", "minLength": 1 },
        "branch": { "type": "string", "minLength": 1 },
        "session_id": { "type": "string", "minLength": 1 }
      }
    }
  }
}
```

### Output Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": [
    "ok",
    "phase",
    "active_session_id",
    "baton_id",
    "generation",
    "superseded_session",
    "committed_at"
  ],
  "additionalProperties": false,
  "properties": {
    "ok": { "const": true },
    "phase": { "const": "acked" },
    "active_session_id": { "type": "string", "minLength": 1 },
    "baton_id": { "type": "string", "minLength": 1 },
    "generation": { "type": "integer", "minimum": 2 },
    "superseded_session": {
      "type": "object",
      "required": ["session_id", "lifecycle", "superseded_by"],
      "additionalProperties": false,
      "properties": {
        "session_id": { "type": "string", "minLength": 1 },
        "lifecycle": { "const": "superseded" },
        "superseded_by": {
          "type": "object",
          "required": ["session_id", "baton_id", "generation"],
          "additionalProperties": false,
          "properties": {
            "session_id": { "type": "string", "minLength": 1 },
            "baton_id": { "type": "string", "minLength": 1 },
            "generation": { "type": "integer", "minimum": 2 }
          }
        }
      }
    },
    "committed_at": { "type": "string", "format": "date-time" }
  }
}
```

---

## Local v1.1 CLI

The local commands extend the four host primitives. Run them from the task directory or pass `--cwd <dir>`. With no scope they use `.context-baton/`. Supply the same `--scope <name>` on every command for a task to keep its owner, lock, pending handoff, journals and archive under `.context-baton/scopes/<name>/`. Use a portable name of 1–64 letters, digits, dots, underscores or hyphens starting with a letter or digit. Links and junctions cannot redirect the state directory.

### User instructions and decisions

```sh
context-baton transcript-add --scope ui --session s1 --input turn.txt
context-baton transcript-add --scope ui --session s1 --trust external_log --input build.log
context-baton transcript-search --scope ui --query "offline" --max-chars 800 --max-tokens 500
context-baton decision-add --scope ui --topic "Sync" --status Decided --session s1 --source "turn 1" --notes "Keep offline mode"
context-baton decision-list --scope ui --status Decided
```

- Use stdin or `--input` for private text. Each append to `TRANSCRIPT.jsonl` gets a scope-wide sequence number and an ISO timestamp. The caller asserts provenance. Only use the default `user_verbatim` for direct user turns. Mark tool output as `external_log` or `untrusted`. Missing provenance reads as untrusted.
- Search uses a literal case-insensitive match and preserves original whitespace after redaction. The combined snippets share both budgets. The character limit counts UTF-16 units without splitting a Unicode code point. The token limit charges one unit per UTF-8 byte as a conservative bound for byte-level tokenizers. JSON metadata is outside both budgets. Check `truncated` before relying on an excerpt.
- `DECISIONS.md` keeps one current entry per case-insensitive topic. Provide a source anchor, a session ID, or both. Choose `Decided`, `Deferred` or `Rejected`. Filter by `--status`, `--topic` or `--session`.
- Run `context-baton redact --preview` on stdin to see only rule names and hit counts. Writes redact first or reject with `--secret-policy block`. Put one **exact synthetic fixture** per line in `.context-baton/redact.ignore`. Blank lines and lines beginning with `#` are ignored. A scoped file takes precedence. Entries are literal, never executable regular expressions. An allowed value remains visible in stored content.

### Checking and transferring ownership

1. Run `context-baton baton verify`. An unexpected remote, repository subpath or session blocks ownership changes. SSH and HTTPS origins normalize to host, non-default port and project path with credentials and the terminal `.git` removed. With no matching origin, a different common Git root is rejected.
2. A branch, HEAD or worktree change returns a recoverable warning with old and new values and exit code 2. Inspect it first. Run `context-baton baton reanchor` to accept the checkout or `context-baton baton verify --accept-branch-change` to accept just branch and HEAD changes. Use `--accept-worktree-move` for a move. Reanchoring checks the PRD hash, requires a clean tree by default and advances the generation. It cannot override a foreign identity.
3. Run `context-baton baton prepare --generation <n> --to-session <id> --input sections.json`. The default deadline is 900000 ms. Override it with `--timeout-ms`. Hand the returned baton ID, generation and PRD hash to the successor for `baton ack --session <id> --baton <baton> --generation <n> --prd-hash <hash>`.
4. Status, prepare and ack detect expiry under the task lock. A late ack fails. If launch fails, run `context-baton abort-handoff` immediately. It releases the pending files and reports uncommitted changes without reverting work, deleting a session or overwriting `CURRENT.md`. Inspect those changes before retrying.

### Relay measurements

`context-baton stress` runs 20 real prepare/ack cycles in an isolated temporary Git fixture. It compares the original constraints and PRD bytes after each transfer, counts completed archive pairs and checks recovery from deliberate corruption. The rolling archive retains the latest eight full pairs. Older session IDs, successor links and snapshot digests stay in `sessions.json` to prevent reuse. This registry and the transcript grow with history.

Latency covers prepare and ack. Average storage overhead is the change in total state bytes divided by the number of transfers, including registry growth. Verification and fault injection run outside the latency measurement.
