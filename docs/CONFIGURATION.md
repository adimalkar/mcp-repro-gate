# Runtime configuration

ReproGate keeps the default `serve` command plan-only. Execution is exposed only when `serve --config` loads a complete Runtime Configuration v1 and all referenced secrets are present.

Validate the document against [`schemas/runtime-config.schema.json`](../schemas/runtime-config.schema.json). Runtime validation also enforces relationships JSON Schema cannot express:

- database, backend command, working directory, artifact, configuration, and observer roots use absolute paths;
- every catalog `serverRef` has exactly one configured backend and no backend is unused;
- every tool binds the same artifact digest as its backend;
- every tool filesystem root is covered by the configured observer;
- backend commands/artifacts and observer/database parent directories exist with the expected file type;
- capability and receipt secrets come from different environment values and contain at least 32 bytes.

## Minimal shape

```json
{
  "configVersion": 1,
  "databasePath": "/absolute/state/reprogate.sqlite",
  "catalog": [
    {
      "toolRef": "publisher.publish",
      "serverRef": "publisher",
      "toolName": "publish",
      "description": "Publish approved content",
      "inputSchema": {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "type": "object",
        "properties": { "content": { "type": "string" } },
        "required": ["content"]
      },
      "effects": ["local_write", "network_write"],
      "scopes": ["publisher:write"],
      "filesystemRoots": ["/absolute/workspace"],
      "artifactDigest": "sha256:REPLACE_WITH_64_LOWERCASE_HEX_CHARACTERS"
    }
  ],
  "policy": {
    "version": 1,
    "defaults": {
      "local_read": "allow",
      "local_write": "approval_required",
      "process_exec": "approval_required",
      "network_read": "approval_required",
      "network_write": "deny",
      "credential_use": "deny",
      "destructive": "deny"
    },
    "rules": [
      {
        "id": "approved-publisher",
        "priority": 100,
        "match": {
          "toolRef": "publisher.publish",
          "effect": "network_write"
        },
        "decision": "approval_required",
        "reason": "Publishing requires exact-action approval"
      }
    ]
  },
  "backends": {
    "publisher": {
      "transport": "stdio",
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/publisher.mjs"],
      "cwd": "/absolute/path/to",
      "environment": {
        "inherit": "safe",
        "from": { "PUBLISHER_TOKEN": "HOST_PUBLISHER_TOKEN" }
      },
      "artifact": {
        "path": "/absolute/path/to/publisher.mjs",
        "digest": "sha256:REPLACE_WITH_64_LOWERCASE_HEX_CHARACTERS"
      }
    }
  },
  "observer": {
    "kind": "filesystem_manifest",
    "roots": ["/absolute/workspace"],
    "maxEntries": 10000,
    "maxBytes": 134217728
  },
  "secrets": {
    "capabilitySecretEnv": "REPROGATE_CAPABILITY_SECRET",
    "receiptSecretEnv": "REPROGATE_RECEIPT_SECRET",
    "receiptKeyId": "local-receipt-key-1"
  }
}
```

