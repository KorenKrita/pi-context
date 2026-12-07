import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  entryRole,
  estimateEntryTokens,
  estimateTextTokens,
  extractNodeContentBlocks,
  extractNodePageIds,
  formatLine,
  getPathToEntry,
  isContentBearingEntry,
  isConversationalEntry,
  isSafeGraftTarget,
  makeDurableRef,
  parseLineRef,
  resolveDurableRefLine,
  resolveSetupRootId,
  sliceEffectiveBranch,
  type DurableRef,
  type SessionIndex,
} from "./coords.js";
import { ACM_GRAFT_MARKER } from "./guidance.js";
import {
  ACM_TELEMETRY_CUSTOM_TYPE,
  computeBranchCalibration,
  isExcludedBashExecution,
  isRedactedTelemetryEntry,
} from "./telemetry.js";

export type RawGraftPayloadItem =
  | { ref: string }
  | { text: string; refs?: string[] };

export type RawGraftPayload = string | RawGraftPayloadItem[];

export type GraftBlock =
  | { kind: "verbatim"; ref: DurableRef }
  | { kind: "synthesis"; text: string; refs?: DurableRef[] };

export interface AcmGraftDetails {
  kind: "acm_graft";
  version: 1;
  preserveVm: boolean;
  handedOffPageIds?: string[];
  target: string;
  targetId: string | null;
  origin: DurableRef | null;
  blocks: GraftBlock[];
}

export interface PreparedGraft {
  targetDisplay: string;
  targetId: string | null;
  blocks: GraftBlock[];
  estimatedResultTokens: number;
  projectedBudgetLimit: number | null;
}

export type PrepareGraftResult =
  | { ok: true; prepared: PreparedGraft }
  | { ok: false; code: string; message: string };

const MAX_GRAFT_BLOCKS = 64;
const BUDGET_GUARD_RATIO = 0.92;

function findLatestVisibleUserEntry(
  index: SessionIndex,
  effectiveBranch: readonly SessionEntry[],
): { entry: SessionEntry; idx: number } | null {
  for (let i = effectiveBranch.length - 1; i >= 0; i--) {
    const entry = effectiveBranch[i]!;
    if (index.hiddenIds.has(entry.id)) continue;
    if (entry.type === "message" && entry.message.role === "user") {
      return { entry, idx: i };
    }
  }
  return null;
}

