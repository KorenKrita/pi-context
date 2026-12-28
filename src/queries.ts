import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  cleanText,
  collectEffectiveViewSnapshots,
  createBranchIndexView,
  dialogueText,
  estimateTextTokens,
  extendUnbranchedTail,
  resolveEntryIndex,
  entryRole,
  estimateEntryTokens,
  extractNodeEffects,
  extractNodeImages,
  extractNodePageIds,
  extractNodeText,
  formatLine,
  getAssistantToolCallIds,
  invalidImageSelection,
  getPathToEntry,
  isContentBearingEntry,
  parseLineRef,
  previewText,
  resolveDurableRefLine,
  sliceEffectiveBranch,
  type NodeEffectSummary,
  type SessionIndex,
} from "./coords.js";
import {
  buildDepartedHeadlineMaps,
  collectCarriedUserIdsInGraft,
  extractGraftSummaryPreview,
  extractVisibleToolResultText,
  isGraftOnlyAssistantEntry,
  resolveGraftTargetDisplay,
  isGraftStagedToolResult,
  normalizeHeadline,
  resolveBranchHeadline,
  resolveCarriedUserRef,
  type AcmGraftDetails,
} from "./graft.js";
import { isExcludedBashExecution, measureBranch, type EffectiveSystemProjection } from "./telemetry.js";
export const TreeParams = Type.Object({});

export const PathParams = Type.Object({
  from: Type.Optional(Type.String({ description: 'Optional tip coordinate "L<n>" (defaults to active leaf).' })),
  view: Type.Optional(
    Type.Union([Type.Literal("nodes"), Type.Literal("turns"), Type.Literal("dialogue")], {
      description: 'View granularity: "nodes" (default per-entry walk) "turns" (per-user-turn summary), or "dialogue" (conversation and configured correspondence only).',
    }),
  ),
  role: Type.Optional(
    Type.Union(
      [
        Type.Literal("all"),
        Type.Literal("user"),
        Type.Literal("assistant"),
        Type.Literal("toolResult"),
        Type.Literal("summary"),
      ],
      { description: 'Role filter for nodes or dialogue ("all", "user", "assistant", "toolResult", "summary").' },
    ),
  ),
  offset: Type.Optional(Type.Integer({ description: "1-based node or turn offset (default 1); negative offset counts from tail (e.g. -20 for last 20)." })),
  includeText: Type.Optional(Type.Boolean({ description: "Include full text instead of compact previews (default false)." })),
});

export const DEFAULT_READ_MAX_CHARS = 512_000;
/** Physical payload wall aligned with codemode's 16 MiB JS transfer limit. */
export const MAX_QUERY_PAYLOAD_BYTES = 16 * 1024 * 1024;

export const ImageSelectionSchema = Type.Union([Type.Boolean(), Type.Array(Type.Integer({ minimum: 1 }))], {
  description: "Attach all (true), none (false), or selected 1-based images in source order. Default: none on read, all on graft.",
});

export const ReadParams = Type.Object({
  images: Type.Optional(ImageSelectionSchema),
  ref: Type.String({ minLength: 2, description: 'Node coordinate "L<n>" in this session.' }),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line offset (default 1)." })),
  limit: Type.Optional(Type.Integer({ minimum: 0, description: "Max lines to return (omit or 0 for all lines from offset)." })),
  lineNumbers: Type.Optional(Type.Boolean({ description: 'Prefix each returned line with "N: " (default false).' })),
  charOffset: Type.Optional(Type.Integer({ minimum: 0, description: "0-based char offset within the line-sliced text (default 0)." })),
  maxChars: Type.Optional(
    Type.Integer({ minimum: 0, description: "Max chars to return (default 512000; pass 0 for unlimited)." }),
  ),
});

export const SearchParams = Type.Object({
  pattern: Type.String({ minLength: 1, description: "Literal substring or regex pattern to search dialogue text and toolCall arguments/code (default: literal, case-insensitive)." }),
  scope: Type.Optional(
    Type.Union([Type.Literal("all"), Type.Literal("active"), Type.Literal("archive")], {
      description: 'Search scope: "all" (default), "active", or "archive".',
    }),
  ),
  role: Type.Optional(
    Type.String({
      description: 'Optional role filter ("all", "user", "assistant", "toolResult", "summary", "compaction", "bashExecution", or "custom:<type>").',
    }),
  ),
  regex: Type.Optional(Type.Boolean({ description: "Treat pattern as regular expression (default false)." })),
  literal: Type.Optional(Type.Boolean({ description: "Treat pattern as literal substring (default true; inverse of regex)." })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default true)." })),
  caseSensitive: Type.Optional(Type.Boolean({ description: "Case-sensitive search (default false; inverse of ignoreCase)." })),
  limit: Type.Optional(Type.Integer({ minimum: 0, description: "Max number of matches to return (omit or 0 for unlimited within the physical payload ceiling)." })),
}, { additionalProperties: false });

export const TreeOutputSchema = Type.Object({
  sessionId: Type.String(),
  activeLeaf: Type.Union([Type.String(), Type.Null()]),
  totalEntries: Type.Integer(),
  branchCount: Type.Integer(),
  branches: Type.Array(
    Type.Object({
      tip: Type.String(),
      active: Type.Boolean(),
      onActivePath: Type.Boolean(),
      role: Type.String(),
      lastContentRef: Type.Optional(Type.String()),
      lastContentRole: Type.Optional(Type.String()),
      forkFrom: Type.Union([Type.String(), Type.Null()]),
      entries: Type.Integer(),
      userTurns: Type.Integer(),
      carriedUserTurns: Type.Optional(Type.Integer()),
      tokens: Type.Integer(),
      lastGraftTarget: Type.Optional(Type.String()),
      lastGraftOrigin: Type.Optional(Type.String()),
      headline: Type.Optional(Type.String()),
      status: Type.Optional(
        Type.Union([Type.Literal("completed"), Type.Literal("paused_unfinished"), Type.Literal("dead_end_failed")]),
      ),
      hasOpenAsk: Type.Optional(Type.Boolean()),
      preview: Type.String(),
    }),
  ),
});

export const PathOutputSchema = Type.Union([
  Type.Object({
    view: Type.Union([Type.Literal("nodes"), Type.Literal("dialogue")]),
    leaf: Type.Union([Type.String(), Type.Null()]),
    total: Type.Integer(),
    offset: Type.Integer(),
    nextOffset: Type.Optional(Type.Integer()),
    truncated: Type.Boolean(),
    nodes: Type.Array(
      Type.Object({
        ref: Type.String(),
        role: Type.String(),
        tokens: Type.Integer(),
        callRef: Type.Optional(Type.String()),
        preview: Type.Optional(Type.String()),
        text: Type.Optional(Type.String()),
        images: Type.Optional(Type.Integer()),
        effects: Type.Optional(Type.Any()),
        pages: Type.Optional(Type.Array(Type.String())),
        graft: Type.Optional(Type.Any()),
      }),
    ),
  }),
  Type.Object({
    view: Type.Literal("turns"),
    leaf: Type.Union([Type.String(), Type.Null()]),
    total: Type.Integer(),
    totalEntries: Type.Integer(),
    totalTokens: Type.Integer(),
    offset: Type.Integer(),
    nextOffset: Type.Optional(Type.Integer()),
    truncated: Type.Boolean(),
    turns: Type.Array(
      Type.Object({
        turn: Type.Optional(Type.Integer()),
        kind: Type.Union([Type.Literal("turn"), Type.Literal("summary"), Type.Literal("compaction"), Type.Literal("preamble")]),
        startRef: Type.String(),
        endRef: Type.String(),
        entries: Type.Integer(),
        tokens: Type.Integer(),
        toolCalls: Type.Integer(),
        preview: Type.Optional(Type.String()),
        text: Type.Optional(Type.String()),
        replyPreview: Type.Optional(Type.String()),
        images: Type.Optional(Type.Integer()),
        effects: Type.Optional(Type.Any()),
        pages: Type.Optional(Type.Array(Type.String())),
        graft: Type.Optional(Type.Any()),
      }),
    ),
  }),
]);

