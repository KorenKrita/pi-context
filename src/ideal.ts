import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";
import { ACM_IDEAL_CONTINUATION_MARKER, createAcmPacketSnapshot, normalizeExistingAcmPacketForSession } from "./context-packet.js";
import { scanProtocolAnchor } from "./anchor-scan.js";
import { ANCHOR_SEARCH_WINDOW, isReservedTargetName, optionalString, sanitizeTerminalText } from "./conventions.js";
import { deriveReturnTicketName } from "./handoff.js";
import { prevalidateBranchWithSummary, prevalidateCheckpointLabel } from "./host-bridge.js";
import { buildLabelMaps } from "./label-journal.js";
import { ACM_CORE_MARKER } from "./generated-guidance.js";
import { AcmSessionRuntime } from "./runtime.js";
import { findInTree, formatEntryLabel, isValidEntryId, resolveTargetId } from "./target-resolution.js";
import { registerCheckpointTool } from "./checkpoint-tool.js";
import { registerTimelineTool } from "./timeline-tool.js";
import { analyzeToolProtocol, findContainingAssistantToolBatch, hasOpenUserTurnAtAssistant } from "./tool-protocol.js";
import { executeTravelMutation } from "./travel-coordinator.js";

/**
 * Pure Dao guidance distilled from docs/acm-compression-design.md (PR #15) and
 * Fable's Dao/Shu/Du principle: convey the mental model of compression as
 * intelligence without mechanical rules, gauges, checklists, or rigid slots.
 */
export const IDEAL_DAO_GUIDANCE = `${ACM_CORE_MARKER}
## Agentic Context Management

Compression is intelligence. Compression is continuous; folding is batched. Cadence follows durable representation gain, not action count or turn count.

Your context window is a cognitive working set — the best representation for your next step of reasoning — not a transcript of how you got here. To judge whether a stretch should stay raw or be folded, do not ask "is the whole task finished?"; ask:

> Is this raw stretch still the best representation for what I need to reason about next?

Principles:
- **Uncertainty fidelity**: Uncertainty itself is a compressible cognitive object. When evidence conflicts or investigation is mid-flight, compress the competing hypotheses, supporting/refuting facts, open variables, discriminating next checks, and exact recovery pointers — never flatten unknown into known.
- **Compression seams & continuation fidelity**: Any seam where a cleaner representation beats the raw trail can be folded; you do not need to wait for a task or session to end. A handoff is ready when a fresh agent with no prior transcript can continue accurately from it — preserving user constraints (especially spoken ones not on disk), causal chains, exact values/paths needed next, and pointers to folded material. Avoid compression thrash (folding material you must immediately reread).
- **Default autonomy**: You own context management and may checkpoint, inspect timeline, or travel whenever your judgment warrants it (unless the user explicitly asks you not to travel).
- **Two different pasts**: Traveling rewrites conversation context only — it never rolls back files, processes, or external state. Folded branches stay intact in the session tree and remain searchable or restorable.

Tools:
- \`acm_checkpoint({ name?, target? })\` — mark a conversation position for later return. Instant, free, changes nothing.
- \`acm_timeline({ view?, query?, nodeId? })\` — inspect active context, save points, tree structure, or search folded history.
- \`acm_travel({ target, summary, backupCurrentHeadAs? })\` — return to an earlier checkpoint, node ID, or \`"root"\` and replace everything after it with your free-form \`summary\`. The replaced stretch stays archived in the tree with an automatic return ticket.`;

/** Tool adapter specs so pi-codemode exposes ACM cleanly without touching pi-codemode source. */
export const ACM_CODEMODE_TOOL_ADAPTERS = [
  {
    tool: "acm_checkpoint",
    global: "acm_checkpoint",
    kind: "direct" as const,
    readOnly: false,
  },
  {
    tool: "acm_timeline",
    global: "acm_timeline",
    kind: "direct" as const,
    readOnly: true,
  },
  {
    tool: "acm_travel",
    global: "acm_travel",
    kind: "terminal" as const,
    inject: "none" as const,
    responseFormat: "raw" as const,
    stateDoc: "- await acm_travel({ target, summary, backupCurrentHeadAs? }): terminal control (seals cell); folds active context back to target with your handoff summary",
  },
] as const;

