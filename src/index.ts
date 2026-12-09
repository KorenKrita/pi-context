import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  buildSessionIndex,
  findContainingAssistantBatch,
  findNearestSafeEntry,
  getPathToEntry,
  makeDurableRef,
  type SessionIndex,
} from "./coords.js";
import {
  collectDepartedPageIds,
  formatPlainGraftSummary,
  normalizeHeadline,
  prepareGraft,
  projectAcmContext,
  type AcmGraftDetails,
  type GraftBlock,
  type PreparedGraft,
  type RawGraftPayload,
} from "./graft.js";
import { ACM_DAO_GUIDANCE } from "./guidance.js";
import {
  buildPathPayload,
  buildReadPayload,
  buildSearchPayload,
  buildTreePayload,
  PathOutputSchema,
  PathParams,
  ReadOutputSchema,
  ReadParams,
  SearchOutputSchema,
  SearchParams,
  TreeOutputSchema,
  TreeParams,
} from "./queries.js";
import {
  DEFAULT_ARCHIVE_HINTS_CONFIG,
  evaluateArchiveHints,
  normalizePromptKey,
  type ArchiveHint,
  type ArchiveHintsConfig,
} from "./archive-hints.js";
import {
  buildTurnViewport,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateMidTurnViewport,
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
  buildActiveBranchSummary,
  buildArchiveCandidates,
  DEFAULT_ARCHIVE_HINTS_CONFIG,
  evaluateArchiveHints,
  selectArchiveHints,
  type ArchiveCandidate,
  type ArchiveHint,
  type ArchiveHintsConfig,
} from "./archive-hints.js";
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
  /** Single-pass L1 archive terrain reminder configuration (uses Pi's classifier registry). */
  archiveHints?: ArchiveHintsConfig;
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
  headline: Type.String({
    minLength: 1,
    description:
      "Required short one-line label describing the departed branch you are leaving behind (shown in acm.tree() and <acm_view>).",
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

function appendPostBarrierEntries(
  sm: HostSessionManager,
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  event: { toolResults: readonly unknown[]; toolResultEntryIds?: unknown },
): void {
  if (typeof sm.appendCustomMessageEntry !== "function") return;

  const hostResultEntryIdByCallId = new Map<string, string>();
  const rawResultEntryIds = Array.isArray(event.toolResultEntryIds)
    ? event.toolResultEntryIds.filter((id): id is string => typeof id === "string" && id.length > 0)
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

interface CachedArchiveHints {
  key: string;
  leafIdBeforeUser: string | null;
  normalizedPrompt: string;
  hints: ArchiveHint[];
}

const PI_IMAGE_DIMENSION_NOTES_SUFFIX_RE =
  /(?:\s*\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [0-9.]+ to map to original image\.\])+$/;

function extractUserMessageTextForHintMatch(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let hasImage = false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type === "text" && typeof p.text === "string") {
      parts.push(p.text);
    } else if (p.type === "image") {
      hasImage = true;
    }
  }
  const joined = parts.join("\n");
  return hasImage ? joined.replace(PI_IMAGE_DIMENSION_NOTES_SUFFIX_RE, "") : joined;
}

/**
 * Returns the parent ID before the trailing user turn, skipping any intervening
 * Pi host `role: "system"` loadout/tool-set update entries inserted between
 * `before_agent_start` and the persisted user message.
 */
function findTrailingUserAnchorParentId(branch: readonly SessionEntry[]): string | null {
  let userIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "message" && e.message.role === "user") {
      userIdx = i;
      break;
    }
  }
  if (userIdx < 0) return null;
  let anchorParent: string | null = branch[userIdx]!.parentId ?? null;
  for (let i = userIdx - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.id !== anchorParent) break;
    if (e.type === "message" && isHostToolSetUpdateSystemMessage(e.message)) {
      anchorParent = e.parentId ?? null;
      continue;
    }
    break;
  }
  return anchorParent;
}

