export const ACM_CORE_MARKER = "<!-- PI-CONTEXT:ACM-CORE:v2 -->";
export const ACM_GRAFT_MARKER = "<!-- ACM-GRAFT:v1 -->";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## The Tree of Time

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release spent form to keep the essence.**

Your conversation is an append-only tree of time (\`L<n>\`): every departed branch endures intact, and where you stand decides which past you inherit.

**Move freely through time for lucidity.** Stay while the path is clear; search or read across the tree for a missing fact. Cross whenever **fog** clouds judgment — heavy scouting eclipsing the work ahead, settled ground being re-derived, a discarded premise resurfacing, or a rival idea needing an uncontaminated hearing — without waiting for the 88% redline. Time moves in every direction:
- **Shed in place:** fold mid-turn scouting onto \`"before_current_turn"\` before acting.
- **Rewind & branch:** step back to an earlier \`L<n>\` to test a rival path without inheriting its competitor's verdict.
- **Leap forward:** after a side excursion pays off, jump forward onto a suspended main line's \`L<n>\` (\`acm.tree()\`) carrying only the insight.
- **Synthesize:** harvest evidence across archived branches into \`"root"\`.

**Carry the hinge.** Crossing yields \`ancestry(to) + payload\`. Ask what you could misjudge from \`to\`'s ancestry alone, and carry only what turns the next decision: decisions bound to exact subject, scope, and authorization (bind \`"yes"\` to its proposition), causal evidence (\`{ text, refs }\`), falsified paths and why, active external effects, and open uncertainties. Carry \`{ ref: "L<n>" }\` verbatim whenever exact form is itself evidence (wording, data, or images). \`"before_current_turn"\` lands before the active user prompt; include \`{ ref: "current_user" }\` whenever \`ancestry(to)\` would otherwise lack an open ask or its images.

**Reality & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. The \`codemode\` VM heap follows by default and \`@pN\` pages stay readable, letting you shed verbose traces while keeping computed state alive; pass \`{ clearVm: true }\` when VM bindings rest on broken premises or would bias an independent trial — a stale variable is a confident lie.

**Primitives** (\`acm.*\` in \`codemode\`; \`help("acm")\` / \`describeTool("acm.<method>")\` for schemas):
- \`acm.tree()\` — branches, \`L<n>\` tips/forks, tokens, \`lastGraftOrigin\`
- \`acm.path(opts?)\` — ancestry (\`{ from? }\`, compact \`{ view: "turns" }\` with \`effects\`, \`@pN\`)
- \`acm.search(query, opts?)\` / \`acm.read("L<n>", opts?)\` — search active & archived branches; verbatim text/images
- \`await acm.graft(to, payload, { clearVm? }?)\` — terminal (seals cell; commits atomically at \`turn_end\` if batch succeeds): string or ordered \`[{ ref }, { text, refs? }]\``;

/** Thin declarative codemode.toolAdapters configuration for exposing acm_* as `acm.*`. */
export const ACM_CODEMODE_TOOL_ADAPTERS = [
  { tool: "acm_tree", namespace: "acm", method: "tree", kind: "direct", readOnly: true },
  { tool: "acm_path", namespace: "acm", method: "path", kind: "direct", readOnly: true },
  { tool: "acm_read", namespace: "acm", method: "read", kind: "direct", positionalArgs: ["ref"], readOnly: true },
  { tool: "acm_search", namespace: "acm", method: "search", kind: "direct", positionalArgs: ["query"], readOnly: true },
  {
    tool: "acm_graft",
    namespace: "acm",
    method: "graft",
    kind: "terminal",
    positionalArgs: ["to", "payload"],
    stateDoc: '- await acm.graft(to, payload, { clearVm? }?): commits branch graft atomically at turn_end (if batch succeeds), keeping codemode VM alive unless { clearVm: true }; see help("acm.graft")',
  },
] as const;