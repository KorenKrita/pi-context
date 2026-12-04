import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { ACM_IDEAL_CONTINUATION_MARKER, createAcmPacketSnapshot, normalizeExistingAcmPacketForSession } from "./context-packet.js";
import { scanProtocolAnchor } from "./anchor-scan.js";
import { ANCHOR_SEARCH_WINDOW, isReservedTargetName, optionalString, sanitizeTerminalText } from "./conventions.js";
import { deriveReturnTicketName } from "./handoff.js";
import { prevalidateBranchWithSummary, prevalidateCheckpointLabel } from "./host-bridge.js";
import { buildLabelMaps, type LabelMaps } from "./label-journal.js";
import { ACM_CORE_MARKER } from "./generated-guidance.js";
import { AcmSessionRuntime } from "./runtime.js";
import { extractTextFromContent, findInTree, formatEntryLabel, isValidEntryId, resolveTargetId } from "./target-resolution.js";
import { registerTimelineTool } from "./timeline-tool.js";
import { analyzeToolProtocol, findContainingAssistantToolBatch, hasOpenUserTurnAtAssistant } from "./tool-protocol.js";
import { executeTravelMutation } from "./travel-coordinator.js";

/**
 * Pure Dao (system prompt): two-way time-tree philosophy of context compression.
 * Tool mechanics ("Shu") live exclusively in the tool descriptions & guidelines
 * below (auto-folded into pi-codemode's tool declaration), with zero overlap.
 */
export const IDEAL_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## Agentic Context Management

**Silence over noise. Impermanence over clinging. Lucidity over fog.**
**Release the form to keep the essence.**

Raw trails — logs, dead ends, verbose reads, temporary scaffolding — are fleeting foam. Clinging to every line you have already digested does not preserve intelligence; it clouds it. Insight is what endures once the noise dissolves.

Your conversation is not a fixed line — it is a lossless **tree of time**. Every branch you leave behind stays intact in the archive with an automatic return ticket. Because nothing is ever truly lost, you move freely through time in both directions:

- **Return to the past (distill & renew)**: When an exploration pass, heavy read, dead end, or sub-phase has crystallized into a clearer truth than its raw trail, travel back carrying that insight — shedding the noisy form and opening a lucid timeline. Fold mid-turn with \`acm_travel\` when more work remains; or, when you are finishing a turn and about to answer the user, arm \`acm_fold_after\` inside your final working cell so the answer streams immediately with zero extra round-trip and the noise dissolves into the archive the moment your reply lands. When a turn is already quiet and brief, leave it undisturbed.
- **Leap to a suspended timeline (return with insight)**: Folded branches are preserved timelines, not dead ends. You may suspend a deep task by stepping back cleanly to investigate a side question; once the side trail yields its answer, leap back via \`acm_travel({ target: "back", summary })\` (or a preserved timeline name). The side trail dissolves into a single sharp insight grafted directly onto your restored full context. (For quick lookups without switching timelines, search or read afar with \`acm_timeline\`.)
- **Compress uncertainty without counterfeiting certainty**: Ambiguity itself is a sharp object. Preserve competing hypotheses, supporting and refuting evidence, open variables, and the discriminating next check — never flatten unknown into known.
- **Carry what survives the crossing**: Let the mind that awakens on the target timeline act with full precision — preserving spoken user constraints not on disk, causal chains, exact paths/values needed next, and pointers to archived branches. Time travel reshapes conversation memory only; files, processes, and external reality remain untouched.`;

/** Crisp tool contracts ("Shu") folded natively into codemode's tool declaration. */
export const IDEAL_TRAVEL_GUIDELINES: readonly string[] = [
  "Mid-turn synchronous time travel (direct global in codemode; terminal control — seals the cell immediately): `await acm_travel({ target, summary?, backupCurrentHeadAs? })`.",
  "Targets (zero ID lookup needed): `\"turn\"` (current user request), `\"back\"` (pops back to the most recently departed/suspended timeline, grafting `summary` onto its restored context), a unique 15–35 char verbatim quote from any earlier message or codemode cell description on the active path (for retroactive mid-turn slicing), a preserved return-ticket name, a node ID, or `\"root\"` (entire session including first user message — only for pivoting to a brand-new phase). `summary` is required when folding back, and optional when restoring a preserved timeline.",
];

export const IDEAL_FOLD_AFTER_DESCRIPTION =
  "Non-blocking post-reply fold — arms a zero-extra-turn fold inside your final working cell that commits atomically after your reply lands while keeping that reply on the clean branch.";

export const IDEAL_FOLD_AFTER_GUIDELINES: readonly string[] = [
  "Direct global in codemode (non-blocking — does NOT seal the cell): `await acm_fold_after({ target, summary, backupCurrentHeadAs? })`. Use inside your last working cell right before delivering your final reply when this turn accumulated heavy reads, logs, or dead ends; the reply streams normally and the fold commits on completion with zero extra round-trip. Target accepts `\"turn\"` (default), a unique active-path message/cell quote, a node ID, or `\"root\"`. Automatically disarms if you take another tool turn afterward.",
];