export function createAcmExtension(opts: AcmExtensionOptions = {}) {
  const telemetryCfg: TelemetryConfig = {
    ...DEFAULT_TELEMETRY_CONFIG,
    ...opts.telemetry,
  };
  const disableTelemetry = opts.disableTelemetry === true;
  const archiveHintsCfg: Required<ArchiveHintsConfig> = {
    ...DEFAULT_ARCHIVE_HINTS_CONFIG,
    ...opts.archiveHints,
  };

  return function registerAcmExtension(pi: ExtensionAPI): void {
    const pendingGrafts = new WeakMap<object, PendingGraft>();
    const midTurnBaselines = new WeakMap<object, Map<string, MidTurnBaseline>>();
    const stagedMidViews = new WeakMap<object, { staged: StagedMidTurnView; leafId: string | null }>();
    const archiveHintCache = new WeakMap<object, CachedArchiveHints>();
    const archiveHintEpoch = new WeakMap<object, number>();
    const bumpArchiveEpoch = (key: object): number => {
      const next = (archiveHintEpoch.get(key) ?? 0) + 1;
      archiveHintEpoch.set(key, next);
      return next;
    };

    pi.registerTool({
      name: "acm_tree",
      label: "ACM Tree",
      description: "Map branches in this session tree -> { activeLeaf, branches: [{ tip, active, forkFrom, entries, userTurns, tokens, lastGraftOrigin?, headline?, preview }] } (tokens are estimated).",
      promptSnippet: "Map branches -> { activeLeaf, branches: [{ tip, forkFrom, tokens, ... }] }",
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

    const assertIntegerArgs = (toolName: string, args: unknown, fields: readonly string[]): void => {
      if (!args || typeof args !== "object" || Array.isArray(args)) return;
      const rec = args as Record<string, unknown>;
      for (const field of fields) {
        const val = rec[field];
        if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val))) {
          throw new Error(
            `${toolName} refused (INVALID_INTEGER): \`${field}\` must be an integer (got ${JSON.stringify(val)}).`,
          );
        }
      }
    };

    pi.registerTool({
      name: "acm_path",
      label: "ACM Path",
      description:
        'Walk causal ancestry by node (default) or turn ({ view: "turns" }), 1-based offset -> { view: "nodes", nodes, nextOffset? } | { view: "turns", turns, nextOffset? } (with L<n> refs, tokens, effects, @pN pages, grafts).',
      promptSnippet: 'Walk ancestry (1-based offset) -> { view: "nodes", nodes } | { view: "turns", turns }',
      parameters: PathParams,
      outputSchema: PathOutputSchema,
      prepareArguments(args: unknown) {
        assertIntegerArgs("acm_path", args, ["offset", "limit"]);
        return args as Static<typeof PathParams>;
      },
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
        'Read verbatim text & images from node "L<n>" with 1-based line paging (offset/limit/lineNumbers) and 0-based char cap (charOffset/maxChars, default 16000) -> { ref, role, totalLines, truncated, next?, text }.',
      promptSnippet: 'Read node "L<n>" (1-based line offset, 0-based charOffset) -> { text, truncated, next? }',
      parameters: ReadParams,
      outputSchema: ReadOutputSchema,
      prepareArguments(args: unknown) {
        assertIntegerArgs("acm_read", args, ["offset", "limit", "charOffset", "maxChars"]);
        return args as Static<typeof ReadParams>;
      },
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
        'Search active and archived session branches (default: literal, case-insensitive; supports regex/literal, ignoreCase/caseSensitive, scope, role, limit) -> { pattern, count, truncated, matches: [{ ref, role, onActivePath, snippet }] }.',
      promptSnippet: "Search branches -> { pattern, count, truncated, matches: [{ ref, snippet }] }",
      parameters: SearchParams,
      outputSchema: SearchOutputSchema,
      prepareArguments(args: unknown) {
        assertIntegerArgs("acm_search", args, ["limit"]);
        return args as Static<typeof SearchParams>;
      },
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
        'Graft onto "before_current_turn", safe "L<n>", or "root" with departed `headline` and a summary string or ordered { ref } / { range: [start, end] } / { text, refs? } blocks ("current_user", "leaf" supported). Mid-cell barrier: commits atomically at turn_end if the batch succeeds; clears prior codemode VM bindings by default unless preserveVm: true.',
      promptSnippet: 'Graft onto "before_current_turn", safe "L<n>", or "root" with departed headline and ordered payload',
      parameters: GraftParams,
      prepareArguments(args: unknown) {
        if (args && typeof args === "object" && !Array.isArray(args)) {
          const rec = args as Record<string, unknown>;
          if (normalizeHeadline(rec.headline) === null) {
            throw new Error(
              'acm_graft refused (INVALID_HEADLINE): `headline` must be a non-empty string labeling the departed branch: pass acm.graft(to, headline, payload, { preserveVm? }?) or acm.graft({ to, headline, payload, preserveVm? }).',
            );
          }
        }
        return args as Static<typeof GraftParams>;
      },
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
        const prep = prepareGraft(
          index,
          activeBranch,
          params.to,
          params.headline,
          params.payload as RawGraftPayload,
          contextWindow,
          {
            activeBatchEntryId: batch.entryId,
          },
        );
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

    pi.on("before_agent_start", async (event, ctx) => {
      let sysResult: { systemPrompt: string } | undefined;
      if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
        if (!event.systemPromptOptions.forceSystemPrompt.includes(ACM_DAO_GUIDANCE)) {
          sysResult = { systemPrompt: `${event.systemPromptOptions.forceSystemPrompt}\n\n${ACM_DAO_GUIDANCE}` };
        }
      } else if (!event.systemPrompt.includes(ACM_DAO_GUIDANCE)) {
        event.systemPromptOptions.sections = {
          ...event.systemPromptOptions.sections,
          acm_core: ACM_DAO_GUIDANCE,
        };
      }

      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return sysResult;
      const smKey = sm as object;

      if (disableTelemetry || !archiveHintsCfg.enabled) {
        bumpArchiveEpoch(smKey);
        archiveHintCache.delete(smKey);
        return sysResult;
      }

      const ev = event as { messageType?: unknown; prompt?: unknown };
      if (ev.messageType !== "user") {
        bumpArchiveEpoch(smKey);
        archiveHintCache.delete(smKey);
        return sysResult;
      }

      const rawPrompt = typeof ev.prompt === "string" ? ev.prompt : "";
      const normalizedPrompt = normalizePromptKey(rawPrompt);
      if (!normalizedPrompt) {
        bumpArchiveEpoch(smKey);
        archiveHintCache.delete(smKey);
        return sysResult;
      }

      const leafIdBeforeUser = sm.getLeafId();
      const cacheKey = `${leafIdBeforeUser ?? "root"}\0${normalizedPrompt}`;
      const existing = archiveHintCache.get(smKey);
      if (existing && existing.key === cacheKey) {
        return sysResult;
      }

      const runEpoch = bumpArchiveEpoch(smKey);
      const hints = await evaluateArchiveHints({
        allEntries: sm.getEntries(),
        activeBranch: sm.getBranch(),
        sessionId: sm.getSessionId(),
        activeLeafId: leafIdBeforeUser,
        userPrompt: rawPrompt,
        ctx,
        config: archiveHintsCfg,
      });

      // Only commit cache if no newer run / session_tree / agent_settled intervened and leaf stayed put.
      if (archiveHintEpoch.get(smKey) === runEpoch && sm.getLeafId() === leafIdBeforeUser) {
        archiveHintCache.set(smKey, {
          key: cacheKey,
          leafIdBeforeUser,
          normalizedPrompt,
          hints,
        });
      }
      return sysResult;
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
        const target = messages[lastNonCustomIdx] as { role: "user"; content: unknown };
        let matchedHints: ArchiveHint[] | undefined;
        const cached = archiveHintCache.get(sm as object);
        if (cached && cached.hints.length > 0) {
          const msgNorm = normalizePromptKey(extractUserMessageTextForHintMatch(target.content));
          const trailingAnchorParentId = findTrailingUserAnchorParentId(branch);
          const leafMatches =
            cached.leafIdBeforeUser === trailingAnchorParentId || cached.leafIdBeforeUser === sm.getLeafId();
          if (msgNorm === cached.normalizedPrompt && leafMatches) {
            matchedHints = cached.hints;
          }
        }
        const viewText = buildTurnViewport(branch, allEntries, sessionId, contextWindow, telemetryCfg, matchedHints);
        if (!viewText) return undefined;

        // Always append ephemerally to a cloned trailing user message: trailing role:"system"
        // messages are hoisted to the top system prompt by Gemini/MiMo gateways (busting prefix
        // cache) and ignored after user turns on Anthropic Opus.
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
              headline: pending.prepared.headline,
              preserveVm: pending.preserveVm,
              structuredPageHandoff: true,
              handedOffPageIds,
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
            appendPostBarrierEntries(sm, index, activeBranch, event);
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
      bumpArchiveEpoch(key);
      archiveHintCache.delete(key);
    };
    pi.on("agent_end", clearStaging);
    pi.on("agent_settled", clearPending);
    pi.on("session_start", clearPending);
    pi.on("session_tree", clearPending);
    pi.on("session_shutdown", clearPending);
  };
}

export default createAcmExtension();
