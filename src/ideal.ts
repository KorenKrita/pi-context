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
import { registerCheckpointTool } from "./checkpoint-tool.js";
import { registerTimelineTool } from "./timeline-tool.js";
import { analyzeToolProtocol, findContainingAssistantToolBatch, hasOpenUserTurnAtAssistant } from "./tool-protocol.js";
import { executeTravelMutation } from "./travel-coordinator.js";

/**
 * Pure Dao guidance distilled from docs/acm-compression-design.md (PR #15) and
 * Fable's Dao/Shu/Du principle, optimized strictly for context cleanliness and
 * cognitive signal-to-noise ratio (never trading cleanliness for cache hits).
 */
export const IDEAL_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## Agentic Context Management

Compression is intelligence. Compression is continuous; folding is batched. Cadence follows durable representation gain, not action count or turn count.

Your context window is a cognitive working set — the cleanest, highest-signal representation for your next step of reasoning — not a transcript of how you got here. Raw exploration trails, dead ends, noisy logs, and superseded attempts dilute attention. To judge whether a stretch should stay raw or be folded, do not ask "is the whole task finished?"; ask:

> Is this raw stretch still the best, cleanest representation for what I need to reason about next?

Principles:
- **Clean context over raw baggage**: Whenever an exploration pass, dead end, noisy inspection, or completed sub-phase has yielded its durable signal, fold it promptly into a sharp representation so your active context stays clean. Only avoid compression thrash (folding raw details you are about to reread immediately).
- **Uncertainty fidelity**: Uncertainty itself is a compressible cognitive object. When evidence conflicts or investigation is mid-flight, compress competing hypotheses, supporting/refuting facts, open variables, discriminating next checks, and exact recovery pointers — never flatten unknown into known.
- **Continuation fidelity**: A handoff is ready when a fresh agent with no prior transcript can continue accurately from it — preserving user constraints (especially spoken constraints not on disk), causal chains, exact values/paths/identifiers needed next, and pointers to folded material.
- **Default autonomy & two different pasts**: You own context management and may fold whenever your judgment warrants it (unless the user explicitly asks you not to travel). Traveling rewrites conversation context only — it never rolls back files, processes, or external state. Folded branches remain intact in the session tree with an automatic return ticket and stay searchable or restorable.

Tools (call directly as top-level async globals in codemode — no \`tools.\` prefix, no probing needed):
- \`await acm_travel({ target, summary, backupCurrentHeadAs? })\` — terminal control (seals the current codemode cell immediately). Folds active context back to \`target\` and replaces everything after it with your free-form \`summary\`. \`target\` accepts:
  - \`"turn"\` — the current user message (keeps the user's request verbatim and folds all exploration/dead ends from this turn — fastest default, zero ID lookup)
  - \`"root"\` — the start of the session (ideal when pivoting to a new phase)
  - a unique 15–35 char verbatim quote from any message on the active path (content-addressed, zero ID lookup)
  - a checkpoint name or session node ID
- \`await acm_timeline({ view?, query?, nodeId? })\` — inspect active context, save points, session tree, or search folded history (\`{ view: "search", query }\`).
- \`await acm_checkpoint({ name?, target? })\` — optional named landmark (you do not need to create a checkpoint beforehand to travel).`;

/** Tool adapter specs so pi-codemode exposes ACM cleanly without touching pi-codemode source. */
export const ACM_CODEMODE_TOOL_ADAPTERS = [
  {
    tool: "acm_checkpoint",
    global: "acm_checkpoint",
    kind: "direct" as const,
    readOnly: false,
    stateDoc: "- await acm_checkpoint({ name?, target? }): optional named landmark on the session tree (direct global, no tools. prefix)",
  },
  {
    tool: "acm_timeline",
    global: "acm_timeline",
    kind: "direct" as const,
    readOnly: true,
    stateDoc: "- await acm_timeline({ view?, query?, nodeId? }): inspect active context, save points, tree, or search folded history (direct global, no tools. prefix)",
  },
  {
    tool: "acm_travel",
    global: "acm_travel",
    kind: "terminal" as const,
    inject: "none" as const,
    responseFormat: "raw" as const,
    stateDoc: "- await acm_travel({ target, summary, backupCurrentHeadAs? }): terminal control (seals cell); target accepts \"turn\", \"root\", a unique 15–35 char active-path quote, checkpoint name, or node ID (direct global, no tools. prefix)",
  },
] as const;

const IdealTravelParams = Type.Object({
  target: Type.String({
    minLength: 1,
    description:
      "Fold destination: \"turn\" (current user request), \"root\" (session start), a unique 15–35 char verbatim quote from the active path, a checkpoint name, or a session node ID.",
  }),
  summary: Type.String({
    minLength: 1,
    description:
      "Free-form handoff representation replacing everything after target. Carry settled facts, faithful uncertainty, spoken user constraints, exact values/paths/pointers needed next, and the next action.",
  }),
  backupCurrentHeadAs: Type.Optional(Type.String({
    description: "Optional checkpoint name for the pre-travel head (automatic return ticket is still created if omitted).",
  })),
});

export type IdealTargetResolutionMode = "root" | "turn" | "checkpoint" | "id" | "quote";

export type IdealTargetResolutionResult =
  | { ok: true; targetId: string; mode: IdealTargetResolutionMode; snappedFromId?: string }
  | {
    ok: false;
    error: "target_not_found" | "ambiguous_target" | "unsafe_target_boundary";
    message: string;
    candidates?: Array<{ id: string; role: string; snippet: string }>;
  };

function isIdealReservedTargetName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return isReservedTargetName(lower) || lower === "turn";
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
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
  const text = normalizeWhitespace(extractTextFromContent(rawContent));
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
    message: `Matched assistant entry ${entry.id} has unclosed tool calls at that boundary; use "turn", "root", or quote an earlier settled message.`,
  };
}

