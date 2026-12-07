import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  buildSessionIndex,
  cleanText,
  entryRole,
  estimateEntryTokens,
  extractNodeEffects,
  extractNodeImages,
  extractNodePageIds,
  extractNodeText,
  findContainingAssistantBatch,
  findNearestSafeEntry,
  formatLine,
  getAssistantToolCallIds,
  getPathToEntry,
  isContentBearingEntry,
  makeDurableRef,
  parseLineRef,
  previewText,
  resolveDurableRefLine,
  sliceEffectiveBranch,
  type NodeEffectSummary,
  type SessionIndex,
} from "./coords.js";
import {
  collectDepartedPageIds,
  formatPlainGraftSummary,
  prepareGraft,
  projectAcmContext,
  type AcmGraftDetails,
  type PreparedGraft,
  type RawGraftPayload,
} from "./graft.js";
import { ACM_CORE_MARKER, ACM_DAO_GUIDANCE } from "./guidance.js";
import {
  ACM_TELEMETRY_CUSTOM_TYPE,
  buildTurnViewport,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateTelemetryPulse,
  isRedactedTelemetryEntry,
  type TelemetryConfig,
} from "./telemetry.js";

export { ACM_CODEMODE_TOOL_ADAPTERS, ACM_CORE_MARKER, ACM_DAO_GUIDANCE } from "./guidance.js";
export {
  buildSessionIndex,
  formatLine,
  isSafeGraftTarget,
  parseLineRef,
  resolveSetupRootId,
} from "./coords.js";
export { prepareGraft, projectAcmContext, type AcmGraftDetails, type GraftBlock, type PrepareGraftOptions } from "./graft.js";
export {
  ACM_TELEMETRY_CUSTOM_TYPE,
  buildTurnViewport,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateTelemetryPulse,
  type TelemetryConfig,
} from "./telemetry.js";

export interface AcmExtensionOptions {
  telemetry?: Partial<TelemetryConfig>;
  /** Disable telemetry pulses (e.g. for short-lived subagents). */
  disableTelemetry?: boolean;
}

interface HostSessionManager {
  getSessionId(): string;
  getEntries(): SessionEntry[];
  getBranch(leafId?: string): SessionEntry[];
  getLeafId(): string | null;
  branchWithSummary(
    branchFromId: string | null,
    summary: string,
    details?: Record<string, unknown>,
    fromHook?: boolean,
  ): string;
}

interface PendingGraft {
  batchEntryId: string;
  prepared: PreparedGraft;
  clearVm: boolean;
}

const TreeParams = Type.Object({});

const PathParams = Type.Object({
  from: Type.Optional(Type.String({ description: 'Optional tip coordinate "L<n>" (defaults to active leaf).' })),
  view: Type.Optional(
    Type.Union([Type.Literal("nodes"), Type.Literal("turns")], {
      description: 'View granularity: "nodes" (default per-entry walk) or "turns" (compact per-user-turn summary).',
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
      { description: 'Role filter for view="nodes" ("all", "user", "assistant", "toolResult", "summary").' },
    ),
  ),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "0-based item or turn offset (default 0)." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Max items or turns to return (default 100)." })),
  includeText: Type.Optional(Type.Boolean({ description: "Include full text instead of compact previews (default false)." })),
});

const DEFAULT_READ_MAX_CHARS = 16_000;

const ReadParams = Type.Object({
  ref: Type.String({ minLength: 2, description: 'Node coordinate "L<n>" in this session.' }),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line offset (default 1)." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Max lines to return (default 200)." })),
  charOffset: Type.Optional(Type.Integer({ minimum: 0, description: "0-based char offset within the line-sliced text (default 0)." })),
  maxChars: Type.Optional(
    Type.Integer({ minimum: 0, description: "Max chars to return (default 16000; pass 0 for unlimited)." }),
  ),
});

const SearchParams = Type.Object({
  query: Type.String({ minLength: 1, description: "Literal substring or regex pattern to search." }),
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
  regex: Type.Optional(Type.Boolean({ description: "Treat query as regular expression (default false)." })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default true)." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max hits to return (default 30)." })),
});

