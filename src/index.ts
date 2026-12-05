import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Type, type Static } from "typebox";
import {
  ACM_CONTINUATION_MARKER, ACM_CORE_MARKER, ACM_DAO_GUIDANCE, ACM_FOLD_AFTER_DESCRIPTION,
  ACM_FOLD_AFTER_GUIDELINES, ACM_TIMELINE_DESCRIPTION, ACM_TIMELINE_GUIDELINES, ACM_TRAVEL_GUIDELINES,
} from "./guidance.js";
import {
  buildLabelMaps, buildPreservedStack, cleanText, deriveReturnTicket, findContainingAssistantBatch,
  getAssistantToolCallIds, hasOpenUserTurn, isReservedName, normalizeAcmContext, renderTimelineView,
  resolveTarget, type AcmTravelDetails, type TargetMode,
} from "./core.js";

export { ACM_CODEMODE_TOOL_ADAPTERS, ACM_CONTINUATION_MARKER, ACM_CORE_MARKER, ACM_DAO_GUIDANCE } from "./guidance.js";
export { buildLabelMaps, buildPreservedStack, normalizeAcmContext, renderTimelineView, resolveTarget } from "./core.js";

const TravelParams = Type.Object({
  target: Type.String({ minLength: 1, description: 'Anchor: "turn", "back", unique active-path quote, timeline name, node ID, or "root".' }),
  summary: Type.Optional(Type.String({ description: "Free-form insight carried across the crossing (required when folding back; optional when restoring a preserved timeline)." })),
  backupCurrentHeadAs: Type.Optional(Type.String({ description: "Optional unique name for the timeline being departed." })),
  carryVars: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Optional JSON-serializable codemode variable names to carry onto the target timeline." })),
});

const FoldAfterParams = Type.Object({
  target: Type.Optional(Type.String({ minLength: 1, description: 'Active-path anchor (defaults to "turn"): "turn", unique active-path quote, node ID, or "root".' })),
  summary: Type.String({ minLength: 1, description: "High-signal summary replacing raw work between target and your upcoming final reply." }),
  backupCurrentHeadAs: Type.Optional(Type.String({ description: "Optional unique name for the archived full branch." })),
  carryVars: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { description: "Optional JSON-serializable codemode variable names to carry past the fold." })),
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

interface PendingFold {
  targetId: string; targetRaw: string; targetMode: TargetMode; summaryText: string;
  explicitBackup?: string | undefined; carryVars?: readonly string[] | undefined;
  armedBatchEntryId: string; armedToolCallId: string;
}
type HostSM = ExtensionContext["sessionManager"] & {
  branchWithSummary: (id: string, summary: string, details?: unknown, fromHook?: boolean) => string;
  appendLabelChange: (id: string, label: string | undefined) => string;
  appendMessage: (message: AgentMessage) => string;
};
interface FoldCommitOpts {
  pi: ExtensionAPI;
  targetId: string; displayTarget: string; targetMode: TargetMode; fromOffPath: boolean;
  deferredFold?: boolean; resolvedTicketName?: string | undefined; originId: string;
  ticketAnchorId: string; summaryText: string; explicitBackup?: string | undefined;
  carryVars?: readonly string[] | undefined; departedEntries?: readonly SessionEntry[] | undefined;
  toolCallId: string; currentUserTurnOpen: boolean;
}

const errReply = (text: string, error: string) => ({ content: [{ type: "text" as const, text }], details: { error } });

function queryCodemodeBlock(pi: ExtensionAPI, eventName: string, payload: Record<string, unknown>): string | null {
  (pi.events as { emit?: (ev: string, data: unknown) => void })?.emit?.(eventName, payload);
  return typeof payload.value === "string" && payload.value.trim() ? payload.value.trim() : null;
}

