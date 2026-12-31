/** Host handoff contract v0.1: pure v2 transitions, independent of v1.x storage and CLI. */
const schemaDefinitions = {
  "get_session_bindingInput": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": [
      "session_id"
    ],
    "additionalProperties": false,
    "properties": {
      "session_id": {
        "type": "string",
        "minLength": 1
      }
    }
  },
  "get_session_bindingOutput": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": [
      "ok",
      "session_id",
      "lifecycle",
      "activity",
      "generation",
      "binding",
      "git"
    ],
    "additionalProperties": false,
    "properties": {
      "ok": {
        "const": true
      },
      "session_id": {
        "type": "string",
        "minLength": 1
      },
      "lifecycle": {
        "type": "string",
        "enum": [
          "active",
          "superseded"
        ]
      },
      "activity": {
        "type": "string",
        "enum": [
          "idle",
          "busy",
          "waiting_user",
          "error"
        ]
      },
      "generation": {
        "type": "integer",
        "minimum": 1
      },
      "superseded_by": {
        "type": [
          "object",
          "null"
        ],
        "required": [
          "session_id",
          "baton_id",
          "generation"
        ],
        "additionalProperties": false,
        "properties": {
          "session_id": {
            "type": "string",
            "minLength": 1
          },
          "baton_id": {
            "type": "string",
            "minLength": 1
          },
          "generation": {
            "type": "integer",
            "minimum": 2
          }
        }
      },
      "binding": {
        "type": "object",
        "required": [
          "repo_root",
          "worktree",
          "branch",
          "session_id"
        ],
        "additionalProperties": false,
        "properties": {
          "repo_root": {
            "type": "string",
            "minLength": 1
          },
          "worktree": {
            "type": "string",
            "minLength": 1
          },
          "branch": {
            "type": "string",
            "minLength": 1
          },
          "session_id": {
            "type": "string",
            "minLength": 1
          }
        }
      },
      "git": {
        "type": "object",
        "required": [
          "head_sha",
          "is_clean",
          "dirty_count"
        ],
        "additionalProperties": false,
        "properties": {
          "head_sha": {
            "type": [
              "string",
              "null"
            ]
          },
          "is_clean": {
            "type": "boolean"
          },
          "dirty_count": {
            "type": "integer",
            "minimum": 0
          }
        }
      }
    }
  },
  "export_user_turnsInput": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": [
      "session_id"
    ],
    "additionalProperties": false,
    "properties": {
      "session_id": {
        "type": "string",
        "minLength": 1
      },
      "after_turn_id": {
        "type": [
          "string",
          "null"
        ]
      },
      "limit": {
        "type": "integer",
        "minimum": 1,
        "maximum": 500,
        "default": 100
      },
      "redact_secrets": {
        "type": "boolean",
        "default": true
      }
    }
  },
  "export_user_turnsOutput": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": [
      "ok",
      "session_id",
      "turns",
      "next_cursor",
      "has_more"
    ],
    "additionalProperties": false,
    "properties": {
      "ok": {
        "const": true
      },
      "session_id": {
        "type": "string",
        "minLength": 1
      },
      "turns": {
        "type": "array",
        "items": {
          "type": "object",
          "required": [
            "turn_id",
            "index",
            "created_at",
            "text"
          ],
          "additionalProperties": false,
          "properties": {
            "turn_id": {
              "type": "string",
              "minLength": 1
            },
            "index": {
              "type": "integer",
              "minimum": 0
            },
            "created_at": {
              "type": "string",
              "format": "date-time"
            },
            "text": {
              "type": "string"
            }
          }
        }
      },
      "next_cursor": {
        "type": [
          "string",
          "null"
        ]
      },
      "has_more": {
        "type": "boolean"
      }
    }
  },
  "handoff_prepareInput": {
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
      "from_session_id": {
        "type": "string",
        "minLength": 1
      },
      "to_session_id": {
        "type": "string",
        "minLength": 1
      },
      "baton_id": {
        "type": "string",
        "minLength": 1
      },
      "expected_generation": {
        "type": "integer",
        "minimum": 1
      },
      "artifact_sha256": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "require_clean_worktree": {
        "type": "boolean",
        "default": true
      },
      "replace_pending": {
        "type": "boolean",
        "default": false
      },
      "binding": {
        "type": "object",
        "required": [
          "repo_root",
          "worktree",
          "branch",
          "session_id"
        ],
        "additionalProperties": false,
        "properties": {
          "repo_root": {
            "type": "string",
            "minLength": 1
          },
          "worktree": {
            "type": "string",
            "minLength": 1
          },
          "branch": {
            "type": "string",
            "minLength": 1
          },
          "session_id": {
            "type": "string",
            "minLength": 1
          }
        }
      }
    }
  },
  "handoff_prepareOutput": {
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
      "ok": {
        "const": true
      },
      "phase": {
        "const": "prepared"
      },
      "active_session_id": {
        "type": "string",
        "minLength": 1
      },
      "pending_baton_id": {
        "type": "string",
        "minLength": 1
      },
      "next_generation": {
        "type": "integer",
        "minimum": 2
      },
      "artifact_sha256": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "prepared_at": {
        "type": "string",
        "format": "date-time"
      }
    }
  },
  "handoff_ackInput": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": [
      "to_session_id",
      "baton_id",
      "generation",
      "artifact_sha256",
      "binding"
    ],
    "additionalProperties": false,
    "properties": {
      "to_session_id": {
        "type": "string",
        "minLength": 1
      },
      "baton_id": {
        "type": "string",
        "minLength": 1
      },
      "generation": {
        "type": "integer",
        "minimum": 2
      },
      "artifact_sha256": {
        "type": "string",
        "pattern": "^[a-f0-9]{64}$"
      },
      "require_clean_worktree": {
        "type": "boolean",
        "default": true
      },
      "binding": {
        "type": "object",
        "required": [
          "repo_root",
          "worktree",
          "branch",
          "session_id"
        ],
        "additionalProperties": false,
        "properties": {
          "repo_root": {
            "type": "string",
            "minLength": 1
          },
          "worktree": {
            "type": "string",
            "minLength": 1
          },
          "branch": {
            "type": "string",
            "minLength": 1
          },
          "session_id": {
            "type": "string",
            "minLength": 1
          }
        }
      }
    }
  },
  "handoff_ackOutput": {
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
      "ok": {
        "const": true
      },
      "phase": {
        "const": "acked"
      },
      "active_session_id": {
        "type": "string",
        "minLength": 1
      },
      "baton_id": {
        "type": "string",
        "minLength": 1
      },
      "generation": {
        "type": "integer",
        "minimum": 2
      },
      "superseded_session": {
        "type": "object",
        "required": [
          "session_id",
          "lifecycle",
          "superseded_by"
        ],
        "additionalProperties": false,
        "properties": {
          "session_id": {
            "type": "string",
            "minLength": 1
          },
          "lifecycle": {
            "const": "superseded"
          },
          "superseded_by": {
            "type": "object",
            "required": [
              "session_id",
              "baton_id",
              "generation"
            ],
            "additionalProperties": false,
            "properties": {
              "session_id": {
                "type": "string",
                "minLength": 1
              },
              "baton_id": {
                "type": "string",
                "minLength": 1
              },
              "generation": {
                "type": "integer",
                "minimum": 2
              }
            }
          }
        }
      },
      "committed_at": {
        "type": "string",
        "format": "date-time"
      }
    }
  },
  "error": {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "type": "object",
    "required": [
      "ok",
      "code",
      "message"
    ],
    "additionalProperties": false,
    "properties": {
      "ok": {
        "const": false
      },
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
      "message": {
        "type": "string",
        "minLength": 1
      },
      "details": {
        "type": "object"
      }
    }
  }
};