const GraftBlockSchema = Type.Union([
  Type.Object({
    ref: Type.String({
      minLength: 2,
      description: 'Verbatim source node coordinate "L<n>" or "current_user" (carries exact wording and images).',
    }),
  }),
  Type.Object({
    range: Type.Array(Type.String({ minLength: 2 }), {
      minItems: 2,
      maxItems: 2,
      description:
        'Inclusive causal range [start, end] along parentId ancestry (start: "L<n>" or "current_user"; end: "L<n>", "current_user", or "leaf" for latest visible content before this graft turn).',
    }),
  }),
  Type.Object({
    text: Type.String({
      minLength: 1,
      description: "Self-contained synthesis text summarizing decisions, scope, and open uncertainties.",
    }),
    refs: Type.Optional(
      Type.Array(Type.String({ minLength: 2 }), {
        description: 'Optional provenance coordinates ("L<n>" or "current_user") backing this synthesis.',
      }),
    ),
  }),
]);

const GraftParams = Type.Object({
  to: Type.String({
    minLength: 1,
    description:
      '"root" (setup only; drops prior turns/compactions), "before_current_turn", or safe "L<n>".',
  }),
  payload: Type.Union(
    [
      Type.String({ minLength: 1 }),
      Type.Array(GraftBlockSchema, { minItems: 1 }),
    ],
    {
      description:
        'Summary string or ordered array of verbatim { ref }, causal slice { range: [start, end] }, and synthesis { text, optional refs } blocks.',
    },
  ),
  clearVm: Type.Optional(
    Type.Boolean({ description: "Drop departed codemode VM heap instead of carrying it forward (default false; keeps VM alive)." }),
  ),
});

const TreeOutputSchema = Type.Object({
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
      estimatedTokens: Type.Integer(),
      lastGraftTarget: Type.Optional(Type.String()),
      lastGraftOrigin: Type.Optional(Type.String()),
      preview: Type.String(),
    }),
  ),
});

