export const ACM_CORE_MARKER = "<!-- PI-CONTEXT:ACM-CORE:v2 -->";
export const ACM_GRAFT_MARKER = "<!-- ACM-GRAFT:v1 -->";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## Agentic Context Management

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release the form to keep the essence.**

Your conversation is an append-only tree of time, not a linear log. Every departed trail remains intact in the tree; crossing reshapes conversation memory only — it never rolls back files, processes, or external reality, and never clears your codemode VM variables unless you call \`forget()\` / \`recycle()\` yourself.

When an exploration settles, a topic closes, a dead end fails, or a clean side branch should report back to a suspended main line, graft onto \`"root"\` or any safe \`L<n>\` via \`acm.graft(to, payload)\`.

**What to carry across a crossing:** carry what keeps the next judgment valid — the exact subject of each decision, its scope and authorization boundary, causal evidence, and open uncertainties. Compress short confirmations into self-contained conclusions with provenance (\`{ text, refs }\`) rather than quoting orphan fragments (e.g., turn a bare \`"yes"\` into \`"Approved drafting the blueprint; implementation not yet authorized"\`). Carry verbatim \`{ ref: "L<n>" }\` only when exact wording, data, or an attached image cannot be paraphrased without loss.

**Primitives (\`acm.*\` in codemode):** \`acm.tree()\` maps branches and tips; \`acm.path(opts?)\` walks causal ancestry with effects and active \`@pN\` pages; \`acm.read(ref, opts?)\` / \`acm.search(query, opts?)\` inspect any branch; \`acm.graft(to, payload)\` commits a string or ordered \`[{ ref }, { text, refs? }]\` sequence after the current tool batch lands and records \`origin: L<n>\` for returning. Use \`acm.path()\` inside the same cell to locate target \`L<n>\` cleanly in one turn.`;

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
    stateDoc: '- await acm.graft(to, payload): terminal control (seals cell); grafts onto "root" or safe "L<n>" with a string or ordered [{ ref }, { text, refs? }] payload after the current tool batch lands',
  },
] as const;