const AdjacentNodePreviewSchema = Type.Object({
  ref: Type.String(),
  role: Type.String(),
  preview: Type.String(),
});

export const ReadOutputSchema = Type.Object({
  ref: Type.String(),
  role: Type.String(),
  callRef: Type.Optional(Type.String()),
  nonContent: Type.Optional(Type.Boolean()),
  adjacent: Type.Optional(
    Type.Object({
      prev: Type.Optional(AdjacentNodePreviewSchema),
      next: Type.Optional(AdjacentNodePreviewSchema),
    }),
  ),
  totalLines: Type.Integer(),
  offset: Type.Integer(),
  returnedLines: Type.Integer(),
  totalChars: Type.Integer(),
  charOffset: Type.Integer(),
  returnedChars: Type.Integer(),
  truncated: Type.Boolean(),
  next: Type.Optional(
    Type.Object({
      offset: Type.Integer(),
      limit: Type.Optional(Type.Integer()),
      charOffset: Type.Optional(Type.Integer()),
      lineNumbers: Type.Optional(Type.Boolean()),
    }),
  ),
  hint: Type.Optional(Type.String()),
  imageCount: Type.Integer(),
  imageInfo: Type.Optional(Type.Array(Type.Object({ index: Type.Integer(), mimeType: Type.String(), bytes: Type.Integer() }))),
  effects: Type.Optional(Type.Any()),
  pages: Type.Optional(Type.Array(Type.String())),
  text: Type.String(),
});

export const SearchOutputSchema = Type.Object({
  pattern: Type.String(),
  scope: Type.String(),
  count: Type.Integer(),
  truncated: Type.Boolean(),
  matches: Type.Array(
    Type.Object({
      ref: Type.String(),
      role: Type.String(),
      onActivePath: Type.Boolean(),
      snippet: Type.String(),
    }),
  ),
});

export function buildTreePayload(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  activeLeafId: string | null,
  departedBranchMeta?: ReadonlyMap<string, { status?: "completed" | "paused_unfinished" | "dead_end_failed"; hasOpenAsk?: boolean }>,
  systemProjection?: EffectiveSystemProjection,
) {
  const activeSet = new Set(activeBranch.map((e) => e.id));
  const headlineMaps = buildDepartedHeadlineMaps(index);
  const tips: SessionEntry[] = [];
  for (const entry of index.entries) {
    const kids = index.childrenByParent.get(entry.id);
    if (!kids || kids.length === 0) tips.push(entry);
  }

  const estimates = new Map<SessionEntry, number>();
  const branches = tips.map((tip) => {
    const path = getPathToEntry(index.byId, tip.id);
    const branchIndex = createBranchIndexView(index, path);
    const effective = sliceEffectiveBranch(path);
    let entriesCount = 0;
    const directUserIds = new Set<string>();
    const carriedUserIds = new Set<string>();
    let lastGraftOrigin: string | undefined;
    let lastGraftTarget: string | undefined;
    for (const e of path) {
      if (branchIndex.hiddenIds.has(e.id)) continue;
      if (e.type === "branch_summary") {
        const d = e.details as Partial<AcmGraftDetails> | undefined;
        if (d?.kind === "acm_graft") {
          lastGraftTarget = resolveGraftTargetDisplay(d, branchIndex);
          lastGraftOrigin = resolveDurableRefLine(d.origin, branchIndex) ?? undefined;
        }
      }
    }
    for (const e of effective) {
      if (branchIndex.hiddenIds.has(e.id)) continue;
      if (!isContentBearingEntry(e)) continue;
      entriesCount++;
      if (e.type === "message" && e.message.role === "user") {
        directUserIds.add(e.id);
      } else if (e.type === "branch_summary") {
        collectCarriedUserIdsInGraft(branchIndex, e, carriedUserIds);
      }
    }
    let carriedOnlyTurns = 0;
    for (const id of carriedUserIds) {
      if (!directUserIds.has(id)) carriedOnlyTurns++;
    }
    const turns = directUserIds.size + carriedOnlyTurns;
    // Nearest fork ancestor on this branch (node with >1 child)
    let forkRef: string | null = null;
    let forkIdx = -1;
    for (let i = path.length - 2; i >= 0; i--) {
      const p = path[i]!;
      const kids = index.childrenByParent.get(p.id);
      if (kids && kids.length > 1) {
        forkRef = formatLine(index.lineById.get(p.id)!);
        forkIdx = i;
        break;
      }
    }
    const tipLine = index.lineById.get(tip.id)!;
    const tipHidden = branchIndex.hiddenIds.has(tip.id);
    const rawHeadline = tipHidden ? undefined : resolveBranchHeadline(path, forkIdx, headlineMaps);
    const headline = rawHeadline ? previewText(rawHeadline, 120) : undefined;
    const tipIsContent = !tipHidden && isContentBearingEntry(tip);
    const tipIsGraftNoise =
      tipIsContent &&
      (isGraftStagedToolResult(tip, branchIndex.replacements) ||
        isGraftOnlyAssistantEntry(tip, branchIndex.replacements));

    const previewForEntry = (cand: SessionEntry): string => {
      const summaryPrev = extractGraftSummaryPreview(cand, branchIndex.replacements);
      if (summaryPrev !== null) return summaryPrev;
      if (cand.type === "message" && cand.message.role === "toolResult") {
        return extractVisibleToolResultText(cand, branchIndex.replacements);
      }
      return extractNodeText(cand, branchIndex.replacements);
    };

    let tipPreview = "";
    let lastContentRef: string | undefined;
    let lastContentRole: string | undefined;
    if (tipHidden) {
      tipPreview = "[redacted]";
    } else if (tipIsContent && !tipIsGraftNoise) {
      tipPreview = previewText(previewForEntry(tip), 100);
    } else {
      const labelPrefix =
        tip.type === "label" && typeof (tip as { label?: unknown }).label === "string" && (tip as { label: string }).label.trim()
          ? `[label: ${(tip as { label: string }).label.trim()}] `
          : "";
      for (let i = effective.length - 1; i >= 0; i--) {
        const cand = effective[i]!;
        if (branchIndex.hiddenIds.has(cand.id)) continue;
        if (!isContentBearingEntry(cand)) continue;
        if (isGraftStagedToolResult(cand, branchIndex.replacements)) continue;
        if (isGraftOnlyAssistantEntry(cand, branchIndex.replacements)) continue;
        const candText = previewForEntry(cand);
        if (!candText.trim()) continue;
        const candLine = index.lineById.get(cand.id);
        if (candLine !== undefined) lastContentRef = formatLine(candLine);
        lastContentRole = entryRole(cand);
        tipPreview = previewText(`${labelPrefix}${candText}`, 100);
        break;
      }
      if (!tipPreview && labelPrefix) {
        tipPreview = labelPrefix.trim();
      } else if (!tipPreview && tipIsContent) {
        tipPreview = previewText(extractNodeText(tip, branchIndex.replacements), 100);
      }
    }

    return {
      tip: formatLine(tipLine),
      active: tip.id === activeLeafId,
      onActivePath: activeSet.has(tip.id),
      role: entryRole(tip),
      ...(lastContentRef ? { lastContentRef, lastContentRole } : {}),
      forkFrom: forkRef,
      entries: entriesCount,
      userTurns: turns,
      ...(carriedOnlyTurns > 0 ? { carriedUserTurns: carriedOnlyTurns } : {}),
      tokens: measureBranch(path, branchIndex, tip.id === activeLeafId ? systemProjection : undefined, { estimates }),
      ...(lastGraftTarget ? { lastGraftTarget } : {}),
      ...(lastGraftOrigin ? { lastGraftOrigin } : {}),
      ...(headline ? { headline } : {}),
      ...(!activeSet.has(tip.id) && departedBranchMeta?.get(tip.id)?.status
        ? { status: departedBranchMeta.get(tip.id)!.status }
        : {}),
      ...(!activeSet.has(tip.id) && departedBranchMeta?.get(tip.id)?.hasOpenAsk
        ? { hasOpenAsk: true }
        : {}),
      preview: tipPreview,
    };
  });

  const activeLeafLine = activeLeafId ? index.lineById.get(activeLeafId) : undefined;
  return {
    sessionId: index.sessionId,
    activeLeaf: activeLeafLine ? formatLine(activeLeafLine) : null,
    totalEntries: index.entries.length,
    branchCount: branches.length,
    branches,
  };
}

