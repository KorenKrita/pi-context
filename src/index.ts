import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  buildSessionIndex,
  cleanText,
  createBranchIndexView,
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
  collectCarriedUserIdsInGraft,
  collectDepartedPageIds,
  formatPlainGraftSummary,
  prepareGraft,
  projectAcmContext,
  resolveCarriedUserRef,
  type AcmGraftDetails,
  type GraftBlock,
  type PreparedGraft,
  type RawGraftPayload,
} from "./graft.js";
import { ACM_DAO_GUIDANCE } from "./guidance.js";
import {
  buildTurnViewport,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateMidTurnViewport,
  isExcludedBashExecution,
  type MidTurnBaseline,
  type StagedMidTurnView,
  type TelemetryConfig,
} from "./telemetry.js";

export { ACM_CODEMODE_TOOL_ADAPTERS, ACM_CORE_MARKER, ACM_DAO_GUIDANCE } from "./guidance.js";
export {
  buildSessionIndex,
  createBranchIndexView,
  formatLine,
  isSafeGraftTarget,
  parseLineRef,
  resolveSetupRootId,
} from "./coords.js";
export { prepareGraft, projectAcmContext, type AcmGraftDetails, type GraftBlock, type PrepareGraftOptions } from "./graft.js";
export {
  buildTurnViewport,
  computeBranchCalibration,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateMidTurnViewport,
  type BranchCalibration,
  type MidTurnBaseline,
  type MidTurnViewportResult,
  type StagedMidTurnView,
  type TelemetryConfig,
} from "./telemetry.js";

export interface AcmExtensionOptions {
  telemetry?: Partial<TelemetryConfig>;
  /** Disable ephemeral <acm_view> injection (e.g. for short-lived subagents). */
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
  appendContextEdit?(targetId: string, replacement: unknown): string;
  appendCustomEntry?(customType: string, data?: unknown): string;
  appendCustomMessageEntry?(customType: string, content: unknown, display?: boolean, details?: unknown): string;
}

interface PendingGraft {
  batchEntryId: string;
  prepared: PreparedGraft;
  preserveVm: boolean;
}