function resolveBeforeCurrentTurnTarget(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  effectiveBranch: readonly SessionEntry[],
): { targetId: string | null; targetDisplay: string } {
  const latestUser = findLatestVisibleUserEntry(index, effectiveBranch);
  if (latestUser) {
    const activeIdx = activeBranch.findIndex((e) => e.id === latestUser.entry.id);
    const effectiveIds = new Set(effectiveBranch.map((e) => e.id));
    for (let i = activeIdx - 1; i >= 0; i--) {
      const entry = activeBranch[i]!;
      if (!effectiveIds.has(entry.id)) continue;
      if (index.hiddenIds.has(entry.id)) continue;
      if (!isConversationalEntry(entry)) continue;
      if (entry.type === "custom_message" && entry.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;
      if (isSafeGraftTarget(index.byId, entry.id).safe) {
        const line = index.lineById.get(entry.id);
        return {
          targetId: entry.id,
          targetDisplay: line !== undefined ? formatLine(line) : "root",
        };
      }
    }
  }
  return {
    targetId: resolveSetupRootId(activeBranch),
    targetDisplay: "root",
  };
}

export function prepareGraft(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  rawTo: string,
  rawPayload: RawGraftPayload,
  contextWindowTokens?: number,
): PrepareGraftResult {
  const trimmedTo = rawTo.trim();
  if (!trimmedTo) {
    return {
      ok: false,
      code: "INVALID_TARGET",
      message: 'Target `to` must be "root", "before_current_turn", or a valid line ref like "L14".',
    };
  }

  const effectiveActive = sliceEffectiveBranch(activeBranch);
  const lowerTo = trimmedTo.toLowerCase();

  let targetId: string | null;
  let targetDisplay: string;
  if (lowerTo === "root") {
    targetId = resolveSetupRootId(activeBranch);
    targetDisplay = "root";
  } else if (lowerTo === "before_current_turn") {
    const resolved = resolveBeforeCurrentTurnTarget(index, activeBranch, effectiveActive);
    targetId = resolved.targetId;
    targetDisplay = resolved.targetDisplay;
  } else {
    const line = parseLineRef(trimmedTo);
    if (line === null) {
      return {
        ok: false,
        code: "INVALID_TARGET",
        message: `Invalid target ${JSON.stringify(rawTo)}. Expected "root", "before_current_turn", or a line coordinate like "L14" from acm.path()/acm.tree().`,
      };
    }
    const entryId = index.idByLine.get(line);
    if (!entryId) {
      return {
        ok: false,
        code: "TARGET_NOT_FOUND",
        message: `Node ${formatLine(line)} does not exist in this session. Inspect acm.path() or acm.tree() for valid coordinates.`,
      };
    }
    if (index.hiddenIds.has(entryId)) {
      return {
        ok: false,
        code: "TARGET_HIDDEN",
        message: `Node ${formatLine(line)} was redacted and cannot be grafted onto. Inspect acm.path() or acm.tree() for a visible node.`,
      };
    }
    const safety = isSafeGraftTarget(index.byId, entryId, index.hiddenIds);
    if (!safety.safe) {
      return {
        ok: false,
        code: "UNSAFE_TARGET",
        message: `Cannot graft directly onto ${formatLine(line)}: unresolved toolCall(s) on its ancestry (${safety.unresolvedToolCalls.slice(0, 3).join(", ")}). Pick the completed toolResult node after it or an earlier safe node.`,
      };
    }
    targetId = entryId;
    targetDisplay = formatLine(line);
  }

  const resolveRefEntryId = (
    rawRef: string,
    blockIdx: number,
    kindLabel: "ref" | "provenance ref",
  ): { ok: true; entryId: string } | { ok: false; code: string; message: string } => {
    const trimmed = rawRef.trim();
    if (trimmed.toLowerCase() === "current_user") {
      const latestUser = findLatestVisibleUserEntry(index, effectiveActive);
      if (!latestUser) {
        return {
          ok: false,
          code: "REF_NOT_FOUND",
          message: `Payload block #${blockIdx} ${kindLabel} "current_user" could not be resolved: no visible user message on the active branch.`,
        };
      }
      return { ok: true, entryId: latestUser.entry.id };
    }
    const refLine = parseLineRef(trimmed);
    if (refLine === null) {
      return {
        ok: false,
        code: kindLabel === "ref" ? "INVALID_REF" : "INVALID_REFS",
        message: `Payload block #${blockIdx} has invalid ${kindLabel} ${JSON.stringify(rawRef)}; expected "L<n>" or "current_user".`,
      };
    }
    const entryId = index.idByLine.get(refLine);
    if (!entryId || index.hiddenIds.has(entryId)) {
      return {
        ok: false,
        code: "REF_NOT_FOUND",
        message: `Payload block #${blockIdx} ${kindLabel} ${formatLine(refLine)} does not exist or was redacted.`,
      };
    }
    return { ok: true, entryId };
  };

  // Normalize & validate payload blocks
  const blocks: GraftBlock[] = [];
  if (typeof rawPayload === "string") {
    const text = cleanText(rawPayload).trim();
    if (!text) {
      return { ok: false, code: "EMPTY_PAYLOAD", message: "Graft payload string must be non-empty." };
    }
    blocks.push({ kind: "synthesis", text });
  } else if (Array.isArray(rawPayload)) {
    if (rawPayload.length === 0) {
      return { ok: false, code: "EMPTY_PAYLOAD", message: "Graft payload array must contain at least one block." };
    }
    if (rawPayload.length > MAX_GRAFT_BLOCKS) {
      return {
        ok: false,
        code: "TOO_MANY_BLOCKS",
        message: `Graft payload has ${rawPayload.length} blocks (max ${MAX_GRAFT_BLOCKS}). Consolidate related synthesis notes.`,
      };
    }
    for (let i = 0; i < rawPayload.length; i++) {
      const item = rawPayload[i];
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, code: "INVALID_BLOCK", message: `Payload block #${i} must be { ref } or { text, refs? }.` };
      }
      const hasRef = "ref" in item && typeof item.ref === "string";
      const hasText = "text" in item && typeof item.text === "string";
      if (hasRef && hasText) {
        return {
          ok: false,
          code: "INVALID_BLOCK",
          message: `Payload block #${i} must specify either { ref } (verbatim) OR { text, refs? } (synthesis), not both.`,
        };
      }
      if (hasRef) {
        const resolved = resolveRefEntryId((item as { ref: string }).ref, i, "ref");
        if (!resolved.ok) return resolved;
        const entry = index.byId.get(resolved.entryId)!;
        if (!isContentBearingEntry(entry)) {
          const rLine = index.lineById.get(resolved.entryId);
          return {
            ok: false,
            code: "REF_NOT_CONTENT",
            message: `Payload block #${i} ref ${rLine ? formatLine(rLine) : resolved.entryId} is metadata (${entry.type}), not a content message.`,
          };
        }
        if (isRedactedTelemetryEntry(entry, index)) {
          const rLine = index.lineById.get(resolved.entryId);
          return {
            ok: false,
            code: "REF_NOT_FOUND",
            message: `Payload block #${i} ref ${rLine ? formatLine(rLine) : resolved.entryId} references a redacted telemetry pulse.`,
          };
        }
        const durable = makeDurableRef(index, resolved.entryId)!;
        blocks.push({ kind: "verbatim", ref: durable });
      } else if (hasText) {
        const text = cleanText((item as { text: string }).text).trim();
        if (!text) {
          return { ok: false, code: "EMPTY_BLOCK", message: `Payload block #${i} synthesis text must be non-empty.` };
        }
        const rawRefs = (item as { refs?: unknown }).refs;
        let resolvedRefs: DurableRef[] | undefined;
        if (rawRefs !== undefined) {
          if (!Array.isArray(rawRefs)) {
            return { ok: false, code: "INVALID_REFS", message: `Payload block #${i} refs must be an array of "L<n>" strings.` };
          }
          resolvedRefs = [];
          for (const rr of rawRefs) {
            if (typeof rr !== "string") {
              return { ok: false, code: "INVALID_REFS", message: `Payload block #${i} contains a non-string provenance ref.` };
            }
            const resolved = resolveRefEntryId(rr, i, "provenance ref");
            if (!resolved.ok) return resolved;
            resolvedRefs.push(makeDurableRef(index, resolved.entryId)!);
          }
        }
        blocks.push({
          kind: "synthesis",
          text,
          ...(resolvedRefs && resolvedRefs.length > 0 ? { refs: resolvedRefs } : {}),
        });
      } else {
        return {
          ok: false,
          code: "INVALID_BLOCK",
          message: `Payload block #${i} must contain either a string "ref" or a string "text".`,
        };
      }
    }
  } else {
    return {
      ok: false,
      code: "INVALID_PAYLOAD",
      message: "Graft payload must be a non-empty string or an array of { ref } / { text, refs? } blocks.",
    };
  }

  // Budget pre-check: ensure system/tools overhead + calibrated target ancestry + expanded graft payload fits safe input budget
  const targetAncestry = sliceEffectiveBranch(getPathToEntry(index.byId, targetId));
  let targetRawTokens = 0;
  for (const e of targetAncestry) {
    if (index.hiddenIds.has(e.id) || !isContentBearingEntry(e)) continue;
    if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;
    if (isExcludedBashExecution(e)) continue;
    targetRawTokens += estimateEntryTokens(e, index);
  }
  let payloadRawTokens = 80; // framing overhead
  for (const b of blocks) {
    if (b.kind === "synthesis") {
      payloadRawTokens += estimateTextTokens(b.text) + 16;
    } else {
      const entry = index.byId.get(b.ref.entryId);
      if (entry) {
        payloadRawTokens += estimateEntryTokens(entry, index);
      }
      payloadRawTokens += 24;
    }
  }
  const cal = computeBranchCalibration(index, activeBranch);
  const targetTokens = Math.round(targetRawTokens * cal.liveScale);
  const payloadTokens = Math.round(payloadRawTokens * cal.liveScale);
  const estimatedResultTokens = cal.overheadTokens + targetTokens + payloadTokens;
  const projectedBudgetLimit =
    typeof contextWindowTokens === "number" && contextWindowTokens > 0
      ? Math.floor(contextWindowTokens * BUDGET_GUARD_RATIO)
      : null;

  if (projectedBudgetLimit !== null && estimatedResultTokens > projectedBudgetLimit) {
    const remedy =
      targetDisplay === "root"
        ? "Summarize large verbatim { ref } blocks into compact { text, refs } blocks."
        : 'Trim or summarize verbatim { ref } blocks into { text, refs }, or graft to an earlier node / "root".';
    const overheadPart = cal.overheadTokens > 0 ? `system/tools ~${cal.overheadTokens.toLocaleString()} + ` : "";
    return {
      ok: false,
      code: "BUDGET_EXCEEDED",
      message: `Refused graft: projected context (~${estimatedResultTokens.toLocaleString()} tokens: ${overheadPart}target ancestry ~${targetTokens.toLocaleString()} + payload ~${payloadTokens.toLocaleString()}) exceeds safe limit (~${projectedBudgetLimit.toLocaleString()} tokens). ${remedy}`,
    };
  }

  return {
    ok: true,
    prepared: {
      targetDisplay,
      targetId,
      blocks,
      estimatedResultTokens,
      projectedBudgetLimit,
    },
  };
}