function sliceItemsByByteBudget<T>(
  items: readonly T[],
  startIdx: number,
  offset: number,
  maxBytes: number,
  makeEmptyPayload: (truncated: boolean, nextOffset?: number) => Record<string, unknown>,
): { items: T[]; truncated: boolean } | { error: string } {
  const untruncatedOverhead = Buffer.byteLength(JSON.stringify(makeEmptyPayload(false)), "utf8");
  if (untruncatedOverhead > maxBytes) {
    return { error: `Path response metadata exceeds the ${maxBytes}-byte physical payload ceiling (${untruncatedOverhead} bytes).` };
  }
  const out: T[] = [];
  let itemsBytes = 0;
  for (let i = startIdx; i < items.length; i++) {
    const item = items[i]!;
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
    const nextItemsBytes = itemsBytes + (out.length > 0 ? 1 : 0) + itemBytes;
    const hasMoreAfter = i + 1 < items.length;
    const overhead = hasMoreAfter
      ? Buffer.byteLength(JSON.stringify(makeEmptyPayload(true, offset + out.length + 1)), "utf8")
      : untruncatedOverhead;
    if (overhead + nextItemsBytes > maxBytes) {
      if (out.length === 0) {
        return {
          error: `Path item at offset ${offset} exceeds the ${maxBytes}-byte physical payload ceiling (${overhead + nextItemsBytes} bytes). Use acm.read() on that ref instead.`,
        };
      }
      return { items: out, truncated: true };
    }
    out.push(item);
    itemsBytes = nextItemsBytes;
  }
  return { items: out, truncated: false };
}

