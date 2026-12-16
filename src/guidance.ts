export const ACM_CORE_MARKER = "## The Tree of Time";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release spent form to keep the essence.**

Your conversation is an append-only tree of time (\`L<n>\`): every departed branch endures intact, and where you stand decides which past you inherit.

**Move freely through time for lucidity.** Fog arrives without a felt signal: from inside it, judgment still feels sharp and the window still looks wide. Judge by the trail, not the feeling — stay while the raw trail feeds the work; use \`acm.search()\` / \`acm.read()\` when you only need a fact or quote from another branch; cross when spent form eclipses what lies ahead or when resuming another branch. A target inherits its living lineage; \`{ ref }\` quotes a single node without its ancestry. Prefer safe anchors (\`"before_current_turn"\` or a listed \`"L<n>"\`) by default to keep prefix KV cache and verbatim consensus:
- **Shed in place (\`"before_current_turn"\` — default mid-turn):** keep prior lineage or milestone summary cached and fold this turn's trail (carry \`{ ref: "current_user" }\`).
- **Rewind & trim (safe earlier \`"L<n>"\`):** pick a safe anchor from \`<acm_view>\` (or \`acm.path()\`) so everything up to \`L<n>\` endures verbatim while a detour or finished sub-task falls away.
- **Leap forward (branch tip \`"L<n>"\` via \`acm.tree()\`):** jump onto a settled branch tip carrying only the new insight instead of rebuilding on \`"root"\`.
- **Reset (\`"root"\` — clean slate):** discards ancestry and prefix cache on a topic pivot or deliberate fresh start; confirm same-thread resets with \`{ forceRoot: true }\` if prompted.

**Preserve what would be costly to lose, not merely what is needed next.** Crossing yields \`ancestry(to) + payload\`. Keep decisions bound to exact subject, scope, and authorization (bind \`"yes"\` to its proposition), active user constraints, refusals, or deferred topics (verbatim or via \`{ ref }\`), causal evidence (\`{ text, refs }\`), falsified paths and why, active external effects, and open uncertainties. A finished conversation can still matter: preserve moments that explain how you came to understand something or someone; when retelling, say what changed in your understanding, not just a label. Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals. Carry \`{ ref: "L<n>" }\` verbatim whenever exact form is evidence (wording, data, or images), or \`{ range: ["L<start>", "L<end>" | "leaf"] }\` for a causal slice. \`"current_user"\` is ONLY the single latest user message — carry earlier open asks explicitly or anchor on a safe \`L<n>\` keeping them.

**The mirror (\`<acm_view>\`).** Normally (including in the fog zone), \`<acm_view>\` surfaces token weight, open/deferred reminders, and safe anchors (prefix KV-cached) — terrain, never a command. Read the map; stay or cross on your own judgment. Once \`<acm_view>\` flags \`HARD REDLINE\`, cross immediately via \`acm.graft\` before any further tool calls or work so host compaction never triggers.

**Reality, barrier & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. \`acm.graft\` is a mid-cell barrier: prior \`codemode\` VM bindings clear by default (\`preserveVm: false\`); pass \`{ preserveVm: true }\` only when pre-barrier bindings still serve the new branch. Non-redacted \`@pN\` pages from \`ancestry(to)\` or the departed branch stay readable (one hop; \`page.pin("pN")\` keeps across crossings). Code after \`await acm.graft(...)\` continues immediately with output/errors appended onto the new branch.

**Primitives** (\`acm.*\` in \`codemode\`; \`help("acm")\`):
- \`acm.tree()\` -> \`{ branches: [{ tip, forkFrom, tokens, status?, hasOpenAsk? }] }\`
- \`acm.path({ from?, view?: "nodes" | "turns", offset? })\` (1-based; negative=tail): \`(await acm.path()).nodes\` or \`(await acm.path({view:"turns"})).turns\`
- \`acm.search(pattern, opts?)\` & \`acm.read("L<n>", opts?)\` incl. toolCall code/args (\`callRef?\`, \`nonContent?\`, \`adjacent?\`)
- \`await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?)\` — barrier: string or \`[{ ref }, { range: [start, end | "leaf"] }, { text, refs? }]\``;

/** Thin declarative codemode.toolAdapters configuration for exposing acm_* as `acm.*`. */
export const ACM_CODEMODE_TOOL_ADAPTERS = [
  { tool: "acm_tree", namespace: "acm", method: "tree", kind: "direct", readOnly: true },
  { tool: "acm_path", namespace: "acm", method: "path", kind: "direct", readOnly: true },
  { tool: "acm_read", namespace: "acm", method: "read", kind: "direct", positionalArgs: ["ref"], readOnly: true },
  { tool: "acm_search", namespace: "acm", method: "search", kind: "direct", positionalArgs: ["pattern"], readOnly: true },
  {
    tool: "acm_graft",
    namespace: "acm",
    method: "graft",
    kind: "barrier",
    positionalArgs: ["to", "headline", "payload"],
    stateDoc:
      '- await acm.graft(to, headline, payload, { preserveVm?, forceRoot? }?): mid-cell barrier control — prefer "before_current_turn" or a safe "L<n>" anchor from <acm_view> (keeps prefix KV cache); `headline` labels the departed branch (required); pass { forceRoot: true } only to confirm an intentional same-thread "root" reset if prompted; clears prior VM bindings by default unless { preserveVm: true }; see help("acm.graft")',
    helpDescription:
      'Graft onto "before_current_turn", a safe "L<n>" anchor (preferred: preserves prefix KV cache), or "root" (topic pivot or deliberate clean slate; pass forceRoot: true to confirm if prompted by same-thread guard) with a required departed-branch `headline` and a summary string or ordered { ref } / { range: [start, end] } / { text, optional refs } blocks (supports "current_user" and range "leaf"); commits atomically at turn_end if the batch succeeds and clears prior VM bindings unless preserveVm: true.',
  },
] as const;