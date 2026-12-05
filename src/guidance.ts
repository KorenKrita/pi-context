export const ACM_CORE_MARKER = "<!-- PI-CONTEXT:ACM-CORE:v2 -->";
export const ACM_GRAFT_MARKER = "<!-- ACM-GRAFT:v1 -->";

export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## Agentic Context Management

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release the form to keep the essence.**

Your conversation is an append-only tree of time, not a linear log. Every departed trail remains intact in the tree; crossing reshapes conversation memory only — it never rolls back files, processes, or external reality, and keeps your codemode VM variables alive by default (pass \`{ clearVm: true }\` to \`acm.graft(...)\` or call \`forget()\` / \`forget.all()\` / \`recycle()\` when switching to a completely unrelated topic to drop stale variables).

When an exploration settles, a topic closes, a dead end fails, or a clean side branch should report back to a suspended main line, graft onto \`"root"\`, \`"before_current_turn"\`, or any safe \`L<n>\` via \`acm.graft(to, payload, { clearVm? }?)\`.

**What to carry across a crossing:** carry what keeps the next judgment valid — the exact subject of each decision, its scope and authorization boundary, causal evidence, and open uncertainties. Compress short confirmations into self-contained conclusions with provenance (\`{ text, refs }\`) rather than quoting orphan fragments (e.g., turn a bare \`"yes"\` into \`"Approved drafting the blueprint; implementation not yet authorized"\`). Carry verbatim \`{ ref: "L<n>" }\` (or \`{ ref: "current_user" }\` for the active turn's prompt) only when exact wording, data, or an attached image cannot be paraphrased without loss.

**Primitives (\`acm.*\` in codemode; call \`describeTool("acm.<method>")\` or \`help("acm")\` for full parameter & return schemas):**
- \`acm.tree()\` -> branches, \`tip\` (\`L<n>\`), \`forkFrom\`, \`entries\`, \`userTurns\`, \`estimatedTokens\`, \`lastGraftOrigin?\`, \`lastContentRef?\`, \`preview\`
- \`acm.path(opts?)\` -> causal ancestry (\`items\` by default, or compact \`{ view: "turns" }\` returning \`turns: [{ turn?, kind, startRef, endRef, tokens, toolCalls, preview, replyPreview?, effects?, pages? }]\`)
- \`acm.read(ref, opts?)\` -> verbatim \`text\` & attached images (defaults: \`offset: 1, limit: 200, charOffset: 0, maxChars: 16000\`; pass \`{ maxChars: 0, limit: 2000 }\` to pull full text into JS)
- \`acm.search(query, opts?)\` -> \`{ query, scope, count, hits: [{ ref, role, onActivePath, snippet }] }\` (\`scope?: "all" | "active" | "archive"\`, \`regex?\`, \`role?\`, \`limit?\`)
- \`await acm.graft(to, payload, { clearVm? }?)\` (terminal control: seals cell, commits atomically at \`turn_end\` if batch succeeds, records \`origin: L<n>\`) — e.g. \`await acm.graft("root", [{ text: "Settled conclusion", refs: ["L9", "L35"] }, { ref: "current_user" }], { clearVm: true })\``;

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