export function buildPathPayload(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  params: Static<typeof PathParams>,
  maxPayloadBytes = MAX_QUERY_PAYLOAD_BYTES,
  systemProjection?: EffectiveSystemProjection,
) {
  let rawPath: readonly SessionEntry[] = activeBranch;
  let pathIndex: SessionIndex = index;
  if (params.from !== undefined) {
    const fromLine = parseLineRef(params.from);
    if (fromLine === null) {
      const headerHint = /^L[01]$/i.test(params.from.trim())
        ? " (L1 is the session header; valid node coordinates start at L2)"
        : "";
      return { error: `Invalid from coordinate ${JSON.stringify(params.from)}${headerHint}; expected "L<n>".` };
    }
    const fromId = index.idByLine.get(fromLine);
    if (!fromId || index.hiddenIds.has(fromId)) {
      return { error: `Node ${formatLine(fromLine)} not found or redacted.` };
    }
    rawPath = getPathToEntry(index.byId, fromId);
    const onActiveBranch = activeBranch.some((e) => e.id === fromId);
    if (!onActiveBranch) {
      pathIndex = createBranchIndexView(index, extendUnbranchedTail(index, rawPath));
      if (pathIndex.hiddenIds.has(fromId)) {
        return { error: `Node ${formatLine(fromLine)} not found or redacted.` };
      }
    }
  }

  const leafEntry = rawPath.at(-1);
  const includeText = params.includeText === true;
  if (params.view === "turns") {
    if (params.role && params.role !== "all") {
      return { error: 'Parameter "role" is only supported with view="nodes" (omit role or use view="nodes").' };
    }
    const live = leafEntry?.id === activeBranch.at(-1)?.id ? systemProjection : undefined;
    return buildTurnsPathPayload(pathIndex, rawPath, leafEntry, params, includeText, maxPayloadBytes, live);
  }

  const targetPath = sliceEffectiveBranch(rawPath);
  const roleFilter = params.role ?? "all";
  const allItems: Array<Record<string, unknown>> = [];
  const viewSnaps = params.view === "dialogue" ? null : collectEffectiveViewSnapshots(targetPath, pathIndex, { fullBranch: targetPath });

  for (const entry of targetPath) {
    if (pathIndex.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;

    if (params.view === "dialogue") {
      const item = dialogueText(entry, pathIndex);
      if (!item) continue;
      const role = item.role === "outgoing" ? "toolResult" : item.role;
      if (roleFilter !== "all" && role !== roleFilter) continue;
      const text = cleanText(item.text);
      const images = extractNodeImages(entry, pathIndex.replacements).length;
      allItems.push({
        ref: formatLine(pathIndex.lineById.get(entry.id)!), role: item.role, tokens: estimateTextTokens(text),
        ...(item.callerId ? { callRef: formatLine(pathIndex.lineById.get(item.callerId)!) } : {}),
        ...(includeText ? { text } : { preview: previewText(text, 180) }),
        ...(images ? { images } : {}),
      });
      continue;
    }
    const role = entryRole(entry);
    if (roleFilter !== "all") {
      if (roleFilter === "summary") {
        if (role !== "summary" && role !== "compaction") continue;
      } else if (role !== roleFilter) {
        continue;
      }
    }

    const line = pathIndex.lineById.get(entry.id)!;
    const rawText = includeText
      ? extractNodeText(entry, pathIndex.replacements, { includeToolArgs: true, preserveToolArgEol: true })
      : cleanText(extractNodeText(entry, pathIndex.replacements, { includeToolArgs: false }));
    const images = extractNodeImages(entry, pathIndex.replacements);
    const effects = extractNodeEffects(entry);
    const pages = extractNodePageIds(entry);
    const item: Record<string, unknown> = {
      ref: formatLine(line),
      role,
      tokens: isExcludedBashExecution(entry) ? 0 : estimateEntryTokens(entry, pathIndex) + (viewSnaps?.get(entry.id)?.tokens ?? 0),
      ...(includeText ? { text: rawText } : { preview: previewText(rawText, 180) }),
      ...(images.length > 0 ? { images: images.length } : {}),
      ...(effects ? { effects } : {}),
      ...(pages.length > 0 ? { pages: pages.map((p) => `@${p}`) } : {}),
    };

    if (entry.type === "branch_summary") {
      const d = entry.details as Partial<AcmGraftDetails> | undefined;
      if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
        const resolvedTarget = resolveGraftTargetDisplay(d, pathIndex);
        const graftHeadline = normalizeHeadline(d.headline);
        item.graft = {
          ...(graftHeadline ? { headline: graftHeadline } : {}),
          ...(resolvedTarget !== undefined ? { target: resolvedTarget } : {}),
          origin: resolveDurableRefLine(d.origin, pathIndex),
          blocks: d.blocks.map((b) => {
            if (b.kind === "verbatim") {
              const resolved = resolveDurableRefLine(b.ref, pathIndex);
              return {
                ...(b.images !== undefined ? { images: b.images } : {}),
                ref: resolved ?? `${formatLine(b.ref.line)} (missing)`,
                ...(resolved ? {} : { missing: true }),
              };
            }
            if (b.kind === "verbatim_range") {
              if (b.sparse) return { view: "dialogue", refs: b.refs.map(r => resolveDurableRefLine(r, pathIndex) ?? `${formatLine(r.line)} (missing)`) };
              const startLine = resolveDurableRefLine(b.start, pathIndex) ?? `${formatLine(b.start.line)} (missing)`;
              const endLine = resolveDurableRefLine(b.end, pathIndex) ?? `${formatLine(b.end.line)} (missing)`;
              const missingCount = b.refs.filter((r) => !resolveDurableRefLine(r, pathIndex)).length;
              return {
                range: [startLine, endLine],
                ...(b.view ? { view: b.view } : {}),
                count: b.refs.length,
                ...(missingCount > 0 ? { missingCount } : {}),
              };
            }
            return {
              text: b.text,
              ...(b.refs?.length
                ? {
                    refs: b.refs.map(
                      (r) => resolveDurableRefLine(r, pathIndex) ?? `${formatLine(r.line)} (missing)`,
                    ),
                  }
                : {}),
            };
          }),
        };
      }
    }
    allItems.push(item);
  }

  const resolvedOffset = resolvePathOffset(params.offset, allItems.length);
  if ("error" in resolvedOffset) return resolvedOffset;
  const { startIdx, offset } = resolvedOffset;
  const leafLine = leafEntry ? index.lineById.get(leafEntry.id) : undefined;
  const leaf = leafLine ? formatLine(leafLine) : null;
  const view = params.view ?? "nodes";
  const sliced = sliceItemsByByteBudget(allItems, startIdx, offset, maxPayloadBytes, (truncated, nextOffset) => ({
    view,
    leaf,
    total: allItems.length,
    offset,
    ...(truncated && nextOffset !== undefined ? { nextOffset } : {}),
    truncated,
    nodes: [],
  }));
  if ("error" in sliced) return sliced;
  const { items: nodes, truncated } = sliced;
  return {
    view,
    leaf,
    total: allItems.length,
    offset,
    ...(truncated ? { nextOffset: offset + nodes.length } : {}),
    truncated,
    nodes,
  };
}

function extractAssistantPlainText(entry: SessionEntry, replacements?: ReadonlyMap<string, unknown>): string {
  if (entry.type !== "message" || entry.message.role !== "assistant") return "";
  const raw = replacements?.has(entry.id)
    ? replacements.get(entry.id)
    : (entry.message as { content?: unknown }).content;
  if (typeof raw === "string") return cleanText(raw).trim();
  if (!Array.isArray(raw)) return "";
  const parts: string[] = [];
  for (const part of raw) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string" && text.trim()) parts.push(text);
    }
  }
  return cleanText(parts.join("\n")).trim();
}