function deepFreeze(value) {
  for (const child of Object.values(value)) if (child && typeof child === "object") deepFreeze(child);
  return Object.freeze(value);
}

export const schemas = deepFreeze(schemaDefinitions);

const record = (value) => value !== null && typeof value === "object" &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function validate(schema, value, location) {
  if (schema.type) {
    const kinds = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = (kind) => kind === "null" ? value === null
      : kind === "object" ? record(value)
      : kind === "array" ? Array.isArray(value)
      : kind === "integer" ? Number.isSafeInteger(value)
      : kind === "string" ? typeof value === "string"
      : kind === "boolean" ? typeof value === "boolean" : false;
    if (!kinds.some(matches)) return `${location} must be ${kinds.join(" or ")}`;
  }
  if (schema.const !== undefined && value !== schema.const) return `${location} must equal ${schema.const}`;
  if (schema.enum && !schema.enum.includes(value)) return `${location} has an unsupported value`;
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${location} is too short`;
    if (schema.pattern && !(new RegExp(schema.pattern, "u")).test(value)) return `${location} has an invalid format`;
    if (schema.format === "date-time" && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
      !Number.isFinite(Date.parse(value)))) return `${location} must be a date-time`;
  }
  if (Number.isSafeInteger(value)) {
    if (schema.minimum !== undefined && value < schema.minimum) return `${location} is too small`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${location} is too large`;
  }
  if (record(value)) {
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) return `${location}.${key} is required`;
    }
    for (const [key, child] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties || {}, key)) {
        if (schema.additionalProperties === false) return `${location}.${key} is not allowed`;
        if (record(schema.additionalProperties)) {
          const failure = validate(schema.additionalProperties, child, `${location}.${key}`);
          if (failure) return failure;
        }
      } else {
        const failure = validate(schema.properties[key], child, `${location}.${key}`);
        if (failure) return failure;
      }
    }
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const failure = validate(schema.items, value[i], `${location}[${i}]`);
      if (failure) return failure;
    }
  }
  return null;
}