const PathOutputSchema = Type.Union([
  Type.Object({
    leaf: Type.Union([Type.String(), Type.Null()]),
    total: Type.Integer(),
    offset: Type.Integer(),
    truncated: Type.Boolean(),
    items: Type.Array(
      Type.Object({
        ref: Type.String(),
        role: Type.String(),
        tokens: Type.Integer(),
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

const ReadOutputSchema = Type.Object({
  ref: Type.String(),
  role: Type.String(),
  totalLines: Type.Integer(),
  offset: Type.Integer(),
  returnedLines: Type.Integer(),
  totalChars: Type.Integer(),
  charOffset: Type.Integer(),
  returnedChars: Type.Integer(),
  truncated: Type.Boolean(),
  imageCount: Type.Integer(),
  effects: Type.Optional(Type.Any()),
  pages: Type.Optional(Type.Array(Type.String())),
  text: Type.String(),
});

const SearchOutputSchema = Type.Object({
  query: Type.String(),
  scope: Type.String(),
  count: Type.Integer(),
  hits: Type.Array(
    Type.Object({
      ref: Type.String(),
      role: Type.String(),
      onActivePath: Type.Boolean(),
      snippet: Type.String(),
    }),
  ),
});

function buildTreePayload(index: SessionIndex, activeBranch: readonly SessionEntry[], activeLeafId: string | null) {
  const activeSet = new Set(activeBranch.map((e) => e.id));
  const tips: SessionEntry[] = [];
  for (const entry of index.entries) {
    const kids = index.childrenByParent.get(entry.id);
    if (!kids || kids.length === 0) tips.push(entry);
  }

  const branches = tips.map((tip) => {
    const path = getPathToEntry(index.byId, tip.id);
    const branchIndex = buildSessionIndex(index.entries, index.sessionId, path);
    const effective = sliceEffectiveBranch(path);
    let entriesCount = 0;
    let tokens = 0;
    let turns = 0;
    let lastGraftOrigin: string | undefined;
    let lastGraftTarget: string | undefined;
    for (const e of effective) {
      if (branchIndex.hiddenIds.has(e.id)) continue;
      if (!isContentBearingEntry(e)) continue;
      if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;
      entriesCount++;
      tokens += estimateEntryTokens(e, branchIndex);
      if (e.type === "message" && e.message.role === "user") turns++;
      if (e.type === "branch_summary") {
        const d = e.details as Partial<AcmGraftDetails> | undefined;
        if (d?.kind === "acm_graft") {
          lastGraftTarget = d.target;
          lastGraftOrigin = resolveDurableRefLine(d.origin, branchIndex) ?? undefined;
        }
      }
    }
    // Nearest fork ancestor on this branch (node with >1 child)
    let forkRef: string | null = null;
    for (let i = path.length - 2; i >= 0; i--) {
      const p = path[i]!;
      const kids = index.childrenByParent.get(p.id);
      if (kids && kids.length > 1) {
        forkRef = formatLine(index.lineById.get(p.id)!);
        break;
      }
    }
    const tipLine = index.lineById.get(tip.id)!;
    const tipIsContent =
      !branchIndex.hiddenIds.has(tip.id) &&
      isContentBearingEntry(tip) &&
      !(tip.type === "custom_message" && tip.customType === ACM_TELEMETRY_CUSTOM_TYPE);

    let tipPreview = "";
    let lastContentRef: string | undefined;
    let lastContentRole: string | undefined;
    if (branchIndex.hiddenIds.has(tip.id)) {
      tipPreview = "[redacted]";
    } else if (tipIsContent) {
      tipPreview = previewText(extractNodeText(tip, branchIndex.replacements), 100);
    } else {
      const labelPrefix =
        tip.type === "label" && typeof (tip as { label?: unknown }).label === "string" && (tip as { label: string }).label.trim()
          ? `[label: ${(tip as { label: string }).label.trim()}] `
          : "";
      for (let i = effective.length - 1; i >= 0; i--) {
        const cand = effective[i]!;
        if (branchIndex.hiddenIds.has(cand.id)) continue;
        if (!isContentBearingEntry(cand)) continue;
        if (cand.type === "custom_message" && cand.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;
        const candLine = index.lineById.get(cand.id);
        if (candLine !== undefined) lastContentRef = formatLine(candLine);
        lastContentRole = entryRole(cand);
        tipPreview = previewText(`${labelPrefix}${extractNodeText(cand, branchIndex.replacements)}`, 100);
        break;
      }
      if (!tipPreview && labelPrefix) {
        tipPreview = labelPrefix.trim();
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
      estimatedTokens: tokens,
      ...(lastGraftTarget ? { lastGraftTarget } : {}),
      ...(lastGraftOrigin ? { lastGraftOrigin } : {}),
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

function buildPathPayload(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  params: Static<typeof PathParams>,
) {
  let rawPath: readonly SessionEntry[] = activeBranch;
  let pathIndex: SessionIndex = index;
  if (params.from) {
    const fromLine = parseLineRef(params.from);
    if (fromLine === null) {
      return { error: `Invalid from coordinate ${JSON.stringify(params.from)}; expected "L<n>".` };
    }
    const fromId = index.idByLine.get(fromLine);
    if (!fromId || index.hiddenIds.has(fromId)) {
      return { error: `Node ${formatLine(fromLine)} not found or redacted.` };
    }
    rawPath = getPathToEntry(index.byId, fromId);
    pathIndex = buildSessionIndex(index.entries, index.sessionId, rawPath);
  }

  const targetPath = sliceEffectiveBranch(rawPath);
  const leafEntry = rawPath.at(-1);
  const includeText = params.includeText === true;
  if (params.view === "turns") {
    if (params.role && params.role !== "all") {
      return { error: 'Parameter "role" is only supported with view="nodes" (omit role or use view="nodes").' };
    }
    return buildTurnsPathPayload(pathIndex, targetPath, leafEntry, params, includeText);
  }
  index = pathIndex;

  const roleFilter = params.role ?? "all";
  const allItems: Array<Record<string, unknown>> = [];

  for (const entry of targetPath) {
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;
    if (entry.type === "custom_message" && entry.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;

    const role = entryRole(entry);
    if (roleFilter !== "all") {
      if (roleFilter === "summary") {
        if (role !== "summary" && role !== "compaction") continue;
      } else if (role !== roleFilter) {
        continue;
      }
    }

    const line = index.lineById.get(entry.id)!;
    const rawText = cleanText(extractNodeText(entry, index.replacements));
    const images = extractNodeImages(entry, index.replacements);
    const effects = extractNodeEffects(entry);
    const pages = extractNodePageIds(entry);
    const item: Record<string, unknown> = {
      ref: formatLine(line),
      role,
      tokens: estimateEntryTokens(entry, index),
      ...(includeText ? { text: rawText } : { preview: previewText(rawText, 180) }),
      ...(images.length > 0 ? { images: images.length } : {}),
      ...(effects ? { effects } : {}),
      ...(pages.length > 0 ? { pages: pages.map((p) => `@${p}`) } : {}),
    };

    if (entry.type === "branch_summary") {
      const d = entry.details as Partial<AcmGraftDetails> | undefined;
      if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
        item.graft = {
          target: d.target,
          origin: resolveDurableRefLine(d.origin, index),
          blocks: d.blocks.map((b) => {
            if (b.kind === "verbatim") {
              const resolved = resolveDurableRefLine(b.ref, index);
              return {
                ref: resolved ?? `${formatLine(b.ref.line)} (missing)`,
                ...(resolved ? {} : { missing: true }),
              };
            }
            if (b.kind === "verbatim_range") {
              const startLine = resolveDurableRefLine(b.start, index) ?? `${formatLine(b.start.line)} (missing)`;
              const endLine = resolveDurableRefLine(b.end, index) ?? `${formatLine(b.end.line)} (missing)`;
              const missingCount = b.refs.filter((r) => !resolveDurableRefLine(r, index)).length;
              return {
                range: [startLine, endLine],
                count: b.refs.length,
                ...(missingCount > 0 ? { missingCount } : {}),
              };
            }
            return {
              text: b.text,
              ...(b.refs?.length
                ? {
                    refs: b.refs.map(
                      (r) => resolveDurableRefLine(r, index) ?? `${formatLine(r.line)} (missing)`,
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

  const offset = params.offset ?? 0;
  const limit = params.limit ?? 100;
  const items = allItems.slice(offset, offset + limit);
  const leafLine = leafEntry ? index.lineById.get(leafEntry.id) : undefined;
  return {
    leaf: leafLine ? formatLine(leafLine) : null,
    total: allItems.length,
    offset,
    truncated: offset + items.length < allItems.length,
    items,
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

function buildTurnsPathPayload(
  index: SessionIndex,
  targetPath: readonly SessionEntry[],
  leafEntry: SessionEntry | undefined,
  params: Static<typeof PathParams>,
  includeText: boolean,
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
    graft?: { target?: string; origin?: string | null; blockCount: number };
  }

  const accs: TurnAccumulator[] = [];
  let current: TurnAccumulator | null = null;
  let turnCounter = 0;
  let totalEntries = 0;
  let totalTokens = 0;

  for (const entry of targetPath) {
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;
    if (entry.type === "custom_message" && entry.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;

    const line = index.lineById.get(entry.id)!;
    const ref = formatLine(line);
    const role = entryRole(entry);
    const tok = estimateEntryTokens(entry, index);
    totalEntries++;
    totalTokens += tok;

    if (role === "user" || role === "summary" || role === "compaction" || current === null) {
      const rawText = cleanText(extractNodeText(entry, index.replacements));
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
          graftMeta = {
            ...(d.target !== undefined ? { target: d.target } : {}),
            origin: resolveDurableRefLine(d.origin, index),
            blockCount: d.blocks.length,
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
      current.toolCalls += getAssistantToolCallIds(entry).length;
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

  const offset = params.offset ?? 0;
  const limit = params.limit ?? 100;
  const turns = allTurns.slice(offset, offset + limit);
  const leafLine = leafEntry ? index.lineById.get(leafEntry.id) : undefined;
  return {
    view: "turns" as const,
    leaf: leafLine ? formatLine(leafLine) : null,
    total: allTurns.length,
    totalEntries,
    totalTokens,
    offset,
    truncated: offset + turns.length < allTurns.length,
    turns,
  };
}

function buildReadPayload(index: SessionIndex, params: Static<typeof ReadParams>) {
  const line = parseLineRef(params.ref);
  if (line === null) {
    return { error: `Invalid ref ${JSON.stringify(params.ref)}; expected "L<n>".` };
  }
  const entryId = index.idByLine.get(line);
  if (!entryId || index.hiddenIds.has(entryId)) {
    return { error: `Node ${formatLine(line)} not found or redacted.` };
  }
  const entry = index.byId.get(entryId)!;
  const fullText = cleanText(extractNodeText(entry, index.replacements));
  const allLines = fullText.split("\n");
  const offset = params.offset ?? 1;
  const limit = params.limit ?? 200;
  const startIdx = Math.max(0, offset - 1);
  const sliced = allLines.slice(startIdx, startIdx + limit);
  const lineSlicedText = sliced.join("\n");
  const lineTruncated = startIdx + sliced.length < allLines.length;

  const charOffset = params.charOffset ?? 0;
  const maxChars = params.maxChars ?? DEFAULT_READ_MAX_CHARS;
  const totalChars = lineSlicedText.length;
  const text =
    maxChars > 0
      ? lineSlicedText.slice(charOffset, charOffset + maxChars)
      : lineSlicedText.slice(charOffset);
  const charTruncated = charOffset + text.length < totalChars;

  const images = offset === 1 && charOffset === 0 ? extractNodeImages(entry, index.replacements) : [];
  const effects = extractNodeEffects(entry);
  const pages = extractNodePageIds(entry);

  return {
    data: {
      ref: formatLine(line),
      role: entryRole(entry),
      totalLines: allLines.length,
      offset,
      returnedLines: sliced.length,
      totalChars,
      charOffset,
      returnedChars: text.length,
      truncated: lineTruncated || charTruncated,
      imageCount: images.length,
      ...(effects ? { effects } : {}),
      ...(pages.length > 0 ? { pages: pages.map((p) => `@${p}`) } : {}),
      text,
    },
    images,
  };
}

function buildSearchPayload(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  params: Static<typeof SearchParams>,
) {
  const scope = params.scope ?? "all";
  const ignoreCase = params.ignoreCase !== false;
  const limit = params.limit ?? 30;
  const activeSet = new Set(activeBranch.map((e) => e.id));

  let matcher: (text: string) => number;
  if (params.regex) {
    let re: RegExp;
    try {
      re = new RegExp(params.query, ignoreCase ? "i" : "");
    } catch (err) {
      return { error: `Invalid regex: ${err instanceof Error ? err.message : String(err)}` };
    }
    matcher = (text) => text.search(re);
  } else {
    const needle = ignoreCase ? params.query.toLowerCase() : params.query;
    matcher = (text) => (ignoreCase ? text.toLowerCase() : text).indexOf(needle);
  }

  const hits: Array<Record<string, unknown>> = [];
  for (let i = index.entries.length - 1; i >= 0; i--) {
    const entry = index.entries[i]!;
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;
    if (entry.type === "custom_message" && entry.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;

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

    const text = cleanText(extractNodeText(entry, index.replacements));
    const idx = matcher(text);
    if (idx < 0) continue;

    const start = Math.max(0, idx - 60);
    const end = Math.min(text.length, idx + Math.max(params.query.length, 40) + 100);
    const excerpt = `${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`;
    hits.push({
      ref: formatLine(index.lineById.get(entry.id)!),
      role,
      onActivePath: onActive,
      snippet: excerpt,
    });
    if (hits.length >= limit) break;
  }

  return { query: params.query, scope, count: hits.length, hits };
}

const ACM_VIEW_INJECTED = "__acmViewInjected";

function isAcmInjectedMessage(message: unknown): boolean {
  return Boolean(message && typeof message === "object" && (message as Record<string, unknown>)[ACM_VIEW_INJECTED] === true);
}

function findLastNonCustomMessageIndex(messages: readonly AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (isAcmInjectedMessage(msg)) continue;
    const role = (msg as { role?: unknown }).role;
    if (role !== "custom") return i;
  }
  return -1;
}

function filterRedactedTelemetryMessages(
  messages: AgentMessage[],
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
): AgentMessage[] {
  const index = buildSessionIndex(allEntries, sessionId, branch);
  if (index.hiddenIds.size === 0) return messages;

  const redactedByTimestamp = new Set<number>();
  const redactedByContent = new Set<string>();
  for (const e of branch) {
    if (e.type !== "custom_message" || !isRedactedTelemetryEntry(e, index)) continue;
    const ts = new Date(e.timestamp).getTime();
    if (Number.isFinite(ts)) redactedByTimestamp.add(ts);
    if (typeof e.content === "string") redactedByContent.add(e.content);
  }
  if (redactedByTimestamp.size === 0 && redactedByContent.size === 0) return messages;

  return messages.filter((m) => {
    const raw = m as { role?: unknown; customType?: unknown; timestamp?: unknown; content?: unknown };
    if (raw.role !== "custom" || raw.customType !== ACM_TELEMETRY_CUSTOM_TYPE) return true;
    if (typeof raw.timestamp === "number" && redactedByTimestamp.has(raw.timestamp)) return false;
    if (typeof raw.content === "string" && redactedByContent.has(raw.content)) return false;
    return true;
  });
}

export function createAcmExtension(opts: AcmExtensionOptions = {}) {
  const telemetryCfg: TelemetryConfig = {
    ...DEFAULT_TELEMETRY_CONFIG,
    ...opts.telemetry,
  };
  const disableTelemetry = opts.disableTelemetry === true;

  return function registerAcmExtension(pi: ExtensionAPI): void {
    const pendingGrafts = new WeakMap<object, PendingGraft>();

    pi.registerTool({
      name: "acm_tree",
      label: "ACM Tree",
      description: "Map all branches, tips (L<n>), fork points, effective entry/turn/token estimates, and return origins in this session tree.",
      promptSnippet: "Map branches and L<n> tips in this session tree",
      parameters: TreeParams,
      outputSchema: TreeOutputSchema,
      async execute(_id, _params, _sig, _upd, ctx) {
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const activeBranch = sm.getBranch();
        const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), activeBranch);
        const data = buildTreePayload(index, activeBranch, sm.getLeafId());
        return {
          content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
          structuredContent: data as unknown as JsonValue,
          details: { branchCount: data.branchCount },
        };
      },
    });

    pi.registerTool({
      name: "acm_path",
      label: "ACM Path",
      description:
        'Walk causal parentId ancestry by node (default) or compact per-turn view ({ view: "turns" }), returning L<n> refs, effects, @pN pages, and prior graft blocks.',
      promptSnippet: 'Walk causal ancestry by node or compact { view: "turns" } summary',
      parameters: PathParams,
      outputSchema: PathOutputSchema,
      async execute(_id, params: Static<typeof PathParams>, _sig, _upd, ctx) {
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const activeBranch = sm.getBranch();
        const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), activeBranch);
        const res = buildPathPayload(index, activeBranch, params);
        if ("error" in res) {
          return {
            content: [{ type: "text" as const, text: res.error ?? "Invalid acm_path request" }],
            isError: true,
            details: { error: res.error },
          };
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }],
          structuredContent: res as unknown as JsonValue,
          details: { total: res.total },
        };
      },
    });

    pi.registerTool({
      name: "acm_read",
      label: "ACM Read",
      description:
        'Read verbatim text and attached images from node "L<n>" with line paging (offset/limit) and char cap (maxChars default 16000, 0 = unlimited; charOffset).',
      promptSnippet: 'Read verbatim text and images from node "L<n>" (supports offset/limit/maxChars/charOffset)',
      parameters: ReadParams,
      outputSchema: ReadOutputSchema,
      async execute(_id, params: Static<typeof ReadParams>, _sig, _upd, ctx) {
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
        const res = buildReadPayload(index, params);
        if ("error" in res) {
          return {
            content: [{ type: "text" as const, text: res.error ?? "Invalid acm_read request" }],
            isError: true,
            details: { error: res.error },
          };
        }
        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
          { type: "text" as const, text: JSON.stringify(res.data, null, 2) },
          ...res.images,
        ];
        return {
          content,
          structuredContent: res.data as unknown as JsonValue,
          details: { ref: res.data.ref, images: res.images.length },
        };
      },
    });

    pi.registerTool({
      name: "acm_search",
      label: "ACM Search",
      description:
        'Search active and archived session branches with optional scope, regex, role, and limit filters, returning L<n> hits with onActivePath and snippets.',
      promptSnippet: "Search active and archived branches, returning hits with L<n> refs",
      parameters: SearchParams,
      outputSchema: SearchOutputSchema,
      async execute(_id, params: Static<typeof SearchParams>, _sig, _upd, ctx) {
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const activeBranch = sm.getBranch();
        const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), activeBranch);
        const res = buildSearchPayload(index, activeBranch, params);
        if ("error" in res) {
          return {
            content: [{ type: "text" as const, text: res.error ?? "Invalid acm_search request" }],
            isError: true,
            details: { error: res.error },
          };
        }
        return {
          content: [{ type: "text" as const, text: JSON.stringify(res, null, 2) }],
          structuredContent: res as unknown as JsonValue,
          details: { count: res.count },
        };
      },
    });

    pi.registerTool({
      name: "acm_graft",
      label: "ACM Graft",
      description:
        'Graft onto "root", "before_current_turn", or any safe "L<n>" with a summary string or ordered { ref } / { range: [start, end] } / { text, refs? } blocks (supports "current_user" and range "leaf"). Commits atomically at turn_end if the batch succeeds; keeps codemode VM alive unless clearVm: true.',
      promptSnippet: 'Graft onto "root", "before_current_turn", or safe "L<n>" with ordered payload',
      parameters: GraftParams,
      async execute(toolCallId, params: Static<typeof GraftParams>, _sig, _upd, ctx) {
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const activeBranch = sm.getBranch();
        const batch = findContainingAssistantBatch(activeBranch, toolCallId);
        if (!batch) {
          return {
            content: [{ type: "text" as const, text: "acm_graft failed: could not locate enclosing assistant turn." }],
            isError: true,
            details: { code: "NO_ACTIVE_BATCH" },
          };
        }
        const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), activeBranch);
        const contextWindow = (ctx as { model?: { contextWindow?: number } }).model?.contextWindow;
        const prep = prepareGraft(index, activeBranch, params.to, params.payload as RawGraftPayload, contextWindow, {
          activeBatchEntryId: batch.entryId,
        });
        if (!prep.ok) {
          return {
            content: [{ type: "text" as const, text: `acm_graft refused (${prep.code}): ${prep.message}` }],
            isError: true,
            details: { code: prep.code },
          };
        }

        const existing = pendingGrafts.get(sm as object);
        if (existing && existing.batchEntryId === batch.entryId) {
          return {
            content: [
              {
                type: "text" as const,
                text: `acm_graft refused (GRAFT_ALREADY_STAGED): a graft (-> ${existing.prepared.targetDisplay}) is already staged for this turn; wait for this turn to finish before grafting again.`,
              },
            ],
            isError: true,
            details: { code: "GRAFT_ALREADY_STAGED" },
          };
        }
        const clearVm = params.clearVm === true;
        pendingGrafts.set(sm as object, { batchEntryId: batch.entryId, prepared: prep.prepared, clearVm });
        return {
          content: [
            {
              type: "text" as const,
              text: `Graft staged -> ${prep.prepared.targetDisplay} (${prep.prepared.blocks.length} block(s), ~${prep.prepared.estimatedResultTokens.toLocaleString()} tokens${clearVm ? ", will clear VM" : ""}). Will commit atomically at turn_end if all tool calls in this batch succeed.`,
            },
          ],
          details: {
            status: "staged",
            target: prep.prepared.targetDisplay,
            blocks: prep.prepared.blocks.length,
            estimatedTokens: prep.prepared.estimatedResultTokens,
            ...(clearVm ? { clearVm: true } : {}),
          },
        };
      },
    });

    pi.on("before_agent_start", (event) => {
      if (event.systemPrompt.includes(ACM_CORE_MARKER)) return undefined;
      if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
        return { systemPrompt: `${event.systemPromptOptions.forceSystemPrompt}\n\n${ACM_DAO_GUIDANCE}` };
      }
      event.systemPromptOptions.sections = {
        ...event.systemPromptOptions.sections,
        acm_core: ACM_DAO_GUIDANCE,
      };
      return undefined;
    });

    pi.on("context", (event, ctx) => {
      const sm = ctx.sessionManager as unknown as HostSessionManager;
      const original = event.messages as AgentMessage[];
      const projected = projectAcmContext(original, sm.getBranch(), sm.getEntries(), sm.getSessionId());
      return projected.length !== original.length || projected.some((m, i) => m !== original[i])
        ? { messages: projected as typeof event.messages }
        : undefined;
    });

    pi.on("context_with_system", (event, ctx) => {
      const sm = ctx.sessionManager as unknown as HostSessionManager;
      const branch = sm.getBranch();
      const allEntries = sm.getEntries();
      const sessionId = sm.getSessionId();
      const original = event.messages as AgentMessage[];
      const filtered = filterRedactedTelemetryMessages(original, branch, allEntries, sessionId);
      const filteredChanged = filtered.length !== original.length || filtered.some((m, i) => m !== original[i]);
      const fallbackResult = filteredChanged ? { messages: filtered as typeof event.messages } : undefined;

      if (disableTelemetry) return fallbackResult;
      const lastNonCustomIdx = findLastNonCustomMessageIndex(filtered);
      if (lastNonCustomIdx < 0 || (filtered[lastNonCustomIdx] as { role?: unknown }).role !== "user") {
        return fallbackResult;
      }
      // Idempotency across both routes using an ephemeral marker key preserved across
      // structuredClone in ExtensionRunner.emitContext (never scans literal user prose).
      if (isAcmInjectedMessage(filtered[lastNonCustomIdx])) return fallbackResult;
      for (let i = lastNonCustomIdx + 1; i < filtered.length; i++) {
        if (isAcmInjectedMessage(filtered[i])) return fallbackResult;
      }

      const model = (ctx as {
        model?: { contextWindow?: number; compat?: { supportsMidConvoSystemMessages?: boolean } };
      }).model;
      const contextWindow = model?.contextWindow ?? 0;
      const viewText = buildTurnViewport(branch, allEntries, sessionId, contextWindow, telemetryCfg);
      if (!viewText) return fallbackResult;

      if (model?.compat?.supportsMidConvoSystemMessages === true) {
        const injected = {
          role: "system",
          content: viewText,
          timestamp: Date.now(),
          [ACM_VIEW_INJECTED]: true,
        } as unknown as AgentMessage;
        return { messages: [...filtered, injected] as typeof event.messages };
      }

      const target = filtered[lastNonCustomIdx] as { role: "user"; content: unknown };
      const updatedUser =
        typeof target.content === "string"
          ? { ...target, content: `${target.content}\n\n${viewText}`, [ACM_VIEW_INJECTED]: true }
          : Array.isArray(target.content)
            ? {
                ...target,
                content: [...target.content, { type: "text" as const, text: `\n\n${viewText}` }],
                [ACM_VIEW_INJECTED]: true,
              }
            : target;
      if (updatedUser === target) return fallbackResult;
      const projected = filtered.slice();
      projected[lastNonCustomIdx] = updatedUser as unknown as AgentMessage;
      return { messages: projected as typeof event.messages };
    });

    pi.on("turn_end", (event, ctx) => {
      const sm = ctx.sessionManager as unknown as HostSessionManager;
      const pending = pendingGrafts.get(sm as object);
      if (pending) {
        pendingGrafts.delete(sm as object);
        const anyError = event.toolResults.some((r) => r.isError);
        const aborted = Boolean((ctx as { signal?: AbortSignal }).signal?.aborted);
        if (event.outcome !== "completed" || aborted || anyError || event.messageEntryId !== pending.batchEntryId) {
          return undefined;
        }
        const entries = sm.getEntries();
        const activeBranch = sm.getBranch();
        const index = buildSessionIndex(entries, sm.getSessionId(), activeBranch);
        if (pending.prepared.targetId && index.hiddenIds.has(pending.prepared.targetId)) {
          return undefined;
        }
        const safeOriginEntry = findNearestSafeEntry(index.byId, sm.getLeafId(), index.hiddenIds);
        const origin = safeOriginEntry ? makeDurableRef(index, safeOriginEntry.id) : null;
        const handedOffPageIds = collectDepartedPageIds(index, activeBranch, pending.prepared.targetId);
        const plainSummary = formatPlainGraftSummary(index, pending.prepared, origin);
        const details: AcmGraftDetails = {
          kind: "acm_graft",
          version: 1,
          preserveVm: !pending.clearVm,
          ...(handedOffPageIds.length > 0 ? { handedOffPageIds } : {}),
          target: pending.prepared.targetDisplay,
          targetId: pending.prepared.targetId,
          origin,
          blocks: pending.prepared.blocks,
        };
        sm.branchWithSummary(
          pending.prepared.targetId,
          plainSummary,
          details as unknown as Record<string, unknown>,
          true,
        );
        return undefined;
      }

      if (disableTelemetry || event.outcome !== "completed") return undefined;
      const contextWindow = (ctx as { model?: { contextWindow?: number } }).model?.contextWindow ?? 0;
      const pulse = evaluateTelemetryPulse(
        sm.getBranch(),
        sm.getEntries(),
        sm.getSessionId(),
        contextWindow,
        telemetryCfg,
      );
      if (pulse) {
        pi.sendMessage(
          {
            customType: ACM_TELEMETRY_CUSTOM_TYPE,
            content: pulse.text,
            display: false,
            details: pulse.details,
          },
          { triggerTurn: false },
        );
      }
      return undefined;
    });

    const clearPending = (_e: unknown, ctx: ExtensionContext) => {
      pendingGrafts.delete(ctx.sessionManager as object);
    };
    pi.on("agent_end", clearPending);
    pi.on("session_start", clearPending);
    pi.on("session_tree", clearPending);
    pi.on("session_shutdown", clearPending);
  };
}

export default createAcmExtension();