function commitFold(sm: HostSM, opts: FoldCommitOpts) {
  const entries = sm.getEntries();
  const labels = buildLabelMaps(entries);
  const existingLabel = labels.entryToLabel.get(opts.ticketAnchorId);
  const desired = opts.explicitBackup ?? existingLabel
    ?? deriveReturnTicket((opts.summaryText || opts.resolvedTicketName || opts.displayTarget).slice(0, 80), (n) => labels.labelToEntryId.has(n));

  const owner = labels.labelToEntryId.get(desired);
  if (opts.explicitBackup && owner && owner !== opts.ticketAnchorId) {
    return { ok: false as const, message: `backupCurrentHeadAs '${opts.explicitBackup}' is already used by another timeline (${owner}). Choose a unique name or omit it.` };
  }
  let returnTicket: string | null = null;
  if (owner === opts.ticketAnchorId) returnTicket = desired;
  else if (!owner) {
    sm.appendLabelChange(opts.ticketAnchorId, desired);
    returnTicket = desired;
  }

  const targetBranchIds = new Set(sm.getBranch(opts.targetId).map((e) => e.id));
  const prior = buildPreservedStack(entries, labels, targetBranchIds)
    .filter((x) => !(opts.targetMode === "back" && (x.name === opts.resolvedTicketName || x.entryId === opts.targetId)))
    .map((x) => x.name);
  const selfTicket = !opts.deferredFold && returnTicket && !targetBranchIds.has(opts.ticketAnchorId) ? [returnTicket] : [];
  const preservedTimelines = [...selfTicket, ...prior.filter((n) => n !== returnTicket)].slice(0, 3);

  const effectsBlock = queryCodemodeBlock(opts.pi, "pi-codemode:query-effects-sync", {
    entries: opts.departedEntries ?? [],
    value: null,
  });
  const pagesBlock = queryCodemodeBlock(opts.pi, "pi-codemode:query-pages-sync", {
    entries: opts.departedEntries ?? [],
    limit: 10,
    value: null,
  });
  const bodyParts = [effectsBlock, pagesBlock, opts.summaryText].filter((p): p is string => Boolean(p));
  const persisted = bodyParts.length > 0 ? `${ACM_CONTINUATION_MARKER}\n${bodyParts.join("\n\n")}` : ACM_CONTINUATION_MARKER;

  const details: AcmTravelDetails = {
    kind: "acm_travel", targetMode: opts.targetMode, fromOffPath: opts.fromOffPath,
    ...(opts.deferredFold ? { deferredFold: true } : {}), preservedTimelines,
    toolCallId: opts.toolCallId, currentUserTurnOpen: opts.currentUserTurnOpen,
    originId: opts.originId, target: opts.displayTarget, targetId: opts.targetId, backupCurrentHeadAs: returnTicket,
  };
  try {
    const summaryEntryId = sm.branchWithSummary(opts.targetId, persisted, details, true);
    let carriedVars: string[] = [];
    if (opts.carryVars?.length) {
      const carryPayload: { summaryEntryId: string; names: readonly string[]; bound?: string[] } = {
        summaryEntryId,
        names: opts.carryVars,
      };
      (opts.pi.events as { emit?: (ev: string, data: unknown) => void })?.emit?.("pi-codemode:bind-carry-vars", carryPayload);
      if (Array.isArray(carryPayload.bound)) carriedVars = carryPayload.bound;
    }
    return { ok: true as const, summaryEntryId, returnTicket, carriedVars };
  } catch (err) {
    return { ok: false as const, message: err instanceof Error ? err.message : String(err) };
  }
}

function registerTimelineTool(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "acm_timeline", label: "ACM Timeline", description: ACM_TIMELINE_DESCRIPTION,
    promptSnippet: "Inspect active context or search/read folded history",
    promptGuidelines: [...ACM_TIMELINE_GUIDELINES], parameters: TimelineSchema,
    async execute(_id, params: Static<typeof TimelineSchema>, _sig, _upd, ctx) {
      const sm = ctx.sessionManager;
      const entries = sm.getEntries();
      const res = renderTimelineView(sm.getBranch(), entries, sm.getTree(), buildLabelMaps(entries), sm.getLeafId(), params);
      return { content: [{ type: "text" as const, text: res.text }], details: res.error ? { error: res.error } : { view: params.view ?? "active" } };
    },
  });
}