export const IDEAL_TIMELINE_DESCRIPTION =
  "Inspect active context, preserved timelines, session tree, or search and read folded history (views: active, checkpoints, search, node, tree; direct global await acm_timeline).";

export const IDEAL_TIMELINE_GUIDELINES: readonly string[] = [
  "Use `await acm_timeline({ view: 'search', query, scope?, type? })` to recover details from folded branches, or `{ view: 'node', target: '<id>' }` to read one entry in full. Do not call it just to pick a travel target when `\"turn\"`, `\"back\"`, an active-path quote, or a preserved timeline name already works.",
];

/** Tool adapter specs so pi-codemode exposes ACM cleanly without touching pi-codemode source. */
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
    stateDoc: "- await acm_fold_after({ target, summary, backupCurrentHeadAs? }): non-blocking post-reply fold (zero extra turn; commits after your final reply lands while keeping that reply; auto-disarms if another tool turn runs)",
  },
  {
    tool: "acm_travel",
    global: "acm_travel",
    kind: "terminal" as const,
    inject: "none" as const,
    responseFormat: "raw" as const,
    stateDoc: "- await acm_travel({ target, summary?, backupCurrentHeadAs? }): terminal control (seals cell); synchronous time travel — target accepts \"turn\", \"back\", unique 15–35 char active-path message/cell quote, preserved return-ticket name, node ID, or \"root\" (direct global)",
  },
] as const;

const IdealTravelParams = Type.Object({
  target: Type.String({
    minLength: 1,
    description:
      "Destination timeline anchor: \"turn\" (current user request), \"back\" (most recently departed/suspended timeline), a unique 15–35 char verbatim quote from an active-path message or cell description, a preserved return-ticket name, a node ID, or \"root\".",
  }),
  summary: Type.Optional(Type.String({
    description:
      "Free-form insight carried across the crossing. Required when folding back; optional when restoring a preserved off-path timeline without adding new text.",
  })),
  backupCurrentHeadAs: Type.Optional(Type.String({
    description: "Optional name for the timeline you are leaving (an automatic return ticket is still created if omitted).",
  })),
});

const IdealFoldAfterParams = Type.Object({
  target: Type.String({
    minLength: 1,
    description:
      "Active-path fold anchor: \"turn\" (current user request), a unique 15–35 char verbatim quote from an earlier active-path message or cell description, an active-path node ID, or \"root\".",
  }),
  summary: Type.String({
    minLength: 1,
    description:
      "Free-form high-signal summary replacing the raw work between target and your upcoming final reply (your final reply will remain attached right after this summary).",
  }),
  backupCurrentHeadAs: Type.Optional(Type.String({
    description: "Optional name for the archived full branch (an automatic return ticket is still created if omitted).",
  })),
});

export type IdealTargetResolutionMode = "root" | "turn" | "back" | "checkpoint" | "id" | "quote";

export type IdealTargetResolutionResult =
  | { ok: true; targetId: string; mode: IdealTargetResolutionMode; fromOffPath: boolean; resolvedTicketName?: string; snappedFromId?: string }
  | {
    ok: false;
    error: "target_not_found" | "ambiguous_target" | "unsafe_target_boundary";
    message: string;
    candidates?: Array<{ id: string; role: string; snippet: string }>;
  };

interface PendingPostReplyFold {
  targetId: string;
  targetRaw: string;
  targetMode: IdealTargetResolutionMode;
  summaryText: string;
  explicitBackup?: string | undefined;
  armedBatchEntryId?: string | undefined;
  armedToolCallId: string;
}

function isIdealReservedTargetName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return isReservedTargetName(lower) || lower === "turn" || lower === "back";
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Deterministically reconstruct the preserved-timeline stack from persisted
 * branch_summary entries so target="back" and continuation timeline listings
 * work identically across restarts and resumed sessions.
 */
export function buildPreservedTimelineStack(
  entries: readonly SessionEntry[],
  labelMaps: LabelMaps,
  activeBranchIds: ReadonlySet<string>,
): Array<{ name: string; entryId: string }> {
  const stack: Array<{ name: string; entryId: string }> = [];
  for (const entry of entries) {
    if (entry.type !== "branch_summary") continue;
    const d = entry.details as Record<string, unknown> | undefined;
    if (d?.kind !== "acm_travel") continue;
    if (d.targetMode === "back") {
      stack.pop();
      continue;
    }
    const ticket = typeof d.backupCurrentHeadAs === "string" && d.backupCurrentHeadAs.trim()
      ? d.backupCurrentHeadAs.trim()
      : null;
    if (!ticket) continue;
    const ownerId = labelMaps.labelToEntryId.get(ticket);
    if (!ownerId) continue;
    const existingIdx = stack.findIndex((item) => item.name === ticket);
    if (existingIdx >= 0) stack.splice(existingIdx, 1);
    stack.push({ name: ticket, entryId: ownerId });
  }
  return stack.filter((item) => !activeBranchIds.has(item.entryId));
}

