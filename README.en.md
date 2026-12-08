# pi-context (ACM)

[简体中文](./README.md) | **English**

An **Agentic Context Management (ACM)** time-tree extension for [Pi](https://github.com/badlogic/pi-mono).

`pi-context` models a long conversation as an **append-only tree of time** instead of a linear log that swells until passive compaction flattens it. Every departed branch stays intact in the session `.jsonl` file, letting the agent shed spent scouting on its own judgment and carry only what turns the next decision — **preserving history, keeping prompt caches warm, and preventing host auto-compaction**.

---

## Why pi-context

In long coding and debugging sessions, context degrades long before the context window fills — spent tool traces crowd out the active decision:

- **Passive compaction arrives too late**: it triggers near the ceiling without task awareness, often flattening exact wording, constraints, or raw error frames.
- **Linear logs cling to dead ends**: once you investigate a false premise or take a side excursion, every subsequent turn pays for that noise.

`pi-context` hands context governance back to the agent through a minimal, composable set of time-tree primitives:

- **Move in every direction through time**:
  - **Shed in place**: fold mid-turn read-only scouting onto `"before_current_turn"` before editing.
  - **Rewind & branch**: step back to an earlier `L<n>` or `"root"`, clearing prior VM bindings by default (`preserveVm: false`) so stale variables never bias a fresh trial.
  - **Leap forward**: after a side excursion off an earlier fork pays off, jump forward onto a suspended main line's `L<n>` (`acm.tree()`) carrying only the insight.
  - **Synthesize**: harvest evidence from archived branches onto a clean `"root"`.
- **Mid-cell barrier crossing**: when paired with `pi-codemode`, `acm.graft` runs as a `kind: "barrier"` mid-cell control — post-barrier code continues in the same cell, with its output, effects, or errors committed on the new branch as an `acm:post_barrier` message (post-barrier errors never abort the graft).
- **No auto-folding — just a terrain mirror (`<acm_view>`)**: projects ephemeral, never-persisted `<acm_view>` viewports at turn boundaries (after prior tool activity) and sparse mid-turn checkpoints without rewriting committed messages or breaking prompt caches. Once physical window limits approach, it flags `HARD REDLINE` so the agent crosses before host compaction fires.
- **Unified `L<n>` coordinates with durable persistence**: human- and model-facing coordinates are 1-indexed `.jsonl` line numbers (`L2+`), backed on disk by `(sessionId, entryId, line)` with strict `context_edit(null)` redaction and cross-session `/fork` isolation.
- **Crossing reshapes memory, not reality**: files, processes, and external side effects remain in the present. When paired with `pi-codemode`, prior top-level VM bindings clear by default while `@pN` pages stay readable; pass `{ preserveVm: true }` to keep prior VM bindings alive across the crossing.

---

## Quick Start

### 1. Install

Install via Pi:

```bash
pi install git:github.com/KorenKrita/pi-context
```

Or clone and load directly from source:

```bash
git clone https://github.com/KorenKrita/pi-context.git
pi -e ./pi-context/src/index.ts
```

Once loaded, Pi registers the five `acm_*` tools, injects `<acm_core>` guidance into the system prompt, and surfaces ephemeral `<acm_view>` mirrors.

### 2. Pair with `pi-codemode` (Recommended)

When using `pi-codemode`, add the following declarative entries to `codemode.toolAdapters` in Pi's `settings.json` to expose the five tools under the `acm.*` namespace with `acm.graft` acting as a mid-cell barrier control:

```json
[
  { "tool": "acm_tree", "namespace": "acm", "method": "tree", "kind": "direct", "readOnly": true },
  { "tool": "acm_path", "namespace": "acm", "method": "path", "kind": "direct", "readOnly": true },
  { "tool": "acm_read", "namespace": "acm", "method": "read", "kind": "direct", "positionalArgs": ["ref"], "readOnly": true },
  { "tool": "acm_search", "namespace": "acm", "method": "search", "kind": "direct", "positionalArgs": ["query"], "readOnly": true },
  {
    "tool": "acm_graft",
    "namespace": "acm",
    "method": "graft",
    "kind": "barrier",
    "positionalArgs": ["to", "payload"],
    "stateDoc": "- await acm.graft(to, payload, { preserveVm? }?): mid-cell barrier control — commits branch graft at turn_end (if batch succeeds), clears prior VM bindings unless { preserveVm: true }, and continues post-barrier code in clean scope; see help(\"acm.graft\")"
  }
]
```

---

## Five Primitives

| Pi tool | `codemode` call | Purpose |
| :--- | :--- | :--- |
| `acm_tree` | `acm.tree()` | Map all branches, tips (`L<n>`), fork points, effective entry/turn/token counts, and `lastGraftOrigin`. |
| `acm_path` | `acm.path(opts?)` | Walk causal `parentId` ancestry (`view: "nodes"` default or compact `view: "turns"` with file/command effects and `@pN` pages). |
| `acm_read` | `acm.read(ref, opts?)` | Read verbatim text and attached images from any `L<n>` (line paging + `maxChars`/`charOffset`, `maxChars: 0` for unlimited). |
| `acm_search` | `acm.search(query, opts?)` | Search active and archived branches (`scope`, `regex`, `role`, `limit`), returning `{ query, scope, count, hits }`. |
| `acm_graft` | `await acm.graft(to, payload, { preserveVm? }?)` | Mid-cell barrier graft onto `"root"`, `"before_current_turn"`, or any safe `"L<n>"` with a string or ordered `[{ ref }, { range: [start, end] }, { text, refs? }]` payload (supports `"current_user"` and range `"leaf"`); clears prior VM bindings by default (`preserveVm: false`) and continues post-barrier code on the new branch. |

### Examples

**Shed mid-turn scouting and continue straight into the next phase in one cell**:

```js
await acm.graft("before_current_turn", [
  { text: "Phase 1 settled: bottleneck is regex backtracking in src/lexer.ts:88; repro passes.", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
const slice = await read("src/lexer.ts", { offset: 70, limit: 40 });
return slice;
```

**Preserve computed VM bindings across a crossing explicitly**:

```js
await acm.graft(
  "root",
  [
    { text: "Index built and held in VM bindings + @p1." },
    { ref: "current_user" },
  ],
  { preserveVm: true },
);
```

---

## Core Philosophy: The Tree of Time (`<acm_core>`)

`pi-context` relies as much on its minimal Dao guidance as on its tools. Below is the exact verbatim `ACM_DAO_GUIDANCE` injected into the model (defined in [`src/guidance.ts`](./src/guidance.ts)):

````markdown
## The Tree of Time

**Silence over noise. Impermanence over clinging. Lucidity over fog.** Release spent form to keep the essence.

Append-only tree (`L<n>`); departed branches endure intact. Fog has no felt signal — judge by the trail and cross whenever spent form eclipses what lies ahead, never waiting for the window to fill: shed in place (`"before_current_turn"`), rewind & branch (earlier `L<n>`), leap forward (`acm.tree()`), or synthesize at `"root"`.

**Carry the hinge.** Crossing yields `ancestry(to) + payload`. Keep only what turns the next decision: decisions bound to subject/scope/authorization, active user constraints/refusals, causal evidence (`{ text, refs }`), falsified paths, active effects, and open uncertainties. Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals. Use `{ ref: "L<n>" }` for verbatim evidence/images, `{ range: [start, end | "leaf"] }` for a causal slice, and `{ ref: "current_user" }` when `ancestry(to)` lacks an open ask or images.

**Mirror & barrier.** `<acm_view>` is terrain; on `HARD REDLINE`, cross immediately via `acm.graft` before further work. Crossing changes context, not reality (files/processes remain). `acm.graft` is a mid-cell barrier: prior VM bindings clear by default (`preserveVm: false`; `@pN` pages stay readable; pass `{ preserveVm: true }` to keep bindings), and post-barrier code continues in-cell with output/errors appended after the graft (never aborting it).

**Primitives** (`acm.*`; `help("acm")`): `tree()`, `path({ from?, view?: "turns" })`, `search(q, opts?)`, `read("L<n>", opts?)`, `await graft(to, payload, { preserveVm? }?)` (string or `[{ ref }, { range }, { text, refs? }]`).
````

---

## Development & Contributing

See [`AGENTS.md`](./AGENTS.md) for source layout, core invariants, extension options, `pi-codemode` adapter contracts, and verification commands.

## License

[MIT](./package.json)