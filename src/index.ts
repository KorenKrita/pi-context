import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";
import { ACM_CONTINUATION_MARKER, ACM_CORE_MARKER, ACM_DAO_GUIDANCE, ACM_FOLD_AFTER_DESCRIPTION, ACM_FOLD_AFTER_GUIDELINES, ACM_TIMELINE_DESCRIPTION, ACM_TIMELINE_GUIDELINES, ACM_TRAVEL_GUIDELINES } from "./guidance.js";
import { findContainingAssistantBatch, findProtocolSafeAnchor, getAssistantToolCallIds, hasOpenUserTurn, normalizeAcmContext, type AcmTravelDetails } from "./protocol.js";
import { buildLabelMaps, buildPreservedStack, cleanText, deriveReturnTicket, isReservedName, renderTimelineView, resolveTarget, type TargetMode } from "./tree.js";

export { ACM_CODEMODE_TOOL_ADAPTERS, ACM_CONTINUATION_MARKER, ACM_CORE_MARKER, ACM_DAO_GUIDANCE } from "./guidance.js";
export { normalizeAcmContext, findProtocolSafeAnchor } from "./protocol.js";
export { buildLabelMaps, buildPreservedStack, resolveTarget, renderTimelineView } from "./tree.js";

const TravelParams = Type.Object({
  target: Type.String({ minLength: 1, description: 'Anchor: "turn", "back", unique active-path quote, timeline name, node ID, or "root".' }),
  summary: Type.Optional(Type.String({ description: "Free-form insight carried across the crossing (required when folding back; optional when restoring a preserved timeline)." })),
  backupCurrentHeadAs: Type.Optional(Type.String({ description: "Optional unique name for the timeline being departed." })),
});

const FoldAfterParams = Type.Object({
  target: Type.Optional(Type.String({ minLength: 1, description: 'Active-path anchor (defaults to "turn"): "turn", unique active-path quote, node ID, or "root".' })),
  summary: Type.String({ minLength: 1, description: "High-signal summary replacing raw work between target and your upcoming final reply." }),
  backupCurrentHeadAs: Type.Optional(Type.String({ description: "Optional unique name for the archived full branch." })),
});

const TimelineSchema = Type.Object({
  view: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("checkpoints"), Type.Literal("search"), Type.Literal("node"), Type.Literal("tree")])),
  limit: Type.Optional(Type.Integer({ minimum: 1 })),
  verbose: Type.Optional(Type.Boolean()),
  filter: Type.Optional(Type.String({ minLength: 1 })),
  query: Type.Optional(Type.String({ minLength: 1 })),
  scope: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("archive")])),
  type: Type.Optional(Type.Union([Type.Literal("user"), Type.Literal("summary"), Type.Literal("tool")])),
  target: Type.Optional(Type.String({ minLength: 1 })),
}, { additionalProperties: false });

interface PendingFold { targetId: string; targetRaw: string; targetMode: TargetMode; summaryText: string; explicitBackup?: string | undefined; armedBatchEntryId: string; armedToolCallId: string; }
type HostSM = ExtensionContext["sessionManager"] & {
  branch?: (id: string) => void;
  branchWithSummary?: (id: string, summary: string, details?: unknown, fromHook?: boolean) => string;
  appendLabelChange?: (id: string, label: string | undefined) => string;
  appendMessage?: (message: AgentMessage) => string;
};
interface FoldCommitOpts { targetId: string; displayTarget: string; targetMode: TargetMode; fromOffPath: boolean; deferredFold?: boolean; resolvedTicketName?: string | undefined; originId: string; ticketAnchorId: string; summaryText: string; explicitBackup?: string | undefined; toolCallId: string; currentUserTurnOpen: boolean; }

const errReply = (text: string, error: string) => ({ content: [{ type: "text" as const, text }], details: { error } });