function extractToolCallDescriptions(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null || (part as { type?: unknown }).type !== "toolCall") continue;
    const args = (part as { arguments?: unknown }).arguments;
    if (typeof args === "object" && args !== null && typeof (args as { description?: unknown }).description === "string") {
      const desc = (args as { description: string }).description.trim();
      if (desc) parts.push(desc);
    }
  }
  return parts.join(" ");
}

function extractEntrySearchText(entry: SessionEntry): { role: string; text: string } | null {
  if (entry.type === "branch_summary") {
    const raw = typeof entry.summary === "string" ? entry.summary : "";
    const stripped = raw.startsWith(ACM_IDEAL_CONTINUATION_MARKER)
      ? raw.slice(ACM_IDEAL_CONTINUATION_MARKER.length)
      : raw;
    const text = normalizeWhitespace(stripped);
    return text.length > 0 ? { role: "branch_summary", text } : null;
  }
  if (entry.type !== "message") return null;
  const msg = entry.message;
  if (msg.role === "toolResult" || msg.role === "bashExecution" || (msg.role as string) === "system") return null;
  const rawContent = "content" in msg ? msg.content : "summary" in msg ? msg.summary : "";
  const visible = extractTextFromContent(rawContent);
  const callDescs = msg.role === "assistant" ? extractToolCallDescriptions(rawContent) : "";
  const text = normalizeWhitespace([visible, callDescs].filter(Boolean).join(" "));
  if (!text) return null;
  return { role: msg.role, text };
}

function getAssistantToolCallIds(entry: SessionEntry): string[] {
  if (entry.type !== "message" || entry.message.role !== "assistant") return [];
  const content = entry.message.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const part of content) {
    if (typeof part === "object" && part !== null && (part as { type?: unknown }).type === "toolCall") {
      const tc = part as ToolCall;
      if (typeof tc.id === "string" && tc.id.length > 0) ids.push(tc.id);
    }
  }
  return ids;
}

/**
 * If a quote hits an assistant message that carries toolCall blocks, branching
 * directly on that assistant entry would leave unpaired tool calls in the active
 * packet. Snap forward to the final matching toolResult of that batch when the
 * entire batch is closed strictly before `exclusiveUpperBound`.
 */
function snapToProtocolSafeAnchor(
  branch: readonly SessionEntry[],
  index: number,
  exclusiveUpperBound: number,
): { ok: true; entryId: string; snapped: boolean } | { ok: false; message: string } {
  const entry = branch[index]!;
  const callIds = getAssistantToolCallIds(entry);
  if (callIds.length === 0) {
    return { ok: true, entryId: entry.id, snapped: false };
  }
  const needed = new Set(callIds);
  let lastMatchedIndex = index;
  for (let i = index + 1; i < exclusiveUpperBound; i++) {
    const next = branch[i]!;
    if (next.type === "message" && next.message.role === "toolResult" && needed.has(next.message.toolCallId)) {
      needed.delete(next.message.toolCallId);
      lastMatchedIndex = i;
      if (needed.size === 0) {
        return { ok: true, entryId: branch[lastMatchedIndex]!.id, snapped: true };
      }
      continue;
    }
    if (next.type === "message" && next.message.role === "toolResult") {
      continue;
    }
    break;
  }
  return {
    ok: false,
    message: `Matched assistant entry ${entry.id} has unclosed tool calls at that boundary; use "turn", "root", or quote an earlier settled message/cell.`,
  };
}

/**
 * Resolve acm_travel / acm_fold_after target in priority order:
 *   1. "root"
 *   2. "turn" (current user message on active branch)
 *   3. "back" (most recently departed/suspended off-path timeline)
 *   4. registered return-ticket / checkpoint label
 *   5. exact node ID in session tree
 *   6. unique verbatim quote on active branch (message text OR toolCall description, >= 8 chars)
 */