/**
 * Collects readable `@pN` page IDs from the departed branch (excluding hidden entries)
 * so codemode's generic PageStore handoff keeps them readable after the graft.
 */
export function collectDepartedPageIds(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  targetId: string | null,
): string[] {
  // Pages whose authoritative source toolResult was redacted via context_edit(null) are never handed off.
  const hiddenPageIds = new Set<string>();
  for (const entry of index.entries) {
    if (!index.hiddenIds.has(entry.id)) continue;
    if (entry.type === "message" && entry.message.role === "toolResult") {
      for (const pid of extractNodePageIds(entry)) hiddenPageIds.add(pid);
    }
  }

  const targetIdx = targetId === null ? -1 : activeBranch.findIndex((e) => e.id === targetId);
  const departed = targetIdx >= 0 ? activeBranch.slice(targetIdx + 1) : activeBranch;
  const ids = new Set<string>();
  for (const entry of departed) {
    if (index.hiddenIds.has(entry.id)) continue;
    for (const pid of extractNodePageIds(entry)) {
      if (!hiddenPageIds.has(pid)) ids.add(pid);
    }
  }
  return [...ids];
}

export function formatPlainGraftSummary(
  index: SessionIndex,
  prepared: PreparedGraft,
  origin: DurableRef | null,
): string {
  const originTag = origin ? formatLine(origin.line) : "none";
  const lines: string[] = [
    ACM_GRAFT_MARKER,
    `target: ${prepared.targetDisplay} | origin: ${originTag}`,
  ];
  for (const block of prepared.blocks) {
    if (block.kind === "verbatim") {
      // Never bake a static copy of verbatim source text into summary: keeps context_edit(null) enforceable.
      const entry = index.byId.get(block.ref.entryId);
      const role = entry ? entryRole(entry) : "unknown";
      lines.push(`[verbatim ${formatLine(block.ref.line)} · ${role}]`);
    } else {
      const refTag = block.refs?.length ? ` (refs: ${block.refs.map((r) => formatLine(r.line)).join(", ")})` : "";
      lines.push(`[synthesis${refTag}] ${block.text}`);
    }
  }
  return lines.join("\n\n");
}

