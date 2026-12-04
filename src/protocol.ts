import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { ACM_CONTINUATION_MARKER } from "./guidance.js";

export interface AcmTravelDetails {
  kind: "acm_travel";
  handoffVersion: 2;
  handoffFormat: "freeform-v1";
  targetMode: string;
  fromOffPath: boolean;
  deferredFold?: boolean;
  preservedTimelines?: string[];
  toolCallId: string;
  currentUserTurnOpen: boolean;
  originId: string;
  target: string;
  targetId: string;
  backupCurrentHeadAs: string | null;
}

export function getAssistantToolCallIds(entry: SessionEntry): string[] {
  if (entry.type !== "message" || entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) return [];
  const ids: string[] = [];
  for (const part of entry.message.content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall") {
      const id = (part as ToolCall).id;
      if (typeof id === "string" && id.length > 0) ids.push(id);
    }
  }
  return ids;
}

/** Match direct or codemode-nested (`<outer>/<n>`) toolCallId to its containing assistant entry. */
export function findContainingAssistantBatch(branch: readonly SessionEntry[], toolCallId: string) {
  const outer = toolCallId.includes("/") ? toolCallId.slice(0, toolCallId.indexOf("/")) : toolCallId;
  for (let i = branch.length - 1; i >= 0; i--) {
    const ids = getAssistantToolCallIds(branch[i]!);
    if (ids.includes(toolCallId) || ids.includes(outer)) return { entryId: branch[i]!.id, entryIndex: i };
  }
  return undefined;
}

export function hasOpenUserTurn(branch: readonly SessionEntry[], upToIndex: number): boolean {
  const limit = Math.min(upToIndex, branch.length - 1);
  let lastUser = -1;
  for (let i = limit; i >= 0; i--) {
    if (branch[i]!.type === "message" && (branch[i] as { message: { role: string } }).message.role === "user") { lastUser = i; break; }
  }
  if (lastUser < 0) return false;
  for (let i = lastUser + 1; i <= limit; i++) {
    const e = branch[i]!;
    if (e.type !== "message" || e.message.role !== "assistant") continue;
    if (Array.isArray(e.message.content) && e.message.content.some((b) => b.type === "text" && b.text.trim())) return false;
  }
  return true;
}

/** Nearest prefix entry at or before `startIndex` with zero unclosed tool calls. */
export function findProtocolSafeAnchor(branch: readonly SessionEntry[], startIndex = branch.length - 1): string | undefined {
  const seen = new Set<string>();
  const open = new Set<string>();
  let safeId: string | undefined;
  for (let i = 0; i <= Math.min(startIndex, branch.length - 1); i++) {
    const entry = branch[i]!;
    if (entry.type === "message") {
      if (entry.message.role === "assistant") {
        for (const id of getAssistantToolCallIds(entry)) if (!seen.has(id)) open.add(id);
      } else if (entry.message.role === "toolResult" && entry.message.toolCallId) {
        seen.add(entry.message.toolCallId);
        open.delete(entry.message.toolCallId);
      }
    }
    if (open.size === 0) safeId = entry.id;
  }
  return safeId;
}

function formatContinuation(body: string, d: Partial<AcmTravelDetails>): string {
  const header = d.deferredFold
    ? "Folded earlier exploration from the preceding turn; the final reply delivered to the user follows below."
    : d.fromOffPath
      ? (body
        ? "Arrived at a preserved timeline with new insight grafted below. Resume seamlessly from this restored context without repeating the archived side investigation."
        : "Arrived at a preserved timeline. Resume seamlessly from this restored context.")
      : d.targetMode === "turn"
        ? "Folded earlier exploration in this turn back to the active user request above. Continue directly from your handoff below without repeating folded steps."
        : "Travel completed. Earlier requests visible above are historical context — do not repeat them unless your handoff below continues them.";
  const ticket = d.backupCurrentHeadAs ? ` (return ticket: '${d.backupCurrentHeadAs}')` : "";
  const location = d.target
    ? `${d.fromOffPath ? `Restored timeline '${d.target}'. The branch you traveled from` : `Folded back to '${d.target}'. Replaced history`} stays archived in the session tree${ticket}.`
    : null;
  const timelines = d.preservedTimelines?.length
    ? `Preserved timelines: ${d.preservedTimelines.slice(0, 3).map((t) => `'${t}'`).join(", ")} (pass "back" or a name to acm_travel to leap there).`
    : null;
  return [
    "\n[ACM CONTINUATION]",
    header,
    ...(location ? [location] : []),
    ...(timelines ? [timelines] : []),
    ...(d.currentUserTurnOpen ? ["The current user turn is still open; continue until you deliver the answer to the user."] : []),
    ...(body ? ["", body] : []),
  ].join("\n");
}