interface PostBarrierPayload {
  tool?: unknown;
  callKey?: unknown;
  ok?: unknown;
  hasContent?: unknown;
  text?: unknown;
  images?: Array<{ data?: unknown; mimeType?: unknown }>;
  pageIds?: unknown;
  verifiedEffects?: unknown;
  errorKind?: unknown;
  errorCode?: unknown;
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
      description:
        'Verbatim source node coordinate "L<n>" or "current_user" (resolves across mid-turn grafts; carries exact wording and images).',
    }),
  }),
  Type.Object({
    range: Type.Array(Type.String({ minLength: 2 }), {
      minItems: 2,
      maxItems: 2,
      description:
        'Inclusive causal range [start, end] along parentId ancestry (start: "L<n>" or "current_user"; end: "L<n>", "current_user", or "leaf" for the latest eligible content before the calling tool batch, including earlier steps of this user turn).',
    }),
  }),
  Type.Object({
    text: Type.String({
      minLength: 1,
      description: "Self-contained synthesis text summarizing decisions, scope, constraints, and open uncertainties.",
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
      '"before_current_turn" (mid-turn: shed this turn\'s trail while keeping prior lineage), safe "L<n>" (trim/rewind to keep path up to L<n>, or leap to another branch tip), or "root" (step back to setup when no prior path serves as a whole).',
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
  preserveVm: Type.Optional(
    Type.Boolean({
      description:
        "Keep departed codemode VM top-level bindings alive across the crossing (default false: clears prior bindings; pass true to preserve them).",
    }),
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
      carriedUserTurns: Type.Optional(Type.Integer()),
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

function resolveGraftTargetDisplay(d: Partial<AcmGraftDetails>, index: SessionIndex): string | undefined {
  if (typeof d.target !== "string") return undefined;
  if (parseLineRef(d.target) === null) return d.target;
  if (typeof d.targetId === "string" && !index.hiddenIds.has(d.targetId)) {
    const line = index.lineById.get(d.targetId);
    if (line !== undefined) return formatLine(line);
  }
  return undefined;
}

function buildTreePayload(index: SessionIndex, activeBranch: readonly SessionEntry[], activeLeafId: string | null) {
  const activeSet = new Set(activeBranch.map((e) => e.id));
  const tips: SessionEntry[] = [];
  for (const entry of index.entries) {
    const kids = index.childrenByParent.get(entry.id);
    if (!kids || kids.length === 0) tips.push(entry);
  }

  const branches = tips.map((tip) => {
    const path = getPathToEntry(index.byId, tip.id);
    const branchIndex = createBranchIndexView(index, path);
    const effective = sliceEffectiveBranch(path);
    let entriesCount = 0;
    let tokens = 0;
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
      if (!isExcludedBashExecution(e)) {
        tokens += estimateEntryTokens(e, branchIndex);
      }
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
    for (let i = path.length - 2; i >= 0; i--) {
      const p = path[i]!;
      const kids = index.childrenByParent.get(p.id);
      if (kids && kids.length > 1) {
        forkRef = formatLine(index.lineById.get(p.id)!);
        break;
      }
    }
    const tipLine = index.lineById.get(tip.id)!;
    const tipIsContent = !branchIndex.hiddenIds.has(tip.id) && isContentBearingEntry(tip);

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
      ...(carriedOnlyTurns > 0 ? { carriedUserTurns: carriedOnlyTurns } : {}),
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
  if (params.from !== undefined) {
    const fromLine = parseLineRef(params.from);
    if (fromLine === null) {
      return { error: `Invalid from coordinate ${JSON.stringify(params.from)}; expected "L<n>".` };
    }
    const fromId = index.idByLine.get(fromLine);
    if (!fromId || index.hiddenIds.has(fromId)) {
      return { error: `Node ${formatLine(fromLine)} not found or redacted.` };
    }
    rawPath = getPathToEntry(index.byId, fromId);
  }

  const targetPath = sliceEffectiveBranch(rawPath);
  const leafEntry = rawPath.at(-1);
  const includeText = params.includeText === true;
  if (params.view === "turns") {
    if (params.role && params.role !== "all") {
      return { error: 'Parameter "role" is only supported with view="nodes" (omit role or use view="nodes").' };
    }
    return buildTurnsPathPayload(index, targetPath, leafEntry, params, includeText);
  }

  const roleFilter = params.role ?? "all";
  const allItems: Array<Record<string, unknown>> = [];

  for (const entry of targetPath) {
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;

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
      tokens: isExcludedBashExecution(entry) ? 0 : estimateEntryTokens(entry, index),
      ...(includeText ? { text: rawText } : { preview: previewText(rawText, 180) }),
      ...(images.length > 0 ? { images: images.length } : {}),
      ...(effects ? { effects } : {}),
      ...(pages.length > 0 ? { pages: pages.map((p) => `@${p}`) } : {}),
    };

    if (entry.type === "branch_summary") {
      const d = entry.details as Partial<AcmGraftDetails> | undefined;
      if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
        const resolvedTarget = resolveGraftTargetDisplay(d, index);
        item.graft = {
          ...(resolvedTarget !== undefined ? { target: resolvedTarget } : {}),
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
    graft?: {
      target?: string;
      origin?: string | null;
      blockCount: number;
      carriedRefs?: string[];
      carriedUserRef?: string;
    };
  }

  const accs: TurnAccumulator[] = [];
  let current: TurnAccumulator | null = null;
  let turnCounter = 0;
  let totalEntries = 0;
  let totalTokens = 0;

  for (const entry of targetPath) {
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;

    const line = index.lineById.get(entry.id)!;
    const ref = formatLine(line);
    const role = entryRole(entry);
    const tok = isExcludedBashExecution(entry) ? 0 : estimateEntryTokens(entry, index);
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
              if (resolved.length === 1) pushCarried(resolved[0]!);
              else if (resolved.length > 1) pushCarried(`${resolved[0]}..${resolved[resolved.length - 1]}`);
            }
          }
          const carriedUserRef = resolveCarriedUserRef(index, entry);
          graftMeta = {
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

const MAX_SEARCH_REGEX_LENGTH = 500;

/**
 * Inspects a search regex pattern for length limits and catastrophic-backtracking
 * constructs (nested quantifiers or excessive unbounded wildcard runs).
 * Returns an error message when rejected, or null when safe to compile.
 */
function validateSearchRegex(pattern: string): string | null {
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
  let unboundedWildcardRuns = 0;

  const readQuantifierAt = (idx: number): { end: number; unboundedOrRepeated: boolean } | null => {
    const ch = pattern[idx];
    if (ch === "+" || ch === "*") {
      const next = pattern[idx + 1] === "?" ? idx + 2 : idx + 1;
      return { end: next, unboundedOrRepeated: true };
    }
    if (ch === "?") {
      const next = pattern[idx + 1] === "?" ? idx + 2 : idx + 1;
      return { end: next, unboundedOrRepeated: false };
    }
    if (ch === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(idx));
      if (m) {
        const min = Number(m[1]);
        const hasComma = m[2] !== undefined;
        const max = m[3] ? Number(m[3]) : undefined;
        const after = idx + m[0].length + (pattern[idx + m[0].length] === "?" ? 1 : 0);
        const repeated = hasComma ? max === undefined || max > 1 : min > 1;
        return { end: after, unboundedOrRepeated: repeated };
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
      continue;
    }
    if (inCharClass) {
      if (ch === "]") {
        inCharClass = false;
        lastAtomWasGroup = false;
        lastClosedGroupHadQuantifier = false;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      lastAtomWasGroup = false;
      lastClosedGroupHadQuantifier = false;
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
      continue;
    }
    if (ch === ")") {
      const frame = stack.pop();
      lastAtomWasGroup = true;
      lastClosedGroupHadQuantifier = Boolean(frame?.hasQuantifier);
      if (frame?.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1]!.hasQuantifier = true;
      }
      continue;
    }

    const q = readQuantifierAt(i);
    if (q) {
      if (q.unboundedOrRepeated) {
        if (lastAtomWasGroup && lastClosedGroupHadQuantifier) {
          return "Invalid regex: nested quantifier detected (potential catastrophic backtracking).";
        }
        if (stack.length > 0) {
          stack[stack.length - 1]!.hasQuantifier = true;
        }
        if (i > 0 && pattern[i - 1] === "." && (i < 2 || pattern[i - 2] !== "\\")) {
          unboundedWildcardRuns++;
          if (unboundedWildcardRuns >= 3) {
            return "Invalid regex: too many unbounded wildcard quantifiers (potential catastrophic backtracking).";
          }
        }
      }
      lastAtomWasGroup = false;
      lastClosedGroupHadQuantifier = false;
      i = q.end - 1;
      continue;
    }

    lastAtomWasGroup = false;
    lastClosedGroupHadQuantifier = false;
  }

  return null;
}

function buildSearchPayload(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  params: Static<typeof SearchParams>,
  excludeEntryId?: string,
) {
  const scope = params.scope ?? "all";
  const ignoreCase = params.ignoreCase !== false;
  const limit = params.limit ?? 30;
  const activeSet = new Set(activeBranch.map((e) => e.id));

  let matcher: (text: string) => number;
  if (params.regex) {
    const regexErr = validateSearchRegex(params.query);
    if (regexErr) {
      return { error: regexErr };
    }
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
    if (excludeEntryId && entry.id === excludeEntryId) continue;
    if (index.hiddenIds.has(entry.id)) continue;
    if (!isContentBearingEntry(entry)) continue;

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

function isHostToolSetUpdateSystemMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const m = message as { role?: unknown; toolsAdded?: unknown; toolsRemoved?: unknown };
  if (m.role !== "system") return false;
  const hasAdded = Array.isArray(m.toolsAdded) && m.toolsAdded.length > 0;
  const hasRemoved = Array.isArray(m.toolsRemoved) && m.toolsRemoved.length > 0;
  return hasAdded || hasRemoved;
}

function findLastNonCustomMessageIndex(messages: readonly AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const role = (msg as { role?: unknown }).role;
    if (role !== "custom") return i;
  }
  return -1;
}

function resolveContextWindow(ctx: ExtensionContext): number | undefined {
  const usageWindow = (ctx as { getContextUsage?: () => { contextWindow?: number } | undefined })
    .getContextUsage?.()?.contextWindow;
  if (typeof usageWindow === "number" && Number.isFinite(usageWindow) && usageWindow > 0) {
    return usageWindow;
  }
  const modelWindow = (ctx as { model?: { contextWindow?: number } }).model?.contextWindow;
  if (typeof modelWindow === "number" && Number.isFinite(modelWindow) && modelWindow > 0) {
    return modelWindow;
  }
  return undefined;
}

function collectGraftExposedIds(
  index: SessionIndex,
  targetId: string | null,
  blocks: readonly GraftBlock[],
): Set<string> {
  const exposed = new Set<string>();
  if (targetId) {
    exposed.add(targetId);
    for (const entry of getPathToEntry(index.byId, targetId)) {
      exposed.add(entry.id);
    }
  }
  const visited = new Set<string>();
  const walk = (list: readonly GraftBlock[]) => {
    for (const block of list) {
      const refs = block.kind === "verbatim" ? [block.ref] : block.kind === "verbatim_range" ? block.refs : [];
      for (const ref of refs) {
        if (ref.sessionId !== index.sessionId) continue;
        exposed.add(ref.entryId);
        const src = index.byId.get(ref.entryId);
        if (src?.type === "branch_summary" && !visited.has(src.id)) {
          const nested = src.details as Partial<AcmGraftDetails> | undefined;
          if (nested?.kind === "acm_graft" && Array.isArray(nested.blocks)) {
            visited.add(src.id);
            walk(nested.blocks);
          }
        }
      }
    }
  };
  walk(blocks);
  return exposed;
}

function findTrailingMidTurnToolResultIndex(messages: readonly AgentMessage[], startIdx: number): number {
  for (let i = startIdx; i >= 0; i--) {
    const msg = messages[i];
    const role = (msg as { role?: unknown }).role;
    if (role === "custom" || isHostToolSetUpdateSystemMessage(msg)) continue;
    return role === "toolResult" ? i : -1;
  }
  return -1;
}

export function createAcmExtension(opts: AcmExtensionOptions = {}) {
  const telemetryCfg: TelemetryConfig = {
    ...DEFAULT_TELEMETRY_CONFIG,
    ...opts.telemetry,
  };
  const disableTelemetry = opts.disableTelemetry === true;

  return function registerAcmExtension(pi: ExtensionAPI): void {
    const pendingGrafts = new WeakMap<object, PendingGraft>();
    const midTurnBaselines = new WeakMap<object, Map<string, MidTurnBaseline>>();
    const stagedMidViews = new WeakMap<object, { staged: StagedMidTurnView; leafId: string | null }>();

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
        'Read visible text from node "L<n>" (tool calls are summarized; attached images accompany the first slice) with line paging (offset/limit) and char cap (maxChars default 16000, 0 = unlimited; charOffset).',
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
        'Search active and archived session branches (excluding the calling assistant message) with optional scope, regex, role, and limit filters, returning L<n> hits with onActivePath and snippets.',
      promptSnippet: "Search active and archived branches, returning hits with L<n> refs",
      parameters: SearchParams,
      outputSchema: SearchOutputSchema,
      async execute(toolCallId, params: Static<typeof SearchParams>, _sig, _upd, ctx) {
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const activeBranch = sm.getBranch();
        const batch = findContainingAssistantBatch(activeBranch, toolCallId);
        const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), activeBranch);
        const res = buildSearchPayload(index, activeBranch, params, batch?.entryId);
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
        'Graft onto "before_current_turn", any safe "L<n>", or "root" with a summary string or ordered { ref } / { range: [start, end] } / { text, optional refs } blocks (supports "current_user" and range "leaf"). Mid-cell barrier: commits atomically at turn_end if the batch succeeds; clears prior codemode VM bindings by default unless preserveVm: true.',
      promptSnippet: 'Graft onto "before_current_turn", safe "L<n>", or "root" with ordered payload',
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
        const contextWindow = resolveContextWindow(ctx);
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
        const preserveVm = params.preserveVm === true;
        pendingGrafts.set(sm as object, { batchEntryId: batch.entryId, prepared: prep.prepared, preserveVm });
        return {
          content: [
            {
              type: "text" as const,
              text: `Graft staged -> ${prep.prepared.targetDisplay} (${prep.prepared.blocks.length} block(s), ~${prep.prepared.estimatedResultTokens.toLocaleString()} tokens${preserveVm ? ", preserving VM" : ", clearing VM"}). Will commit atomically at turn_end if all tool calls in this batch succeed.`,
            },
          ],
          details: {
            status: "staged",
            target: prep.prepared.targetDisplay,
            blocks: prep.prepared.blocks.length,
            estimatedTokens: prep.prepared.estimatedResultTokens,
            preserveVm,
          },
        };
      },
    });

    pi.on("before_agent_start", (event) => {
      if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
        if (event.systemPromptOptions.forceSystemPrompt.includes(ACM_DAO_GUIDANCE)) return undefined;
        return { systemPrompt: `${event.systemPromptOptions.forceSystemPrompt}\n\n${ACM_DAO_GUIDANCE}` };
      }
      if (event.systemPrompt.includes(ACM_DAO_GUIDANCE)) return undefined;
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
      if (disableTelemetry) return undefined;
      const sm = ctx.sessionManager as unknown as HostSessionManager;
      const branch = sm.getBranch();
      const allEntries = sm.getEntries();
      const sessionId = sm.getSessionId();
      const messages = event.messages as AgentMessage[];

      const lastNonCustomIdx = findLastNonCustomMessageIndex(messages);
      if (lastNonCustomIdx < 0) return undefined;
      const lastRole = (messages[lastNonCustomIdx] as { role?: unknown }).role;
      const midToolIdx =
        lastRole === "toolResult"
          ? lastNonCustomIdx
          : isHostToolSetUpdateSystemMessage(messages[lastNonCustomIdx])
            ? findTrailingMidTurnToolResultIndex(messages, lastNonCustomIdx - 1)
            : -1;
      if (lastRole !== "user" && midToolIdx < 0) {
        stagedMidViews.delete(sm as object);
        return undefined;
      }
      const targetIdx = lastRole === "user" ? lastNonCustomIdx : midToolIdx;
      // Idempotency across re-entry using an ephemeral marker key preserved across
      // structuredClone in ExtensionRunner.emitContext (never scans literal prose).
      if (isAcmInjectedMessage(messages[targetIdx])) return undefined;

      const contextWindow = resolveContextWindow(ctx) ?? 0;

      if (lastRole === "user") {
        stagedMidViews.delete(sm as object);
        const viewText = buildTurnViewport(branch, allEntries, sessionId, contextWindow, telemetryCfg);
        if (!viewText) return undefined;

        // Always append ephemerally to a cloned trailing user message: trailing role:"system"
        // messages are hoisted to the top system prompt by Gemini/MiMo gateways (busting prefix
        // cache) and ignored after user turns on Anthropic Opus.
        const target = messages[lastNonCustomIdx] as { role: "user"; content: unknown };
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
        if (updatedUser === target) return undefined;
        const projected = messages.slice();
        projected[lastNonCustomIdx] = updatedUser as unknown as AgentMessage;
        return { messages: projected as typeof event.messages };
      }

      // Mid-turn tool-loop route: clone the trailing toolResult and append an ephemeral
      // <acm_view> text block (cross-protocol safe on Anthropic, Bedrock, Gemini, and OpenAI).
      const sessionBaselines = midTurnBaselines.get(sm as object);
      const midView = evaluateMidTurnViewport(branch, allEntries, sessionId, contextWindow, sessionBaselines, telemetryCfg);
      if (!midView) {
        stagedMidViews.delete(sm as object);
        return undefined;
      }

      const targetTool = messages[midToolIdx] as { role: "toolResult"; content: unknown };
      const updatedTool =
        typeof targetTool.content === "string"
          ? { ...targetTool, content: `${targetTool.content}\n\n${midView.text}`, [ACM_VIEW_INJECTED]: true }
          : Array.isArray(targetTool.content)
            ? {
                ...targetTool,
                content: [...targetTool.content, { type: "text" as const, text: `\n\n${midView.text}` }],
                [ACM_VIEW_INJECTED]: true,
              }
            : targetTool;
      if (updatedTool === targetTool) {
        stagedMidViews.delete(sm as object);
        return undefined;
      }
      stagedMidViews.set(sm as object, { staged: midView.staged, leafId: sm.getLeafId() });
      const projected = messages.slice();
      projected[midToolIdx] = updatedTool as unknown as AgentMessage;
      return { messages: projected as typeof event.messages };
    });

    pi.on("turn_end", (event, ctx) => {
      const sm = ctx.sessionManager as unknown as HostSessionManager;
      const aborted = Boolean((ctx as { signal?: AbortSignal }).signal?.aborted);
      const stagedRecord = stagedMidViews.get(sm as object);
      if (stagedRecord) stagedMidViews.delete(sm as object);

      const pending = pendingGrafts.get(sm as object);
      let graftCommitted = false;
      let consumedBoundaryDrafts = false;
      if (pending) {
        pendingGrafts.delete(sm as object);
        const anyError = event.toolResults.some((r) => r.isError);
        if (event.outcome === "completed" && !aborted && !anyError && event.messageEntryId === pending.batchEntryId) {
          let entries = sm.getEntries();
          let activeBranch = sm.getBranch();
          let index = buildSessionIndex(entries, sm.getSessionId(), activeBranch);
          const boundaryDrafts = Array.isArray(event.entries) ? event.entries : [];
          let boundaryBlocksGraft = false;
          if (boundaryDrafts.length > 0) {
            const exposedIds = collectGraftExposedIds(index, pending.prepared.targetId, pending.prepared.blocks);
            const canFlushAll = boundaryDrafts.every((d) => {
              if (d.type === "context_edit") {
                if (typeof d.targetId === "string" && exposedIds.has(d.targetId)) return false;
                return typeof sm.appendContextEdit === "function";
              }
              if (d.type === "custom") return typeof sm.appendCustomEntry === "function";
              if (d.type === "custom_message") return typeof sm.appendCustomMessageEntry === "function";
              return false;
            });
            if (!canFlushAll) {
              boundaryBlocksGraft = true;
            } else {
              for (const d of boundaryDrafts) {
                if (d.type === "context_edit") {
                  sm.appendContextEdit!(d.targetId, d.replacement ?? null);
                } else if (d.type === "custom") {
                  sm.appendCustomEntry!(d.customType, d.data);
                } else if (d.type === "custom_message") {
                  sm.appendCustomMessageEntry!(d.customType, d.content, Boolean(d.display), d.details);
                }
              }
              consumedBoundaryDrafts = true;
              entries = sm.getEntries();
              activeBranch = sm.getBranch();
              index = buildSessionIndex(entries, sm.getSessionId(), activeBranch);
            }
          }
          if (!boundaryBlocksGraft && (!pending.prepared.targetId || !index.hiddenIds.has(pending.prepared.targetId))) {
            const safeOriginEntry = findNearestSafeEntry(index.byId, sm.getLeafId(), index.hiddenIds);
            const origin = safeOriginEntry ? makeDurableRef(index, safeOriginEntry.id) : null;
            const handedOffPageIds = collectDepartedPageIds(index, activeBranch, pending.prepared.targetId);
            const plainSummary = formatPlainGraftSummary(index, pending.prepared, origin);
            const details: AcmGraftDetails = {
              kind: "acm_graft",
              version: 1,
              preserveVm: pending.preserveVm,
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
            if (typeof sm.appendCustomMessageEntry === "function") {
              const hostResultEntryIdByCallId = new Map<string, string>();
              const rawResultEntryIds = Array.isArray((event as { toolResultEntryIds?: unknown }).toolResultEntryIds)
                ? ((event as { toolResultEntryIds: unknown[] }).toolResultEntryIds.filter(
                    (id): id is string => typeof id === "string" && id.length > 0,
                  ))
                : [];
              for (const rid of rawResultEntryIds) {
                const re = index.byId.get(rid);
                const msg = re?.type === "message" ? (re.message as { role?: unknown; toolCallId?: unknown } | undefined) : undefined;
                if (msg?.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
                  hostResultEntryIdByCallId.set(msg.toolCallId, rid);
                }
              }
              if (hostResultEntryIdByCallId.size === 0) {
                for (const entry of activeBranch) {
                  const msg = entry.type === "message" ? (entry.message as { role?: unknown; toolCallId?: unknown } | undefined) : undefined;
                  if (msg?.role === "toolResult" && typeof msg.toolCallId === "string" && msg.toolCallId) {
                    hostResultEntryIdByCallId.set(msg.toolCallId, entry.id);
                  }
                }
              }
              for (const tr of event.toolResults) {
                const pb = (tr as { details?: { postBarrier?: PostBarrierPayload } }).details?.postBarrier;
                if (!pb || typeof pb !== "object" || pb.tool !== "acm_graft") continue;
                const trCallId =
                  typeof (tr as { toolCallId?: unknown }).toolCallId === "string"
                    ? (tr as { toolCallId: string }).toolCallId
                    : undefined;
                const hostResultId = trCallId ? hostResultEntryIdByCallId.get(trCallId) : undefined;
                if (hostResultId && index.hiddenIds.has(hostResultId)) continue;
                const postOk = pb.ok !== false;
                const hasContent = pb.hasContent === true || !postOk;
                if (!hasContent) continue;
                const callKey = typeof pb.callKey === "string" && pb.callKey ? pb.callKey : "acm.graft";
                const header = postOk
                  ? `[Post-barrier ${callKey} output]`
                  : `[Post-barrier ${callKey} error (graft committed; post-barrier code failed)]`;
                const rawText = typeof pb.text === "string" ? pb.text.trim() : "";
                const validPageIds = Array.isArray(pb.pageIds)
                  ? pb.pageIds.filter((p): p is string => typeof p === "string" && p.length > 0)
                  : [];
                const body = rawText
                  ? `${header}\n${rawText}`
                  : validPageIds.length > 0
                    ? `${header}\nPages created: ${validPageIds.map((id) => `@${id}`).join(", ")}`
                    : header;
                const validImages = Array.isArray(pb.images)
                  ? pb.images.filter(
                      (img): img is { data: string; mimeType: string } =>
                        Boolean(img) && typeof img.data === "string" && typeof img.mimeType === "string",
                    )
                  : [];
                const content =
                  validImages.length > 0
                    ? [
                        { type: "text" as const, text: body },
                        ...validImages.map((img) => ({
                          type: "image" as const,
                          data: img.data,
                          mimeType: img.mimeType,
                        })),
                      ]
                    : body;
                const postDetails: Record<string, unknown> = {
                  kind: "acm_post_barrier",
                  tool: "acm_graft",
                  callKey,
                  ok: postOk,
                  ...(validPageIds.length > 0 ? { pageIds: validPageIds } : {}),
                  ...(pb.verifiedEffects && typeof pb.verifiedEffects === "object"
                    ? { verifiedEffects: pb.verifiedEffects }
                    : {}),
                  ...(typeof pb.errorKind === "string" ? { errorKind: pb.errorKind } : {}),
                  ...(typeof pb.errorCode === "string" ? { errorCode: pb.errorCode } : {}),
                };
                sm.appendCustomMessageEntry("acm:post_barrier", content, false, postDetails);
              }
            }
            graftCommitted = true;
          }
        }
      }
      if (graftCommitted) return consumedBoundaryDrafts ? { entries: [] } : undefined;

      if (disableTelemetry || !stagedRecord || event.outcome !== "completed" || aborted) return undefined;

      const stagedMid = stagedRecord.staged;
      let map = midTurnBaselines.get(sm as object);
      if (!map) {
        map = new Map<string, MidTurnBaseline>();
        midTurnBaselines.set(sm as object, map);
      }
      if (!map.has(stagedMid.scopeKey) && map.size >= 32) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(stagedMid.scopeKey, {
        scopeKey: stagedMid.scopeKey,
        lastViewStepCount: stagedMid.lastViewStepCount,
        baselineTokens: stagedMid.baselineTokens,
        baselineSource: stagedMid.baselineSource,
        fogEmitted: stagedMid.fogEmitted,
        ...(stagedMid.checkpointEntryId !== undefined ? { checkpointEntryId: stagedMid.checkpointEntryId } : {}),
      });
      return undefined;
    });

    const clearStaging = (_e: unknown, ctx: ExtensionContext) => {
      const key = ctx.sessionManager as object;
      pendingGrafts.delete(key);
      stagedMidViews.delete(key);
    };
    const clearPending = (_e: unknown, ctx: ExtensionContext) => {
      const key = ctx.sessionManager as object;
      pendingGrafts.delete(key);
      stagedMidViews.delete(key);
      midTurnBaselines.delete(key);
    };
    pi.on("agent_end", clearStaging);
    pi.on("agent_settled", clearPending);
    pi.on("session_start", clearPending);
    pi.on("session_tree", clearPending);
    pi.on("session_shutdown", clearPending);
  };
}

export default createAcmExtension();