const error = (code, message) => ({ ok: false, code, message });

/** Validate exactly the four host primitive input shapes (no coercion or extra keys). */
export function validateInput(primitive, input) {
  const schema = schemas[`${primitive}Input`];
  if (!schema) return error("INVALID_ARGUMENT", "Unknown host primitive");
  const failure = validate(schema, input, "input");
  return failure ? error("INVALID_ARGUMENT", failure) : { ok: true };
}

const bindingSchema = schemas.handoff_prepareInput.properties.binding;
const sessionSchema = {
  type: "object", required: ["session_id", "lifecycle", "activity", "generation", "binding", "git"],
  additionalProperties: false, properties: {
    session_id: { type: "string", minLength: 1 },
    lifecycle: { type: "string", enum: ["active", "superseded"] },
    activity: { type: "string", enum: ["idle", "busy", "waiting_user", "error"] },
    generation: { type: "integer", minimum: 1 }, binding: bindingSchema,
    git: schemas.get_session_bindingOutput.properties.git,
    superseded_by: schemas.get_session_bindingOutput.properties.superseded_by,
  },
};
const pendingSchema = {
  type: "object", required: ["from_session_id", "to_session_id", "baton_id", "generation", "artifact_sha256", "prepared_at"],
  additionalProperties: false, properties: {
    from_session_id: { type: "string", minLength: 1 },
    to_session_id: { type: "string", minLength: 1 },
    baton_id: { type: "string", minLength: 1 },
    generation: { type: "integer", minimum: 2 },
    binding: bindingSchema,
    artifact_sha256: schemas.handoff_prepareInput.properties.artifact_sha256,
    prepared_at: { type: "string", format: "date-time" },
  },
};
const stateSchema = {
  type: "object", required: ["active_session_id", "sessions", "pending"],
  additionalProperties: false, properties: {
    active_session_id: { type: "string", minLength: 1 },
    sessions: { type: "object", additionalProperties: sessionSchema },
    pending: { ...pendingSchema, type: ["object", "null"] },
  },
};

