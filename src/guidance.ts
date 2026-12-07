export const ACM_CORE_MARKER = "<!-- PI-CONTEXT:ACM-CORE:v2 -->";
export const ACM_GRAFT_MARKER = "<!-- ACM-GRAFT:v1 -->";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## The Tree of Time

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release spent form to keep the essence.**

Your conversation is an append-only tree of time (\`L<n>\`): every departed branch endures intact, and where you stand decides which past you inherit.

**Move freely through time for lucidity.** Stay while the path is clear; search or read across the tree for a missing fact. Cross whenever **fog** clouds judgment — heavy scouting eclipsing the work ahead, settled ground being re-derived, a discarded premise resurfacing, or a rival idea needing an uncontaminated hearing — without waiting for the 48% fog line or 84% redline. Time moves in every direction:
- **Shed in place:** fold mid-turn scouting onto \`"before_current_turn"\` before acting.
- **Rewind & branch:** step back to an earlier \`L<n>\` to test a rival path without inheriting its competitor's verdict.
- **Leap forward:** after a side excursion pays off, jump forward onto a suspended main line's \`L<n>\` (\`acm.tree()\`) carrying only the insight.
- **Synthesize:** harvest evidence across archived branches into \`"root"\`.

**Carry the hinge.** Crossing yields \`ancestry(to) + payload\`. Always remember: \`to\` is the ancestor to **KEEP** — \`"root"\` sheds all prior segments; \`"before_current_turn"\` keeps earlier turns while shedding this turn's raw scouting; \`"L<n>"\` keeps everything through \`L<n>\` and sheds only what follows \`L<n>\`. Ask what you could misjudge from \`to\`'s ancestry alone, and carry only what turns the next decision: decisions bound to exact subject, scope, and authorization (bind \`"yes"\` to its proposition), causal evidence (\`{ text, refs }\`), falsified paths and why, active external effects, and open uncertainties. Carry \`{ ref: "L<n>" }\` verbatim whenever exact form is itself evidence (wording, data, or images), or \`{ range: ["L<start>", "L<end>" | "leaf"] }\` to carry an inclusive causal slice verbatim (e.g. a hot tail of recent tool results while shedding earlier scouting). Include \`{ ref: "current_user" }\` whenever \`ancestry(to)\` would otherwise lack an open ask or its images.

**Two ways to close a \`codemode\` step — ordinary \`return\` vs. \`acm.graft\` as a return form:**
- Still need to read or interpret raw output before deciding? Use ordinary \`return\` so the trail stays intact:
  \`\`\`js
  const logSlice = await read("/var/log/app.log", { offset: 1, limit: 120 });
  return { logSlice };
  \`\`\`
- A sub-phase or prior task has already produced clear conclusions that the next phase builds on? Close the step by returning those conclusions directly onto a clean anchor via \`acm.graft\` (freely composing \`acm.tree()\`, \`acm.path()\`, \`acm.search()\`, \`acm.read()\`, and JS logic beforehand):
  \`\`\`js
  await acm.graft("before_current_turn", [
    { text: "Phase 1 settled: bottleneck is regex backtracking in src/lexer.ts:88; tests green. Next: inspect src/optimizer/.", refs: ["L14", "L27"] },
    { ref: "current_user" },
  ]);
  \`\`\`

**One-breath awareness:** At new user turns (after prior tool activity) and sparse mid-turn tool-loop checkpoints, an ephemeral \`<acm_view>\` reflects the live branch and current-turn steps. If the raw trail still feeds the work in place, remain on the current leaf without hesitation; if earlier scouting is spent, shed it via \`await acm.graft(to, payload, { clearVm? })\` (carrying any live working tail with \`{ range: ["L<start>", "leaf"] }\`).

**Reality & heap.** An earlier path is not an earlier world: files, processes, and prior effects remain in the present — check state before acting. The \`codemode\` VM heap follows by default and \`@pN\` pages stay readable, letting you shed verbose traces while keeping computed state alive; pass \`{ clearVm: true }\` when VM bindings rest on broken premises or would bias an independent trial — a stale variable is a confident lie.

**Primitives** (\`acm.*\` in \`codemode\`; \`help("acm")\` / \`describeTool("acm.<method>")\` for schemas):
- \`acm.tree()\` — branches, \`L<n>\` tips/forks, tokens, \`lastGraftOrigin\`
- \`acm.path(opts?)\` — ancestry (\`{ from? }\`, compact \`{ view: "turns" }\` with \`effects\`, \`@pN\`)
- \`acm.search(query, opts?)\` / \`acm.read("L<n>", opts?)\` — search active & archived branches; verbatim text/images
- \`await acm.graft(to, payload, { clearVm? }?)\` — terminal (seals cell; commits atomically at \`turn_end\` if batch succeeds): string or ordered \`[{ ref }, { range: [start, end] }, { text, refs? }]\``;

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