function registerFoldAfterTool(pi: ExtensionAPI, pendingFolds: WeakMap<object, PendingFold>): void {
  pi.registerTool({
    name: "acm_fold_after", label: "ACM Fold After", description: ACM_FOLD_AFTER_DESCRIPTION,
    promptSnippet: "Arm a non-blocking fold that commits automatically after your final reply lands",
    promptGuidelines: [...ACM_FOLD_AFTER_GUIDELINES], parameters: FoldAfterParams,
    async execute(toolCallId, params: Static<typeof FoldAfterParams>, _sig, _upd, ctx) {
      const targetRaw = params.target?.trim() || "turn";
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
        targetId: resolved.targetId, targetRaw: display, targetMode: resolved.mode,
        summaryText, explicitBackup, carryVars: params.carryVars,
        armedBatchEntryId: batch.entryId, armedToolCallId: toolCallId,
      });
      return {
        content: [{ type: "text" as const, text: `Armed post-reply fold to ${cleanText(display)} (${resolved.mode}). Deliver your final reply normally — commits once your reply lands (disarms if another tool turn runs or an error occurs).` }],
        details: { kind: "acm_fold_after", armed: true, targetId: resolved.targetId, targetMode: resolved.mode },
      };
    },
  });
}

function registerTravelTool(pi: ExtensionAPI, pendingFolds: WeakMap<object, PendingFold>): void {
  pi.registerTool({
    name: "acm_travel", label: "ACM Travel",
    description: 'Travel through the session time tree to "turn", "back", a unique active-path quote, a preserved timeline name, a node ID, or "root". Conversation context only — never rolls back files or external state.',
    promptSnippet: "Travel back to distill context or leap to a preserved timeline with new insight",
    promptGuidelines: [...ACM_TRAVEL_GUIDELINES], parameters: TravelParams,
    async execute(toolCallId, params: Static<typeof TravelParams>, _sig, _upd, ctx) {
      const targetRaw = params.target.trim();
      const summaryText = typeof params.summary === "string" ? params.summary.trim() : "";
      const explicitBackup = params.backupCurrentHeadAs?.trim() || undefined;
      if (!targetRaw) return errReply("Error: target must be non-empty.", "invalid_arguments");
      if (explicitBackup && isReservedName(explicitBackup)) return errReply(`Error: '${explicitBackup}' is reserved.`, "reserved_backup_name");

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
      const targetIdx = branch.findIndex((e) => e.id === resolved.targetId);
      const departedEntries = targetIdx >= 0 ? branch.slice(targetIdx + 1) : branch;
      const applied = commitFold(sm, {
        pi,
        targetId: resolved.targetId, displayTarget, targetMode: resolved.mode, fromOffPath: resolved.fromOffPath,
        resolvedTicketName: resolved.resolvedTicketName, originId,
        ticketAnchorId: branch[batch ? batch.entryIndex - 1 : branch.length - 1]?.id ?? originId,
        summaryText, explicitBackup, carryVars: params.carryVars, departedEntries,
        toolCallId, currentUserTurnOpen: batch ? hasOpenUserTurn(branch, batch.entryIndex) : false,
      });
      if (!applied.ok) return errReply(`Error: travel failed: ${applied.message}`, "travel_failed");
      const targetLabel = labels.entryToLabel.get(resolved.targetId) ?? displayTarget;
      const carryNote = applied.carriedVars.length > 0 ? ` Carried vars: ${applied.carriedVars.join(", ")}.` : "";
      return {
        content: [{ type: "text" as const, text: `${resolved.fromOffPath ? "Restored timeline" : "Folded to"} ${cleanText(targetLabel)} (${resolved.mode}).${applied.returnTicket ? ` Departed branch saved as '${cleanText(applied.returnTicket)}'.` : ""}${carryNote} Continuing from your handoff.` }],
        details: { kind: "acm_travel", targetMode: resolved.mode, fromOffPath: resolved.fromOffPath, summaryEntryId: applied.summaryEntryId, target: displayTarget, targetId: resolved.targetId, backupCurrentHeadAs: applied.returnTicket, ...(applied.carriedVars.length > 0 ? { carriedVars: applied.carriedVars } : {}) },
      };
    },
  });
}

