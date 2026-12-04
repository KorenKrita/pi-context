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

- **Return to the past (distill & renew)**: When an exploration pass, heavy read, dead end, or sub-phase has crystallized into a clearer truth than its raw trail, travel back via \`acm_travel\` carrying that insight — like sending a letter to an earlier self — shedding the noisy form and opening a lucid timeline. You can also suspend a deep task by stepping back cleanly to investigate a side question without polluting the main thread. When the present is already quiet and brief, leave it undisturbed.
- **Leap to a suspended timeline (return with insight)**: Folded branches are preserved timelines, not dead ends. Once a side investigation yields its answer, you need not rebuild the suspended task from scratch — call \`acm_travel\` with \`target: "back"\` (or a preserved timeline name) carrying the distilled finding in \`summary\`. The side trail dissolves into a single sharp insight grafted directly onto your restored full context. (For quick lookups without switching timelines, search or read afar with \`acm_timeline\`.)
- **Compress uncertainty without counterfeiting certainty**: Ambiguity itself is a sharp object. Preserve competing hypotheses, supporting and refuting evidence, open variables, and the discriminating next check — never flatten unknown into known.
- **Carry what survives the crossing**: Let the mind that awakens on the target timeline act with full precision — preserving spoken user constraints not on disk, causal chains, exact paths/values needed next, and pointers to archived branches. Time travel reshapes conversation memory only; files, processes, and external reality remain untouched.`;

/** Crisp tool contracts ("Shu") folded natively into codemode's tool declaration. */
export const IDEAL_TRAVEL_GUIDELINES: readonly string[] = [
  "Direct global in codemode (terminal control — seals the cell immediately): `await acm_travel({ target, summary?, backupCurrentHeadAs? })`.",
  "Targets (zero ID lookup needed): `\"turn\"` (default — keeps the current user request verbatim and folds earlier work in this turn), `\"back\"` (pops back to the most recently departed/suspended timeline, grafting `summary` onto its restored context), a unique 15–35 char verbatim quote from any earlier message or codemode cell description on the active path (for retroactive mid-turn slicing), a preserved return-ticket name, a node ID, or `\"root\"` (folds the entire session including the first user message — only for pivoting to a brand-new phase). `summary` is required when folding back, and optional when simply restoring a preserved timeline.",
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
    tool: "acm_travel",
    global: "acm_travel",
    kind: "terminal" as const,
    inject: "none" as const,
    responseFormat: "raw" as const,
    stateDoc: "- await acm_travel({ target, summary?, backupCurrentHeadAs? }): terminal control (seals cell); target accepts \"turn\", \"back\", unique 15–35 char active-path message/cell quote, preserved return-ticket name, node ID, or \"root\" (direct global)",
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

export type IdealTargetResolutionMode = "root" | "turn" | "back" | "checkpoint" | "id" | "quote";

export type IdealTargetResolutionResult =
  | { ok: true; targetId: string; mode: IdealTargetResolutionMode; fromOffPath: boolean; resolvedTicketName?: string; snappedFromId?: string }
  | {
    ok: false;
    error: "target_not_found" | "ambiguous_target" | "unsafe_target_boundary";
    message: string;
    candidates?: Array<{ id: string; role: string; snippet: string }>;
  };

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
 * Resolve acm_travel target in priority order:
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
 * Ultimate Pure-Dao ACM extension (checkpoint-free two-way time-tree primitives).
 */
export function createIdealAcmExtension() {
  return function registerIdealAcmExtension(pi: ExtensionAPI): void {
    const runtime = new AcmSessionRuntime();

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
    });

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

        // summary is required when folding back on active path; optional when restoring a preserved off-path timeline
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

        // Automatic return ticket anchored on protocol-complete prefix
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

        // Compute top-3 preserved off-path timeline names visible after this crossing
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

    // Keep turn_end hook so Pi refreshes agent.state.messages from SessionManager after travel
    pi.on("turn_end", () => undefined);
    pi.on("session_start", (_e, ctx) => { runtime.clear(ctx.sessionManager); });
    pi.on("session_shutdown", (_e, ctx) => { runtime.clear(ctx.sessionManager); });
  };
}