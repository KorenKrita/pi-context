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
    "stateDoc": "- await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?): mid-cell barrier control — prefer \"before_current_turn\" or a safe \"L<n>\" anchor from <acm_view> (keeps prefix KV cache); `headline` labels the departed branch (required); pass { forceRoot: true } only to confirm an intentional \"root\" reset on the same thread; clears prior VM bindings by default unless { preserveVm: true }; see help(\"acm.graft\")"
  }
]
```

---

## Five Primitives

| Pi tool | `codemode` call | Purpose |
| :--- | :--- | :--- |
| `acm_tree` | `acm.tree()` | Map all branches, tips (`L<n>`), `forkFrom`, departed-branch `headline`, background-indexed `status`/`hasOpenAsk`, effective entry/turn counts, and `lastGraftOrigin`. `tokens` uses the same calculation as `<acm_view>`: each branch uses its own recorded usage when available, otherwise an estimate. Only the active branch uses the live system prompt. |
| `acm_path` | `acm.path(opts?)` | `view: "dialogue"` returns `nodes` for conversation and configured correspondence only, without expanding summaries. Walk causal `parentId` ancestry (1-based `offset`, negative counts from tail e.g. `-20`; default `view: "nodes"` returns `nodes`, `view: "turns"` returns `turns`, with `effects`, `@pN` pages, and `nextOffset`). In `turns`, `totalTokens` follows `<acm_view>` for the entire path to the requested leaf, independent of pagination. Per-item `tokens` are raw estimates and need not sum to that total. |
| `acm_read` | `acm.read(ref, opts?)` | Read verbatim text (including `toolCall` code/args) from any `L<n>`; `imageInfo` lists ordinal, MIME type and bytes, `imageCount` counts attached images. No attachments by default; `images: true` attaches all, `images: [1,3]` attaches the first and third in source order (full text by default up to 512k chars, `maxChars: 0` unlimited; includes `callRef` on `toolResult` and `nonContent`/`adjacent` previews on metadata entries; optional 1-based `offset`/`limit`/`lineNumbers` and 0-based `charOffset`/`maxChars`). |
| `acm_search` | `acm.search(pattern, opts?)` | Search active and archived branches including `toolCall` code/args (default: literal, case-insensitive; supports `scope`, `regex`/`literal`, `ignoreCase`/`caseSensitive`, `role`), returning `{ pattern, scope, count, truncated, matches }`. |
| `acm_graft` | `await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?)` | Mid-cell barrier graft preferring `"before_current_turn"` or a safe `"L<n>"` anchor (preserves prefix KV cache), or `"root"` on unrelated topic pivots (pass `{ forceRoot: true }` to override the same-thread preflight guard); requires departed-branch `headline` and a string or ordered `[{ ref, images? }, { refs, view: "dialogue" }, { range: [start, end] }, { text, refs? }]` payload; clears prior VM bindings by default (`preserveVm: false`) and continues post-barrier code on the new branch. |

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

**Carry a conversation without the logs**: use `{ range: ["L28", "leaf"], view: "dialogue" }`. This keeps user and assistant text, labeled incoming messages and previous ACM syntheses, recursively filtering older grafts. Images become placeholders at their source coordinates. Ordinary tool results, calls, and recognized automated prompts stay on the tree. Add `{ ref: "L42" }` separately for an essential result or image. The 256-node limit applies after filtering; omitting `view` preserves full range behavior.

**Pick individual messages**: browse `nodes` with `acm.path({ view: "dialogue" })`. `{ refs: ["L28", "L41"], view: "dialogue" }` quotes those messages in the given order without intervening entries. Pick 1–256 per block. Unavailable or non-dialogue coordinates reject the whole request. `{ text, refs }` still cites sources only.

**Select images**: `{ ref: "L42" }` still carries all images. `{ ref: "L42", images: [2] }` keeps only the second image of the source message, leaving numbered placeholders for the rest. `images: false` omits images even in nested grafts, retaining text and tool results. Select ordinals on the original message.

To include outgoing correspondence, set `PI_ACM_DIALOGUE_TOOLS` to comma-separated exact nested tool names (empty by default). Include the **result** node. Only recorded `ok` calls expose `message` and optional `threadId` from their arguments. Tool completion does not prove delivery. Oversize arguments leave an omission marker; calls absent from the record cannot be reconstructed. Keep the same allowlist when reopening a session.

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

**Move freely through time for lucidity.** Fog can feel clear. Stay while raw history helps; use `acm.search()` / `acm.read()` for facts or quotes; cross to shed noise or resume another branch. `to` inherits its lineage; `{ ref }` quotes one node. If spent material would still dominate, consider an earlier safe `L<n>` and reselect originals. Otherwise prefer cached safe anchors:
- **Shed in place (`"before_current_turn"` — default mid-turn):** keep prior lineage or milestone summary cached and fold this turn's trail (carry `{ ref: "current_user" }`).
- **Rewind & trim (safe earlier `"L<n>"`):** pick a safe anchor from `<acm_view>` (or `acm.path()`) so everything up to `L<n>` endures verbatim while a detour or finished sub-task falls away.
- **Leap forward (branch tip `"L<n>"` via `acm.tree()`):** jump onto a settled branch tip carrying only the new insight instead of rebuilding on `"root"`.
- **Reset (`"root"` — clean slate):** discards ancestry and prefix cache on a topic pivot or deliberate fresh start; confirm same-thread resets with `{ forceRoot: true }` if prompted.

**Preserve what would be costly to lose, not merely what is needed next.** Crossing yields `ancestry(to) + payload`. Keep decisions bound to exact subject, scope, and authorization (bind `"yes"` to its proposition), active user constraints, refusals, or deferred topics (verbatim or via `{ ref }`), causal evidence (`{ text, refs }`), falsified paths and why, active external effects, and open uncertainties. A finished conversation can still matter: preserve moments that explain how you came to understand something or someone; when retelling, say what changed in your understanding, not just a label. Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals. Carry `{ ref: "L<n>" }` verbatim whenever exact form is evidence (wording, data, or images), or `{ range: ["L<start>", "L<end>" | "leaf"] }` for a causal slice. Add `view: "dialogue"` to a range for text without tool logs or image bytes; cite needed evidence separately. `"current_user"` is ONLY the single latest user message — carry earlier open asks explicitly or anchor on a safe `L<n>` keeping them.

**The mirror (`<acm_view>`).** Token weights, reminders and cached safe anchors guide your judgment, even in fog. Once `<acm_view>` flags `HARD REDLINE`, cross immediately via `acm.graft` before any further tool calls or work so host compaction never triggers.

**Reality, barrier & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. `acm.graft` is a mid-cell barrier: prior `codemode` VM bindings clear by default (`preserveVm: false`); pass `{ preserveVm: true }` only when pre-barrier bindings still serve the new branch. Non-redacted `@pN` pages from `ancestry(to)` or the departed branch stay readable (one hop; `page.pin("pN")` keeps across crossings). Code after `await acm.graft(...)` continues immediately with output/errors appended onto the new branch.

**Primitives** (`acm.*` in `codemode`; `help("acm")`):
- `acm.tree()` -> `{ branches: [{ tip, forkFrom, tokens, status?, hasOpenAsk? }] }`
- `acm.path({ from?, view?: "nodes" | "turns" | "dialogue", offset? })` (1-based; negative=tail): `(await acm.path()).nodes` or `(await acm.path({view:"turns"})).turns`
- `acm.search(pattern, opts?)` & `acm.read("L<n>", opts?)` incl. toolCall code/args; read returns imageInfo, no images unless requested via `images: true` or `images: [1,3]` (`callRef?`, `nonContent?`, `adjacent?`)
- `await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?)` — barrier: string or `[{ ref, images? }, { refs, view: "dialogue" }, { range: [start, end | "leaf"] }, { text, refs? }]`
````

---

## Archive Hints & Out-of-Band Telemetry

`<acm_view>` shows image counts and Base64 size (decimal MB) when images are present. `keeps` reports estimated tool-result tokens and images retained by each anchor prefix before adding a new payload. Images in tool results also count toward image size. These figures describe the session projection, not provider-side usage or remaining quota.

- **L1 Archive Terrain Reminders (`archiveHints`)**: When archived branches exist and a classifier model is registered in Pi's model registry, `pi-context` surfaces relevant archived branch coordinates inside `<acm_view>` (enabled by default; configure `enabled`, `provider`, `model`, `threshold`, `timeoutMs`, `maxHints`, and `maxCandidates` via `createAcmExtension({ archiveHints })`). The classifier uses comments and quoted prose without recognized citation transport metadata. When the budget fits, branch cards include a query-focused excerpt of visible dialogue. The same classifier decides whether to suggest a branch.
- **Optional reply reminder**: Set `PI_ACM_REPLY_REMINDER` to a short instruction such as “Explain new terms when reporting results to the user.” Off by default. After each user message, branch summary, or compaction summary, ACM appends the note to the last result of tool batch 6 and every 12 batches thereafter. Parallel calls count as one batch. The note appears only in model requests, not the session file. It does not change the `<acm_view>` schedule. Enabling, changing, or removing it can invalidate cached prefixes. Disabling the viewport also disables this note.
- **Optional contextual recall**: Set `PI_ACM_CONTEXTUAL_RECALL=1` to keep up to 16 terms from the current prompt, then supplement them with up to 24 terms from the preceding visible human question, retaining at most 28 distinct terms overall. Without an eligible prior turn ACM uses only the current prompt. Dialogue shared only by archived paths is searched once per node. Under budget pressure matching dialogue takes priority over paths and errors. The classifier can decline all branches even for a single candidate or a reduced request. For factual lookups, a top probability below 0.70 suppresses the hint; at least 0.98 with a need score of at least 0.90 skips verification. Other factual candidates require both a subject match and a need for prior evidence at 0.70 or higher. Both calls share the original timeout. An explicit decline suppresses the hint. Only resumption and dead-end requests skip factual verification on a selected dialogue branch, regardless of archived status. Factual hints can point to the excerpt or last exchange (e.g. `dialogue L87, L88`) without appending its text. Resumption and dead-end hints omit dialogue coordinates. Unset the variable to restore the default single pass. With contextual recall enabled, ACM first checks for cues locally. Chinese prompts wait for archive classification only on cues such as follow-up questions, resumptions, changed plans or retries. Common English greetings are skipped. This heuristic can miss implicit references. Skipped turns also bypass shadow evaluation; `acm.search` and `acm.read` remain available.
- **Out-of-Band JSONL Telemetry & Offline Stats (`metrics`)**: Persisted sessions write metric events to `~/.pi/agent/acm/telemetry/events-YYYY-MM.jsonl` by default (configurable via `PI_ACM_TELEMETRY=0|1`, `PI_ACM_TELEMETRY_DIR`, or `createAcmExtension({ metrics })`). Raw monthly JSONL files may retain redacted, length-capped `<acm_view>` previews (`viewText`) and error snippets, so do not share raw files directly; the offline stats CLI produces strictly content-free text and `--json` reports to inspect graft effectiveness, archive recall rates, and token deltas:

```bash
bun scripts/telemetry-stats.ts [days=7] [telemetryDir] [--json] [--all] [--top=8]
```

The reports compare input tokens only for grafts with both a measured pre-graft request and a measured first post-graft request. Input totals include cache reads and writes; cache counts are also shown separately when recorded. A missing count is not zero, and an observed input change is not a cost saving. Measured commit work is separate from staged-to-outcome elapsed time, which can include continuation work. Older logs can lack one or more of these measurements. The reports read only telemetry JSONL, not session files.

## Development & Contributing

See [`AGENTS.md`](./AGENTS.md) for source layout, core invariants, extension options, `pi-codemode` adapter contracts, and verification commands.

## License

[MIT](./package.json)