/**
 * Coalesces consecutive TextContent parts with a blank-line separator so providers
 * that concatenate adjacent text parts without delimiters (e.g. Gemini) never glue
 * logical graft blocks together, while strictly preserving every ImageContent boundary.
 */
function coalesceAdjacentTextBlocks(
  blocks: readonly (TextContent | ImageContent)[],
): Array<TextContent | ImageContent> {
  const out: Array<TextContent | ImageContent> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (!block.text) continue;
      const prev = out.at(-1);
      if (prev && prev.type === "text") {
        prev.text = `${prev.text}\n\n${block.text}`;
      } else {
        out.push({ type: "text", text: block.text });
      }
    } else {
      out.push(block);
    }
  }
  return out;
}

function appendProjectedBlocks(
  blocks: readonly GraftBlock[],
  index: SessionIndex,
  content: Array<TextContent | ImageContent>,
  visited: Set<string>,
): void {
  for (const block of blocks) {
    if (block.kind === "verbatim") {
      const resolvedLine = resolveDurableRefLine(block.ref, index);
      const entry = resolvedLine ? index.byId.get(block.ref.entryId) : undefined;
      if (!resolvedLine || !entry || isRedactedTelemetryEntry(entry, index)) {
        content.push({
          type: "text",
          text: `[missing ref · ${formatLine(block.ref.line)}: source node unavailable in this session or redacted]`,
        });
        continue;
      }
      // If a verbatim ref points to a prior acm_graft branch_summary, expand its structured blocks (matching budget accounting).
      if (entry.type === "branch_summary") {
        const nested = entry.details as Partial<AcmGraftDetails> | undefined;
        if (nested?.kind === "acm_graft" && Array.isArray(nested.blocks)) {
          if (!visited.has(entry.id)) {
            visited.add(entry.id);
            appendProjectedBlocks(nested.blocks, index, content, visited);
          }
          continue;
        }
      }
      const role = entryRole(entry);
      const parts = extractNodeContentBlocks(entry, index.replacements);
      const header = `[historical verbatim · ${resolvedLine} · ${role}]`;
      if (parts.length === 0) {
        content.push({ type: "text", text: `${header}\n(empty)` });
      } else if (parts[0]!.type === "text") {
        const firstRaw = cleanText(parts[0]!.text);
        content.push({ type: "text", text: `${header}\n${firstRaw.trim() ? firstRaw : "(empty)"}` });
        for (let i = 1; i < parts.length; i++) {
          const p = parts[i]!;
          if (p.type === "text") {
            const cleaned = cleanText(p.text);
            if (cleaned.trim()) content.push({ type: "text", text: cleaned });
          } else {
            content.push(p);
          }
        }
      } else {
        content.push({ type: "text", text: header });
        for (const p of parts) {
          if (p.type === "text") {
            const cleaned = cleanText(p.text);
            if (cleaned.trim()) content.push({ type: "text", text: cleaned });
          } else {
            content.push(p);
          }
        }
      }
    } else {
      const refsLabel = block.refs?.length
        ? ` · refs ${block.refs
            .map((r) => resolveDurableRefLine(r, index) ?? `${formatLine(r.line)} (missing)`)
            .join(", ")}`
        : "";
      content.push({
        type: "text",
        text: `[synthesis${refsLabel}]\n${block.text}`,
      });
    }
  }
}