export function buildTurnsPathPayload(
  index: SessionIndex,
  rawPath: readonly SessionEntry[],
  leafEntry: SessionEntry | undefined,
  params: Static<typeof PathParams>,
  includeText: boolean,
  maxPayloadBytes = MAX_QUERY_PAYLOAD_BYTES,
  systemProjection?: EffectiveSystemProjection,
) {
  interface TurnAccumulator {
    turn?: number;
    kind: "turn" | "summary" | "compaction" | "preamble";
    startRef: string;
    endRef: string;
    entries: number;
    tokens: number;
    toolCalls: number;
    toolResults: number;
    images: number;
    preview: string;
    text?: string;
    replyPreview?: string;
    writeKeys: Set<string>;
    writes: NonNullable<NodeEffectSummary["writes"]>;
    commands: NonNullable<NodeEffectSummary["commands"]>;
    pages: Set<string>;
    graft?: {
      target?: string;
      origin?: string | null;
      blockCount: number;
      carriedRefs?: string[];
      carriedUserRef?: string;
    };
  }

  const targetPath = sliceEffectiveBranch(rawPath);
  // Display honours downstream edits; the historical total stops at the requested node.
  const atLeaf = params.from === undefined ? index : createBranchIndexView(index, rawPath);
  const totalTokens = rawPath.length ? measureBranch(rawPath, atLeaf, systemProjection, {}) : 0;
  const accs: TurnAccumulator[] = [];
  let current: TurnAccumulator | null = null;
  let turnCounter = 0;
  let totalEntries = 0;

  const viewSnaps = collectEffectiveViewSnapshots(targetPath, index, { fullBranch: targetPath });
  for (const entry of targetPath) {
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;

    const line = index.lineById.get(entry.id)!;
    const ref = formatLine(line);
    const role = entryRole(entry);
    const tok = isExcludedBashExecution(entry) ? 0 : estimateEntryTokens(entry, index) + (viewSnaps.get(entry.id)?.tokens ?? 0);
    totalEntries++;

    if (role === "user" || role === "summary" || role === "compaction" || current === null) {
      const rawText = cleanText(extractNodeText(entry, index.replacements, { includeToolArgs: includeText }));
      const kind: TurnAccumulator["kind"] =
        role === "user"
          ? "turn"
          : role === "summary"
            ? "summary"
            : role === "compaction"
              ? "compaction"
              : "preamble";
      let graftMeta: TurnAccumulator["graft"];
      if (entry.type === "branch_summary") {
        const d = entry.details as Partial<AcmGraftDetails> | undefined;
        if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
          const resolvedTarget = resolveGraftTargetDisplay(d, index);
          const carriedRefs: string[] = [];
          const seenCarried = new Set<string>();
          const pushCarried = (label: string) => {
            if (!seenCarried.has(label)) {
              seenCarried.add(label);
              carriedRefs.push(label);
            }
          };
          for (const b of d.blocks) {
            if (b.kind === "verbatim") {
              const r = resolveDurableRefLine(b.ref, index);
              if (r) pushCarried(r);
            } else if (b.kind === "verbatim_range") {
              const resolved = b.refs
                .map((r) => resolveDurableRefLine(r, index))
                .filter((r): r is string => r !== null);
              if (b.sparse) resolved.forEach(pushCarried);
              else if (resolved.length === 1) pushCarried(resolved[0]!);
              else if (resolved.length > 1) pushCarried(`${resolved[0]}..${resolved[resolved.length - 1]}`);
            }
          }
          const carriedUserRef = resolveCarriedUserRef(index, entry);
          const graftHeadline = normalizeHeadline(d.headline);
          graftMeta = {
            ...(graftHeadline ? { headline: graftHeadline } : {}),
            ...(resolvedTarget !== undefined ? { target: resolvedTarget } : {}),
            origin: resolveDurableRefLine(d.origin, index),
            blockCount: d.blocks.length,
            ...(carriedRefs.length > 0 ? { carriedRefs } : {}),
            ...(carriedUserRef ? { carriedUserRef } : {}),
          };
        }
      }
      current = {
        ...(kind === "turn" ? { turn: ++turnCounter } : {}),
        kind,
        startRef: ref,
        endRef: ref,
        entries: 0,
        tokens: 0,
        toolCalls: 0,
        toolResults: 0,
        images: 0,
        preview: previewText(rawText, 180),
        ...(includeText ? { text: rawText } : {}),
        writeKeys: new Set<string>(),
        writes: [],
        commands: [],
        pages: new Set<string>(),
        ...(graftMeta ? { graft: graftMeta } : {}),
      };
      accs.push(current);
    } else {
      current.endRef = ref;
    }

    current.entries++;
    current.tokens += tok;
    current.images += extractNodeImages(entry, index.replacements).length;

    if (entry.type === "message" && entry.message.role === "assistant") {
      current.toolCalls += getAssistantToolCallIds(entry, index.replacements).length;
      const reply = extractAssistantPlainText(entry, index.replacements);
      if (reply) current.replyPreview = previewText(reply, 140);
    } else if (role === "bashExecution") {
      current.toolCalls += 1;
    } else if (role === "toolResult") {
      current.toolResults += 1;
    }

    const effects = extractNodeEffects(entry);
    if (effects?.writes) {
      for (const w of effects.writes) {
        const key = `${w.op ?? ""}\0${w.path}`;
        if (!current.writeKeys.has(key)) {
          current.writeKeys.add(key);
          current.writes.push(w);
        }
      }
    }
    if (effects?.commands) {
      for (const c of effects.commands) current.commands.push(c);
    }
    for (const pid of extractNodePageIds(entry)) {
      current.pages.add(`@${pid}`);
    }
  }

  const allTurns: Array<Record<string, unknown>> = accs.map((a) => {
    const effects: NodeEffectSummary | undefined =
      a.writes.length > 0 || a.commands.length > 0
        ? {
            ...(a.writes.length > 0 ? { writes: a.writes } : {}),
            ...(a.commands.length > 0 ? { commands: a.commands } : {}),
          }
        : undefined;
    return {
      ...(a.turn !== undefined ? { turn: a.turn } : {}),
      kind: a.kind,
      startRef: a.startRef,
      endRef: a.endRef,
      entries: a.entries,
      tokens: a.tokens,
      toolCalls: a.toolCalls > 0 ? a.toolCalls : a.toolResults,
      ...(includeText ? { text: a.text } : { preview: a.preview }),
      ...(a.replyPreview ? { replyPreview: a.replyPreview } : {}),
      ...(a.images > 0 ? { images: a.images } : {}),
      ...(effects ? { effects } : {}),
      ...(a.pages.size > 0 ? { pages: [...a.pages] } : {}),
      ...(a.graft ? { graft: a.graft } : {}),
    };
  });

  const resolvedOffset = resolvePathOffset(params.offset, allTurns.length);
  if ("error" in resolvedOffset) return resolvedOffset;
  const { startIdx, offset } = resolvedOffset;
  const leafLine = leafEntry ? index.lineById.get(leafEntry.id) : undefined;
  const leaf = leafLine ? formatLine(leafLine) : null;
  const sliced = sliceItemsByByteBudget(allTurns, startIdx, offset, maxPayloadBytes, (truncated, nextOffset) => ({
    view: "turns" as const,
    leaf,
    total: allTurns.length,
    totalEntries,
    totalTokens,
    offset,
    ...(truncated && nextOffset !== undefined ? { nextOffset } : {}),
    truncated,
    turns: [],
  }));
  if ("error" in sliced) return sliced;
  const { items: turns, truncated } = sliced;
  return {
    view: "turns" as const,
    leaf,
    total: allTurns.length,
    totalEntries,
    totalTokens,
    offset,
    ...(truncated ? { nextOffset: offset + turns.length } : {}),
    truncated,
    turns,
  };
}

function resolvePathOffset(
  rawOffset: number | undefined,
  total: number,
): { startIdx: number; offset: number } | { error: string } {
  if (rawOffset === undefined) return { startIdx: 0, offset: 1 };
  if (!Number.isInteger(rawOffset) || rawOffset === 0) {
    return {
      error: `Invalid offset ${JSON.stringify(rawOffset)}; offset must be a non-zero integer (1-based from start, or negative from tail e.g. -20).`,
    };
  }
  if (rawOffset > 0) {
    return { startIdx: rawOffset - 1, offset: rawOffset };
  }
  const startIdx = Math.max(0, total + rawOffset);
  return { startIdx, offset: total === 0 ? 1 : startIdx + 1 };
}

interface AdjacentNodePreview {
  ref: string;
  role: string;
  preview: string;
}

function tryMakeAdjacentPreview(
  nodeIndex: SessionIndex,
  baseIndex: SessionIndex,
  entry: SessionEntry,
): AdjacentNodePreview | undefined {
  if (baseIndex.hiddenIds.has(entry.id) || nodeIndex.hiddenIds.has(entry.id) || !isContentBearingEntry(entry)) {
    return undefined;
  }
  const text = cleanText(extractNodeText(entry, nodeIndex.replacements, { includeToolArgs: true }));
  const images = extractNodeImages(entry, nodeIndex.replacements);
  if (text.trim().length === 0 && images.length === 0) return undefined;
  const line = nodeIndex.lineById.get(entry.id)!;
  return {
    ref: formatLine(line),
    role: entryRole(entry),
    preview: previewText(text, 80) || "[image]",
  };
}