function commitFold(sm: HostSM, opts: FoldCommitOpts): { ok: true; summaryEntryId: string; returnTicket: string | null } | { ok: false; message: string } {
  if (typeof sm.branchWithSummary !== "function") return { ok: false, message: "SessionManager lacks branchWithSummary." };
  if (!sm.getEntry(opts.targetId)) return { ok: false, message: `Target '${opts.targetId}' not found.` };

  const entries = sm.getEntries();
  const labels = buildLabelMaps(entries);
  const existingLabel = labels.entryToLabel.get(opts.ticketAnchorId);
  const desired = opts.explicitBackup
    ?? existingLabel
    ?? deriveReturnTicket((opts.summaryText || opts.resolvedTicketName || opts.displayTarget).slice(0, 80), (n) => labels.labelToEntryId.has(n));

  const owner = labels.labelToEntryId.get(desired);
  if (opts.explicitBackup && owner && owner !== opts.ticketAnchorId) {
    return { ok: false, message: `backupCurrentHeadAs '${opts.explicitBackup}' is already used by another timeline (${owner}). Choose a unique name or omit it.` };
  }

  let createdLabel = false;
  let returnTicket: string | null = null;
  if (owner === opts.ticketAnchorId) {
    returnTicket = desired;
  } else if (!owner && typeof sm.appendLabelChange === "function") {
    try { sm.appendLabelChange(opts.ticketAnchorId, desired); createdLabel = true; returnTicket = desired; } catch (e) {
      return { ok: false, message: `Failed to save return ticket: ${e instanceof Error ? e.message : String(e)}` };
    }
  }

  const targetBranchIds = new Set(sm.getBranch(opts.targetId).map((e) => e.id));
  const prior = buildPreservedStack(entries, labels, targetBranchIds)
    .filter((x) => !(opts.targetMode === "back" && (x.name === opts.resolvedTicketName || x.entryId === opts.targetId)))
    .map((x) => x.name);
  const selfTicket = !opts.deferredFold && returnTicket && !targetBranchIds.has(opts.ticketAnchorId) ? [returnTicket] : [];
  const preservedTimelines = [...selfTicket, ...prior.filter((n) => n !== returnTicket)].slice(0, 3);

  const details: AcmTravelDetails = {
    kind: "acm_travel",
    handoffVersion: 2,
    handoffFormat: "freeform-v1",
    targetMode: opts.targetMode,
    fromOffPath: opts.fromOffPath,
    ...(opts.deferredFold ? { deferredFold: true } : {}),
    preservedTimelines,
    toolCallId: opts.toolCallId,
    currentUserTurnOpen: opts.currentUserTurnOpen,
    originId: opts.originId,
    target: opts.displayTarget,
    targetId: opts.targetId,
    backupCurrentHeadAs: returnTicket,
  };
  const persisted = opts.summaryText ? `${ACM_CONTINUATION_MARKER}\n${opts.summaryText}` : ACM_CONTINUATION_MARKER;

  try {
    return { ok: true, summaryEntryId: sm.branchWithSummary(opts.targetId, persisted, details, true), returnTicket };
  } catch (err) {
    const notes: string[] = [];
    // Pi 1.6 switches leafId to targetId before persisting; restore originId so failed travel never strands the active branch
    if (sm.getLeafId() !== opts.originId && typeof sm.branch === "function") {
      try { sm.branch(opts.originId); } catch (e) { notes.push(`leaf restore failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
    if (createdLabel && typeof sm.appendLabelChange === "function") {
      try { sm.appendLabelChange(opts.ticketAnchorId, existingLabel); } catch (e) { notes.push(`label '${desired}' rollback failed: ${e instanceof Error ? e.message : String(e)}`); }
    }
    const base = err instanceof Error ? err.message : String(err);
    return { ok: false, message: notes.length ? `${base} (${notes.join("; ")})` : base };
  }
}

export function createAcmExtension() {
  return function registerAcmExtension(pi: ExtensionAPI): void {
    const pendingFolds = new WeakMap<object, PendingFold>();

    pi.on("before_agent_start", (event) => {
      if (event.systemPrompt.includes(ACM_CORE_MARKER)) return undefined;
      if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
        return { systemPrompt: `${event.systemPromptOptions.forceSystemPrompt}\n\n${ACM_DAO_GUIDANCE}` };
      }
      event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, acm_core: ACM_DAO_GUIDANCE };
      return undefined;
    });

    pi.registerTool({
      name: "acm_timeline",
      label: "ACM Timeline",
      description: ACM_TIMELINE_DESCRIPTION,
      promptSnippet: "Inspect active context or search/read folded history",
      promptGuidelines: [...ACM_TIMELINE_GUIDELINES],
      parameters: TimelineSchema,
      async execute(_id, params: Static<typeof TimelineSchema>, _sig, _upd, ctx) {
        const sm = ctx.sessionManager;
        const entries = sm.getEntries();
        const res = renderTimelineView(sm.getBranch(), entries, sm.getTree(), buildLabelMaps(entries), sm.getLeafId(), params);
        return { content: [{ type: "text" as const, text: res.text }], details: res.error ? { error: res.error } : { view: params.view ?? "active" } };
      },
    });

    pi.registerTool({
      name: "acm_fold_after",
      label: "ACM Fold After",
      description: ACM_FOLD_AFTER_DESCRIPTION,
      promptSnippet: "Arm a non-blocking fold that commits automatically after your final reply lands",
      promptGuidelines: [...ACM_FOLD_AFTER_GUIDELINES],
      parameters: FoldAfterParams,
      async execute(toolCallId, params: Static<typeof FoldAfterParams>, _sig, _upd, ctx) {
        const targetRaw = (params.target?.trim() || "turn");
        const summaryText = params.summary.trim();
        const explicitBackup = params.backupCurrentHeadAs?.trim() || undefined;
        if (!summaryText) return errReply("Error: summary must be non-empty.", "invalid_arguments");
        if (explicitBackup && isReservedName(explicitBackup)) return errReply(`Error: '${explicitBackup}' is reserved.`, "reserved_backup_name");

        const sm = ctx.sessionManager;
        const branch = sm.getBranch();
        const entries = sm.getEntries();
        const batch = findContainingAssistantBatch(branch, toolCallId);
        if (!batch) return errReply("Error: cannot arm acm_fold_after outside an active assistant tool batch (e.g. after a same-batch acm_travel).", "batch_not_found");

        const labels = buildLabelMaps(entries);
        if (explicitBackup && labels.labelToEntryId.has(explicitBackup)) {
          return errReply(`Error: backupCurrentHeadAs '${explicitBackup}' is already used by another timeline. Choose a unique name or omit it.`, "backup_name_collision");
        }
        const resolved = resolveTarget({ entries, branch, tree: sm.getTree(), labelMaps: labels, targetRaw, containingBatchIndex: batch.entryIndex });
        if (!resolved.ok) return errReply(resolved.message, resolved.error);
        if (resolved.fromOffPath || resolved.mode === "back") {
          return errReply("Error: acm_fold_after only folds back along the active path. Use acm_travel for off-path leaps.", "off_path_not_allowed");
        }

        const display = resolved.mode === "quote" ? resolved.targetId : targetRaw;
        pendingFolds.set(sm as object, {
          targetId: resolved.targetId,
          targetRaw: display,
          targetMode: resolved.mode,
          summaryText,
          explicitBackup,
          armedBatchEntryId: batch.entryId,
          armedToolCallId: toolCallId,
        });
        return {
          content: [{ type: "text" as const, text: `Armed post-reply fold to ${cleanText(display)} (${resolved.mode}). Deliver your final reply normally — commits once your reply lands (disarms if another tool turn runs or an error occurs).` }],
          details: { kind: "acm_fold_after", armed: true, targetId: resolved.targetId, targetMode: resolved.mode },
        };
      },
    });

    pi.registerTool({
      name: "acm_travel",
      label: "ACM Travel",
      description: 'Travel through the session time tree to "turn", "back", a unique active-path quote, a preserved timeline name, a node ID, or "root". Conversation context only — never rolls back files or external state.',
      promptSnippet: "Travel back to distill context or leap to a preserved timeline with new insight",
      promptGuidelines: [...ACM_TRAVEL_GUIDELINES],
      parameters: TravelParams,
      async execute(toolCallId, params: Static<typeof TravelParams>, signal, _upd, ctx) {
        const targetRaw = params.target.trim();
        const summaryText = typeof params.summary === "string" ? params.summary.trim() : "";
        const explicitBackup = params.backupCurrentHeadAs?.trim() || undefined;
        if (!targetRaw) return errReply("Error: target must be non-empty.", "invalid_arguments");
        if (explicitBackup && isReservedName(explicitBackup)) return errReply(`Error: '${explicitBackup}' is reserved.`, "reserved_backup_name");
        if (signal?.aborted) return errReply("acm_travel aborted.", "aborted");

        const sm = ctx.sessionManager as HostSM;
        pendingFolds.delete(sm as object);
        const branch = sm.getBranch();
        const entries = sm.getEntries();
        const batch = findContainingAssistantBatch(branch, toolCallId);
        const labels = buildLabelMaps(entries);
        const resolved = resolveTarget({ entries, branch, tree: sm.getTree(), labelMaps: labels, targetRaw, containingBatchIndex: batch?.entryIndex });
        if (!resolved.ok) return errReply(resolved.message, resolved.error);
        if (!resolved.fromOffPath && !summaryText) return errReply("Error: summary is required when folding back on the active path.", "invalid_arguments");

        const originId = sm.getLeafId();
        if (!originId || originId === resolved.targetId) return errReply(`Already at target ${resolved.targetId}.`, "already_at_target");

        const displayTarget = resolved.resolvedTicketName ?? (resolved.mode === "quote" ? resolved.targetId : targetRaw);
        const applied = commitFold(sm, {
          targetId: resolved.targetId,
          displayTarget,
          targetMode: resolved.mode,
          fromOffPath: resolved.fromOffPath,
          resolvedTicketName: resolved.resolvedTicketName,
          originId,
          ticketAnchorId: findProtocolSafeAnchor(branch, batch ? batch.entryIndex - 1 : branch.length - 1) ?? originId,
          summaryText,
          explicitBackup,
          toolCallId,
          currentUserTurnOpen: batch ? hasOpenUserTurn(branch, batch.entryIndex) : false,
        });
        if (!applied.ok) return errReply(`Error: travel failed: ${applied.message}`, "travel_failed");

        const targetLabel = labels.entryToLabel.get(resolved.targetId) ?? displayTarget;
        return {
          content: [{ type: "text" as const, text: `${resolved.fromOffPath ? "Restored timeline" : "Folded to"} ${cleanText(targetLabel)} (${resolved.mode}).${applied.returnTicket ? ` Departed branch saved as '${cleanText(applied.returnTicket)}'.` : ""} Continuing from your handoff.` }],
          details: { kind: "acm_travel", handoffFormat: "freeform-v1", targetMode: resolved.mode, fromOffPath: resolved.fromOffPath, summaryEntryId: applied.summaryEntryId, target: displayTarget, targetId: resolved.targetId, backupCurrentHeadAs: applied.returnTicket },
        };
      },
    });

    pi.on("context", (event, ctx) => {
      const original = event.messages as AgentMessage[];
      const normalized = normalizeAcmContext(original, ctx.sessionManager.getBranch());
      return normalized.length !== original.length || normalized.some((m, i) => m !== original[i])
        ? { messages: normalized as typeof event.messages }
        : undefined;
    });

    pi.on("turn_end", (event, ctx) => {
      const pending = pendingFolds.get(ctx.sessionManager as object);
      if (!pending) return undefined;
      const anyError = event.toolResults.some((r) => r.isError);
      const laterToolTurn = event.toolResults.length > 0 && event.messageEntryId !== pending.armedBatchEntryId;
      if (event.outcome !== "completed" || anyError || laterToolTurn) {
        pendingFolds.delete(ctx.sessionManager as object);
      }
      return undefined;
    });

    pi.on("agent_end", (_event, ctx) => {
      const sm = ctx.sessionManager as HostSM;
      const pending = pendingFolds.get(sm as object);
      if (!pending) return;
      pendingFolds.delete(sm as object);

      const branch = sm.getBranch();
      let finalEntry: SessionEntry | undefined;
      let finalIndex = -1;
      for (let i = branch.length - 1; i >= 0; i--) {
        if (branch[i]!.type === "message") { finalEntry = branch[i]!; finalIndex = i; break; }
      }
      if (!finalEntry || finalEntry.type !== "message" || finalEntry.message.role !== "assistant") return;
      const finalMsg = finalEntry.message;
      if (finalMsg.stopReason === "aborted" || finalMsg.stopReason === "error" || getAssistantToolCallIds(finalEntry).length > 0) return;

      const targetIdx = branch.findIndex((e) => e.id === pending.targetId);
      const armedIdx = branch.findIndex((e) => e.id === pending.armedBatchEntryId);
      if (targetIdx < 0 || armedIdx < 0 || finalIndex <= targetIdx) return;
      // Disarm if a new user message (steer/followUp) arrived after arming so it is never folded under a stale summary
      for (let i = armedIdx + 1; i < finalIndex; i++) {
        const e = branch[i]!;
        if (e.type === "message" && e.message.role === "user") return;
      }

      const applied = commitFold(sm, {
        targetId: pending.targetId,
        displayTarget: pending.targetRaw,
        targetMode: pending.targetMode,
        fromOffPath: false,
        deferredFold: true,
        originId: finalEntry.id,
        ticketAnchorId: finalEntry.id,
        summaryText: pending.summaryText,
        explicitBackup: pending.explicitBackup,
        toolCallId: pending.armedToolCallId,
        currentUserTurnOpen: false,
      });
      if (applied.ok && typeof sm.appendMessage === "function") {
        try { sm.appendMessage(finalMsg); } catch {
          // Restore original leaf containing finalMsg if re-attachment fails
          if (typeof sm.branch === "function") try { sm.branch(finalEntry.id); } catch {}
        }
      }
    });

    const clear = (_e: unknown, ctx: ExtensionContext) => { pendingFolds.delete(ctx.sessionManager as object); };
    pi.on("agent_start", clear);
    pi.on("session_start", clear);
    pi.on("session_shutdown", clear);
  };
}

export const createIdealAcmExtension = createAcmExtension;
export default createAcmExtension();