export function resolveIdealTravelTarget(opts: {
  sessionManager: ExtensionContext["sessionManager"];
  entries: readonly SessionEntry[];
  branch: readonly SessionEntry[];
  tree: SessionTreeNode[];
  labelMaps: LabelMaps;
  targetRaw: string;
  containingBatchIndex?: number | undefined;
}): IdealTargetResolutionResult {
  const { sessionManager, entries, branch, tree, labelMaps, targetRaw, containingBatchIndex } = opts;
  const trimmed = targetRaw.trim();
  const lower = trimmed.toLowerCase();
  const branchIds = new Set(branch.map((e) => e.id));
  const upperBound = containingBatchIndex !== undefined && containingBatchIndex >= 0
    ? containingBatchIndex
    : branch.length;

  // 1. "root"
  if (lower === "root") {
    const id = tree[0]?.entry.id ?? "";
    if (!isValidEntryId(id)) {
      return { ok: false, error: "target_not_found", message: "Error: session tree has no root entry." };
    }
    return { ok: true, targetId: id, mode: "root", fromOffPath: !branchIds.has(id) };
  }

  // 2. "turn" — nearest user message before/at the current assistant batch
  if (lower === "turn") {
    for (let i = Math.min(upperBound, branch.length) - 1; i >= 0; i--) {
      const entry = branch[i]!;
      if (entry.type === "message" && entry.message.role === "user") {
        return { ok: true, targetId: entry.id, mode: "turn", fromOffPath: false };
      }
    }
    return {
      ok: false,
      error: "target_not_found",
      message: "Error: could not locate a current user message on the active branch for target 'turn'. Try 'root' or inspect acm_timeline.",
    };
  }

  // 3. "back" — pop the most recently departed/suspended off-path timeline
  if (lower === "back") {
    const stack = buildPreservedTimelineStack(entries, labelMaps, branchIds);
    const top = stack[stack.length - 1];
    if (!top || !findInTree(tree, (n) => n.entry.id === top.entryId)) {
      return {
        ok: false,
        error: "target_not_found",
        message: "Error: no preserved off-path timeline is currently available for target 'back'. Inspect acm_timeline({ view: 'checkpoints' }) to see archived branches.",
      };
    }
    return { ok: true, targetId: top.entryId, mode: "back", fromOffPath: true, resolvedTicketName: top.name };
  }

  // 4. Preserved return-ticket / label
  const labeledEntryId = labelMaps.labelToEntryId.get(trimmed);
  if (labeledEntryId && findInTree(tree, (n) => n.entry.id === labeledEntryId)) {
    return { ok: true, targetId: labeledEntryId, mode: "checkpoint", fromOffPath: !branchIds.has(labeledEntryId), resolvedTicketName: trimmed };
  }

  // 5. Exact session node ID
  const resolvedExact = resolveTargetId(sessionManager, tree, trimmed, branchIds, labelMaps);
  if (isValidEntryId(resolvedExact.id) && findInTree(tree, (n) => n.entry.id === resolvedExact.id)) {
    return { ok: true, targetId: resolvedExact.id, mode: "id", fromOffPath: resolvedExact.fromOffPath };
  }

  // 6. Unique verbatim quote on active path (message text OR codemode cell description)
  const needle = normalizeWhitespace(trimmed);
  if (needle.length >= 8) {
    const searchableEnd = containingBatchIndex !== undefined && containingBatchIndex >= 0
      ? containingBatchIndex
      : Math.max(0, branch.length - 1);

    const exactMatches: Array<{ index: number; id: string; role: string; text: string }> = [];
    const ciMatches: Array<{ index: number; id: string; role: string; text: string }> = [];
    const lowerNeedle = needle.toLowerCase();

    for (let i = 0; i < searchableEnd; i++) {
      const entry = branch[i]!;
      const extracted = extractEntrySearchText(entry);
      if (!extracted) continue;
      if (extracted.text.includes(needle)) {
        exactMatches.push({ index: i, id: entry.id, role: extracted.role, text: extracted.text });
      } else if (extracted.text.toLowerCase().includes(lowerNeedle)) {
        ciMatches.push({ index: i, id: entry.id, role: extracted.role, text: extracted.text });
      }
    }

    const matches = exactMatches.length > 0 ? exactMatches : ciMatches;
    if (matches.length === 1) {
      const hit = matches[0]!;
      const snapped = snapToProtocolSafeAnchor(branch, hit.index, searchableEnd);
      if (!snapped.ok) {
        return { ok: false, error: "unsafe_target_boundary", message: `Error: ${snapped.message}` };
      }
      return {
        ok: true,
        targetId: snapped.entryId,
        mode: "quote",
        fromOffPath: false,
        ...(snapped.snapped ? { snappedFromId: hit.id } : {}),
      };
    }

    if (matches.length > 1) {
      const candidates = matches.slice(-5).map((m) => ({
        id: m.id,
        role: m.role,
        snippet: m.text.length > 90 ? `${m.text.slice(0, 90)}…` : m.text,
      }));
      const list = candidates.map((c) => `- ${c.id} (${c.role}): "${sanitizeTerminalText(c.snippet)}"`).join("\n");
      return {
        ok: false,
        error: "ambiguous_target",
        candidates,
        message: `Error: quote target matched ${matches.length} entries on the active path. Pass a more specific 15–35 char quote, "turn", "back", "root", or one of these node IDs:\n${list}`,
      };
    }
  }

  return {
    ok: false,
    error: "target_not_found",
    message: `Error: target '${sanitizeTerminalText(trimmed)}' not found. Pass "turn", "back", a unique 15–35 char quote from an active-path message or cell description, a preserved return-ticket name, a node ID from acm_timeline({ view: "active" }), or "root".`,
  };
}