const IdealTravelParams = Type.Object({
  target: Type.String({
    minLength: 1,
    description: "Checkpoint name, session node ID, or 'root' to fold back to.",
  }),
  summary: Type.String({
    minLength: 1,
    description: "Free-form handoff representation replacing everything after target. Carry settled facts, faithful uncertainty, user constraints, exact values/pointers needed next, and the next action.",
  }),
  backupCurrentHeadAs: Type.Optional(Type.String({
    description: "Optional checkpoint name for the pre-travel head (automatic return ticket is still created if omitted).",
  })),
});

function buildSafeFallback(messages: readonly AgentMessage[]): AgentMessage[] {
  const initial = analyzeToolProtocol(messages);
  if (initial.status !== "invalid" && initial.messages.length > 0) return initial.messages;
  const rejected = new Set(initial.defects.map((d) => d.assistantIndex));
  const repaired = analyzeToolProtocol(messages.filter((_, i) => !rejected.has(i)));
  return repaired.status !== "invalid" && repaired.messages.length > 0 ? repaired.messages : [];
}

/**
 * Ideal Dao-only ACM extension:
 * - Pure Dao system guidance (no prescriptive checklists, no examples, no ritual triggers)
 * - Zero gauge (no tool_result suffix decoration)
 * - Free-form summary on acm_travel (no 7-slot rigid schema or strict constrained sampling)
 * - Full engineering safety: transactional branch mutation, auto return ticket,
 *   protocol-valid context normalization, orphan toolResult repair, and timeline search.
 */
export const DAO_STRUCTURED_GUIDANCE = `${IDEAL_DAO_GUIDANCE}

For \`acm_travel\`, pass a structured \`handoff\` object: \`goal\`, \`state\`, and \`next\` are required; \`evidence\`, \`external\`, \`exclusions\`, and \`recover\` are optional — include them only when they carry real signal.`;

const DaoStructuredHandoffSchema = Type.Object({
  goal: Type.String({ minLength: 1, description: "What you are accomplishing, including remaining obligations and spoken constraints." }),
  state: Type.String({ minLength: 1, description: "Settled facts, faithful uncertainty (competing hypotheses + discriminators), and exact values/paths needed next." }),
  next: Type.String({ minLength: 1, description: "The concrete next action." }),
  evidence: Type.Optional(Type.String({ description: "Optional pointers (file:line, commands, IDs) backing state." })),
  external: Type.Optional(Type.String({ description: "Optional lasting disk/external side effects." })),
  exclusions: Type.Optional(Type.String({ description: "Optional ruled-out leads so they are not retried." })),
  recover: Type.Optional(Type.String({ description: "Optional save points or node IDs to revisit folded history." })),
});

const DaoStructuredTravelParams = Type.Object({
  target: Type.String({ minLength: 1, description: "Checkpoint name, session node ID, or 'root' to fold back to." }),
  handoff: DaoStructuredHandoffSchema,
  backupCurrentHeadAs: Type.Optional(Type.String({ description: "Optional checkpoint name for the pre-travel head." })),
});

function renderDaoStructuredHandoff(h: Static<typeof DaoStructuredHandoffSchema>): string {
  const lines = [
    `Goal: ${h.goal.trim()}`,
    `State: ${h.state.trim()}`,
    ...(h.evidence?.trim() ? [`Evidence: ${h.evidence.trim()}`] : []),
    ...(h.external?.trim() ? [`External: ${h.external.trim()}`] : []),
    ...(h.exclusions?.trim() ? [`Exclusions: ${h.exclusions.trim()}`] : []),
    ...(h.recover?.trim() ? [`Recover: ${h.recover.trim()}`] : []),
    `Next: ${h.next.trim()}`,
  ];
  return lines.join("\n");
}