function registerLifecycleHooks(pi: ExtensionAPI, pendingFolds: WeakMap<object, PendingFold>): void {
  pi.on("before_agent_start", (event) => {
    if (event.systemPrompt.includes(ACM_CORE_MARKER)) return undefined;
    if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
      return { systemPrompt: `${event.systemPromptOptions.forceSystemPrompt}\n\n${ACM_DAO_GUIDANCE}` };
    }
    event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, acm_core: ACM_DAO_GUIDANCE };
    return undefined;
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
    if (event.outcome !== "completed" || anyError || laterToolTurn) pendingFolds.delete(ctx.sessionManager as object);
    return undefined;
  });
  pi.on("agent_end", async (_event, ctx) => {
    const sm = ctx.sessionManager as HostSM;
    const pending = pendingFolds.get(sm as object);
    if (!pending) return;
    pendingFolds.delete(sm as object);
    const branch = sm.getBranch();
    let finalEntry: SessionEntry | undefined;
    let finalIndex = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
      if (branch[i]!.type === "message") {
        finalEntry = branch[i]!;
        finalIndex = i;
        break;
      }
    }
    if (!finalEntry || finalEntry.type !== "message" || finalEntry.message.role !== "assistant") return;
    const finalMsg = finalEntry.message;
    if (finalMsg.stopReason === "aborted" || finalMsg.stopReason === "error" || getAssistantToolCallIds(finalEntry).length > 0) return;
    const targetIdx = branch.findIndex((e) => e.id === pending.targetId);
    const armedIdx = branch.findIndex((e) => e.id === pending.armedBatchEntryId);
    if (targetIdx < 0 || armedIdx < 0 || finalIndex <= targetIdx) return;
    for (let i = armedIdx + 1; i < finalIndex; i++) {
      const e = branch[i]!;
      if (e.type === "message" && e.message.role === "user") return;
    }
    if (pending.carryVars?.length) {
      const prep: { promise?: Promise<void> } = {};
      (pi.events as { emit?: (ev: string, data: unknown) => void })?.emit?.("pi-codemode:prepare-carry-vars", prep);
      if (prep.promise) await prep.promise;
    }
    const departedEntries = branch.slice(targetIdx + 1, finalIndex + 1);
    const applied = commitFold(sm, {
      pi,
      targetId: pending.targetId, displayTarget: pending.targetRaw, targetMode: pending.targetMode,
      fromOffPath: false, deferredFold: true, originId: finalEntry.id, ticketAnchorId: finalEntry.id,
      summaryText: pending.summaryText, explicitBackup: pending.explicitBackup,
      carryVars: pending.carryVars, departedEntries,
      toolCallId: pending.armedToolCallId, currentUserTurnOpen: false,
    });
    if (applied.ok) sm.appendMessage(finalMsg);
  });
  const clear = (_e: unknown, ctx: ExtensionContext) => { pendingFolds.delete(ctx.sessionManager as object); };
  pi.on("agent_start", clear);
  pi.on("session_start", clear);
  pi.on("session_shutdown", clear);
}

export function createAcmExtension() {
  return function registerAcmExtension(pi: ExtensionAPI): void {
    const pendingFolds = new WeakMap<object, PendingFold>();
    registerTimelineTool(pi);
    registerFoldAfterTool(pi, pendingFolds);
    registerTravelTool(pi, pendingFolds);
    registerLifecycleHooks(pi, pendingFolds);
  };
}

export default createAcmExtension();