/**
 * Resolve acm_travel target in priority order:
 *   1. "root"
 *   2. "turn" (current user message on active branch)
 *   3. registered checkpoint label
 *   4. exact node ID in session tree
 *   5. unique verbatim quote on active branch (>= 8 normalized chars)
 */
export function resolveIdealTravelTarget(opts: {
  sessionManager: ExtensionContext["sessionManager"];
  branch: readonly SessionEntry[];
  tree: SessionTreeNode[];
  labelMaps: LabelMaps;
  targetRaw: string;
  containingBatchIndex?: number | undefined;
}): IdealTargetResolutionResult {
  const { sessionManager, branch, tree, labelMaps, targetRaw, containingBatchIndex } = opts;
  const trimmed = targetRaw.trim();
  const lower = trimmed.toLowerCase();
  const upperBound = containingBatchIndex !== undefined && containingBatchIndex >= 0
    ? containingBatchIndex
    : branch.length;

  // 1. "root"
  if (lower === "root") {
    const id = tree[0]?.entry.id ?? "";
    if (!isValidEntryId(id)) {
      return { ok: false, error: "target_not_found", message: "Error: session tree has no root entry." };
    }
    return { ok: true, targetId: id, mode: "root" };
  }

  // 2. "turn" — nearest user message before/at the current assistant batch
  if (lower === "turn") {
    for (let i = Math.min(upperBound, branch.length) - 1; i >= 0; i--) {
      const entry = branch[i]!;
      if (entry.type === "message" && entry.message.role === "user") {
        return { ok: true, targetId: entry.id, mode: "turn" };
      }
    }
    return {
      ok: false,
      error: "target_not_found",
      message: "Error: could not locate a current user message on the active branch for target 'turn'. Try 'root' or inspect acm_timeline.",
    };
  }

  // 3. Checkpoint label
  const labeledEntryId = labelMaps.labelToEntryId.get(trimmed);
  if (labeledEntryId && findInTree(tree, (n) => n.entry.id === labeledEntryId)) {
    return { ok: true, targetId: labeledEntryId, mode: "checkpoint" };
  }

  // 4. Exact session node ID (preserving legacy resolveTargetId semantics)
  const branchIds = new Set(branch.map((e) => e.id));
  const resolvedExact = resolveTargetId(sessionManager, tree, trimmed, branchIds, labelMaps);
  if (isValidEntryId(resolvedExact.id) && findInTree(tree, (n) => n.entry.id === resolvedExact.id)) {
    return { ok: true, targetId: resolvedExact.id, mode: "id" };
  }

  // 5. Unique verbatim quote on active path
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
        message: `Error: quote target matched ${matches.length} entries on the active path. Pass a more specific 15–35 char quote, "turn", "root", or one of these node IDs:\n${list}`,
      };
    }
  }

  return {
    ok: false,
    error: "target_not_found",
    message: `Error: target '${sanitizeTerminalText(trimmed)}' not found. Pass "turn", "root", a unique 15–35 char verbatim quote from the active path, a checkpoint name, or a node ID from acm_timeline({ view: "active" }).`,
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
 * Ultimate Pure-Dao ACM extension:
 * - Pure Dao system guidance focused on context cleanliness & cognitive signal
 * - Zero gauge (no tool_result suffix decoration)
 * - Free-form summary on acm_travel with zero-lookup targeting ("turn", "root",
 *   unique active-path quote, checkpoint name, or node ID)
 * - Direct codemode global contract (eliminating typeof probe turns)
 * - Full engineering safety: transactional branch mutation, auto return ticket,
 *   protocol-valid context normalization, orphan toolResult repair, and timeline search.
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

    registerCheckpointTool(pi, runtime);
    registerTimelineTool(pi, runtime);

    pi.registerTool({
      name: "acm_travel",
      label: "ACM Travel",
      description:
        "Fold conversation context back to \"turn\" (current user message), \"root\", a unique 15–35 char verbatim quote from the active path, a checkpoint name, or a node ID, replacing everything after it with your free-form summary. Replaced history stays archived in the session tree with an automatic return ticket. Rewrites conversation context only — never disk files or external state.",
      parameters: IdealTravelParams,
      async execute(toolCallId, params: Static<typeof IdealTravelParams>, signal, _onUpdate, ctx: ExtensionContext) {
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
        const currentUserTurnOpen = containingBatch
          ? hasOpenUserTurnAtAssistant(branch, containingBatch.entryIndex)
          : false;

        const tree = sessionManager.getTree();
        const entries = sessionManager.getEntries();
        const labelMaps = runtime.labelMapsFor(sessionManager, entries, () => buildLabelMaps(entries));

        const resolved = resolveIdealTravelTarget({
          sessionManager,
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

        const targetId = resolved.targetId;
        const originId = sessionManager.getLeafId();
        if (!originId || originId === targetId) {
          return {
            content: [{ type: "text" as const, text: `Already at target ${targetId}; nothing to fold.` }],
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
            summaryText.slice(0, 80),
            (name) => labelMaps.labelToEntryId.has(name) || isIdealReservedTargetName(name),
          );
        const backupPre = prevalidateCheckpointLabel(sessionManager, ticketAnchorId, desiredTicket);
        if (backupPre.ok) {
          backupPlan = { targetId: ticketAnchorId, name: desiredTicket, prevalidation: backupPre.value };
          returnTicketName = desiredTicket;
        }

        const persistedSummary = `${ACM_IDEAL_CONTINUATION_MARKER}\n${summaryText}`;
        const details = {
          kind: "acm_travel" as const,
          handoffVersion: 2 as const,
          handoffFormat: "freeform-v1" as const,
          targetMode: resolved.mode,
          toolCallId,
          currentUserTurnOpen,
          originId,
          target: targetRaw,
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

        const targetLabel = formatEntryLabel(labelMaps, targetId) ?? (resolved.mode === "quote" ? targetId : targetRaw);
        return {
          content: [{
            type: "text" as const,
            text: `Folded to ${sanitizeTerminalText(targetLabel)} (${resolved.mode}).${returnTicketName ? ` Archived branch saved as '${sanitizeTerminalText(returnTicketName)}'.` : ""} Continuing from your handoff.`,
          }],
          details: {
            kind: "acm_travel",
            handoffFormat: "freeform-v1",
            targetMode: resolved.mode,
            mutationStatus: "applied",
            persistentMutationApplied: true,
            currentUserTurnOpen,
            summaryEntryId: mutation.summaryEntryId,
            resultingLeafId: mutation.resultingLeafId,
            target: targetRaw,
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