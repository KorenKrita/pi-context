# pi-context (ACM v2)

Agentic Context Management (ACM v2) time-tree extension for [Pi](https://github.com/badlogic/pi-mono).

Treats a conversation as an append-only tree of time rather than a linear log. Every departed trail remains intact in the session `.jsonl` file; crossing reshapes conversation memory only and never rolls back files, processes, or external state.

## 5 Primitives

Exposed as standard Pi tools and mapped to `acm.*` when paired with `pi-codemode`'s declarative `toolAdapters`:

| Pi tool | `codemode` call | Role |
|---|---|---|
| `acm_tree` | `acm.tree()` | Map all branches, tips (`L<n>`), fork points, effective entry/turn/token counts, and return origins. |
| `acm_path` | `acm.path(opts?)` | Walk causal `parentId` ancestry (`view: "nodes"` default or compact `view: "turns"`). |
| `acm_read` | `acm.read(ref, opts?)` | Read verbatim text and attached images from any `L<n>` (line paging + `maxChars`/`charOffset`, `maxChars: 0` for unlimited). |
| `acm_search` | `acm.search(query, opts?)` | Search active and archived branches (`scope`, `regex`, `role`, `limit`), returning `{ query, scope, count, hits }`. |
| `acm_graft` | `await acm.graft(to, payload, { clearVm? }?)` | Graft onto `"root"`, `"before_current_turn"`, or any safe `L<n>` with a string or ordered `[{ ref }, { range: [start, end] }, { text, refs? }]` payload (supports `"current_user"` and range `"leaf"`). |

## Key Properties

- **Unified `L<n>` coordinates**: 1-indexed `.jsonl` line numbers for display/input, backed by durable `(sessionId, entryId, line)` persistence on disk with strict `/fork` and branch-local `context_edit(null)` enforcement.
- **No auto-folding**: Projects ephemeral, never-persisted `<acm_view>` terrain mirrors at new user turns (after prior tool activity) and sparse mid-turn tool-loop checkpoints (at least 4 steps apart; triggered by `min(60k, max(20k, 12% window))` net growth, 10-step fallback, or first fog-zone crossing, with physical-limit proximity exempt from the step floor) featuring step-level current-turn breakdown.
- **Thin `pi-codemode` integration**: `branch_summary.details` writes `preserveVm: !clearVm` and `handedOffPageIds`; no private event buses.

## Verification

```bash
bun run verify
```