function checkedState(state) {
  const invalid = validate(stateSchema, state, "state");
  if (invalid) return invalid;
  if (!Object.hasOwn(state.sessions, state.active_session_id) ||
      state.sessions[state.active_session_id].lifecycle !== "active") return "state has no active owner";
  for (const [id, session] of Object.entries(state.sessions)) {
    if (session.lifecycle === "active" && session.superseded_by) return "active session has a supersession record";
    if (id !== session.session_id || session.binding.session_id !== id ||
        session.git.is_clean !== (session.git.dirty_count === 0)) return "state session identity or git status is inconsistent";
  }
  if (state.pending && (state.pending.from_session_id !== state.active_session_id ||
      state.pending.to_session_id === state.pending.from_session_id ||
      state.pending.generation !== state.sessions[state.active_session_id].generation + 1)) {
    return "state pending handoff is inconsistent with active owner";
  }
  return null;
}

function failed(state, code, message) { return { state, response: error(code, message) }; }
const sameRepo = (a, b) => ["repo_root", "worktree", "branch"].every((key) => a[key] === b[key]);
const sameBinding = (a, b) => sameRepo(a, b) && a.session_id === b.session_id;

/** Pure transition: caller persists the returned state atomically; time is supplied explicitly. */
export function prepare(state, input, preparedAt) {
  const invalid = validateInput("handoff_prepare", input);
  if (!invalid.ok) return { state, response: invalid };
  const badState = checkedState(state);
  if (badState) return failed(state, "INVALID_ARGUMENT", badState);
  const badTime = validate({ type: "string", format: "date-time" }, preparedAt, "preparedAt");
  if (badTime) return failed(state, "INVALID_ARGUMENT", badTime);
  const source = Object.hasOwn(state.sessions, input.from_session_id) ? state.sessions[input.from_session_id] : null;
  if (!source) return failed(state, "SESSION_NOT_FOUND", "Source session not found");
  if (source.lifecycle === "superseded") return failed(state, "SESSION_SUPERSEDED", "Source is superseded");
  if (state.active_session_id !== input.from_session_id) return failed(state, "SESSION_NOT_FOUND", "Source is not the active owner");
  if (source.activity !== "idle") return failed(state, "SESSION_NOT_IDLE", "Source must be idle");
  if (source.generation !== input.expected_generation || !Number.isSafeInteger(source.generation + 1)) return failed(state, "GENERATION_CONFLICT", "Source generation changed or overflowed");
  if (!sameBinding(source.binding, input.binding)) return failed(state, "FINGERPRINT_MISMATCH", "Source binding changed");
  if (input.require_clean_worktree !== false && !source.git.is_clean) return failed(state, "WORKTREE_DIRTY", "Source worktree is dirty");
  if (input.to_session_id === input.from_session_id) return failed(state, "INVALID_ARGUMENT", "Successor must differ from source");
  if (state.sessions[input.to_session_id]?.lifecycle === "superseded") return failed(state, "SESSION_SUPERSEDED", "Successor was already superseded");
  if (state.pending && input.replace_pending !== true) return failed(state, "HANDOFF_ALREADY_PENDING", "A handoff is pending");
  const next = structuredClone(state);
  next.pending = {
    from_session_id: input.from_session_id, to_session_id: input.to_session_id,
    baton_id: input.baton_id, generation: source.generation + 1,
    binding: { ...source.binding }, artifact_sha256: input.artifact_sha256, prepared_at: preparedAt,
  };
  return { state: next, response: {
    ok: true, phase: "prepared", active_session_id: input.from_session_id,
    pending_baton_id: input.baton_id, next_generation: next.pending.generation,
    artifact_sha256: input.artifact_sha256, prepared_at: preparedAt,
  } };
}

