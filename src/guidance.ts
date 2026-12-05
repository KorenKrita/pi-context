export const ACM_CORE_MARKER = "<!-- PI-CONTEXT:ACM-CORE:v2 -->";
export const ACM_GRAFT_MARKER = "<!-- ACM-GRAFT:v1 -->";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## Agentic Context Management

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release the form to keep the essence.**

Your conversation is an append-only tree of time, not a linear log. Every departed trail remains intact in the tree; crossing reshapes conversation memory only — it never rolls back files, processes, or external reality, and keeps your codemode VM variables alive by default (pass \`{ clearVm: true }\` to \`acm.graft(...)\` or call \`forget()\` / \`forget.all()\` / \`recycle()\` when switching to a completely unrelated topic to drop stale variables).

When an exploration settles, a topic closes, a dead end fails, or a clean side branch should report back to a suspended main line, graft onto \`"root"\`, \`"before_current_turn"\`, or any safe \`L<n>\` via \`acm.graft(to, payload, { clearVm? }?)\`.

**What to carry across a crossing:** carry what keeps the next judgment valid — the exact subject of each decision, its scope and authorization boundary, causal evidence, and open uncertainties. Compress short confirmations into self-contained conclusions with provenance (\`{ text, refs }\`) rather than quoting orphan fragments (e.g., turn a bare \`"yes"\` into \`"Approved drafting the blueprint; implementation not yet authorized"\`). Carry verbatim \`{ ref: "L<n>" }\` (or \`{ ref: "current_user" }\` for the active turn's prompt) only when exact wording, data, or an attached image cannot be paraphrased without loss.

**Primitives (\`acm.*\` in codemode):**
- \`acm.tree()\` -> \`{ activeLeaf, branches: [{ tip, active, forkFrom, userTurns, estimatedTokens, lastGraftOrigin? }] }\`
- \`acm.path(opts?)\` -> default \`{ leaf, total, items: [{ ref, role, tokens, preview, effects?, pages?, graft? }] }\`; pass \`{ view: "turns" }\` for compact per-turn grouping \`{ leaf, total, totalTokens, turns: [{ turn?, kind, startRef, endRef, tokens, toolCalls, preview, replyPreview?, effects?, pages? }] }\`
- \`acm.read(ref, opts?)\` / \`acm.search(query, opts?)\` inspect verbatim text and images across active and archived branches
- \`await acm.graft(to, payload, { clearVm? }?)\` (terminal control: seals cell, commits after the current tool batch lands, records \`origin: L<n>\`) — supports \`to: "before_current_turn"\`, \`{ ref: "current_user" }\`, and \`{ clearVm: true }\`; e.g. \`await acm.graft("root", [{ text: "Settled conclusion", refs: ["L9", "L35"] }, { ref: "current_user" }], { clearVm: true })\``;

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
    stateDoc: '- await acm.graft(to, payload, { clearVm? }?): terminal control (seals cell); grafts onto "root", "before_current_turn", or safe "L<n>" with a string or ordered [{ ref }, { text, refs? }] payload (supports { ref: "current_user" }); pass { clearVm: true } to reset codemode VM',
  },
] as const;