/**
 * Project ACM continuations and enforce strict adjacent toolCall <-> toolResult
 * batch pairing (no orphans, duplicates, out-of-order results, or intervening
 * user/custom messages splitting a tool batch).
 */
export function normalizeAcmContext(messages: readonly AgentMessage[], branch: readonly SessionEntry[]): AgentMessage[] {
  const summaries = new Map<string, Partial<AcmTravelDetails>>();
  const appliedCallIds = new Set<string>();
  for (const e of branch) {
    if (e.type !== "branch_summary" || e.fromHook !== true || !e.summary.startsWith(ACM_CONTINUATION_MARKER)) continue;
    const d = e.details as Partial<AcmTravelDetails> | undefined;
    if (d?.kind !== "acm_travel") continue;
    summaries.set(JSON.stringify([e.summary, e.fromId, new Date(e.timestamp).getTime()]), d);
    if (d.toolCallId) appliedCallIds.add(d.toolCallId);
  }

  const projected: AgentMessage[] = [];
  for (const msg of messages) {
    if ((msg.role as string) === "system") continue;
    if (msg.role === "toolResult" && msg.toolName === "acm_travel" && appliedCallIds.has(msg.toolCallId)) continue;
    if (msg.role === "branchSummary" && msg.summary.startsWith(ACM_CONTINUATION_MARKER)) {
      const details = summaries.get(JSON.stringify([msg.summary, msg.fromId, msg.timestamp]));
      if (details) {
        const body = msg.summary.slice(ACM_CONTINUATION_MARKER.length).replace(/^\n/, "").trim();
        projected.push({
          role: "custom",
          customType: "acm:continuation",
          content: formatContinuation(body, details),
          display: false,
          details: { kind: "acm-continuation", version: 2, fromId: msg.fromId },
          timestamp: msg.timestamp,
        });
        continue;
      }
    }
    projected.push(msg);
  }

  const out: AgentMessage[] = [];
  const emittedCalls = new Set<string>();
  let i = 0;
  while (i < projected.length) {
    const msg = projected[i]!;
    if (msg.role === "toolResult") { i++; continue; } // orphan or out-of-order result outside an assistant batch
    if (msg.role === "assistant" && Array.isArray(msg.content) && msg.content.some((p) => p?.type === "toolCall")) {
      // Collect only immediately adjacent toolResult messages following this assistant batch
      const adjResults = new Map<string, AgentMessage>();
      let j = i + 1;
      while (j < projected.length && projected[j]!.role === "toolResult") {
        const tr = projected[j]!;
        if (tr.role === "toolResult" && tr.toolCallId && !adjResults.has(tr.toolCallId)) adjResults.set(tr.toolCallId, tr);
        j++;
      }
      const matchedOrder: string[] = [];
      const keptContent = msg.content.filter((p) => {
        if (!p || p.type !== "toolCall") return true;
        const id = (p as ToolCall).id;
        if (!id || !adjResults.has(id) || emittedCalls.has(id)) return false;
        emittedCalls.add(id);
        matchedOrder.push(id);
        return true;
      });
      if (keptContent.length > 0) {
        out.push({ ...msg, content: keptContent });
        for (const id of matchedOrder) out.push(adjResults.get(id)!);
      }
      i = j;
      continue;
    }
    out.push(msg);
    i++;
  }
  return out;
}