function findAdjacentContentNodes(
  readIndex: SessionIndex,
  baseIndex: SessionIndex,
  entry: SessionEntry,
  activeSet?: ReadonlySet<string>,
): { prev?: AdjacentNodePreview; next?: AdjacentNodePreview } | undefined {
  let prev: AdjacentNodePreview | undefined;
  let curParentId = entry.parentId;
  const seenUp = new Set<string>([entry.id]);
  while (curParentId && !seenUp.has(curParentId)) {
    seenUp.add(curParentId);
    const parent = readIndex.byId.get(curParentId);
    if (!parent) break;
    const cand = tryMakeAdjacentPreview(readIndex, baseIndex, parent);
    if (cand) {
      prev = cand;
      break;
    }
    curParentId = parent.parentId;
  }

  let next: AdjacentNodePreview | undefined;
  const queue: string[] = [];
  const seenDown = new Set<string>([entry.id]);
  const enqueueChildren = (parentId: string) => {
    const kids = baseIndex.childrenByParent.get(parentId);
    if (!kids || kids.length === 0) return;
    if (activeSet && kids.length > 1) {
      for (const k of kids) {
        if (activeSet.has(k.id) && !seenDown.has(k.id)) {
          seenDown.add(k.id);
          queue.push(k.id);
        }
      }
      for (const k of kids) {
        if (!activeSet.has(k.id) && !seenDown.has(k.id)) {
          seenDown.add(k.id);
          queue.push(k.id);
        }
      }
    } else {
      for (const k of kids) {
        if (!seenDown.has(k.id)) {
          seenDown.add(k.id);
          queue.push(k.id);
        }
      }
    }
  };
  enqueueChildren(entry.id);
  while (queue.length > 0) {
    const cid = queue.shift()!;
    const child = baseIndex.byId.get(cid);
    if (!child) continue;
    const childIndex = resolveEntryIndex(baseIndex, child, activeSet);
    const cand = tryMakeAdjacentPreview(childIndex, baseIndex, child);
    if (cand) {
      next = cand;
      break;
    }
    enqueueChildren(child.id);
  }

  if (!prev && !next) return undefined;
  return {
    ...(prev ? { prev } : {}),
    ...(next ? { next } : {}),
  };
}

function findToolCallRefForResult(index: SessionIndex, entry: SessionEntry): string | undefined {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return undefined;
  const callId = (entry.message as { toolCallId?: unknown }).toolCallId;
  if (typeof callId !== "string" || !callId) return undefined;
  let curParentId = entry.parentId;
  const seen = new Set<string>([entry.id]);
  while (curParentId && !seen.has(curParentId)) {
    seen.add(curParentId);
    const parent = index.byId.get(curParentId);
    if (!parent) break;
    if (parent.type === "branch_summary" || parent.type === "compaction") break;
    if (parent.type === "message") {
      const role = parent.message.role;
      if (role === "user") break;
      if (role === "assistant" && !index.hiddenIds.has(parent.id)) {
        if (getAssistantToolCallIds(parent, index.replacements).includes(callId)) {
          const line = index.lineById.get(parent.id);
          return line !== undefined ? formatLine(line) : undefined;
        }
      }
    }
    curParentId = parent.parentId;
  }
  return undefined;
}

export function buildReadPayload(
  index: SessionIndex,
  params: Static<typeof ReadParams>,
  activeBranch?: readonly SessionEntry[],
) {
  const line = parseLineRef(params.ref);
  if (line === null) {
    const headerHint = /^L[01]$/i.test(params.ref.trim())
      ? " (L1 is the session header; valid node coordinates start at L2)"
      : "";
    return { error: `Invalid ref ${JSON.stringify(params.ref)}${headerHint}; expected "L<n>".` };
  }
  const entryId = index.idByLine.get(line);
  if (!entryId) {
    return { error: `Node ${formatLine(line)} not found or redacted.` };
  }
  const entry = index.byId.get(entryId)!;
  const activeSet = activeBranch ? new Set(activeBranch.map((e) => e.id)) : undefined;
  const readIndex = resolveEntryIndex(index, entry, activeSet);
  if (index.hiddenIds.has(entryId) || readIndex.hiddenIds.has(entryId)) {
    return { error: `Node ${formatLine(line)} not found or redacted.` };
  }
  if (params.offset !== undefined && (!Number.isInteger(params.offset) || params.offset < 1)) {
    return { error: `Invalid offset ${JSON.stringify(params.offset)}; offset is 1-based line number (must be integer >= 1).` };
  }
  if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 0)) {
    return { error: `Invalid limit ${JSON.stringify(params.limit)}; must be integer >= 0 (0 or omitted for all lines).` };
  }
  if (params.charOffset !== undefined && (!Number.isInteger(params.charOffset) || params.charOffset < 0)) {
    return { error: `Invalid charOffset ${JSON.stringify(params.charOffset)}; must be integer >= 0.` };
  }
  if (params.maxChars !== undefined && (!Number.isInteger(params.maxChars) || params.maxChars < 0)) {
    return { error: `Invalid maxChars ${JSON.stringify(params.maxChars)}; must be integer >= 0 (0 for unlimited).` };
  }
  const fullText = extractNodeText(entry, readIndex.replacements, { includeToolArgs: true, preserveToolArgEol: true });
  const entryImages = extractNodeImages(entry, readIndex.replacements);
  const invalid = invalidImageSelection(params.images, entryImages.length);
  if (invalid) return { error: invalid };
  if (fullText.trim().length === 0 && entryImages.length === 0) {
    const isMetadata = !isContentBearingEntry(entry);
    const customType =
      entry.type === "custom" && typeof (entry as { customType?: unknown }).customType === "string"
        ? (entry as { customType: string }).customType.trim()
        : "";
    const displayRole = customType ? `custom:${customType}` : entryRole(entry);
    const adjacent = findAdjacentContentNodes(readIndex, index, entry, activeSet);
    const callRef = findToolCallRefForResult(readIndex, entry);
    const adjParts: string[] = [];
    if (adjacent?.prev) adjParts.push(`prev ${adjacent.prev.ref} (${adjacent.prev.role})`);
    if (adjacent?.next) adjParts.push(`next ${adjacent.next.ref} (${adjacent.next.role})`);
    const entryKind = isMetadata ? `Non-content metadata entry (${displayRole})` : `Empty entry (${displayRole})`;
    const hint =
      adjParts.length > 0
        ? `${entryKind}. Adjacent content: ${adjParts.join(", ")}.`
        : `${entryKind} with no adjacent content nodes.`;
    return {
      data: {
        ref: formatLine(line),
        role: displayRole,
        ...(callRef ? { callRef } : {}),
        nonContent: true as const,
        ...(adjacent ? { adjacent } : {}),
        totalLines: 0,
        offset: params.offset ?? 1,
        returnedLines: 0,
        totalChars: 0,
        charOffset: params.charOffset ?? 0,
        returnedChars: 0,
        truncated: false,
        hint,
        imageCount: 0,
        text: "",
      },
      images: [] as ReturnType<typeof extractNodeImages>,
    };
  }
  const allLines = fullText.split("\n");
  const offset = params.offset ?? 1;
  const limit = params.limit !== undefined && params.limit > 0 ? params.limit : undefined;
  const startIdx = offset - 1;
  const sliced = limit !== undefined ? allLines.slice(startIdx, startIdx + limit) : allLines.slice(startIdx);
  const formattedLines = params.lineNumbers
    ? sliced.map((l, i) => `${offset + i}: ${l}`)
    : sliced;
  const lineSlicedText = formattedLines.join("\n");
  const lineTruncated = limit !== undefined && startIdx + sliced.length < allLines.length;

  const charOffset = params.charOffset ?? 0;
  const maxChars = params.maxChars ?? DEFAULT_READ_MAX_CHARS;
  const totalChars = lineSlicedText.length;
  const text =
    maxChars > 0
      ? lineSlicedText.slice(charOffset, charOffset + maxChars)
      : lineSlicedText.slice(charOffset);
  const charTruncated = charOffset + text.length < totalChars;
  const truncated = lineTruncated || charTruncated;
  const lnOpt = params.lineNumbers ? { lineNumbers: true } : {};
  const limitOpt = limit !== undefined ? { limit } : {};
  const next = charTruncated
    ? { offset, ...limitOpt, charOffset: charOffset + text.length, ...lnOpt }
    : lineTruncated
      ? { offset: offset + sliced.length, limit: limit!, ...lnOpt }
      : undefined;

  let hint: string | undefined;
  if (truncated && next) {
    const deliveredEnd = charOffset + text.length;
    let undeliveredWindowLines = 0;
    if (charTruncated) {
      let pos = 0;
      for (let i = 0; i < formattedLines.length; i++) {
        if (pos >= deliveredEnd) undeliveredWindowLines++;
        pos += formattedLines[i]!.length + 1;
      }
    }
    const afterSliceStart = startIdx + sliced.length;
    const afterSliceLineCount = Math.max(0, allLines.length - afterSliceStart);
    const remainingLines = undeliveredWindowLines + afterSliceLineCount;
    const sliceRemainingChars = Math.max(0, totalChars - deliveredEnd);
    let afterSliceBodyChars = 0;
    let linePages = 0;
    if (afterSliceLineCount > 0 && limit !== undefined) {
      for (let wStart = afterSliceStart; wStart < allLines.length; wStart += limit) {
        const wEnd = Math.min(allLines.length, wStart + limit);
        const wLines = wEnd - wStart;
        let wChars = wLines - 1;
        for (let i = wStart; i < wEnd; i++) {
          wChars += allLines[i]!.length + (params.lineNumbers ? String(i + 1).length + 2 : 0);
        }
        afterSliceBodyChars += wChars + (wStart > afterSliceStart ? 1 : 0);
        linePages += maxChars > 0 ? Math.max(1, Math.ceil(wChars / maxChars)) : 1;
      }
    }
    const afterSliceViewChars = afterSliceLineCount > 0 ? afterSliceBodyChars + 1 : 0;
    const totalRemainingChars = sliceRemainingChars + afterSliceViewChars;
    const slicePages = charTruncated
      ? (maxChars > 0 ? Math.ceil(sliceRemainingChars / maxChars) : 1)
      : 0;
    const estPages = Math.max(1, slicePages + linePages);
    const remParts: string[] = [];
    if (remainingLines > 0) remParts.push(`${remainingLines} ${remainingLines === 1 ? "line" : "lines"}`);
    remParts.push(`${totalRemainingChars} chars`);
    const pageWord = estPages === 1 ? "page" : "pages";
    const nextArgs: string[] = [`offset: ${next.offset}`];
    if (next.limit !== undefined) nextArgs.push(`limit: ${next.limit}`);
    if ("charOffset" in next && next.charOffset !== undefined) nextArgs.push(`charOffset: ${next.charOffset}`);
    if (params.maxChars !== undefined) nextArgs.push(`maxChars: ${params.maxChars}`);
    if (next.lineNumbers) nextArgs.push("lineNumbers: true");
    hint = `Truncated; remaining: ${remParts.join(", ")} (~${estPages} ${pageWord} left). Next: acm.read("${formatLine(line)}", { ${nextArgs.join(", ")} }).`;
  }

  const selected = params.images;
  const images = selected === true ? entryImages : selected ? entryImages.filter((_, i) => selected.includes(i + 1)) : [];
  const imageInfo = entryImages.map(({ data, mimeType }, i) => ({
    index: i + 1, mimeType, bytes: Buffer.byteLength(data, "base64"),
  }));
  const effects = extractNodeEffects(entry);
  const pages = extractNodePageIds(entry);
  const callRef = findToolCallRefForResult(readIndex, entry);

  return {
    data: {
      ref: formatLine(line),
      role: entryRole(entry),
      ...(callRef ? { callRef } : {}),
      totalLines: allLines.length,
      offset,
      returnedLines: sliced.length,
      totalChars,
      charOffset,
      returnedChars: text.length,
      truncated,
      ...(next ? { next } : {}),
      ...(hint ? { hint } : {}),
      imageCount: images.length,
      ...(imageInfo.length ? { imageInfo } : {}),
      ...(effects ? { effects } : {}),
      ...(pages.length > 0 ? { pages: pages.map((p) => `@${p}`) } : {}),
      text,
    },
    images,
  };
}

