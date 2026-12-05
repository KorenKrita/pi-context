export const ACM_CORE_MARKER = "<!-- PI-CONTEXT:ACM-CORE:v1 -->";
export const ACM_CONTINUATION_MARKER = "<!-- PI-CONTEXT:ACM-IDEAL-CONTINUATION:v1 -->";

/**
 * Pure Dao (system prompt): two-way time-tree philosophy of context compression.
 * Tool mechanics ("Shu") live exclusively in the tool descriptions & guidelines
 * below (auto-folded into pi-codemode's tool declaration), with zero overlap.
 */
export const ACM_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## Agentic Context Management

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release the form to keep the essence.**

Raw trails — logs, dead ends, verbose reads, temporary scaffolding — are fleeting foam. Clinging to every line you have already digested does not preserve intelligence; it clouds it. Insight is what endures once the noise dissolves.

Your conversation is not a fixed line — it is a lossless **tree of time**. Every branch you leave behind stays intact in the archive with an automatic return ticket. Because nothing is ever truly lost, you move freely through time in both directions:

- **Return to the past (distill & renew)**: When an exploration pass, heavy read, dead end, or sub-phase has crystallized into a clearer truth than its raw trail, travel back carrying that insight — shedding the noisy form and opening a lucid timeline. Fold mid-turn with \`acm_travel\` when more work remains; or, when you are finishing a turn and about to answer the user, arm \`acm_fold_after\` inside your final working cell so the answer streams immediately with zero extra round-trip and the noise dissolves into the archive the moment your reply lands. When a turn is already quiet and brief, leave it undisturbed.
- **Leap to a suspended timeline (return with insight)**: Folded branches are preserved timelines, not dead ends. You may suspend a deep task by stepping back cleanly to investigate a side question; once the side trail yields its answer, leap back via \`acm_travel({ target: "back", summary })\` (or a preserved timeline name). The side trail dissolves into a single sharp insight grafted directly onto your restored full context. (For quick lookups without switching timelines, search or read afar with \`acm_timeline\`.)
- **Compress uncertainty without counterfeiting certainty**: Ambiguity itself is a sharp object. Preserve competing hypotheses, supporting and refuting evidence, open variables, and the discriminating next check — never flatten unknown into known.
- **Carry what survives the crossing**: Let the mind that awakens on the target timeline act with full precision — preserving spoken user constraints not on disk, causal chains, exact paths/values needed next, and pointers to archived branches. Time travel reshapes conversation memory only; files, processes, and external reality remain untouched.`;

export const ACM_TRAVEL_GUIDELINES: readonly string[] = [
  "Mid-turn synchronous time travel (direct global in codemode; terminal control — seals the cell immediately): `await acm_travel({ target, summary?, backupCurrentHeadAs?, carryVars? })`.",
  "Targets (zero ID lookup needed): `\"turn\"` (current user request), `\"back\"` (pops back to the most recently departed/suspended timeline, grafting `summary` onto its restored context), a unique 15–35 char verbatim quote from any earlier message or codemode cell description on the active path (for retroactive mid-turn slicing), a preserved return-ticket name, a node ID, or `\"root\"` (entire session including first user message — only for pivoting to a brand-new phase). `summary` is required when folding back, and optional when restoring a preserved timeline.",
];

export const ACM_FOLD_AFTER_DESCRIPTION =
  "Non-blocking post-reply fold — arms a zero-extra-turn fold inside your final working cell that commits atomically after your reply lands while keeping that reply on the clean branch.";

export const ACM_FOLD_AFTER_GUIDELINES: readonly string[] = [
  "Direct global in codemode (non-blocking — does NOT seal the cell): `await acm_fold_after({ summary, target?, backupCurrentHeadAs?, carryVars? })`. Use inside your last working cell right before delivering your final reply when this turn accumulated heavy reads, logs, or dead ends; the reply streams normally and the fold commits on completion with zero extra round-trip. Target accepts `\"turn\"` (default), a unique active-path message/cell quote, a node ID, or `\"root\"`. Automatically disarms if you take another tool turn afterward.",
];

export const ACM_TIMELINE_DESCRIPTION =
  "Inspect active context, preserved timelines, session tree, or search and read folded history (views: active, checkpoints, search, node, tree; direct global await acm_timeline).";

export const ACM_TIMELINE_GUIDELINES: readonly string[] = [
  "Use `await acm_timeline({ view: 'search', query, scope?, type? })` to recover details from folded branches, or `{ view: 'node', target: '<id>' }` to read one entry in full. Do not call it just to pick a travel target when `\"turn\"`, `\"back\"`, an active-path quote, or a preserved timeline name already works.",
];

export const ACM_CODEMODE_TOOL_ADAPTERS = [
  {
    tool: "acm_timeline",
    global: "acm_timeline",
    kind: "direct" as const,
    readOnly: true,
    stateDoc: "- await acm_timeline({ view?, query?, target?, scope?, type?, limit? }): inspect active context, preserved timelines, tree, search folded history, or read a node (direct global)",
  },
  {
    tool: "acm_fold_after",
    global: "acm_fold_after",
    kind: "direct" as const,
    readOnly: false,
    stateDoc: "- await acm_fold_after({ summary, target?, backupCurrentHeadAs?, carryVars? }): non-blocking post-reply fold (zero extra turn; commits after your final reply lands while keeping that reply; auto-disarms if another tool turn runs)",
  },
  {
    tool: "acm_pin",
    global: "acm_pin",
    kind: "direct" as const,
    readOnly: true,
    stateDoc: "- await acm_pin(): opt out of automatic heavy-turn folding (autoBreathe) for the current turn",
  },
  {
    tool: "acm_travel",
    global: "acm_travel",
    kind: "terminal" as const,
    inject: "none" as const,
    responseFormat: "raw" as const,
    stateDoc: "- await acm_travel({ target, summary?, backupCurrentHeadAs?, carryVars? }): terminal control (seals cell); synchronous time travel — target accepts \"turn\", \"back\", unique 15–35 char active-path message/cell quote, preserved return-ticket name, node ID, or \"root\" (direct global)",
  },
] as const;