/** Pure atomic ownership transfer; the host must first register the observed successor. */
export function ack(state, input, committedAt, options = {}) {
  const invalid = validateInput("handoff_ack", input);
  if (!invalid.ok) return { state, response: invalid };
  const badState = checkedState(state);
  if (badState) return failed(state, "INVALID_ARGUMENT", badState);
  const badTime = validate({ type: "string", format: "date-time" }, committedAt, "committedAt");
  if (badTime) return failed(state, "INVALID_ARGUMENT", badTime);
  const pending = state.pending;
  if (!pending) return failed(state, "HANDOFF_PENDING_MISSING", "No handoff is pending");
  if (!record(options)) return failed(state, "INVALID_ARGUMENT", "Expected acknowledgement options");
  const { timeoutMs } = options;
  const prepared = Date.parse(pending.prepared_at);
  const committed = Date.parse(committedAt);
  if (committed < prepared) return failed(state, "INVALID_ARGUMENT", "Acknowledgement predates preparation");
  if (timeoutMs !== undefined) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(new Date(prepared + timeoutMs).getTime())) {
      return failed(state, "INVALID_ARGUMENT", "timeoutMs must be a positive integer with a valid deadline");
    }
    if (committed >= prepared + timeoutMs) return failed(state, "HANDOFF_TIMEOUT", "Pending handoff expired");
  }
  if (pending.to_session_id !== input.to_session_id || pending.baton_id !== input.baton_id ||
      pending.generation !== input.generation || pending.artifact_sha256 !== input.artifact_sha256) {
    return failed(state, "HANDOFF_ACK_MISMATCH", "Acknowledgement does not match pending handoff");
  }
  const successor = Object.hasOwn(state.sessions, input.to_session_id) ? state.sessions[input.to_session_id] : null;
  if (!successor) return failed(state, "SESSION_NOT_FOUND", "Successor session not found");
  if (successor.lifecycle === "superseded") return failed(state, "SESSION_SUPERSEDED", "Successor is superseded");
  if (successor.generation > pending.generation) return failed(state, "GENERATION_CONFLICT", "Successor generation is newer than the handoff");
  const source = state.sessions[pending.from_session_id];
  // Recheck both sides at commit time. The source may have resumed or dirtied its
  // worktree after prepare, and an errored successor must never become owner.
  if (source.activity !== "idle" || successor.activity === "error") {
    return failed(state, "SESSION_NOT_IDLE", "Source or successor is not healthy for handoff");
  }
  if (input.require_clean_worktree !== false && !source.git.is_clean) {
    return failed(state, "WORKTREE_DIRTY", "Source worktree is dirty");
  }
  if (!pending.binding || !sameBinding(source.binding, pending.binding) ||
      !sameBinding(successor.binding, input.binding) || !sameRepo(pending.binding, input.binding)) {
    return failed(state, "FINGERPRINT_MISMATCH", "Successor binding does not match the handoff repository");
  }
  if (input.require_clean_worktree !== false && !successor.git.is_clean) return failed(state, "WORKTREE_DIRTY", "Successor worktree is dirty");
  const next = structuredClone(state);
  const superseded_by = { session_id: input.to_session_id, baton_id: input.baton_id, generation: input.generation };
  next.sessions[pending.from_session_id].lifecycle = "superseded";
  next.sessions[pending.from_session_id].superseded_by = superseded_by;
  next.sessions[input.to_session_id].generation = input.generation;
  next.active_session_id = input.to_session_id;
  next.pending = null;
  return { state: next, response: {
    ok: true, phase: "acked", active_session_id: input.to_session_id, baton_id: input.baton_id,
    generation: input.generation,
    superseded_session: { session_id: pending.from_session_id, lifecycle: "superseded", superseded_by },
    committed_at: committedAt,
  } };
}
