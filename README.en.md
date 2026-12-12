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
  { "tool": "acm_search", "namespace": "acm", "method": "search", "kind": "direct", "positionalArgs": ["pattern"], "readOnly": true },
  {
    "tool": "acm_graft",
    "namespace": "acm",
    "method": "graft",
    "kind": "barrier",
    "positionalArgs": ["to", "headline", "payload"],
    "stateDoc": "- await acm.graft(to, headline, payload, { preserveVm? }?): mid-cell barrier control — `headline` labels the departed branch (required); commits branch graft at turn_end (if batch succeeds), clears prior VM bindings by default (pass { preserveVm: true } to keep them), and continues post-barrier code with output/errors appended onto the new branch; see help(\"acm.graft\")"
  }
]
```

---

## Five Primitives

| Pi tool | `codemode` call | Purpose |
| :--- | :--- | :--- |
| `acm_tree` | `acm.tree()` | Map all branches, tips (`L<n>`), `forkFrom`, departed-branch `headline`, effective entry/turn/`tokens` (estimated), and `lastGraftOrigin`. |
| `acm_path` | `acm.path(opts?)` | Walk causal `parentId` ancestry (1-based `offset`, negative counts from tail e.g. `-20`; default `view: "nodes"` returns `nodes`, `view: "turns"` returns `turns`, with `effects`, `@pN` pages, and `nextOffset`). |
| `acm_read` | `acm.read(ref, opts?)` | Read verbatim text (including `toolCall` code/args) and attached images from any `L<n>` (full text by default up to 512k chars, `maxChars: 0` unlimited; includes `callRef` on `toolResult` and `nonContent`/`adjacent` previews on metadata entries; optional 1-based `offset`/`limit`/`lineNumbers` and 0-based `charOffset`/`maxChars`). |
| `acm_search` | `acm.search(pattern, opts?)` | Search active and archived branches including `toolCall` code/args (default: literal, case-insensitive; supports `scope`, `regex`/`literal`, `ignoreCase`/`caseSensitive`, `role`, `limit`), returning `{ pattern, scope, count, truncated, matches }`. |
| `acm_graft` | `await acm.graft(to, headline, payload, { preserveVm? }?)` | Mid-cell barrier graft onto `"root"`, `"before_current_turn"`, or any safe `"L<n>"` with a required departed-branch `headline` and a string or ordered `[{ ref }, { range: [start, end] }, { text, refs? }]` payload (supports `"current_user"` and range `"leaf"`, preserving meaningful leading/trailing whitespace in synthesis text after non-empty validation); clears prior VM bindings by default (`preserveVm: false`) and continues post-barrier code on the new branch. |

### Examples

**Shed mid-turn scouting and continue straight into the next phase in one cell**:

```js
await acm.graft("before_current_turn", "Lexer backtracking investigation", [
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
  "Index build completed",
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

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release spent form to keep the essence.**

Your conversation is an append-only tree of time (`L<n>`): every departed branch endures intact, and where you stand decides which past you inherit.

**Move freely through time for lucidity.** Fog arrives without a felt signal: from inside it, judgment still feels sharp and the window still looks wide. Judge by the trail, not the feeling — stay while the raw trail feeds the work; use `acm.search()` / `acm.read()` when you only need a fact or quote from another branch without switching; cross when spent form eclipses what lies ahead or when resuming work on another branch, never waiting for the window to fill. A target inherits its living lineage; `{ ref }` quotes a single node without its ancestry. Time moves in every direction:
- **Shed in place (`"before_current_turn"` — mid-turn):** keep the visible lineage before the current ask and fold this turn's spent trail (carry `{ ref: "current_user" }`); at a turn boundary, target an earlier `"L<n>"` to shed prior turns.
- **Rewind & trim (earlier `"L<n>"`):** step back to a safe earlier node (e.g., via `acm.path()`) so everything up to `L<n>` endures intact while a detour, wrong premise, or finished sub-task falls away.
- **Leap forward (branch tip `"L<n>"` via `acm.tree()`):** after a side excursion pays off or when returning to an earlier draft, jump onto its tip `"L<n>"` carrying only the insight instead of rebuilding on `"root"`.
- **Synthesize (`"root"`):** when no existing path serves as a whole, step back to setup alone and carry only the asks, refs, or distilled evidence needed next.

**Carry the hinge.** Crossing yields `ancestry(to) + payload`. Ask what you could misjudge from `to`'s ancestry alone, and carry only what turns the next decision: decisions bound to exact subject, scope, and authorization (bind `"yes"` to its proposition), active user constraints or refusals (verbatim or via `{ ref }`), causal evidence (`{ text, refs }`), falsified paths and why, active external effects, and open uncertainties. Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals. Carry `{ ref: "L<n>" }` verbatim whenever exact form is itself evidence (wording, data, or images), or `{ range: ["L<start>", "L<end>" | "leaf"] }` for an inclusive causal slice. Include `{ ref: "current_user" }` whenever `ancestry(to)` would otherwise lack an open ask or its images.

**The mirror (`<acm_view>`).** Normally (including in the fog zone), `<acm_view>` reflects token weight (expanding prior segments or turn steps as load grows) — terrain, never a command. Read the map; stay or cross on your own judgment. Once `<acm_view>` flags `HARD REDLINE`, the safe limit is reached: cross immediately via `acm.graft` before any further tool calls or work so host compaction never triggers.

**Reality, barrier & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. `acm.graft` is a mid-cell barrier: prior `codemode` VM bindings clear by default (`preserveVm: false`) — a stale variable is a confident lie; pass `{ preserveVm: true }` only when pre-barrier bindings still serve the new branch. Non-redacted `@pN` pages from `ancestry(to)` or created directly on the departed branch stay readable (one hop; `page.pin("pN")` keeps across crossings). Code after `await acm.graft(...)` continues immediately in the same cell, with its output, effects, or errors appended onto the new branch without aborting the graft.

**Primitives** (`acm.*` in `codemode`; `help("acm")`):
- `acm.tree()` -> `{ branches: [{ tip, forkFrom, tokens }] }`
- `acm.path({ from?, view?: "nodes" | "turns", offset?, limit? })` -> `{ view, nodes | turns }` (1-based `offset`, negative counts from tail e.g. `-20`)
- `acm.search(pattern, opts?)` -> `{ matches, truncated }` (searches dialogue & toolCall code/args); `acm.read("L<n>", opts?)` -> `{ text, callRef?, nonContent?, adjacent?, next? }` (includes toolCall code/args; `offset` 1-based, `charOffset` 0-based)
- `await acm.graft(to, headline, payload, { preserveVm? }?)` — barrier (`headline` = departed branch): string or `[{ ref }, { range: [start, end | "leaf"] }, { text, refs? }]`
````

---

## Archive Hints & Out-of-Band Telemetry

- **L1 Archive Terrain Reminders (`archiveHints`)**: When archived branches exist and a classifier model is registered in Pi's model registry, `pi-context` surfaces relevant archived branch coordinates inside `<acm_view>` (enabled by default; configure `enabled`, `provider`, `model`, `threshold`, `timeoutMs`, `maxHints`, and `maxCandidates` via `createAcmExtension({ archiveHints })`).
- **Out-of-Band JSONL Telemetry & Offline Stats (`metrics`)**: Persisted sessions write metric events to `~/.pi/agent/acm/telemetry/events-YYYY-MM.jsonl` by default (configurable via `PI_ACM_TELEMETRY=0|1`, `PI_ACM_TELEMETRY_DIR`, or `createAcmExtension({ metrics })`). Raw monthly JSONL files may retain redacted, length-capped `<acm_view>` previews (`viewText`) and error snippets, so do not share raw files directly; the offline stats CLI produces strictly content-free text and `--json` reports to inspect graft effectiveness, archive recall rates, and token deltas:

```bash
bun scripts/telemetry-stats.ts [days=7] [telemetryDir] [--json] [--all] [--top=8]
```

## Development & Contributing

See [`AGENTS.md`](./AGENTS.md) for source layout, core invariants, extension options, `pi-codemode` adapter contracts, and verification commands.

## License

[MIT](./package.json)