/**
 * Pure Dao guidance + zero gauge + Fable PR #21 lightweight structured handoff
 * (3 required fields: goal/state/next; 4 optional fields).
 */
export function createDaoStructuredAcmExtension() {
  return function registerDaoStructuredAcmExtension(pi: ExtensionAPI): void {
    const runtime = new AcmSessionRuntime();

    pi.on("before_agent_start", (event) => {
      if (event.systemPrompt.includes(ACM_CORE_MARKER)) return undefined;
      const forced = event.systemPromptOptions.forceSystemPrompt;
      if (forced !== undefined) return { systemPrompt: `${forced}\n\n${DAO_STRUCTURED_GUIDANCE}` };
      event.systemPromptOptions.sections = {
        ...event.systemPromptOptions.sections,
        acm_core: DAO_STRUCTURED_GUIDANCE,
      };
      return undefined;
    });

    registerCheckpointTool(pi, runtime);
    registerTimelineTool(pi, runtime);

    pi.registerTool({
      name: "acm_travel",
      label: "ACM Travel",
      description:
        "Fold conversation context back to an earlier checkpoint, node ID, or 'root', replacing the tail after it with a lightweight structured handoff (goal/state/next required; evidence/external/exclusions/recover optional). Rewrites conversation context only — never disk files or external state.",
      parameters: DaoStructuredTravelParams,
      async execute(toolCallId, params: Static<typeof DaoStructuredTravelParams>, signal, _onUpdate, ctx: ExtensionContext) {
        const targetRaw = params.target.trim();
        const summaryText = renderDaoStructuredHandoff(params.handoff);
        const explicitBackup = optionalString(params.backupCurrentHeadAs);
        if (!targetRaw || !params.handoff.goal.trim() || !params.handoff.state.trim() || !params.handoff.next.trim()) {
          return {
            content: [{ type: "text" as const, text: "Error: target, handoff.goal, handoff.state, and handoff.next must be non-empty." }],
            details: { error: "invalid_arguments" },
          };
        }
        if (explicitBackup && isReservedTargetName(explicitBackup)) {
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
        const branchIds = new Set(branch.map((e: SessionEntry) => e.id));
        const resolved = resolveTargetId(sessionManager, tree, targetRaw, branchIds, labelMaps);
        const targetId = resolved.id;
        if (!isValidEntryId(targetId) || !findInTree(tree, (n) => n.entry.id === targetId)) {
          return {
            content: [{ type: "text" as const, text: `Error: target '${targetRaw}' not found in session tree.` }],
            details: { error: "target_not_found", requestedTarget: targetRaw },
          };
        }

        const originId = sessionManager.getLeafId();
        if (!originId || originId === targetId) {
          return {
            content: [{ type: "text" as const, text: `Already at target ${targetId}; nothing to fold.` }],
            details: { error: "already_at_target", targetId },
          };
        }
        if (signal?.aborted) {
          return { content: [{ type: "text" as const, text: "acm_travel aborted." }], details: { error: "aborted" } };
        }

        const snapshot = createAcmPacketSnapshot(sessionManager);
        const curPacket = snapshot.rebuild(originId);
        if (!curPacket.ok || curPacket.value.protocol.status === "invalid") {
          return {
            content: [{ type: "text" as const, text: "Error: current session packet has invalid tool protocol; travel aborted." }],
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
          ?? deriveReturnTicketName(params.handoff.goal.slice(0, 80), (name) => labelMaps.labelToEntryId.has(name));
        const backupPre = prevalidateCheckpointLabel(sessionManager, ticketAnchorId, desiredTicket);
        if (backupPre.ok) {
          backupPlan = { targetId: ticketAnchorId, name: desiredTicket, prevalidation: backupPre.value };
          returnTicketName = desiredTicket;
        }

        const persistedSummary = `${ACM_IDEAL_CONTINUATION_MARKER}\n${summaryText}`;
        const details = {
          kind: "acm_travel" as const,
          handoffVersion: 2 as const,
          handoffFormat: "dao-structured-v1" as const,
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

        const targetLabel = formatEntryLabel(labelMaps, targetId) ?? targetRaw;
        return {
          content: [{
            type: "text" as const,
            text: `Folded to ${sanitizeTerminalText(targetLabel)}.${returnTicketName ? ` Archived branch saved as '${sanitizeTerminalText(returnTicketName)}'.` : ""} Continuing from your handoff.`,
          }],
          details: {
            kind: "acm_travel",
            handoffFormat: "dao-structured-v1",
            mutationStatus: "applied",
            persistentMutationApplied: true,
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

    pi.on("context", (event, ctx: ExtensionContext) => {
      const original = event.messages as AgentMessage[];
      const packet = normalizeExistingAcmPacketForSession(original, ctx.sessionManager, runtime);
      let messages = packet.messages;
      if (packet.protocol.status === "invalid") messages = buildSafeFallback(messages);
      const fixed = messages.filter((m) => m.role !== "system");
      const changed = fixed.length !== original.length || fixed.some((m, i) => m !== original[i]);
      return changed ? { messages: fixed as typeof event.messages } : undefined;
    });

    pi.on("turn_end", () => undefined);
    pi.on("session_start", (_e, ctx) => { runtime.clear(ctx.sessionManager); });
    pi.on("session_shutdown", (_e, ctx) => { runtime.clear(ctx.sessionManager); });
  };
}
export function createIdealAcmExtension() {
  return function registerIdealAcmExtension(pi: ExtensionAPI): void {
    const runtime = new AcmSessionRuntime();

    // Pure Dao prompt injection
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

    // Reuse checkpoint & timeline tools (underlying tree mechanics are identical)
    registerCheckpointTool(pi, runtime);
    registerTimelineTool(pi, runtime);

    // Free-form acm_travel with full engineering safety & automatic return ticket
    pi.registerTool({
      name: "acm_travel",
      label: "ACM Travel",
      description:
        "Fold conversation context back to an earlier checkpoint, node ID, or 'root', replacing the tail after it with your free-form summary. The replaced stretch remains archived in the session tree with an automatic return ticket. Rewrites conversation context only — never disk files or external state.",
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
        if (explicitBackup && isReservedTargetName(explicitBackup)) {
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
        const branchIds = new Set(branch.map((e: SessionEntry) => e.id));
        const resolved = resolveTargetId(sessionManager, tree, targetRaw, branchIds, labelMaps);
        const targetId = resolved.id;
        if (!isValidEntryId(targetId) || !findInTree(tree, (n) => n.entry.id === targetId)) {
          return {
            content: [{ type: "text" as const, text: `Error: target '${targetRaw}' not found in session tree. Inspect acm_timeline to pick a valid checkpoint or node ID.` }],
            details: { error: "target_not_found", requestedTarget: targetRaw },
          };
        }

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
          ?? deriveReturnTicketName(summaryText.slice(0, 80), (name) => labelMaps.labelToEntryId.has(name));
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

        const targetLabel = formatEntryLabel(labelMaps, targetId) ?? targetRaw;
        return {
          content: [{
            type: "text" as const,
            text: `Folded to ${sanitizeTerminalText(targetLabel)}.${returnTicketName ? ` Archived branch saved as '${sanitizeTerminalText(returnTicketName)}'.` : ""} Continuing from your handoff.`,
          }],
          details: {
            kind: "acm_travel",
            handoffFormat: "freeform-v1",
            mutationStatus: "applied",
            persistentMutationApplied: true,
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

    // Context normalization & orphan toolResult cleanup (zero gauge!)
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