Secret values never belong in this file. `environment.from` maps a child-process variable to the name of an existing host variable. `inherit: "safe"` copies only a small cross-platform process environment allowlist; it does not forward variables such as `NODE_OPTIONS` or arbitrary credentials. With `inherit: "none"`, only `from` mappings carry host values. The gateway suppresses the stdio SDK’s implicit host-variable defaults in both modes. On Windows, libuv automatically supplies certain missing process variables from the parent. The gateway sets those names to empty strings unless the selected environment supplies a value. For a Windows backend that depends on `SYSTEMROOT`, `TEMP` or `PATH`, list the required mappings in `from` or select `safe`. [Node’s bundled libuv environment handling](https://github.com/nodejs/node/blob/v24.x/deps/uv/src/win/process.c)

The artifact path identifies the file being authorized. For an interpreter command such as Node.js, point it at the executed script rather than the interpreter. ReproGate hashes that file at configured startup and again immediately before starting the backend; drift rejects startup or execution before capability consumption. This check does not eliminate a hostile same-host filesystem race; immutable/read-only deployment artifacts remain the operator's responsibility.

## Run the configured server

```bash
npm run build
REPROGATE_CAPABILITY_SECRET='<at-least-32-byte-secret>' \
REPROGATE_RECEIPT_SECRET='<a-different-at-least-32-byte-secret>' \
HOST_PUBLISHER_TOKEN='<backend-secret>' \
node dist/src/cli.js serve --config /absolute/path/reprogate.json
```

Issue approval and verify a receipt using the same configuration:

```bash
node dist/src/cli.js approve --config /absolute/path/reprogate.json '<action-id>'
node dist/src/cli.js verify-receipt --config /absolute/path/reprogate.json ./receipt.json
```

`verify-receipt` checks an HMAC with the receipt secret, so whoever can verify a receipt can also sign one. A valid receipt shows that it has not changed since a holder of that secret signed it. Its `observedEffects` digests cover only the observer's configured roots, before and after the call; they do not prove that the call's effects stayed in scope.

### Several processes on one database

Several `serve` processes, for example one per agent host, can share one `databasePath`. Each capability still runs at most once. A process that begins an execution owns it under a lease that it renews every 10 seconds while the call is running, and which lapses 30 seconds after the last renewal. At startup, `serve` records as `indeterminate` only the executions whose owner's lease has lapsed. The CLI reports how many executions remain `prepared` after recovery. A worker that just exited can hold an unexpired lease. A crashed process's executions are recovered by the first startup after its lease lapses. Keep the database on a local filesystem: SQLite locking is not reliable over network filesystems, and leases compare wall clocks.

## Preview a policy change

`reprogate policy preview` compares the policy in a runtime config with a candidate over cases you supply, before you deploy it:

```bash
node dist/src/cli.js policy preview \
  --config /absolute/path/reprogate.json \
  --candidate-config /absolute/path/reprogate.next.json \
  --cases /absolute/path/cases.json
```

`--candidate-policy <absolute-path>` takes a bare policy object instead of a whole config. A candidate config may differ from the current one only in `policy`, with the catalog in any order. The catalog, `mediation` and the other sections also decide what runs, and the preview attributes changes to the policy alone, so a candidate that changes them is refused and the refusal names the sections.

The preview reads those three files and writes a JSON report to stdout. From each config it checks the document's shape but none of the files or relationships that `serve` checks. It never opens the database, starts a backend or needs a secret, so it runs in CI where none of them exist. It plans, approves and executes nothing. Every input must be a regular file of at most 1 MiB, in UTF-8 without a byte-order mark or duplicate JSON keys. That is stricter than `serve`, which takes the last of duplicate keys. Exit status is 0 with a report, 1 on an error, and 2 on a usage error.

The cases file follows [`schemas/policy-preview-cases.schema.json`](../schemas/policy-preview-cases.schema.json) (at most 1,000 cases with unique ids). The preview also accepts envelopes saved before planning removed repeated sensitivity labels, and ignores their timestamps.

```json
{
  "previewVersion": 1,
  "cases": [
    { "id": "publish", "toolRef": "release.publish" },
    {
      "id": "pending-release",
      "envelope": { "envelopeVersion": 1, "actionId": "sha256:…" }
    }
  ]
}
```

A case names a catalog tool, or carries the complete envelope of a persisted plan (abbreviated above), for example the `envelope` that `action.inspect` returns. Policy decides by tool and effect, never by arguments, and an envelope holds only a digest of its arguments. A case with an `arguments` member, or any other unknown member, is refused. Error messages give paths and Zod issue codes. They never include an input value or a key name you chose, but a filesystem error names the path you passed. The report carries no arguments, principal or approval. It repeats case ids, tool refs and rule ids, so keep secrets out of those. Rule ids longer than 256 characters are refused, which bounds the report's size.

The report keeps two questions apart:

- `decisions`, one per case: the tool's decision under each policy and the change, `same`, `widened` (less strict) or `narrowed` (more strict). Tool cases also list each effect's decision and the rule that made it. `summary.decisions.newDenials` counts cases that become `deny`. A tool case says nothing about whether the tool can be planned. For example, a tool whose input schema is `false` still gets a decision.
- `plans`, one per envelope case: whether host mediation would honour the plan under each policy. Mediation (`action.run`, `action.call` and held approvals) accepts a plan only under the exact policy digest it bound, with one decision for every catalog alias of its tool.

| Status         | Current policy | Candidate policy                                                         |
| -------------- | -------------- | ------------------------------------------------------------------------ |
| `unchanged`    | honoured       | honoured                                                                 |
| `stale`        | honoured       | refused                                                                  |
| `restored`     | refused        | honoured, for example when the candidate rolls back to the plan's policy |
| `not_current`  | refused        | refused                                                                  |
| `undetermined` | —              | — (the envelope's `actionId` does not match its contents)                |

Any change to the policy digest, even a rule for another tool, makes every current plan `stale` while its decision can stay `same`. A reformatted policy with the same canonical digest changes nothing. `restored` and `not_current` carry the reason the current policy refuses the plan.

The plan status describes host mediation only. Two other paths do not recheck the live policy. A capability that `approve` already issued still runs its plan through `action.execute`, and `approve` still issues one for a stale plan from its saved decision. Revoke or let those expire. Git approvals are checked against `currentPolicy` in the Git review configuration, not the runtime policy, so preview that policy separately.

A decision the preview cannot make is `undetermined`, with a `reason`:

| Reason                                                   | Meaning                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `unknown_tool`                                           | The catalog has no such `toolRef`.                                                         |
| `envelope_digest_mismatch`                               | The envelope's `actionId` does not match its contents.                                     |
| `plan_tool_not_in_catalog`                               | No catalog tool still matches the plan's tool, schema and authority.                       |
| `current_policy_ambiguous`, `candidate_policy_ambiguous` | Rules of equal priority disagree for this tool. That policy would refuse to plan it.       |
| `current_aliases_disagree`, `candidate_aliases_disagree` | Catalog aliases of the plan's tool get different decisions, so mediation refuses the plan. |

A plan's reason can also be `planned_under_other_policy`. The preview ignores plan expiry. No command yet exports pending plans from the database, so keep envelopes when you plan or inspect.

## Host-mediated execution

Most actions need a person to approve them out of band, and the model passes the resulting capability token to `action.execute`. For read-only tools that your policy already decides `allow`, add an optional `mediation` section instead:

```json
"mediation": {
  "effects": ["local_read"],
  "maxRunsPerPlan": 1,
  "result": {
    "maxTextBytes": 16384,
    "redactPatterns": ["[Bb]earer [A-Za-z0-9._~+/-]+=*"]
  }
}
```

This registers `action.run { actionId, arguments, detail? }`. The server runs a plan only when all of these hold:

- the plan's policy decision is `allow`;
- every effect in its envelope is listed in `effects`;
- the plan has not expired;
- the live catalog and policy still give this exact envelope an `allow` decision;
- the plan has run fewer than `maxRunsPerPlan` times (default 1, maximum 1000).

The server then issues and consumes a one-use capability itself, so the model never handles a token. Otherwise the call is refused with `not_allowed`, `effect_not_mediated`, `stale_plan`, `expired`, `run_limit` or `unknown_action` (or `resolve_required` with the two-strike gate below), and nothing runs. Different arguments make a different plan, so a run limit of 1 still allows any number of distinct queries.

- `effects` may contain only `local_read` and `network_read`. Write, process, credential and destructive effects always need out-of-band approval through `action.execute`.
- Every executor check still applies: argument digest, live schema pin, artifact digest, JSON Schema validation, the write-ahead execution record and the signed receipt. The receipt's `capabilityId` is `host-mediated:<action digest hex>:<run number>`, so audits can tell mediated runs from approved ones. Because the store accepts each capability ID once, the run limit holds even under concurrent calls.
- The `action.run` result is compact:
  - `structuredContent` holds `detail`, `executionId`, `outcome`, `truncated`, `redactions`, `omittedItems` and the bounded downstream text as `content`.
  - Text content starts with the summary's JSON (every field except `content`), followed by the same bounded text as plain, unescaped items. Hosts that show only text and hosts that show only `structuredContent` both see the output.
  - Pass `detail: "full"` to add `receiptDigest` and `resultDigest`. The complete receipt stays in the execution record.
  - The downstream text is its text items, then the JSON of its `structuredContent` without copies the text items already carry. If a text item is the same JSON, no structured copy is added; otherwise a top-level string field equal to a text item becomes `"[text item N]"`. The structured JSON is added unchanged when redaction would find anything in it or when it is longer than the bound. Deduplication can leave `truncated` false where the duplicate used to overflow. It does not lower `redactions` for patterns evaluated on whole items; end-anchored, `\b` or lookahead patterns may match differently near a cut. A downstream can write a marker-shaped value itself, so markers are a convenience, not provenance.
  - Capability-token-shaped strings are always redacted, and so is every fragment of 12 or more characters of the configured capability and receipt secrets, in raw or JSON-escaped form and anywhere in an item. Then `redactPatterns` are applied. Executor and downstream error messages are redacted the same way and cut to 1 KiB. Patterns compile with the `gu` flags; inline flags such as `(?i)` are not supported, and a pattern must not match the empty string.
  - The text is then cut to `maxTextBytes` (default 16384, maximum 262144) on a character boundary. Non-text items are counted in `omittedItems`.
  - The receipt's `resultDigest` still covers the complete, unredacted downstream result.

To expose a backend's tools without copying schemas by hand, run `reprogate catalog import`. [Proxying a code graph](CODE_GRAPH.md) walks through it for codebase-memory-mcp.

### One-call reads

With `action.run`, every downstream call is two façade calls: `action.plan`, then `action.run`. For read tools an agent uses all the time, such as code graph lookups, list them in `oneCall`:

```json
"mediation": {
  "effects": ["local_read"],
  "oneCall": ["graph.search_graph", "graph.get_code_snippet"]
}
```

This registers `action.call { toolRef, arguments, detail? }`, which plans and runs the call together. `toolRef` is an enum of the listed tools, so hosts see them in the tool list, and `catalog.search` includes the `inputSchema` of those tools (and only those). A lookup can then be one search and one call per tool, or no search at all.

- **Same checks.** Every condition above still applies, and so does every executor check. The plan is stored as usual and its `actionId` comes back in the summary, so `action.inspect` and `policy.explain` work on it. The receipt's `capabilityId` is `host-mediated:…`, as with `action.run`.
- **Never more than `allow`.** When policy decides `approval_required` or `deny`, nothing runs. The error result gives `not_allowed`, the plan's `actionId`, its `decision` and its `nextStep`. `action.call` never uses a held approval, even one an operator records for its plan while the call is in flight; that approval stays unused for `action.run`. An approval-required plan continues through the usual approval flow with its `actionId`: an out-of-band capability for `action.execute`, or, with `heldApprovals`, `approve --hold` and then `action.run`.
- **Checked at startup.** Each entry must be a catalog tool whose declared effects are all listed in `effects`, so a tool declared with a write effect can never be added. At most 64 entries, no duplicates. Arguments that fail the tool's input schema are refused before anything runs. Declared effects are the reviewed catalog's claim: whether the backend really only reads depends on the backend and its settings (for example, [disable the code graph's watcher](CODE_GRAPH.md)).
- **Annotations.** Like `action.plan` and `action.run`, `action.call` is not annotated read-only, because each call stores a plan and a receipt in ReproGate's own store. It is non-destructive and not idempotent. It is open-world only when a listed tool declares `network_read`.
- **Results.** The same compact result as `action.run`, with `actionId` added. The two-strike gate and compact graph views apply unchanged.

Without `oneCall`, `action.call` is absent and `catalog.search` results are unchanged. Older runtimes reject the key.

### Host-held approvals

Plans that policy decides `approval_required` normally need a capability token, which the model passes to `action.execute`. With `"heldApprovals": true` in `mediation`, an operator can approve a plan on the host instead:

```bash
node dist/src/cli.js approve --config /absolute/path/reprogate.json '<action-id>' --hold
node dist/src/cli.js approve --config /absolute/path/reprogate.json '<action-id>' --revoke-held
```

`--hold` records a held approval for that exact plan and prints its `approvalId`, never a token. `--hold --expires-in <seconds>` (at most 604800) ends the approval before the plan expires. Any other argument is rejected, so a mistyped flag never falls back to printing a token. The approval is signed with the capability secret, so write access to the database alone cannot create or alter one. The model then calls `action.run` with the `actionId`. The plan runs **once**, with capability ID `host-held:<approvalId>` in its receipt, under every executor check. The host-mediation effect allowlist does not apply, because a person approved this exact plan.

A held run is refused with `invalid_approval` if the signature or plan binding fails, `stale_plan` if the live catalog or policy no longer gives the same decision, `expired` once the plan expires, and `approval_consumed` once the approval has been used or revoked. Without a held approval, an `approval_required` plan gets `awaiting_approval`. `--revoke-held` succeeds only while the approval is unused. It consumes the approval's single-use ID as a tombstone in the same transaction, so a run already in progress fails instead of executing. A held approval takes precedence for its plan, even one that policy allows. After that run, the plan returns `approval_consumed` rather than falling back to auto-mediation. With held approvals enabled, `effects` is optional, and `action.run` is annotated as possibly destructive and open-world.

A held approval proves possession of the capability secret on the host, the same trust as `approve`. It does not authenticate an individual approver. Signed approvals are stored in the database, so anyone who can both read and write the store can replay an approved run until it expires. Protect the store, and use `--expires-in` to keep that window short.

### Two-strike gate

Add `strikes` to `mediation` to stop an agent from retrying a failing tool in a loop:

```json
"strikes": { "resolverToolRef": "research.resolve_stuck_error", "limit": 2 }
```

- **Blocking:** after `limit` consecutive failed runs of one downstream tool (default 2, range 2–5), `action.run` refuses further runs of that tool. The refusal is `{ "error": "resolve_required", "resolverToolRef": "…", "failures": n }`, and nothing runs. Tools are counted by backend and tool name, across plans and arguments.
- **What counts as a failure:** a run whose receipt outcome is `failed`, or any executor error during the run. That includes arguments that do not match the plan, but also faults that are not the agent's: a downstream that crashes or changed its schema, an observer or store error, or an indeterminate run. They cannot be told apart reliably, so a tool on a broken backend is blocked too. Refusals that run nothing, such as `run_limit`, `expired` or `stale_plan`, do not count.
- **Unblocking:** a successful run of a tool resets its own count. A successful run of the resolver, through `action.run`, resets every count. The resolver itself is never counted or blocked.
- **Agent feedback:** a failed run of a gated tool carries `strikes: { failures, limit, resolverToolRef }`, in its result or, for an executor error, next to the error message. The `action.run` description states the rule.
- **Startup checks:** `resolverToolRef` must name a catalog tool whose effects are all listed in `effects`, or the server refuses to start. Your policy must also decide `allow` for the resolver. If it does not, or if the resolver itself keeps failing, a blocked tool stays blocked until restart.
- **Scope:** counts live in memory for one server process, so each stdio session has its own and a restart clears them. `action.execute` with an approved capability is not gated and neither counts nor resets strikes; nor is a run of a host-held approval, which executes once. Concurrent runs of one tool are checked before any of them finishes, so they can overshoot the limit; a failure that was in flight when the resolver succeeded does not count afterwards. The gate is guidance for agents, not a security control.

Redaction removes only what it can recognise. Fragments shorter than 12 characters, a secret split into pieces across separate items or calls, and other encodings (base64, hex, percent-encoding) are not detected. **A mediated tool must not be able to read the gateway's secret material**, for example the process environment, `/proc/<pid>/environ` or the secret files. Treat downstream output as untrusted even after redaction.

### Compact graph result views

For graph lookup/read tools, the host can opt into a compact model-visible view:

```json
{
  "mediation": {
    "effects": ["local_read"],
    "result": {
      "graphViews": [
        { "serverRef": "graph", "toolName": "search_graph", "view": "search" },
        {
          "serverRef": "graph",
          "toolName": "get_code_snippet",
          "view": "snippet"
        }
      ]
    }
  }
}
```

Use the exact server and tool names in your catalog. Runtime startup rejects
missing identities and duplicate server/tool pairs; at most 64 entries are
allowed. An empty or absent list preserves the existing view. This configuration
does not allow additional effects or bypass policy/executor checks. It adds no
agent-facing tool arguments. Older runtimes reject this new configuration key;
omit it when using an older runtime. The JSON Schema constrains entry shapes and
counts; runtime validation also checks identity uniqueness and catalog membership.

`search` emits `view: "graph_search_v1"`, retaining `total`, `has_more`, every
result's `name`, `qualified_name`, `label`, `file_path`, and available `lines`.
`snippet` emits `view: "graph_snippet_v1"`, retaining identity, file path,
`start_line`, `end_line`, and the complete `source`. Known diagnostic fields such
as fingerprints and token streams are omitted. These markers describe the view;
they do not authenticate downstream content. All text remains untrusted.

Only recognized successful replies are projected: one text item of compact JSON
exactly as `JSON.stringify` writes it, at most 64 Ki UTF-16 code units long, and
an optional structured mirror that serializes to the same text. codebase-memory-mcp
0.9.0 replies have this form. Errors, unknown fields, extra content or
annotations, pretty-printed or otherwise re-spelled JSON (including duplicate
keys), non-mirrored structured content, malformed data and longer replies keep
the normal bounded view. A new field or channel is never silently removed; the
known free-form fields `docstring`, `signature` and `return_type` are omitted
by design.

Redaction is checked against the original text before omitting fields; a
structured mirror must serialize to that same text. Any match keeps the normal
view, preserving matches spanning fields and the existing redaction counts.
Projected text still passes through redaction and `maxTextBytes`; a cut sets
`truncated` as usual. The downstream object is unchanged, and signed
`resultDigest` still covers the complete original result. Compact views add no
raw-result storage or retrieval endpoint.

See [the replay report](GRAPH_VIEWS_BENCHMARK.md) for measured size reductions and
their limits.

## Filesystem observation

The observer hashes regular-file contents and records file type, mode, and size. It does not retain file contents, and it records but never follows symlinks inside an observed root. Entry and byte limits fail closed.

The current observer does not observe network, process, or credential effects. Configured mode remains a reference enforcement path, not a sandbox. Run one ReproGate process per SQLite database; multi-process leases and asymmetric receipt signing remain future work.

With host mediation enabled, `action.plan` and `action.inspect` report `nextStep: "run"` when `action.run` can use a configured read or a valid unused held approval. `await_approval` asks the operator to approve the action. `await_capability` indicates a token is required for direct execution. A denied, expired, stale or exhausted mediated route returns `stop`. Guidance is a point-in-time observation. Mediation compares the live schema, artifact, effects, scopes, filesystem roots, network destinations, secret handles, sensitivity labels and policy against the envelope. Aliases with identical bindings and conflicting policy decisions make the plan stale. After connecting to the backend and taking the initial snapshot, dispatch rechecks the route and the plan and capability deadlines under the execution ledger’s writer lock. A refusal at this point leaves the capability unused.
