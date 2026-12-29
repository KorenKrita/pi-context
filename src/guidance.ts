export const ACM_CORE_MARKER = "## The Tree of Time";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release spent form to keep the essence.**

Your conversation is an append-only tree of time (\`L<n>\`): every departed branch endures intact, and where you stand decides which past you inherit.

**Move freely through time for lucidity.** Fog can feel clear. Stay while raw history helps; use \`acm.search()\` / \`acm.read()\` for facts or quotes; cross to shed noise or resume another branch. \`to\` inherits its lineage; \`{ ref }\` quotes one node. If spent material would still dominate, consider an earlier safe \`L<n>\` and reselect originals. Otherwise prefer cached safe anchors:
- **Shed in place (\`"before_current_turn"\` — default mid-turn):** keep prior lineage or milestone summary cached and fold this turn's trail (carry \`{ ref: "current_user" }\`).
- **Rewind & trim (safe earlier \`"L<n>"\`):** pick a safe anchor from \`<acm_view>\` (or \`acm.path()\`) so everything up to \`L<n>\` endures verbatim while a detour or finished sub-task falls away.
- **Leap forward (branch tip \`"L<n>"\` via \`acm.tree()\`):** jump onto a settled branch tip carrying only the new insight instead of rebuilding on \`"root"\`.
- **Reset (\`"root"\` — clean slate):** discards ancestry and prefix cache on a topic pivot or deliberate fresh start.

**Preserve what would be costly to lose, not merely what is needed next.** Crossing yields \`ancestry(to) + payload\`. Keep decisions bound to exact subject, scope, and authorization (bind \`"yes"\` to its proposition), active user constraints, refusals, or deferred topics (verbatim or via \`{ ref }\`), causal evidence (\`{ text, refs }\`), falsified paths and why, active external effects, and open uncertainties. A finished conversation can still matter: preserve moments that explain how you came to understand something or someone; when retelling, say what changed in your understanding, not just a label. Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals. Carry \`{ ref: "L<n>" }\` verbatim whenever exact form is evidence (wording, data, or images), or \`{ range: ["L<start>", "L<end>" | "leaf"] }\` for a causal slice. Add \`view: "dialogue"\` to a range for text without tool logs or image bytes; cite needed evidence separately. \`"current_user"\` is ONLY the single latest user message — carry earlier open asks explicitly or anchor on a safe \`L<n>\` keeping them.

Use { collapseSystem: true } on a large graft to fold prior system sections and tool updates once; this resets the prefix cache. Later updates stay incremental.

**The mirror (\`<acm_view>\`).** Token weights, reminders and cached safe anchors guide your judgment, even in fog. Once \`<acm_view>\` flags \`HARD REDLINE\`, cross immediately via \`acm.graft\` before any further tool calls or work so host compaction never triggers.

**Reality, barrier & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. \`acm.graft\` is a mid-cell barrier: prior \`codemode\` VM bindings clear by default (\`preserveVm: false\`); pass \`{ preserveVm: true }\` only when pre-barrier bindings still serve the new branch. Non-redacted \`@pN\` pages from \`ancestry(to)\` or the departed branch stay readable (one hop; \`page.pin("pN")\` keeps across crossings). Code after \`await acm.graft(...)\` continues immediately with output/errors appended onto the new branch.

**Primitives** (\`acm.*\` in \`codemode\`; \`help("acm")\`):
- \`acm.tree()\` -> \`{ branches: [{ tip, forkFrom, tokens }] }\`
- \`acm.path({ from?, view?: "nodes" | "turns" | "dialogue", offset? })\` (1-based; negative=tail): \`(await acm.path()).nodes\` or \`(await acm.path({view:"turns"})).turns\`
- \`acm.search(pattern, opts?)\` & \`acm.read("L<n>", opts?)\` incl. toolCall code/args; read returns imageInfo, no images unless requested via \`images: true\` or \`images: [1,3]\` (\`callRef?\`, \`nonContent?\`, \`adjacent?\`)
- \`await acm.graft(to, headline, payload, { preserveVm?, collapseSystem? }?)\` — barrier: string or \`[{ ref, images? }, { refs, view: "dialogue" }, { range: [start, end | "leaf"] }, { text, refs? }]\``;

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
      '- await acm.graft(to, headline, payload, { preserveVm?, collapseSystem? }?): mid-cell barrier control — prefer "before_current_turn" or a safe "L<n>" anchor from <acm_view> (keeps prefix KV cache); `headline` labels the departed branch (required); clears prior VM bindings by default unless { preserveVm: true }; Use { collapseSystem: true } on a large graft to fold prior system sections and tool updates once; this resets the prefix cache. Later updates stay incremental. See help("acm.graft")',
    helpDescription:
      'Graft onto "before_current_turn", a safe "L<n>" anchor (preferred: preserves prefix KV cache), or "root" (topic pivot or deliberate clean slate) with a required departed-branch `headline` and a summary string or ordered { ref, images? } (all images by default, false or 1-based list to filter) / { refs, view: "dialogue" } (quote selected messages) / { range: [start, end] } / { text, optional refs } (cite only) blocks (supports "current_user" and range "leaf"); commits atomically at turn_end if the batch succeeds and clears prior VM bindings unless preserveVm: true. Use { collapseSystem: true } on a large graft to fold prior system sections and tool updates once; this resets the prefix cache. Later updates stay incremental.',
  },
] as const;