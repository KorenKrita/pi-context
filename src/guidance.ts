export const ACM_CORE_MARKER = "## The Tree of Time";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}

**Silence over noise. Impermanence over clinging. Lucidity over fog.** Release spent form to keep the essence.

Append-only tree (\`L<n>\`); departed branches endure intact. Fog has no felt signal — judge by the trail and cross whenever spent form eclipses what lies ahead, never waiting for the window to fill: shed in place (\`"before_current_turn"\`), rewind & branch (earlier \`L<n>\`), leap forward (\`acm.tree()\`), or synthesize at \`"root"\`.

**Carry the hinge.** Crossing yields \`ancestry(to) + payload\`. Keep only what turns the next decision: decisions bound to subject/scope/authorization, active user constraints/refusals, causal evidence (\`{ text, refs }\`), falsified paths, active effects, and open uncertainties. Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals. Use \`{ ref: "L<n>" }\` for verbatim evidence/images, \`{ range: [start, end | "leaf"] }\` for a causal slice, and \`{ ref: "current_user" }\` when \`ancestry(to)\` lacks an open ask or images.

**Mirror & barrier.** \`<acm_view>\` is terrain; on \`HARD REDLINE\`, cross immediately via \`acm.graft\` before further work. Crossing changes context, not reality (files/processes remain). \`acm.graft\` is a mid-cell barrier: prior VM bindings clear by default (\`preserveVm: false\`; \`@pN\` pages stay readable; pass \`{ preserveVm: true }\` to keep bindings), and post-barrier code continues in-cell with output/errors appended after the graft (never aborting it).

**Primitives** (\`acm.*\`; \`help("acm")\`): \`tree()\`, \`path({ from?, view?: "turns" })\`, \`search(q, opts?)\`, \`read("L<n>", opts?)\`, \`await graft(to, payload, { preserveVm? }?)\` (string or \`[{ ref }, { range }, { text, refs? }]\`).`;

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
    kind: "barrier",
    positionalArgs: ["to", "payload"],
    stateDoc:
      '- await acm.graft(to, payload, { preserveVm? }?): mid-cell barrier control — commits branch graft at turn_end (if batch succeeds), clears prior VM bindings unless { preserveVm: true }, and continues post-barrier code in clean scope; see help("acm.graft")',
  },
] as const;