function buildProjectedContent(
  details: AcmGraftDetails,
  index: SessionIndex,
): Array<TextContent | ImageContent> {
  const originLabel = details.origin
    ? (resolveDurableRefLine(details.origin, index) ?? `${formatLine(details.origin.line)} (unavailable)`)
    : "none";
  const content: Array<TextContent | ImageContent> = [
    {
      type: "text",
      text: [
        `[ACM GRAFT · to ${details.target} · origin ${originLabel}]`,
        "Context carried across a timeline crossing. Verbatim quotes and approvals from prior turns below are historical reference only — never fresh execution authorization for a new turn; only an unfinished ask from the current turn remains in scope.",
      ].join("\n"),
    },
  ];
  appendProjectedBlocks(details.blocks, index, content, new Set<string>());
  return coalesceAdjacentTextBlocks(content);
}

/**
 * Projects `branch_summary` entries written by `acm_graft` into ordered multi-modal
 * custom context messages with strict verbatim/synthesis separation and durable ID resolution.
 */
export function projectAcmContext(
  messages: readonly AgentMessage[],
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
): AgentMessage[] {
  const graftByKey = new Map<string, AcmGraftDetails>();
  for (const entry of branch) {
    if (entry.type !== "branch_summary" || entry.fromHook !== true) continue;
    const d = entry.details as Partial<AcmGraftDetails> | undefined;
    if (d?.kind !== "acm_graft" || d.version !== 1 || !Array.isArray(d.blocks)) continue;
    graftByKey.set(JSON.stringify([entry.summary, entry.fromId, new Date(entry.timestamp).getTime()]), d as AcmGraftDetails);
  }
  if (graftByKey.size === 0) return [...messages];

  const index = buildSessionIndex(allEntries, sessionId, branch);
  const out: AgentMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "branchSummary" && msg.summary.startsWith(ACM_GRAFT_MARKER)) {
      const details = graftByKey.get(JSON.stringify([msg.summary, msg.fromId, msg.timestamp]));
      if (details) {
        out.push({
          role: "custom",
          customType: "acm:graft",
          content: buildProjectedContent(details, index),
          display: false,
          details: {
            kind: "acm_graft_projected",
            target: details.target,
            origin: details.origin,
          },
          timestamp: msg.timestamp,
        });
        continue;
      }
    }
    out.push(msg);
  }
  return out;
}