export const MAX_SEARCH_REGEX_LENGTH = 500;

/**
 * Inspects a search regex pattern for length limits and catastrophic-backtracking
 * constructs (nested quantifiers or excessive unbounded wildcard runs).
 * Returns an error message when rejected, or null when safe to compile.
 */
export function validateSearchRegex(pattern: string): string | null {
  if (pattern.length > MAX_SEARCH_REGEX_LENGTH) {
    return `Invalid regex: pattern length (${pattern.length}) exceeds maximum of ${MAX_SEARCH_REGEX_LENGTH} characters.`;
  }

  interface GroupFrame {
    hasQuantifier: boolean;
  }

  const stack: GroupFrame[] = [];
  let inCharClass = false;
  let lastAtomWasGroup = false;
  let lastClosedGroupHadQuantifier = false;
  let lastAtomWasUnescapedDot = false;
  let unboundedWildcardRuns = 0;

  const readQuantifierAt = (idx: number): { end: number; repeated: boolean; unbounded: boolean } | null => {
    const ch = pattern[idx];
    if (ch === "+" || ch === "*") {
      const next = pattern[idx + 1] === "?" ? idx + 2 : idx + 1;
      return { end: next, repeated: true, unbounded: true };
    }
    if (ch === "?") {
      const next = pattern[idx + 1] === "?" ? idx + 2 : idx + 1;
      return { end: next, repeated: false, unbounded: false };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(idx));
      if (m) {
        const min = Number(m[1]);
        const hasComma = m[2] !== undefined;
        const max = m[3] ? Number(m[3]) : undefined;
        const after = idx + m[0].length + (pattern[idx + m[0].length] === "?" ? 1 : 0);
        const repeated = hasComma ? max === undefined || max > 1 : min > 1;
        const unbounded = hasComma && max === undefined;
        return { end: after, repeated, unbounded };
      }
    }
    return null;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\") {
      i++; // skip escaped character
      lastAtomWasGroup = false;
      lastClosedGroupHadQuantifier = false;
      lastAtomWasUnescapedDot = false;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastAtomWasGroup = false;
        lastClosedGroupHadQuantifier = false;
        lastAtomWasUnescapedDot = false;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      lastAtomWasGroup = false;
      lastClosedGroupHadQuantifier = false;
      lastAtomWasUnescapedDot = false;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false });
      // Skip non-capturing / lookaround / named-group headers without treating "?" as a quantifier
      if (pattern[i + 1] === "?") {
        const rest = pattern.slice(i + 2);
        if (rest.startsWith("<=") || rest.startsWith("<!")) {
          i += 3;
        } else if (rest.startsWith(":") || rest.startsWith("=") || rest.startsWith("!")) {
          i += 2;
        } else if (rest.startsWith("<")) {
          const closeAngle = pattern.indexOf(">", i + 3);
          if (closeAngle > 0) i = closeAngle;
        }
      }
      lastAtomWasGroup = false;
      lastClosedGroupHadQuantifier = false;
      lastAtomWasUnescapedDot = false;
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      lastAtomWasGroup = true;
      lastClosedGroupHadQuantifier = Boolean(frame?.hasQuantifier);
      lastAtomWasUnescapedDot = false;
      if (frame?.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }

    const q = readQuantifierAt(i);
    if (q) {
      if (q.repeated) {
        if (lastAtomWasGroup && lastClosedGroupHadQuantifier) {
          return "Invalid regex: nested quantifier detected (potential catastrophic backtracking).";
        }
        if (stack.length > 0) {
          stack[stack.length - 1]!.hasQuantifier = true;
        }
      }
      if (q.unbounded && lastAtomWasUnescapedDot) {
        unboundedWildcardRuns++;
        if (unboundedWildcardRuns >= 3) {
          return "Invalid regex: too many unbounded wildcard quantifiers (potential catastrophic backtracking).";
        }
      }
      lastAtomWasGroup = false;
      lastClosedGroupHadQuantifier = false;
      lastAtomWasUnescapedDot = false;
      i = q.end - 1;
      continue;
    }

    lastAtomWasGroup = false;
    lastClosedGroupHadQuantifier = false;
    lastAtomWasUnescapedDot = ch === ".";
  }

  return null;
}