function buildSafeFallback(messages: readonly AgentMessage[]): AgentMessage[] {
  const initial = analyzeToolProtocol(messages);
  if (initial.status !== "invalid" && initial.messages.length > 0) return initial.messages;
  const rejected = new Set(initial.defects.map((d) => d.assistantIndex));
  const repaired = analyzeToolProtocol(messages.filter((_, i) => !rejected.has(i)));
  return repaired.status !== "invalid" && repaired.messages.length > 0 ? repaired.messages : [];
}

/**
 * Ultimate Pure-Dao ACM extension (Fusion 1 + 2 + Move 37):
 * - Three orthogonal checkpoint-free primitives: acm_travel (sync two-way),
 *   acm_fold_after (zero-extra-turn post-reply fold), acm_timeline (read/search).
 */
export function createIdealAcmExtension() {
  return function registerIdealAcmExtension(pi: ExtensionAPI): void {
    const runtime = new AcmSessionRuntime();
    const pendingFolds = new WeakMap<object, PendingPostReplyFold>();

    pi.on("before_agent_start", (event) => {
      if (event.systemPrompt.includes(ACM_CORE_MARKER)) return undefined;
      const forced = event.systemPromptOptions.forceSystemPrompt;
      if (forced !== undefined) return { systemPrompt: `${forced}\n\n${IDEAL_DAO_GUIDANCE}` };
      event.systemPromptOptions.sections = {
        ...event.systemPromptOptions.sections,
        acm_core: IDEAL_DAO_GUIDANCE,
      };
      return undefined;
    });

    registerTimelineTool(pi, runtime, {
      description: IDEAL_TIMELINE_DESCRIPTION,
      promptSnippet: "Inspect active context or search/read folded history",
      promptGuidelines: [...IDEAL_TIMELINE_GUIDELINES],
      minimal: true,
    });

    // Move 37: Non-blocking post-reply fold (zero extra round-trip)
    pi.registerTool({
      name: "acm_fold_after",
      label: "ACM Fold After",
      description: IDEAL_FOLD_AFTER_DESCRIPTION,
      promptSnippet: "Arm a non-blocking fold that commits automatically after your final reply lands",
      promptGuidelines: [...IDEAL_FOLD_AFTER_GUIDELINES],
      parameters: IdealFoldAfterParams,
      async execute(toolCallId, params: Static<typeof IdealFoldAfterParams>, _signal, _onUpdate, ctx: ExtensionContext) {
        const targetRaw = params.target.trim();
        const summaryText = params.summary.trim();
        const explicitBackup = optionalString(params.backupCurrentHeadAs);
        if (!targetRaw || !summaryText) {
          return {
            content: [{ type: "text" as const, text: "Error: target and summary must be non-empty strings." }],
            details: { error: "invalid_arguments" },
          };
        }
        if (explicitBackup && isIdealReservedTargetName(explicitBackup)) {
          return {
            content: [{ type: "text" as const, text: `Error: '${explicitBackup}' is a reserved target name.` }],
            details: { error: "reserved_backup_name" },
          };
        }

        const sessionManager = ctx.sessionManager;
        const branch = sessionManager.getBranch();
        const containingBatch = findContainingAssistantToolBatch(branch, toolCallId);
        const tree = sessionManager.getTree();
        const entries = sessionManager.getEntries();
        const labelMaps = runtime.labelMapsFor(sessionManager, entries, () => buildLabelMaps(entries));

        const resolved = resolveIdealTravelTarget({
          sessionManager,
          entries,
          branch,
          tree,
          labelMaps,
          targetRaw,
          containingBatchIndex: containingBatch?.entryIndex,
        });
        if (!resolved.ok) {
          return {
            content: [{ type: "text" as const, text: resolved.message }],
            details: { error: resolved.error, requestedTarget: targetRaw },
          };
        }
        if (resolved.fromOffPath || resolved.mode === "back") {
          return {
            content: [{
              type: "text" as const,
              text: "Error: acm_fold_after only folds back along the active path after your reply. Use synchronous acm_travel to leap to a preserved off-path timeline.",
            }],
            details: { error: "off_path_not_allowed", requestedTarget: targetRaw },
          };
        }

        const branchPre = prevalidateBranchWithSummary(sessionManager, resolved.targetId);
        if (!branchPre.ok) {
          return {
            content: [{ type: "text" as const, text: `Error: cannot arm fold at '${targetRaw}': ${branchPre.message}` }],
            details: { error: branchPre.error },
          };
        }

        pendingFolds.set(sessionManager as object, {
          targetId: resolved.targetId,
          targetRaw: resolved.mode === "quote" ? resolved.targetId : targetRaw,
          targetMode: resolved.mode,
          summaryText,
          explicitBackup,
          armedBatchEntryId: containingBatch?.entryId,
          armedToolCallId: toolCallId,
        });

        return {
          content: [{
            type: "text" as const,
            text: `Armed post-reply fold to ${sanitizeTerminalText(resolved.mode === "quote" ? resolved.targetId : targetRaw)} (${resolved.mode}). Deliver your final reply normally — the fold will commit automatically once your reply lands (or disarm if you take another tool turn).`,
          }],
          details: {
            kind: "acm_fold_after",
            armed: true,
            targetId: resolved.targetId,
            targetMode: resolved.mode,
          },
        };
      },
    });

    // Synchronous two-way time travel
    pi.registerTool({
      name: "acm_travel",
      label: "ACM Travel",
      description:
        "Travel through the session time tree to \"turn\" (current user request), \"back\" (most recently departed/suspended timeline), a unique 15–35 char active-path message or cell description quote, a preserved return-ticket name, a node ID, or \"root\". Conversation context only — never rolls back disk files or external state.",
      promptSnippet: "Travel back to distill context or leap to a preserved timeline with new insight",
      promptGuidelines: [...IDEAL_TRAVEL_GUIDELINES],
      parameters: IdealTravelParams,
      async execute(toolCallId, params: Static<typeof IdealTravelParams>, signal, _onUpdate, ctx: ExtensionContext) {
        const targetRaw = params.target.trim();
        const summaryText = typeof params.summary === "string" ? params.summary.trim() : "";
        const explicitBackup = optionalString(params.backupCurrentHeadAs);
        if (!targetRaw) {
          return {
            content: [{ type: "text" as const, text: "Error: target must be a non-empty string." }],
            details: { error: "invalid_arguments" },
          };
        }
        if (explicitBackup && isIdealReservedTargetName(explicitBackup)) {
          return {
            content: [{ type: "text" as const, text: `Error: '${explicitBackup}' is a reserved target name.` }],
            details: { error: "reserved_backup_name" },
          };
        }

        const sessionManager = ctx.sessionManager;
        // Synchronous travel supersedes any armed post-reply fold
        pendingFolds.delete(sessionManager as object);

        const branch = sessionManager.getBranch();
        const containingBatch = findContainingAssistantToolBatch(branch, toolCallId);
        const currentUserTurnOpen = containingBatch
          ? hasOpenUserTurnAtAssistant(branch, containingBatch.entryIndex)
          : false;

        const tree = sessionManager.getTree();
        const entries = sessionManager.getEntries();
        const labelMaps = runtime.labelMapsFor(sessionManager, entries, () => buildLabelMaps(entries));

        const resolved = resolveIdealTravelTarget({
          sessionManager,
          entries,
          branch,
          tree,
          labelMaps,
          targetRaw,
          containingBatchIndex: containingBatch?.entryIndex,
        });
        if (!resolved.ok) {
          return {
            content: [{ type: "text" as const, text: resolved.message }],
            details: {
              error: resolved.error,
              requestedTarget: targetRaw,
              ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
            },
          };
        }

        if (!resolved.fromOffPath && !summaryText) {
          return {
            content: [{ type: "text" as const, text: "Error: summary is required when folding back on the active path (it is optional only when leaping to a preserved off-path timeline)." }],
            details: { error: "invalid_arguments" },
          };
        }

        const targetId = resolved.targetId;
        const originId = sessionManager.getLeafId();
        if (!originId || originId === targetId) {
          return {
            content: [{ type: "text" as const, text: `Already at target ${targetId}; nothing to travel.` }],
            details: { error: "already_at_target", targetId },
          };
        }
        if (signal?.aborted) {
          return {
            content: [{ type: "text" as const, text: "acm_travel aborted." }],
            details: { error: "aborted" },
          };
        }

        const snapshot = createAcmPacketSnapshot(sessionManager);
        const curPacket = snapshot.rebuild(originId);
        if (!curPacket.ok || curPacket.value.protocol.status === "invalid") {
          return {
            content: [{ type: "text" as const, text: "Error: current session packet has invalid tool protocol; travel aborted before mutation." }],
            details: { error: "current_protocol_invalid" },
          };
        }

        const branchPre = prevalidateBranchWithSummary(sessionManager, targetId);
        if (!branchPre.ok) {
          return {
            content: [{ type: "text" as const, text: `Error: cannot branch from '${targetRaw}': ${branchPre.message}` }],
            details: { error: branchPre.error },
          };
        }

        let backupPlan: Parameters<typeof executeTravelMutation>[0]["backup"];
        let returnTicketName: string | null = null;
        const anchorScan = scanProtocolAnchor({
          branch,
          startIndex: branch.length - 1,
          window: ANCHOR_SEARCH_WINDOW,
          signal,
          rebuild: snapshot.rebuild,
        });
        const ticketAnchorId = anchorScan.entryId ?? originId;
        const existingTicket = labelMaps.entryToLabel.get(ticketAnchorId);
        const desiredTicket = explicitBackup
          ?? existingTicket
          ?? deriveReturnTicketName(
            (summaryText || resolved.resolvedTicketName || targetRaw).slice(0, 80),
            (name) => labelMaps.labelToEntryId.has(name) || isIdealReservedTargetName(name),
          );
        const backupPre = prevalidateCheckpointLabel(sessionManager, ticketAnchorId, desiredTicket);
        if (backupPre.ok) {
          backupPlan = { targetId: ticketAnchorId, name: desiredTicket, prevalidation: backupPre.value };
          returnTicketName = desiredTicket;
        }

        const targetBranchIds = new Set(sessionManager.getBranch(targetId).map((e) => e.id));
        const existingPreserved = buildPreservedTimelineStack(entries, labelMaps, targetBranchIds)
          .filter((item) => !(resolved.mode === "back" && item.name === resolved.resolvedTicketName))
          .map((item) => item.name);
        const preservedTimelines = [
          ...(returnTicketName && !targetBranchIds.has(ticketAnchorId) ? [returnTicketName] : []),
          ...existingPreserved.filter((n) => n !== returnTicketName),
        ].slice(0, 3);

        const displayTarget = resolved.resolvedTicketName ?? (resolved.mode === "quote" ? targetId : targetRaw);
        const persistedSummary = summaryText
          ? `${ACM_IDEAL_CONTINUATION_MARKER}\n${summaryText}`
          : ACM_IDEAL_CONTINUATION_MARKER;
        const details = {
          kind: "acm_travel" as const,
          handoffVersion: 2 as const,
          handoffFormat: "freeform-v1" as const,
          targetMode: resolved.mode,
          fromOffPath: resolved.fromOffPath,
          preservedTimelines,
          toolCallId,
          currentUserTurnOpen,
          originId,
          target: displayTarget,
          targetId,
          backupCurrentHeadAs: returnTicketName,
        };

        const mutation = executeTravelMutation({
          sessionManager,
          targetId,
          summary: persistedSummary,
          details,
          ...(backupPlan ? { backup: backupPlan } : {}),
        });
        if (!mutation.ok) {
          return {
            content: [{ type: "text" as const, text: `Error: travel failed: ${mutation.message}` }],
            details: { error: mutation.error, hostError: mutation.hostError },
          };
        }

        const targetLabel = formatEntryLabel(labelMaps, targetId) ?? displayTarget;
        const actionVerb = resolved.fromOffPath ? "Restored timeline" : "Folded to";
        return {
          content: [{
            type: "text" as const,
            text: `${actionVerb} ${sanitizeTerminalText(targetLabel)} (${resolved.mode}).${returnTicketName ? ` Departed branch saved as '${sanitizeTerminalText(returnTicketName)}'.` : ""} Continuing from your handoff.`,
          }],
          details: {
            kind: "acm_travel",
            handoffFormat: "freeform-v1",
            targetMode: resolved.mode,
            fromOffPath: resolved.fromOffPath,
            mutationStatus: "applied",
            persistentMutationApplied: true,
            currentUserTurnOpen,
            summaryEntryId: mutation.summaryEntryId,
            resultingLeafId: mutation.resultingLeafId,
            target: displayTarget,
            targetId,
            originId,
            backupCurrentHeadAs: returnTicketName,
            backupEntryId: mutation.backupLabelEntryId ?? null,
          },
        };
      },
    });

    // Context normalization & orphan toolResult cleanup (zero gauge)
    pi.on("context", (event, ctx: ExtensionContext) => {
      const original = event.messages as AgentMessage[];
      const packet = normalizeExistingAcmPacketForSession(original, ctx.sessionManager, runtime);
      let messages = packet.messages;
      if (packet.protocol.status === "invalid") {
        messages = buildSafeFallback(messages);
      }
      const fixed = messages.filter((m) => m.role !== "system");
      const changed = fixed.length !== original.length || fixed.some((m, i) => m !== original[i]);
      return changed ? { messages: fixed as typeof event.messages } : undefined;
    });

    // Auto-disarm stale acm_fold_after if the agent takes another tool turn or fails/aborts
    pi.on("turn_end", (event, ctx) => {
      const pending = pendingFolds.get(ctx.sessionManager as object);
      if (!pending) return undefined;
      if (event.outcome !== "completed") {
        pendingFolds.delete(ctx.sessionManager as object);
        return undefined;
      }
      if (event.toolResults.length > 0 && pending.armedBatchEntryId && event.messageEntryId !== pending.armedBatchEntryId) {
        pendingFolds.delete(ctx.sessionManager as object);
      }
      return undefined;
    });

    // Commit armed post-reply fold atomically at agent_end, keeping the final reply attached
    pi.on("agent_end", (_event, ctx) => {
      const sessionManager = ctx.sessionManager;
      const pending = pendingFolds.get(sessionManager as object);
      if (!pending) return;
      pendingFolds.delete(sessionManager as object);

      const branch = sessionManager.getBranch();
      // Earlier extensions (e.g. token-stats, pi-autoname) may append custom/session_info
      // metadata entries during agent_end before us; scan backward to the trailing message.
      let finalEntry: SessionEntry | undefined;
      let finalIndex = -1;
      for (let i = branch.length - 1; i >= 0; i--) {
        const candidate = branch[i]!;
        if (candidate.type === "message") {
          finalEntry = candidate;
          finalIndex = i;
          break;
        }
      }
      if (!finalEntry || finalEntry.type !== "message" || finalEntry.message.role !== "assistant") return;
      const finalMsg = finalEntry.message;
      if (finalMsg.stopReason === "aborted" || finalMsg.stopReason === "error") return;
      if (getAssistantToolCallIds(finalEntry).length > 0) return;

      const targetIndex = branch.findIndex((e) => e.id === pending.targetId);
      if (targetIndex < 0 || finalIndex <= targetIndex) return;

      const entries = sessionManager.getEntries();
      const labelMaps = runtime.labelMapsFor(sessionManager, entries, () => buildLabelMaps(entries));
      const snapshot = createAcmPacketSnapshot(sessionManager);
      const curPacket = snapshot.rebuild(finalEntry.id);
      if (!curPacket.ok || curPacket.value.protocol.status === "invalid") return;
      const branchPre = prevalidateBranchWithSummary(sessionManager, pending.targetId);
      if (!branchPre.ok) return;

      let backupPlan: Parameters<typeof executeTravelMutation>[0]["backup"];
      let returnTicketName: string | null = null;
      const existingTicket = labelMaps.entryToLabel.get(finalEntry.id);
      const desiredTicket = pending.explicitBackup
        ?? existingTicket
        ?? deriveReturnTicketName(
          pending.summaryText.slice(0, 80),
          (name) => labelMaps.labelToEntryId.has(name) || isIdealReservedTargetName(name),
        );
      const backupPre = prevalidateCheckpointLabel(sessionManager, finalEntry.id, desiredTicket);
      if (backupPre.ok) {
        backupPlan = { targetId: finalEntry.id, name: desiredTicket, prevalidation: backupPre.value };
        returnTicketName = desiredTicket;
      }

      const targetBranchIds = new Set(sessionManager.getBranch(pending.targetId).map((e) => e.id));
      const existingPreserved = buildPreservedTimelineStack(entries, labelMaps, targetBranchIds).map((item) => item.name);
      const preservedTimelines = [
        ...(returnTicketName && !targetBranchIds.has(finalEntry.id) ? [returnTicketName] : []),
        ...existingPreserved.filter((n) => n !== returnTicketName),
      ].slice(0, 3);

      const persistedSummary = `${ACM_IDEAL_CONTINUATION_MARKER}\n${pending.summaryText}`;
      const details = {
        kind: "acm_travel" as const,
        handoffVersion: 2 as const,
        handoffFormat: "freeform-v1" as const,
        targetMode: pending.targetMode,
        fromOffPath: false,
        deferredFold: true,
        preservedTimelines,
        toolCallId: pending.armedToolCallId,
        currentUserTurnOpen: false,
        originId: finalEntry.id,
        target: pending.targetRaw,
        targetId: pending.targetId,
        backupCurrentHeadAs: returnTicketName,
      };

      const mutation = executeTravelMutation({
        sessionManager,
        targetId: pending.targetId,
        summary: persistedSummary,
        details,
        ...(backupPlan ? { backup: backupPlan } : {}),
      });
      if (!mutation.ok) return;

      // Re-attach the delivered final assistant reply right after the branch_summary
      const appendMessage = (sessionManager as unknown as { appendMessage?: (m: AgentMessage) => string }).appendMessage;
      if (typeof appendMessage === "function") {
        appendMessage.call(sessionManager, finalMsg);
      }
    });

    pi.on("agent_start", (_e, ctx) => { pendingFolds.delete(ctx.sessionManager as object); });
    pi.on("session_start", (_e, ctx) => {
      pendingFolds.delete(ctx.sessionManager as object);
      runtime.clear(ctx.sessionManager);
    });
    pi.on("session_shutdown", (_e, ctx) => {
      pendingFolds.delete(ctx.sessionManager as object);
      runtime.clear(ctx.sessionManager);
    });
  };
}