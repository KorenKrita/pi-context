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
  DEFAULT_TELEMETRY_CONFIG,
  evaluateTelemetryPulse,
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
export { prepareGraft, projectAcmContext, type AcmGraftDetails, type GraftBlock } from "./graft.js";
export { ACM_TELEMETRY_CUSTOM_TYPE, evaluateTelemetryPulse, type TelemetryConfig } from "./telemetry.js";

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
    Type.Union([
      Type.Literal("all"),
      Type.Literal("user"),
      Type.Literal("assistant"),
      Type.Literal("toolResult"),
      Type.Literal("summary"),
    ]),
  ),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "0-based item or turn offset (default 0)." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500, description: "Max items or turns to return (default 100)." })),
  includeText: Type.Optional(Type.Boolean({ description: "Include full text instead of compact previews (default false)." })),
});

const ReadParams = Type.Object({
  ref: Type.String({ minLength: 2, description: 'Node coordinate "L<n>" in this session.' }),
  offset: Type.Optional(Type.Integer({ minimum: 1, description: "1-based line offset (default 1)." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000, description: "Max lines to return (default 200)." })),
});

const SearchParams = Type.Object({
  query: Type.String({ minLength: 1, description: "Literal substring or regex pattern to search." }),
  scope: Type.Optional(
    Type.Union([Type.Literal("all"), Type.Literal("active"), Type.Literal("archive")]),
  ),
  role: Type.Optional(Type.String({ description: 'Optional role filter ("user", "assistant", "toolResult", "summary").' })),
  regex: Type.Optional(Type.Boolean({ description: "Treat query as regular expression (default false)." })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default true)." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max hits to return (default 30)." })),
});

const GraftBlockSchema = Type.Union([
  Type.Object({ ref: Type.String({ minLength: 2 }) }),
  Type.Object({
    text: Type.String({ minLength: 1 }),
    refs: Type.Optional(Type.Array(Type.String({ minLength: 2 }))),
  }),
]);

const GraftParams = Type.Object({
  to: Type.String({
    minLength: 1,
    description: '"root", "before_current_turn", or a safe continuable node coordinate "L<n>".',
  }),
  payload: Type.Union([
    Type.String({ minLength: 1 }),
    Type.Array(GraftBlockSchema, { minItems: 1 }),
  ]),
  clearVm: Type.Optional(
    Type.Boolean({ description: "Drop departed codemode VM heap instead of carrying it forward (default false; keeps VM alive)." }),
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
    const effective = sliceEffectiveBranch(path);
    let tokens = 0;
    let turns = 0;
    let lastGraftOrigin: string | undefined;
    let lastGraftTarget: string | undefined;
    for (const e of effective) {
      if (index.hiddenIds.has(e.id)) continue;
      tokens += estimateEntryTokens(e, index);
      if (e.type === "message" && e.message.role === "user") turns++;
      if (e.type === "branch_summary") {
        const d = e.details as Partial<AcmGraftDetails> | undefined;
        if (d?.kind === "acm_graft") {
          lastGraftTarget = d.target;
          const validOrigin = resolveDurableRefLine(d.origin, index);
          if (validOrigin) lastGraftOrigin = validOrigin;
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
    const tipText = index.hiddenIds.has(tip.id) ? "[redacted]" : previewText(extractNodeText(tip, index.replacements), 100);
    return {
      tip: formatLine(tipLine),
      active: tip.id === activeLeafId,
      onActivePath: activeSet.has(tip.id),
      role: entryRole(tip),
      forkFrom: forkRef,
      entries: path.length,
      userTurns: turns,
      estimatedTokens: tokens,
      ...(lastGraftTarget ? { lastGraftTarget } : {}),
      ...(lastGraftOrigin ? { lastGraftOrigin } : {}),
      preview: tipText,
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
  let targetPath: readonly SessionEntry[] = activeBranch;
  if (params.from) {
    const fromLine = parseLineRef(params.from);
    if (fromLine === null) {
      return { error: `Invalid from coordinate ${JSON.stringify(params.from)}; expected "L<n>".` };
    }
    const fromId = index.idByLine.get(fromLine);
    if (!fromId) {
      return { error: `Node ${formatLine(fromLine)} not found in this session.` };
    }
    targetPath = getPathToEntry(index.byId, fromId);
  }

  const includeText = params.includeText === true;
  if (params.view === "turns") {
    return buildTurnsPathPayload(index, targetPath, params, includeText);
  }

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
          blocks: d.blocks.map((b) =>
            b.kind === "verbatim"
              ? {
                  ref: resolveDurableRefLine(b.ref, index) ?? `${formatLine(b.ref.line)} (missing)`,
                  ...(resolveDurableRefLine(b.ref, index) ? {} : { missing: true }),
                }
              : {
                  text: b.text,
                  ...(b.refs?.length
                    ? {
                        refs: b.refs.map(
                          (r) => resolveDurableRefLine(r, index) ?? `${formatLine(r.line)} (missing)`,
                        ),
                      }
                    : {}),
                },
          ),
        };
      }
    }
    allItems.push(item);
  }

  const offset = params.offset ?? 0;
  const limit = params.limit ?? 100;
  const items = allItems.slice(offset, offset + limit);
  const leafEntry = targetPath.at(-1);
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
  const leafEntry = targetPath.at(-1);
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
  const text = sliced.join("\n");
  const images = offset === 1 ? extractNodeImages(entry, index.replacements) : [];
  const effects = extractNodeEffects(entry);
  const pages = extractNodePageIds(entry);

  return {
    data: {
      ref: formatLine(line),
      role: entryRole(entry),
      totalLines: allLines.length,
      offset,
      returnedLines: sliced.length,
      truncated: startIdx + sliced.length < allLines.length,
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
      description: "Map all branches, tips (L<n>), fork points, token estimates, and return origins in this session tree.",
      promptSnippet: "Map branches and L<n> tips in this session tree",
      parameters: TreeParams,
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
        'Walk causal parentId ancestry (root -> active leaf or from L<n>) with L<n> refs, effects, @pN pages, and prior graft blocks. Pass { view: "turns" } for a compact per-user-turn summary.',
      promptSnippet: 'Walk causal ancestry by node or compact { view: "turns" } summary',
      parameters: PathParams,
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
      description: 'Read verbatim text and attached images from any node "L<n>" in this session tree.',
      promptSnippet: 'Read verbatim text and images from node "L<n>"',
      parameters: ReadParams,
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
      description: "Search across active and archived branches of this session tree, returning L<n> coordinates and snippets.",
      promptSnippet: "Search active and archived branches of this session tree",
      parameters: SearchParams,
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
        'Graft onto "root", "before_current_turn", or any safe "L<n>" with a string or ordered [{ ref }, { text, refs? }] payload (supports { ref: "current_user" }). Commits atomically after the current tool batch lands; keeps codemode VM alive unless clearVm: true.',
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
        const prep = prepareGraft(index, activeBranch, params.to, params.payload as RawGraftPayload, contextWindow);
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
                text: `acm_graft refused (GRAFT_ALREADY_STAGED): a graft (-> ${existing.prepared.targetDisplay}) is already staged for this turn.`,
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
              text: `Graft staged -> ${prep.prepared.targetDisplay} (${prep.prepared.blocks.length} block(s), ~${prep.prepared.estimatedResultTokens.toLocaleString()} tokens${clearVm ? ", will clear VM" : ""}). Will commit atomically when this tool batch finishes.`,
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