export function buildSearchPayload(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  params: Static<typeof SearchParams>,
  excludeEntryId?: string,
  maxPayloadBytes = MAX_QUERY_PAYLOAD_BYTES,
) {
  if (params.literal !== undefined && params.regex !== undefined && Boolean(params.literal) === Boolean(params.regex)) {
    return { error: `Conflicting options: literal=${Boolean(params.literal)} and regex=${Boolean(params.regex)}.` };
  }
  if (params.ignoreCase !== undefined && params.caseSensitive !== undefined && Boolean(params.ignoreCase) === Boolean(params.caseSensitive)) {
    return { error: `Conflicting options: ignoreCase=${Boolean(params.ignoreCase)} and caseSensitive=${Boolean(params.caseSensitive)}.` };
  }
  if (params.limit !== undefined && (!Number.isInteger(params.limit) || params.limit < 0)) {
    return { error: `Invalid limit: ${String(params.limit)} (must be a non-negative integer; omit or 0 for unlimited).` };
  }
  const maxMatches = params.limit && params.limit > 0 ? params.limit : Infinity;
  const scope = params.scope ?? "all";
  const useRegex = params.regex !== undefined ? Boolean(params.regex) : (params.literal !== undefined ? !Boolean(params.literal) : false);
  const ignoreCase = params.ignoreCase !== undefined ? Boolean(params.ignoreCase) : (params.caseSensitive !== undefined ? !Boolean(params.caseSensitive) : true);
  const activeSet = new Set(activeBranch.map((e) => e.id));

  let matcher: (text: string) => number;
  if (useRegex) {
    const regexErr = validateSearchRegex(params.pattern);
    if (regexErr) {
      return { error: regexErr };
    }
    let re: RegExp;
    try {
      re = new RegExp(params.pattern, ignoreCase ? "i" : "");
    } catch (err) {
      return { error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}` };
    }
    matcher = (text) => text.search(re);
  } else {
    const needle = ignoreCase ? params.pattern.toLowerCase() : params.pattern;
    matcher = (text) => (ignoreCase ? text.toLowerCase() : text).indexOf(needle);
  }

  const emptyFalseBytes = Buffer.byteLength(
    JSON.stringify({ pattern: params.pattern, scope, count: 0, truncated: false, matches: [] }),
    "utf8",
  );
  const emptyTrueBytes = emptyFalseBytes - 1; // "true" (4) vs "false" (5)
  if (emptyTrueBytes > maxPayloadBytes) {
    return { error: `Search response exceeds the ${maxPayloadBytes}-byte physical payload ceiling (${emptyTrueBytes} bytes).` };
  }
  const shellBase = emptyFalseBytes - 1 - 5; // subtract "0" and "false"
  const exactPayloadBytes = (count: number, itemsBytes: number, isTrunc: boolean) =>
    shellBase + String(count).length + (isTrunc ? 4 : 5) + itemsBytes;

  const matches: Array<{ ref: string; role: string; onActivePath: boolean; snippet: string }> = [];
  let itemsBytes = 0;
  let truncated = false;
  let pendingMatch: { ref: string; role: string; onActivePath: boolean; snippet: string } | null = null;
  for (let i = index.entries.length - 1; i >= 0; i--) {
    const entry = index.entries[i]!;
    if (excludeEntryId && entry.id === excludeEntryId) continue;
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;

    // Exclude archived acm_search receipts whose recorded excerpt sources have since been hidden.
    if (entry.type === "message" && entry.message.role === "toolResult" && !index.replacements.has(entry.id)) {
      const msg = entry.message as { toolName?: unknown; details?: { searchSourceIds?: unknown } };
      if (
        msg.toolName === "acm_search" &&
        Array.isArray(msg.details?.searchSourceIds) &&
        msg.details.searchSourceIds.some((id) => typeof id === "string" && index.hiddenIds.has(id))
      ) {
        continue;
      }
    }

    const onActive = activeSet.has(entry.id);
    if (scope === "active" && !onActive) continue;
    if (scope === "archive" && onActive) continue;

    const role = entryRole(entry);
    if (params.role && params.role !== "all") {
      if (params.role === "summary") {
        if (role !== "summary" && role !== "compaction") continue;
      } else if (role !== params.role) {
        continue;
      }
    }

    const text = extractNodeText(entry, index.replacements, { includeToolArgs: true, preserveToolArgEol: true });
    const idx = matcher(text);
    if (idx < 0) continue;

    if (matches.length >= maxMatches) {
      truncated = true;
      break;
    }
    if (pendingMatch) {
      matches.push(pendingMatch);
      pendingMatch = null;
      truncated = true;
      break;
    }

    const start = Math.max(0, idx - 120);
    const end = Math.min(text.length, idx + Math.max(params.pattern.length, 40) + 160);
    const excerpt = `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
    const matchObj = {
      ref: formatLine(index.lineById.get(entry.id)!),
      role,
      onActivePath: onActive,
      snippet: excerpt,
    };
    const matchBytes = Buffer.byteLength(JSON.stringify(matchObj), "utf8");
    const nextCount = matches.length + 1;
    const nextItemsBytes = itemsBytes + (matches.length > 0 ? 1 : 0) + matchBytes;
    if (exactPayloadBytes(nextCount, nextItemsBytes, true) > maxPayloadBytes) {
      truncated = true;
      break;
    }
    if (exactPayloadBytes(nextCount, nextItemsBytes, false) > maxPayloadBytes) {
      pendingMatch = matchObj;
      continue;
    }
    matches.push(matchObj);
    itemsBytes = nextItemsBytes;
  }
  if (pendingMatch) {
    truncated = true;
  }
  if (matches.length === 0 && !truncated && emptyFalseBytes > maxPayloadBytes) {
    return { error: `Search response exceeds the ${maxPayloadBytes}-byte physical payload ceiling (${emptyFalseBytes} bytes).` };
  }

  return { pattern: params.pattern, scope, count: matches.length, truncated, matches };
}
