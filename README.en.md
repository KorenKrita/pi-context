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
  - **Rewind & branch**: step back to an earlier `L<n>` or `"root"`, passing `{ clearVm: true }` to wipe polluted runtime bindings when a premise is falsified.
  - **Leap forward**: after a side excursion off an earlier fork pays off, jump forward onto a suspended main line's `L<n>` (`acm.tree()`) carrying only the insight.
  - **Synthesize**: harvest evidence from archived branches onto a clean `"root"`.
- **No auto-folding — just a terrain mirror (`<acm_view>`)**: projects ephemeral, never-persisted `<acm_view>` viewports at turn boundaries (after prior tool activity) and sparse mid-turn checkpoints without rewriting committed messages or breaking prompt caches. In normal and fog zones it reflects only token weight and step breakdown; once physical window limits approach, it flags `HARD REDLINE` so the agent crosses before host compaction fires.
- **Unified `L<n>` coordinates with durable persistence**: human- and model-facing coordinates are 1-indexed `.jsonl` line numbers (`L2+`), backed on disk by `(sessionId, entryId, line)` with strict `context_edit(null)` redaction and cross-session `/fork` isolation.
- **Crossing reshapes memory, not reality**: files, processes, and external side effects remain in the present. When paired with `pi-codemode`, the QuickJS VM heap and `@pN` pages follow across grafts by default unless `{ clearVm: true }` is passed.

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

When using `pi-codemode`, add the following declarative entries to `codemode.toolAdapters` in Pi's `settings.json` to expose the five tools under the `acm.*` namespace with `acm.graft` acting as a terminal cell control (VM handoff + `@pN` page continuity):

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
    "kind": "terminal",
    "positionalArgs": ["to", "payload"],
    "stateDoc": "- await acm.graft(to, payload, { clearVm? }?): commits branch graft atomically at turn_end (if batch succeeds), keeping codemode VM alive unless { clearVm: true }; see help(\"acm.graft\")"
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
| `acm_graft` | `await acm.graft(to, payload, { clearVm? }?)` | Graft onto `"root"`, `"before_current_turn"`, or any safe `"L<n>"` with a string or ordered `[{ ref }, { range: [start, end] }, { text, refs? }]` payload (supports `"current_user"` and range `"leaf"`). |

### Examples

**Shed mid-turn scouting while keeping raw error tail verbatim**:

```js
await acm.graft("before_current_turn", [
  { text: "Phase 1 settled: bottleneck is regex backtracking in src/lexer.ts:88; repro passes.", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
```

**Rewind after falsifying a premise and wipe VM state**:

```js
await acm.graft(
  "root",
  [
    { text: "Standing rules: server-side only, do not modify public exported types. Discarded falsified premise and cleared VM." },
    { ref: "current_user" },
  ],
  { clearVm: true },
);
```

---

## Core Philosophy: The Tree of Time (`<acm_core>`)

`pi-context` relies as much on its minimal Dao guidance as on its tools. Below is the exact verbatim `ACM_DAO_GUIDANCE` injected into the model (defined in [`src/guidance.ts`](./src/guidance.ts)):

````markdown
## The Tree of Time

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release spent form to keep the essence.**

Your conversation is an append-only tree of time (`L<n>`): every departed branch endures intact, and where you stand decides which past you inherit.

**Move freely through time for lucidity.** Fog arrives without a felt signal: from inside it, judgment still feels sharp and the window still looks wide. Judge by the trail, not the feeling — stay while the raw trail feeds the work; search or read across the tree for a missing fact; cross when spent form eclipses what lies ahead (settled ground, exhausted scouting, a discarded premise, or a rival path needing an uncontaminated hearing), never waiting for the window to fill. Time moves in every direction:
- **Shed in place:** fold mid-turn scouting onto `"before_current_turn"` before acting.
- **Rewind & branch:** step back to an earlier `L<n>` to test a rival path without inheriting its competitor's verdict.
- **Leap forward:** after a side excursion pays off, jump forward onto a suspended main line's `L<n>` (`acm.tree()`) carrying only the insight.
- **Synthesize:** harvest evidence across archived branches into `"root"`.

**Carry the hinge.** Crossing yields `ancestry(to) + payload` — `to` is the ancestor kept (`"root"` sheds all prior turns; `"before_current_turn"` keeps earlier turns and sheds this turn's scouting; `"L<n>"` keeps through `L<n>` and sheds what follows). Ask what you could misjudge from `to`'s ancestry alone, and carry only what turns the next decision: decisions bound to exact subject, scope, and authorization (bind `"yes"` to its proposition), active user constraints or refusals (verbatim or via `{ ref }`), causal evidence (`{ text, refs }`), falsified paths and why, active external effects, and open uncertainties. Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals. Carry `{ ref: "L<n>" }` verbatim whenever exact form is itself evidence (wording, data, or images), or `{ range: ["L<start>", "L<end>" | "leaf"] }` for an inclusive causal slice (such as a live working tail). Include `{ ref: "current_user" }` whenever `ancestry(to)` would otherwise lack an open ask or its images.

**Return vs. cross.** Use ordinary `return` while raw output still needs reading in place; when a phase has settled into clear conclusions, close the `codemode` cell with `acm.graft` instead (freely composing `acm.*` and JS beforehand):
```js
await acm.graft("before_current_turn", [
  { text: "Phase 1 settled: bottleneck is regex backtracking in src/lexer.ts:88; tests green.", refs: ["L14", "L27"] },
  { ref: "current_user" },
  { range: ["L28", "leaf"] },
]);
```

**The mirror (`<acm_view>`).** Normally (including in the fog zone), an ephemeral `<acm_view>` surfaces at turn boundaries (after prior tool activity) and sparse mid-turn intervals, reflecting only token weight, prior context, and current-turn steps — terrain, never a command. Read the map; stay or cross on your own judgment. Once `<acm_view>` flags `HARD REDLINE`, the window ceiling is reached: it surfaces on every subsequent tool step until context drops, and you must cross immediately via `acm.graft` before any further tool calls or work so host compaction never triggers.

**Reality & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. The `codemode` VM heap follows by default and `@pN` pages stay readable, letting you shed verbose traces while keeping computed state alive; pass `{ clearVm: true }` when VM bindings rest on broken premises or would bias an independent trial — a stale variable is a confident lie.

**Primitives** (`acm.*` in `codemode`; `help("acm")` / `describeTool("acm.<method>")` for schemas):
- `acm.tree()` — branches, `L<n>` tips/forks, tokens, `lastGraftOrigin`
- `acm.path(opts?)` — ancestry (`{ from? }`, compact `{ view: "turns" }` with `effects`, `@pN`)
- `acm.search(query, opts?)` / `acm.read("L<n>", opts?)` — search active & archived branches; verbatim text/images
- `await acm.graft(to, payload, { clearVm? }?)` — terminal (seals cell; commits atomically at `turn_end` if batch succeeds): string or ordered `[{ ref }, { range: [start, end] }, { text, refs? }]`
````

---

## Development & Contributing

See [`AGENTS.md`](./AGENTS.md) for source layout, core invariants, extension options, `pi-codemode` adapter contracts, and verification commands.

## License

[MIT](./package.json)