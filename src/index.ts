import { existsSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { JsonValue } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  ACM_VIEW_SNAPSHOT_ENTRY_TYPE,
  buildSessionIndex,
  collectCarriedUserIdsInBlocks,
  collectEffectiveViewSnapshots,
  type AcmViewSnapshotData,
  createBranchIndexView,
  dialogueSourceView,
  dialogueText,
  sliceEffectiveBranch,
  estimateEntryTokens,
  extractNodeText,
  findContainingAssistantBatch,
  findNearestSafeEntry,
  formatLine,
  getPathToEntry,
  invalidImageSelection,
  isContentBearingEntry,
  parseLineRef,
  makeDurableRef,
  resolveDurableRefLine,
  type SessionIndex,
} from "./coords.js";
import {
  collectDepartedPageIds,
  formatPlainGraftSummary,
  normalizeHeadline,
  prepareGraft,
  projectAcmContextWithDiagnostics,
  MAX_RANGE_NODES,
  validateRawGraftPayload,
  type AcmGraftDetails,
  type GraftBlock,
  type PrepareGraftDiagnostics,
  type PreparedGraft,
  type RawGraftPayload,
} from "./graft.js";
import { ACM_DAO_GUIDANCE } from "./guidance.js";
import {
  ACM_METRICS_SCHEMA_VERSION,
  ACM_VERSION,
  AcmMetricsWriter,
  createBootProcId,
  createRunId,
  type AcmMetricEnvelope,
  type AcmMetricEvent,
  type AcmMetricsConfig,
} from "./metrics.js";
import {
  buildPathPayload,
  buildReadPayload,
  buildSearchPayload,
  buildTreePayload,
  ImageSelectionSchema,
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
  ACM_CUSTOM_RUN_START_ENTRY_TYPE,
  AmbientJevCoordinator,
  type AmbientJevConfig,
} from "./ambient-jev.js";
import {
  DEFAULT_ARCHIVE_HINTS_CONFIG,
  evaluateArchiveHintsShadow,
  evaluateArchiveHintsWithDiagnostics,
  isSyntheticUserPrompt,
  normalizePromptKey,
  shouldCheckArchive,
  resolveArchiveHintsShadowConfig,
  type ArchiveHint,
  type ArchiveHintsConfig,
  type ArchiveHintsShadowConfig,
} from "./archive-hints.js";
import {
  buildTurnViewportWithDiagnostics,
  FACTUAL_RECALL_REMINDER,
  computeEligibleSafeAnchors,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateMidTurnViewportWithDiagnostics,
  resolveCurrentBoundaryId,
  resolveMidTurnStepBounds,
  type MidTurnBaseline,
  type StagedMidTurnView,
  type EffectiveSystemProjection,
  type TelemetryConfig,
} from "./telemetry.js";

export { ACM_CODEMODE_TOOL_ADAPTERS, ACM_CORE_MARKER, ACM_DAO_GUIDANCE } from "./guidance.js";
export {
  AmbientJevCoordinator,
  DEFAULT_AMBIENT_JEV_CONFIG,
  type AmbientJevConfig,
  type DepartedBranchIndexEntry,
  type DepartedBranchStatus,
  type TurnTagRecord,
} from "./ambient-jev.js";
export {
  computeEligibleSafeAnchors,
  type OpenLedgerItem,
  type SafeAnchorRecommendation,
  type TurnTagSummary,
  type ViewportAmbientContext,
} from "./telemetry.js";
export {
  buildSessionIndex,
  createBranchIndexView,
  formatLine,
  isSafeGraftTarget,
  parseLineRef,
  resolveSetupRootId,
} from "./coords.js";
export {
  prepareGraft,
  projectAcmContext,
  projectAcmContextWithDiagnostics,
  type AcmGraftDetails,
  type GraftBlock,
  type PrepareGraftDiagnostics,
  type PrepareGraftOptions,
  type ProjectAcmContextDiagnostics,
} from "./graft.js";
export {
  ARCHIVE_HINTS_SHADOW_PROMPT_VERSION,
  buildActiveBranchSummary,
  buildArchiveCandidates,
  DEFAULT_ARCHIVE_HINTS_CONFIG,
  DEFAULT_ARCHIVE_HINTS_SHADOW_CONFIG,
  evaluateArchiveHints,
  evaluateArchiveHintsShadow,
  evaluateArchiveHintsWithDiagnostics,
  extractArchiveQueryTerms,
  findArchiveKeywordMatches,
  resolveArchiveHintsShadowConfig,
  selectArchiveHints,
  type ArchiveCandidate,
  type ArchiveHint,
  type ArchiveHintsConfig,
  type ArchiveHintsShadowConfig,
  type ArchiveKeywordMatch,
  type EvaluateArchiveHintsDiagnostics,
  type EvaluateArchiveHintsShadowInput,
  type EvaluateArchiveHintsShadowResult,
} from "./archive-hints.js";
export {
  buildTurnViewport,
  buildTurnViewportWithDiagnostics,
  computeBranchCalibration,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateMidTurnViewport,
  evaluateMidTurnViewportWithDiagnostics,
  type BranchCalibration,
  type MidTurnBaseline,
  type MidTurnViewportDiagnostics,
  type MidTurnViewportResult,
  type StagedMidTurnView,
  type TelemetryConfig,
  type TurnViewportDiagnostics,
} from "./telemetry.js";
export {
  ACM_METRICS_SCHEMA_VERSION,
  ACM_VERSION,
  AcmMetricsWriter,
  DEFAULT_ACM_METRICS_DIR,
  sanitizeMetricText,
  type AcmMetricEnvelope,
  type AcmMetricEvent,
  type AcmMetricRecord,
  type AcmMetricsConfig,
} from "./metrics.js";

export interface AcmExtensionOptions {
  telemetry?: Partial<TelemetryConfig>;
  /** Disable ephemeral <acm_view> injection (e.g. for short-lived subagents). */
  disableTelemetry?: boolean;
  /** L1 archive terrain reminder configuration (uses Pi's classifier registry). */
  archiveHints?: ArchiveHintsConfig;
  /** Background ambient Jev turn tagging, graft preflight gate, and departed-branch indexing config. */
  ambientJev?: AmbientJevConfig;
  /** Out-of-band JSONL metrics / observability configuration (independent of <acm_view>). */
  metrics?: AcmMetricsConfig;
}

interface HostSessionManager {
  getSessionId(): string;
  getEntries(): SessionEntry[];
  getBranch(leafId?: string): SessionEntry[];
  getLeafId(): string | null;
  getSessionFile?(): string | undefined;
  getCwd?(): string;
  getHeader?(): { parentSession?: string } | null;
  isPersisted?(): boolean;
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
  toolCallId: string;
  rawTo: string;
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

interface PostBarrierAppendStats {
  count: number;
  okCount: number;
  errorCount: number;
  entriesForEstimate: SessionEntry[];
  entryIds: string[];
}

interface LastViewportSnapshot {
  zone: "normal" | "fog" | "redline";
  totalTokens: number;
  totalSource: "actual" | "projected" | "estimated";
  contextWindow: number;
  runId: string | null;
  llmCallSeq: number;
  boundaryId?: string;
}

interface LastCommittedGraftSnapshot {
  summaryEntryId: string;
  summaryLine: number | null;
  estimatedResultTokens: number;
}

interface SessionMetricState {
  runId: string | null;
  turnSeq: number;
  llmCallSeq: number;
  llmCallSeqAssignedInContext: boolean;
  turnTools: string[];
  executedToolCallIds: Set<string>;
  lastViewport: LastViewportSnapshot | null;
  lastCommittedGraft: LastCommittedGraftSnapshot | null;
  lastProjectionAnomalyKey: string | null;
  runSystemPromptOptions: { hiddenTools?: unknown } | null;
  pendingInputSource: string | null;
  queuedSources: { steer: boolean[]; followUp: boolean[] };
  runRealUserTriggered: boolean;
  runExtensionUserTriggered: boolean;
  runLeafIdBeforeUser: string | null;
  runPromptUserId: string | null;
}

const GraftBlockSchema = Type.Union([
  Type.Object({
    refs: Type.Array(Type.String({ minLength: 2 }), { minItems: 1, maxItems: MAX_RANGE_NODES }),
    view: Type.Literal("dialogue", { description: "Quote selected dialogue nodes in the supplied order without intervening entries." }),
  }, { additionalProperties: false }),
  Type.Object(
    {
      images: Type.Optional(ImageSelectionSchema),
      ref: Type.String({
        minLength: 2,
        description:
          'Verbatim source node coordinate "L<n>" or "current_user" (carries only the single latest user message and its images across mid-turn grafts; cite earlier user asks explicitly by "L<n>" or preserve them with a safe anchor).',
      }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      view: Type.Optional(Type.Literal("dialogue", { description: "Keep conversation text and image references, not tool logs; applies recursively to prior ACM grafts." })),
      range: Type.Array(Type.String({ minLength: 2 }), {
        minItems: 2,
        maxItems: 2,
        description:
          'Inclusive causal range [start, end] along parentId ancestry (start: "L<n>" or "current_user"; end: "L<n>", "current_user", or "leaf" for the latest eligible content before the calling tool batch, including earlier steps of this user turn).',
      }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      text: Type.String({
        minLength: 1,
        description: "Self-contained synthesis text summarizing decisions, scope, constraints, and open uncertainties.",
      }),
      refs: Type.Optional(
        Type.Array(Type.String({ minLength: 2 }), {
          description: 'Optional provenance coordinates ("L<n>" or "current_user") backing this synthesis.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
]);

const GraftParams = Type.Object({
  to: Type.String({
    minLength: 1,
    description:
      'Preferred: "before_current_turn" (mid-turn: keep prior lineage/summary cached and shed this turn) or a safe "L<n>" anchor from <acm_view> / acm.path(). Use "root" for a topic pivot or deliberate clean slate (same-thread calls confirm with forceRoot: true if prompted).',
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
        'Summary string or ordered array of verbatim { ref, images? }, selected { refs, view: "dialogue" }, causal slice { range: [start, end] }, and synthesis { text, optional refs } blocks.',
    },
  ),
  preserveVm: Type.Optional(
    Type.Boolean({
      description:
        "Keep departed codemode VM top-level bindings alive across the crossing (default false: clears prior bindings; pass true to preserve them).",
    }),
  ),
  forceRoot: Type.Optional(
    Type.Boolean({
      description:
        'Confirm an intentional "root" reset when continuing the same thread despite eligible safe anchors (default false).',
    }),
  ),
});

const ACM_VIEW_INJECTED = "__acmViewInjected";

function isBranchedHostSession(sm: HostSessionManager): boolean {
  const header = typeof sm.getHeader === "function" ? sm.getHeader() : null;
  return Boolean(header && typeof header.parentSession === "string" && header.parentSession.length > 0);
}

function buildHostSessionIndex(
  sm: HostSessionManager,
  entries: readonly SessionEntry[],
  activeBranch?: readonly SessionEntry[],
): SessionIndex {
  const branched = isBranchedHostSession(sm);
  return buildSessionIndex(entries, sm.getSessionId(), activeBranch, branched ? { isBranchedSession: true } : undefined);
}

function isAcmInjectedMessage(message: unknown): boolean {
  return Boolean(message && typeof message === "object" && (message as Record<string, unknown>)[ACM_VIEW_INJECTED] === true);
}

function appendAcmViewToMessage<T extends { content?: unknown }>(target: T, viewText: string): T {
  if (typeof target.content === "string") {
    return { ...target, content: `${target.content}\n\n${viewText}`, [ACM_VIEW_INJECTED]: true };
  }
  if (Array.isArray(target.content)) {
    return {
      ...target,
      content: [...target.content, { type: "text" as const, text: `\n\n${viewText}` }],
      [ACM_VIEW_INJECTED]: true,
    };
  }
  return target;
}

function resolveActiveBranchWindow(branch: readonly SessionEntry[]): readonly SessionEntry[] {
  let lastCompIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]!.type === "compaction") {
      lastCompIdx = i;
      break;
    }
  }
  if (lastCompIdx < 0) return branch;
  const firstKeptId = (branch[lastCompIdx] as { firstKeptEntryId?: unknown }).firstKeptEntryId;
  if (typeof firstKeptId === "string" && firstKeptId) {
    for (let i = 0; i < lastCompIdx; i++) {
      if (branch[i]!.id === firstKeptId) return branch.slice(i);
    }
  }
  return branch.slice(lastCompIdx + 1);
}


function extractMessageTextKey(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const t = (block as { text?: unknown }).text;
      if (typeof t === "string") parts.push(t);
    }
  }
  return parts.join("\n");
}

function extractFiniteTimestamp(msg: unknown): number | null {
  const ts = msg && typeof msg === "object" ? (msg as { timestamp?: unknown }).timestamp : undefined;
  return typeof ts === "number" && Number.isFinite(ts) ? ts : null;
}

function alignBranchMessageIds(
  messages: readonly AgentMessage[],
  activeSlice: readonly SessionEntry[],
): Map<number, string> {
  const replacedIds = new Set<string>();
  const branchUsers: Array<{ id: string; ts: number | null; text: string }> = [];
  const branchToolResults: Array<{ id: string; toolCallId: string | null; ts: number | null; text: string }> = [];
  const toolByCallId = new Map<string, string[]>();

  for (const entry of activeSlice) {
    if (entry.type === "context_edit") {
      const tid = (entry as { targetId?: unknown }).targetId;
      if (typeof tid === "string" && tid) replacedIds.add(tid);
      continue;
    }
    if (entry.type !== "message") continue;
    const role = entry.message.role;
    if (role === "user") {
      branchUsers.push({
        id: entry.id,
        ts: extractFiniteTimestamp(entry.message),
        text: extractMessageTextKey(entry.message.content),
      });
    } else if (role === "toolResult") {
      const rawCallId = (entry.message as { toolCallId?: unknown }).toolCallId;
      const toolCallId = typeof rawCallId === "string" && rawCallId ? rawCallId : null;
      branchToolResults.push({
        id: entry.id,
        toolCallId,
        ts: extractFiniteTimestamp(entry.message),
        text: extractMessageTextKey(entry.message.content),
      });
      if (toolCallId) {
        const list = toolByCallId.get(toolCallId);
        if (list) list.push(entry.id);
        else toolByCallId.set(toolCallId, [entry.id]);
      }
    }
  }

  const out = new Map<number, string>();
  let userCursor = 0;
  let toolCursor = 0;
  const matchedToolIds = new Set<string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object") continue;
    const role = (msg as { role?: unknown }).role;
    if (role === "user") {
      const msgTs = extractFiniteTimestamp(msg);
      const msgText = extractMessageTextKey((msg as { content?: unknown }).content);
      const alreadyInjected = isAcmInjectedMessage(msg);
      for (let k = userCursor; k < branchUsers.length; k++) {
        const cand = branchUsers[k]!;
        if (msgTs !== null && cand.ts !== null && msgTs !== cand.ts) continue;
        const textMatches =
          msgText === cand.text ||
          (alreadyInjected && msgText.startsWith(cand.text)) ||
          (replacedIds.has(cand.id) && msgTs !== null && cand.ts !== null && msgTs === cand.ts);
        if (textMatches) {
          out.set(i, cand.id);
          userCursor = k + 1;
          break;
        }
      }
    } else if (role === "toolResult") {
      const rawCallId = (msg as { toolCallId?: unknown }).toolCallId;
      const callId = typeof rawCallId === "string" && rawCallId ? rawCallId : null;
      if (callId) {
        const queue = toolByCallId.get(callId);
        if (queue && queue.length > 0) {
          const id = queue.shift()!;
          matchedToolIds.add(id);
          out.set(i, id);
          continue;
        }
      }
      const msgTs = extractFiniteTimestamp(msg);
      const msgText = extractMessageTextKey((msg as { content?: unknown }).content);
      const alreadyInjected = isAcmInjectedMessage(msg);
      for (let k = toolCursor; k < branchToolResults.length; k++) {
        const cand = branchToolResults[k]!;
        if (matchedToolIds.has(cand.id)) continue;
        if (msgTs !== null && cand.ts !== null && msgTs !== cand.ts) continue;
        const textMatches =
          msgText === cand.text ||
          (alreadyInjected && msgText.startsWith(cand.text)) ||
          (replacedIds.has(cand.id) && msgTs !== null && cand.ts !== null && msgTs === cand.ts);
        if (textMatches) {
          matchedToolIds.add(cand.id);
          out.set(i, cand.id);
          toolCursor = k + 1;
          break;
        }
      }
    }
  }
  return out;
}

function replayPersistedAcmViews(
  messages: AgentMessage[],
  snapshots: ReadonlyMap<string, AcmViewSnapshotData>,
  msgIdxToEntryId: ReadonlyMap<number, string>,
): { messages: AgentMessage[]; replayedCount: number } {
  if (snapshots.size === 0 || msgIdxToEntryId.size === 0) {
    return { messages, replayedCount: 0 };
  }
  let projected: AgentMessage[] | undefined;
  let replayedCount = 0;
  for (let i = 0; i < messages.length; i++) {
    const entryId = msgIdxToEntryId.get(i);
    if (!entryId) continue;
    const snap = snapshots.get(entryId);
    if (!snap) continue;
    const msg = messages[i];
    if (!msg || typeof msg !== "object" || isAcmInjectedMessage(msg)) continue;
    if ((msg as { role?: unknown }).role !== snap.targetRole) continue;
    const updated = appendAcmViewToMessage(msg as { content?: unknown }, snap.viewText) as AgentMessage;
    if (updated === msg) continue;
    projected ??= messages.slice();
    projected[i] = updated;
    replayedCount++;
  }
  return { messages: projected ?? messages, replayedCount };
}

// Rebuild the same positions on each request; moving a note to the latest result breaks prefix reuse.
function projectReplyReminders(messages: AgentMessage[], reminder: string): AgentMessage[] {
  let projected: AgentMessage[] | undefined;
  let batches = 0;
  let lastResult = -1;
  for (let i = 0; i <= messages.length; i++) {
    const message = messages[i];
    if (message?.role === "toolResult") {
      lastResult = i;
      continue;
    }
    const reset = message?.role === "user" || message?.role === "branchSummary" ||
      message?.role === "compactionSummary" || (message?.role === "custom" && message.customType === "acm:graft");
    if (message && !reset && message.role !== "assistant") continue;

    // Parallel results belong to one assistant step, even across tool-set updates.
    if (lastResult >= 0) {
      batches++;
      const target = messages[lastResult]!;
      if (batches % 12 === 6 && target.role === "toolResult" && !("__acmReplyReminder" in target)) {
        projected ??= messages.slice();
        const text = `\n\n<shared_context>\n${reminder}\n</shared_context>`;
        const content = target.content;
        const updated = {
          ...target,
          content: typeof content === "string" ? content + text : [...content, { type: "text" as const, text }],
          __acmReplyReminder: true,
        };
        projected[lastResult] = updated as AgentMessage;
      }
      lastResult = -1;
    }
    if (reset) batches = 0;
  }
  return projected ?? messages;
}

function isHostToolSetUpdateSystemMessage(message: unknown): boolean {
  if (!message || typeof message !== "object") return false;
  const m = message as { role?: unknown; toolsAdded?: unknown; toolsRemoved?: unknown };
  if (m.role !== "system") return false;
  const hasAdded = Array.isArray(m.toolsAdded) && m.toolsAdded.length > 0;
  const hasRemoved = Array.isArray(m.toolsRemoved) && m.toolsRemoved.length > 0;
  return hasAdded || hasRemoved;
}

function isHostPreUserSystemPatchMessage(message: unknown): boolean {
  if (isHostToolSetUpdateSystemMessage(message)) return true;
  if (!message || typeof message !== "object") return false;
  const m = message as { role?: unknown; sections?: unknown };
  if (m.role !== "system") return false;
  return Boolean(
    m.sections &&
      typeof m.sections === "object" &&
      !Array.isArray(m.sections) &&
      Object.keys(m.sections as Record<string, unknown>).length > 0,
  );
}

function findLastNonCustomMessageIndex(messages: readonly AgentMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const role = (msg as { role?: unknown }).role;
    if (role !== "custom") return i;
  }
  return -1;
}

interface ResolvedWindowInfo {
  contextWindow: number | undefined;
  source: "usage" | "model" | "none";
  hostUsageTokens?: number | null;
  hostUsagePercent?: number | null;
}

function resolveContextWindowInfo(ctx: ExtensionContext): ResolvedWindowInfo {
  const usage = (
    ctx as { getContextUsage?: () => { contextWindow?: number; tokens?: number | null; percent?: number | null } | undefined }
  ).getContextUsage?.();
  const usageWindow = usage?.contextWindow;
  if (typeof usageWindow === "number" && Number.isFinite(usageWindow) && usageWindow > 0) {
    return {
      contextWindow: usageWindow,
      source: "usage",
      ...(usage?.tokens !== undefined ? { hostUsageTokens: usage.tokens } : {}),
      ...(usage?.percent !== undefined ? { hostUsagePercent: usage.percent } : {}),
    };
  }
  const modelWindow = (ctx as { model?: { contextWindow?: number } }).model?.contextWindow;
  if (typeof modelWindow === "number" && Number.isFinite(modelWindow) && modelWindow > 0) {
    return {
      contextWindow: modelWindow,
      source: "model",
      ...(usage?.tokens !== undefined ? { hostUsageTokens: usage.tokens } : {}),
      ...(usage?.percent !== undefined ? { hostUsagePercent: usage.percent } : {}),
    };
  }
  return {
    contextWindow: undefined,
    source: "none",
    ...(usage?.tokens !== undefined ? { hostUsageTokens: usage.tokens } : {}),
    ...(usage?.percent !== undefined ? { hostUsagePercent: usage.percent } : {}),
  };
}

function findLineNumber(entries: readonly SessionEntry[], entryId: string | null): number | null {
  if (!entryId) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.id === entryId) return i + 2;
  }
  return null;
}

function extractMessageUsage(message: unknown): {
  inputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  outputTokens: number;
  totalTokens: number;
} | null {
  if (!message || typeof message !== "object") return null;
  const m = message as { role?: unknown; stopReason?: unknown; usage?: Record<string, unknown> };
  if (m.role !== "assistant" || !m.usage || typeof m.usage !== "object") return null;
  if (m.stopReason !== undefined && m.stopReason !== "stop" && m.stopReason !== "length" && m.stopReason !== "toolUse") {
    return null;
  }
  const u = m.usage;
  const count = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
  const input = count(u.input);
  const cacheReadTokens = count(u.cacheRead);
  const cacheWriteTokens = count(u.cacheWrite);
  if (
    input === undefined ||
    (u.cacheRead !== undefined && cacheReadTokens === undefined) ||
    (u.cacheWrite !== undefined && cacheWriteTokens === undefined)
  ) return null;
  const inputTokens = input + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  if (!Number.isFinite(inputTokens) || inputTokens <= 0) return null;
  const outputTokens = count(u.output) ?? 0;
  const rawTotal = count(u.totalTokens);
  const totalTokens = rawTotal ? rawTotal : inputTokens + outputTokens;
  if (!Number.isFinite(totalTokens)) return null;
  return {
    inputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    outputTokens,
    totalTokens,
  };
}

function extractErrorCodeFromMessage(text: string): string | undefined {
  const m = /\(([A-Z][A-Z0-9_]{2,})\)/.exec(text);
  return m?.[1];
}

function extractToolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object") return "";
  const r = result as { message?: unknown; error?: unknown; content?: unknown };
  if (typeof r.message === "string" && r.message) return r.message;
  if (typeof r.error === "string" && r.error) return r.error;
  if (Array.isArray(r.content)) {
    const parts: string[] = [];
    for (const part of r.content) {
      if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
        const t = (part as { text?: unknown }).text;
        if (typeof t === "string" && t) parts.push(t);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function collectGraftExposedIds(
  index: SessionIndex,
  targetId: string | null,
  blocks: readonly GraftBlock[],
): Set<string> {
  const path = getPathToEntry(index.byId, targetId);
  const exposed = new Set(path.map((e) => e.id));
  const target = createBranchIndexView(index, path);
  const visited = new Set<string>();
  const walk = (list: readonly GraftBlock[], ancestors: boolean, parent = target, inheritedDialogue = false) => {
    for (const block of list) {
      if (ancestors && block.kind === "synthesis") {
        // Provenance labels must still resolve even though they do not quote the source.
        for (const ref of block.refs ?? []) {
          if (resolveDurableRefLine(ref, parent)) exposed.add(ref.entryId);
        }
        continue;
      }
      const dialogue = inheritedDialogue || (block.kind === "verbatim_range" && block.view === "dialogue");
      const view = block.kind === "verbatim_range" ? dialogueSourceView(parent, block.source) : parent;
      const refs = block.kind === "verbatim" ? [block.ref] : block.kind === "verbatim_range" ? block.refs : [];
      for (const ref of refs) {
        if (ref.sessionId !== index.sessionId) continue;
        if (!ancestors) exposed.add(ref.entryId);
        if (view.hiddenIds.has(ref.entryId)) continue;
        const src = index.byId.get(ref.entryId);
        if (!src) continue;
        if (dialogue && src.type !== "branch_summary") {
          if (src.type !== "message" || (!ancestors && src.message.role !== "toolResult")) continue;
          const item = dialogueText(src, view);
          if (item) exposed.add(ref.entryId);
          if (item?.callerId) exposed.add(item.callerId);
          continue;
        }
        if (ancestors && dialogue && view.replacements.has(src.id)) continue;
        if (ancestors) exposed.add(ref.entryId);
        const key = `${ref.entryId}:${dialogue}`;
        if (src.type === "branch_summary" && !visited.has(key)) {
          const nested = src.details as Partial<AcmGraftDetails> | undefined;
          if (nested?.kind === "acm_graft" && Array.isArray(nested.blocks)) {
            visited.add(key);
            walk(nested.blocks, ancestors, view, dialogue);
            visited.delete(key);
          }
        }
      }
    }
  };
  for (const entry of sliceEffectiveBranch(path)) {
    if (entry.type !== "branch_summary" || target.hiddenIds.has(entry.id)) continue;
    const nested = entry.details as Partial<AcmGraftDetails> | undefined;
    if (nested?.kind === "acm_graft" && Array.isArray(nested.blocks)) walk(nested.blocks, true);
  }
  walk(blocks, false);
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
): PostBarrierAppendStats {
  const stats: PostBarrierAppendStats = { count: 0, okCount: 0, errorCount: 0, entriesForEstimate: [], entryIds: [] };
  if (typeof sm.appendCustomMessageEntry !== "function") return stats;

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
    const entryId = sm.appendCustomMessageEntry("acm:post_barrier", content, false, postDetails);
    stats.count++;
    if (postOk) stats.okCount++;
    else stats.errorCount++;
    stats.entriesForEstimate.push({
      type: "custom_message",
      id: typeof entryId === "string" && entryId ? entryId : "pb",
      parentId: null,
      timestamp: "",
      customType: "acm:post_barrier",
      content,
      display: false,
      details: postDetails,
    } as SessionEntry);
    if (typeof entryId === "string" && entryId) stats.entryIds.push(entryId);
  }
  return stats;
}

interface CachedArchiveHints {
  key: string;
  evalRunId: string | null;
  leafIdBeforeUser: string | null;
  normalizedPrompt: string;
  hints: ArchiveHint[];
  delivered?: boolean;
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
function resolveTrailingUserAnchorMatch(
  branch: readonly SessionEntry[],
  sampledLeafId: string | null,
): { matched: boolean; anchorParentId: string | null } {
  let userIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "message" && e.message.role === "user") {
      userIdx = i;
      break;
    }
  }
  if (userIdx < 0) return { matched: false, anchorParentId: null };
  let curParent: string | null = branch[userIdx]!.parentId ?? null;
  if (curParent === sampledLeafId) {
    return { matched: true, anchorParentId: curParent };
  }
  for (let i = userIdx - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.id !== curParent) break;
    if (e.type === "message" && isHostPreUserSystemPatchMessage(e.message)) {
      curParent = e.parentId ?? null;
      if (curParent === sampledLeafId) {
        return { matched: true, anchorParentId: curParent };
      }
      continue;
    }
    break;
  }
  return { matched: false, anchorParentId: curParent };
}

function resolveLatestAcmGraftId(branch: readonly SessionEntry[]): string | null {
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (
      e.type === "branch_summary" &&
      (e.details as { kind?: unknown } | undefined)?.kind === "acm_graft"
    ) {
      return e.id;
    }
  }
  return null;
}

function summarizeDepartedBranch(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  targetId: string | null,
): { departedEntryCount: number; departedUserTurns: number; departedTokens: number; departedEntryIds: string[] } {
  const targetPathIds = new Set<string>();
  if (targetId) {
    for (const e of getPathToEntry(index.byId, targetId)) targetPathIds.add(e.id);
  }
  let departedEntryCount = 0;
  let departedUserTurns = 0;
  let departedTokens = 0;
  const departedEntryIds: string[] = [];
  for (const entry of activeBranch) {
    if (targetPathIds.has(entry.id)) continue;
    departedEntryCount++;
    departedEntryIds.push(entry.id);
    if (entry.type === "message" && entry.message.role === "user") departedUserTurns++;
    if (!index.hiddenIds.has(entry.id) && isContentBearingEntry(entry)) {
      departedTokens += estimateEntryTokens(entry, index);
    }
  }
  const activeViewSnaps = collectEffectiveViewSnapshots(activeBranch, index, { fullBranch: activeBranch });
  for (const snap of activeViewSnaps.values()) {
    if (!targetPathIds.has(snap.targetEntryId) || !targetPathIds.has(snap.snapshotEntryId)) {
      departedTokens += snap.tokens;
    }
  }
  return { departedEntryCount, departedUserTurns, departedTokens, departedEntryIds };
}

export function createAcmExtension(opts: AcmExtensionOptions = {}) {
  const telemetryCfg: TelemetryConfig = {
    ...DEFAULT_TELEMETRY_CONFIG,
    ...opts.telemetry,
  };
  const disableTelemetry = opts.disableTelemetry === true;
  const { shadow: explicitShadow, ...archiveHintsRest } = opts.archiveHints ?? {};
  const archiveHintsCfg: Required<Omit<ArchiveHintsConfig, "shadow">> = {
    ...DEFAULT_ARCHIVE_HINTS_CONFIG,
    ...archiveHintsRest,
  };
  const archiveHintsShadowCfg: Required<ArchiveHintsShadowConfig> = resolveArchiveHintsShadowConfig(explicitShadow);
  const metricsWriter = new AcmMetricsWriter(opts.metrics);
  const procId = createBootProcId();

  return function registerAcmExtension(pi: ExtensionAPI): void {
    const replyReminder = !disableTelemetry && process.env.PI_ACM_REPLY_REMINDER?.trim();
    const pendingGrafts = new WeakMap<object, PendingGraft>();
    const midTurnBaselines = new WeakMap<object, Map<string, MidTurnBaseline>>();
    const stagedMidViews = new WeakMap<object, { staged: StagedMidTurnView; leafId: string | null }>();
    const archiveHintCache = new WeakMap<object, CachedArchiveHints>();
    const archiveHintEpoch = new WeakMap<object, number>();
    const activeShadowControllers = new WeakMap<object, AbortController>();
    const activeShadowPromises = new WeakMap<object, Promise<void>>();
    const metricStates = new WeakMap<object, SessionMetricState>();
    const queuedExtensionMessages = new WeakSet<object>();
    const dialogueExtensionIds = (sm: object, index: SessionIndex) => {
      const ids = new Set(ambientJev.extensionUserIds(sm, index.sessionId));
      for (const e of index.entries) {
        if (e.type === "message" && queuedExtensionMessages.has(e.message)) ids.add(e.id);
      }
      return ids;
    };

    const abortActiveShadow = (smKey: object): void => {
      const prev = activeShadowControllers.get(smKey);
      if (prev) {
        prev.abort();
        activeShadowControllers.delete(smKey);
      }
    };

    const isSessionPersisted = (sm: HostSessionManager): boolean =>
      typeof sm.isPersisted === "function"
        ? sm.isPersisted()
        : Boolean(typeof sm.getSessionFile === "function" ? sm.getSessionFile() : false);

    const ambientJev = new AmbientJevCoordinator(
      {
        enabled: opts.ambientJev?.enabled ?? archiveHintsCfg.enabled,
        provider: opts.ambientJev?.provider ?? archiveHintsCfg.provider,
        model: opts.ambientJev?.model ?? archiveHintsCfg.model,
        ...(opts.ambientJev?.timeoutMs !== undefined ? { timeoutMs: opts.ambientJev.timeoutMs } : {}),
        ...(opts.ambientJev?.cacheDir !== undefined ? { cacheDir: opts.ambientJev.cacheDir } : {}),
      },
      (evalCtx, evalSm, diag) => {
        emitMetric(evalCtx, evalSm as HostSessionManager, {
          event: "ambient_jev_eval",
          ...diag,
        });
      },
    );

    const buildLiveSystemProjection = (
      ctx: ExtensionContext,
      state: SessionMetricState,
    ): EffectiveSystemProjection | undefined => {
      let systemPrompt: string | undefined;
      if (typeof ctx.getSystemPrompt === "function") {
        try {
          const sp = ctx.getSystemPrompt();
          if (typeof sp === "string") systemPrompt = sp;
        } catch {}
      }
      const rawHidden = state.runSystemPromptOptions?.hiddenTools;
      const hiddenTools = Array.isArray(rawHidden)
        ? new Set(rawHidden.filter((n): n is string => typeof n === "string" && n.length > 0))
        : undefined;
      if (systemPrompt === undefined && (!hiddenTools || hiddenTools.size === 0)) return undefined;
      return {
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        ...(hiddenTools && hiddenTools.size > 0 ? { hiddenTools } : {}),
      };
    };

    const getMetricState = (smKey: object): SessionMetricState => {
      let state = metricStates.get(smKey);
      if (!state) {
        state = {
          runId: null,
          turnSeq: 0,
          llmCallSeq: 0,
          llmCallSeqAssignedInContext: false,
          turnTools: [],
          executedToolCallIds: new Set<string>(),
          lastViewport: null,
          lastCommittedGraft: null,
          lastProjectionAnomalyKey: null,
          runSystemPromptOptions: null,
          pendingInputSource: null,
          queuedSources: { steer: [], followUp: [] },
          runRealUserTriggered: false,
          runExtensionUserTriggered: false,
          runLeafIdBeforeUser: null,
          runPromptUserId: null,
        };
        metricStates.set(smKey, state);
      }
      return state;
    };

    const trackExecutedToolCall = (state: SessionMetricState, toolCallId: string): void => {
      if (!toolCallId) return;
      if (state.executedToolCallIds.size >= 200) {
        const oldest = state.executedToolCallIds.values().next().value;
        if (oldest !== undefined) state.executedToolCallIds.delete(oldest);
      }
      state.executedToolCallIds.add(toolCallId);
    };

    const buildEnvelope = (
      ctx: ExtensionContext,
      sm: HostSessionManager,
      optsEnv: {
        entries?: readonly SessionEntry[];
        branch?: readonly SessionEntry[];
        index?: SessionIndex;
        leafId?: string | null;
        boundaryId?: string;
        toolCallId?: string;
        batchEntryId?: string;
        windowInfo?: ResolvedWindowInfo;
      } = {},
    ): AcmMetricEnvelope => {
      const state = getMetricState(sm as object);
      const entries = optsEnv.entries ?? sm.getEntries();
      const leafId = optsEnv.leafId !== undefined ? optsEnv.leafId : sm.getLeafId();
      const sessionFile = typeof sm.getSessionFile === "function" ? (sm.getSessionFile() ?? null) : null;
      let sessionFileExists = false;
      if (sessionFile !== null) {
        try {
          sessionFileExists = existsSync(sessionFile);
        } catch {
          sessionFileExists = false;
        }
      }
      const leafLine =
        !sessionFileExists || leafId === null
          ? null
          : optsEnv.index
            ? (optsEnv.index.lineById.get(leafId) ?? findLineNumber(entries, leafId))
            : findLineNumber(entries, leafId);
      const parentSessionFile =
        typeof sm.getHeader === "function" ? sm.getHeader()?.parentSession : undefined;
      const cwd =
        typeof sm.getCwd === "function"
          ? sm.getCwd()
          : typeof (ctx as { cwd?: unknown }).cwd === "string"
            ? (ctx as { cwd: string }).cwd
            : undefined;
      const isPersisted =
        typeof sm.isPersisted === "function" ? sm.isPersisted() : Boolean(sessionFile);
      const runtimeMode =
        typeof (ctx as { mode?: unknown }).mode === "string"
          ? (ctx as { mode: string }).mode
          : undefined;
      const model = (ctx as { model?: { provider?: string; id?: string } }).model;
      const thinkingLevel =
        typeof (ctx as { thinkingLevel?: unknown }).thinkingLevel === "string"
          ? (ctx as { thinkingLevel: string }).thinkingLevel
          : undefined;
      const winInfo = optsEnv.windowInfo ?? resolveContextWindowInfo(ctx);
      const branchForBoundary =
        optsEnv.boundaryId !== undefined
          ? undefined
          : (optsEnv.branch ?? (leafId !== null ? sm.getBranch(leafId) : []));
      const boundaryId =
        optsEnv.boundaryId ?? resolveCurrentBoundaryId(branchForBoundary ?? []);

      return {
        v: ACM_METRICS_SCHEMA_VERSION,
        ts: new Date().toISOString(),
        monoMs: Math.round(performance.now() * 100) / 100,
        procId,
        acmVersion: ACM_VERSION,
        sessionId: sm.getSessionId(),
        sessionFile,
        sessionFileExists,
        ...(parentSessionFile ? { parentSessionFile } : {}),
        ...(cwd ? { cwd } : {}),
        isPersisted,
        ...(runtimeMode ? { runtimeMode } : {}),
        inT3: Boolean(process.env.T3_MCP_URL),
        disableTelemetry,
        entriesCount: entries.length,
        leafId,
        leafLine,
        ...(boundaryId ? { boundaryId } : {}),
        ...(state.runId ? { runId: state.runId } : {}),
        ...(state.turnSeq > 0 ? { turnSeq: state.turnSeq } : {}),
        ...(state.llmCallSeq > 0 ? { llmCallSeq: state.llmCallSeq } : {}),
        ...(optsEnv.toolCallId ? { toolCallId: optsEnv.toolCallId } : {}),
        ...(optsEnv.batchEntryId ? { batchEntryId: optsEnv.batchEntryId } : {}),
        ...(model?.provider ? { provider: model.provider } : {}),
        ...(model?.id ? { modelId: model.id } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(winInfo.contextWindow !== undefined ? { contextWindow: winInfo.contextWindow } : {}),
        contextWindowSource: winInfo.source,
      };
    };

    const emitMetric = (
      ctx: ExtensionContext,
      sm: HostSessionManager,
      ev: AcmMetricEvent,
      optsEnv?: Parameters<typeof buildEnvelope>[2],
    ): void => {
      try {
        const isPersisted =
          typeof sm.isPersisted === "function"
            ? sm.isPersisted()
            : Boolean(typeof sm.getSessionFile === "function" ? sm.getSessionFile() : false);
        if (!metricsWriter.shouldRecord(isPersisted)) return;
        metricsWriter.record(buildEnvelope(ctx, sm, optsEnv), ev);
      } catch {
        // Metrics must never interfere with ACM behavior.
      }
    };

    const bumpArchiveEpoch = (key: object): number => {
      const next = (archiveHintEpoch.get(key) ?? 0) + 1;
      archiveHintEpoch.set(key, next);
      return next;
    };

    pi.registerTool({
      name: "acm_tree",
      label: "ACM Tree",
      description: "Map branches in this session tree -> { activeLeaf, branches: [{ tip, active, forkFrom, entries, userTurns, tokens, lastGraftOrigin?, headline?, preview }] }. Tokens follow <acm_view>: use recorded usage per branch when available, otherwise estimate. Only the active branch uses the live system prompt.",
      promptSnippet: "Map branches -> { activeLeaf, branches: [{ tip, forkFrom, tokens, ... }] }",
      parameters: TreeParams,
      outputSchema: TreeOutputSchema,
      async execute(toolCallId, _params, _sig, _upd, ctx) {
        const startedAt = performance.now();
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const state = getMetricState(sm as object);
        trackExecutedToolCall(state, toolCallId);
        state.turnTools.push("acm_tree");

        const entries = sm.getEntries();
        const activeBranch = sm.getBranch();
        const batch = findContainingAssistantBatch(activeBranch, toolCallId);
        const index = buildHostSessionIndex(sm, entries, activeBranch);
        const departedMeta = ambientJev.getDepartedBranchMetaMap(
          sm as object,
          sm.getSessionId(),
          isSessionPersisted(sm),
          index,
        );
        const data = buildTreePayload(index, activeBranch, sm.getLeafId(), departedMeta, buildLiveSystemProjection(ctx, state));
        const activeEntry = data.branches.find((b) => b.active);
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_query",
            tool: "acm_tree",
            ok: true,
            graftBoundaryId: resolveLatestAcmGraftId(activeBranch),
            elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
            branchCount: data.branchCount,
            ...(activeEntry ? { activeBranchTokens: activeEntry.tokens } : {}),
          },
          { entries, branch: activeBranch, index, toolCallId, ...(batch?.entryId ? { batchEntryId: batch.entryId } : {}) },
        );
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
        'Walk causal ancestry by node (default), conversation ({ view: "dialogue" }) or turn ({ view: "turns" }), with 1-based or negative tail offset (e.g. -20) -> { view, nodes | turns, nextOffset? }. Turns totalTokens follows <acm_view> at the leaf across pages; item tokens are raw estimates. Includes L<n> refs, effects, @pN pages, and grafts.',
      promptSnippet: 'Walk ancestry (1-based offset, negative from tail) -> { view: "nodes" | "dialogue", nodes } | { view: "turns", turns }',
      parameters: PathParams,
      outputSchema: PathOutputSchema,
      prepareArguments(args: unknown) {
        assertIntegerArgs("acm_path", args, ["offset"]);
        return args as Static<typeof PathParams>;
      },
      async execute(toolCallId, params: Static<typeof PathParams>, _sig, _upd, ctx) {
        const startedAt = performance.now();
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const state = getMetricState(sm as object);
        trackExecutedToolCall(state, toolCallId);
        state.turnTools.push("acm_path");

        const entries = sm.getEntries();
        const activeBranch = sm.getBranch();
        const batch = findContainingAssistantBatch(activeBranch, toolCallId);
        const index = buildHostSessionIndex(sm, entries, activeBranch);
        index.extensionUserIds = dialogueExtensionIds(sm as object, index);
        const projection = params.view === "turns" ? buildLiveSystemProjection(ctx, state) : undefined;
        const res = buildPathPayload(index, activeBranch, params, undefined, projection);
        const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
        const envOpts = {
          entries,
          branch: activeBranch,
          index,
          toolCallId,
          ...(batch?.entryId ? { batchEntryId: batch.entryId } : {}),
        };
        if ("error" in res) {
          emitMetric(
            ctx,
            sm,
            {
              event: "acm_query",
              tool: "acm_path",
              ok: false,
              graftBoundaryId: resolveLatestAcmGraftId(activeBranch),
              errorCode: "PATH_ERROR",
              errorMessage: res.error ?? "Invalid acm_path request",
              elapsedMs,
              view: params.view ?? "nodes",
              ...(params.from !== undefined ? { from: params.from } : {}),
              ...(params.role !== undefined ? { role: params.role } : {}),
              ...(params.offset !== undefined ? { offset: params.offset } : {}),
            },
            envOpts,
          );
          return {
            content: [{ type: "text" as const, text: res.error ?? "Invalid acm_path request" }],
            isError: true,
            details: { error: res.error },
          };
        }
        const returned = res.view === "turns" ? res.turns.length : res.nodes.length;
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_query",
            tool: "acm_path",
            ok: true,
            graftBoundaryId: resolveLatestAcmGraftId(activeBranch),
            elapsedMs,
            view: res.view,
            ...(params.from !== undefined ? { from: params.from } : {}),
            ...(params.role !== undefined ? { role: params.role } : {}),
            offset: res.offset,
            ...(params.includeText !== undefined ? { includeText: params.includeText } : {}),
            total: res.total,
            returned,
            truncated: res.truncated,
          },
          envOpts,
        );
        return {
          content: [{ type: "text" as const, text: formatBoundedFallbackText(res) }],
          structuredContent: res as unknown as JsonValue,
          details: {
            total: res.total,
            // Forks preserve entry IDs but renumber lines.
            ...(res.view === "dialogue" ? { dialogueSourceIds: res.nodes.flatMap(row =>
              [row.ref, row.callRef].filter((ref): ref is string => typeof ref === "string")
                .map(ref => index.idByLine.get(parseLineRef(ref)!)!),
            ) } : {}),
          },
        };
      },
    });

    pi.registerTool({
      name: "acm_read",
      label: "ACM Read",
      description:
        'Read verbatim text (including toolCall code/args) & imageInfo (attach with images: true or [1,3]) from node "L<n>" -> { ref, role, callRef?, nonContent?, adjacent?, text, next? }. Full text by default up to 512k chars; supports 1-based offset/limit/lineNumbers and 0-based charOffset/maxChars.',
      promptSnippet: 'Read node "L<n>" incl. toolCall code/args; images opt-in (1-based offset, 0-based charOffset) -> { text, callRef?, nonContent?, adjacent?, next? }',
      parameters: ReadParams,
      outputSchema: ReadOutputSchema,
      prepareArguments(args: unknown) {
        assertIntegerArgs("acm_read", args, ["offset", "limit", "charOffset", "maxChars"]);
        const invalid = invalidImageSelection((args as Static<typeof ReadParams>)?.images);
        if (invalid) throw new Error(invalid);
        return args as Static<typeof ReadParams>;
      },
      async execute(toolCallId, params: Static<typeof ReadParams>, _sig, _upd, ctx) {
        const startedAt = performance.now();
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const state = getMetricState(sm as object);
        trackExecutedToolCall(state, toolCallId);
        state.turnTools.push("acm_read");

        const entries = sm.getEntries();
        const activeBranch = sm.getBranch();
        const batch = findContainingAssistantBatch(activeBranch, toolCallId);
        const index = buildHostSessionIndex(sm, entries, activeBranch);
        const res = buildReadPayload(index, params, activeBranch);
        const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
        const envOpts = {
          entries,
          branch: activeBranch,
          index,
          toolCallId,
          ...(batch?.entryId ? { batchEntryId: batch.entryId } : {}),
        };
        if ("error" in res) {
          emitMetric(
            ctx,
            sm,
            {
              event: "acm_query",
              tool: "acm_read",
              ok: false,
              graftBoundaryId: resolveLatestAcmGraftId(activeBranch),
              errorCode: "READ_ERROR",
              errorMessage: res.error ?? "Invalid acm_read request",
              elapsedMs,
              ref: params.ref,
              ...(params.offset !== undefined ? { offset: params.offset } : {}),
              ...(params.limit !== undefined ? { limit: params.limit } : {}),
              ...(params.charOffset !== undefined ? { charOffset: params.charOffset } : {}),
              ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
            },
            envOpts,
          );
          return {
            content: [{ type: "text" as const, text: res.error ?? "Invalid acm_read request" }],
            isError: true,
            details: { error: res.error },
          };
        }
        const parsedLine = /^L(\d+)$/i.exec(res.data.ref);
        const targetEntryId = parsedLine ? index.idByLine.get(Number(parsedLine[1])) : undefined;
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_query",
            tool: "acm_read",
            ok: true,
            graftBoundaryId: resolveLatestAcmGraftId(activeBranch),
            elapsedMs,
            ref: res.data.ref,
            ...(targetEntryId
              ? {
                  targetEntryId,
                  targetOnActivePath: activeBranch.some((e) => e.id === targetEntryId),
                }
              : {}),
            targetRole: res.data.role,
            ...(params.offset !== undefined ? { offset: params.offset } : {}),
            ...(params.limit !== undefined ? { limit: params.limit } : {}),
            ...(params.charOffset !== undefined ? { charOffset: params.charOffset } : {}),
            ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
            totalLines: res.data.totalLines,
            returnedChars: res.data.text.length,
            truncated: res.data.truncated,
            imageCount: res.images.length,
          },
          envOpts,
        );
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
        'Search active and archived branches including toolCall code/args -> { pattern, count, truncated, matches: [{ ref, role, onActivePath, snippet }] }. Default: literal, case-insensitive; supports regex/literal, ignoreCase/caseSensitive, scope, role, limit.',
      promptSnippet: "Search branches incl. toolCall code/args -> { pattern, count, truncated, matches: [{ ref, snippet }] }",
      parameters: SearchParams,
      outputSchema: SearchOutputSchema,
      prepareArguments(args: unknown) {
        if (args && typeof args === "object" && !Array.isArray(args)) {
          const val = (args as Record<string, unknown>).limit;
          if (val !== undefined && (typeof val !== "number" || !Number.isInteger(val))) {
            throw new Error(
              `Validation failed for tool "acm_search":\n  - limit: expected integer, got ${val === null ? "null" : typeof val}`,
            );
          }
        }
        return args as Static<typeof SearchParams>;
      },
      async execute(toolCallId, params: Static<typeof SearchParams>, _sig, _upd, ctx) {
        const startedAt = performance.now();
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const state = getMetricState(sm as object);
        trackExecutedToolCall(state, toolCallId);
        state.turnTools.push("acm_search");

        const entries = sm.getEntries();
        const activeBranch = sm.getBranch();
        const batch = findContainingAssistantBatch(activeBranch, toolCallId);
        const index = buildHostSessionIndex(sm, entries, activeBranch);
        const res = buildSearchPayload(index, activeBranch, params, batch?.entryId);
        const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
        const isRegex =
          params.regex !== undefined
            ? Boolean(params.regex)
            : params.literal !== undefined
              ? !Boolean(params.literal)
              : false;
        const ignoreCase =
          params.ignoreCase !== undefined
            ? Boolean(params.ignoreCase)
            : params.caseSensitive !== undefined
              ? !Boolean(params.caseSensitive)
              : true;
        if ("error" in res) {
          emitMetric(
            ctx,
            sm,
            {
              event: "acm_query",
              tool: "acm_search",
              ok: false,
              graftBoundaryId: resolveLatestAcmGraftId(activeBranch),
              errorCode: "SEARCH_ERROR",
              errorMessage: res.error ?? "Invalid acm_search request",
              elapsedMs,
              scope: params.scope ?? "all",
              ...(params.role !== undefined ? { role: params.role } : {}),
              isRegex,
              ignoreCase,
              patternLen: params.pattern.length,
            },
            { entries, index, toolCallId, ...(batch?.entryId ? { batchEntryId: batch.entryId } : {}) },
          );
          return {
            content: [{ type: "text" as const, text: res.error ?? "Invalid acm_search request" }],
            isError: true,
            details: { error: res.error },
          };
        }
        let activeMatchCount = 0;
        let archiveMatchCount = 0;
        for (const m of res.matches) {
          if (m.onActivePath) activeMatchCount++;
          else archiveMatchCount++;
        }
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_query",
            tool: "acm_search",
            ok: true,
            graftBoundaryId: resolveLatestAcmGraftId(activeBranch),
            elapsedMs,
            scope: res.scope,
            ...(params.role !== undefined ? { role: params.role } : {}),
            isRegex,
            ignoreCase,
            patternLen: params.pattern.length,
            count: res.count,
            truncated: res.truncated,
            activeMatchCount,
            archiveMatchCount,
          },
          { entries, index, toolCallId, ...(batch?.entryId ? { batchEntryId: batch.entryId } : {}) },
        );
        const searchSourceIds = [
          ...new Set(
            res.matches
              .map((m) => {
                const line = parseLineRef(m.ref);
                return line !== null ? index.idByLine.get(line) : undefined;
              })
              .filter((id): id is string => typeof id === "string"),
          ),
        ];
        return {
          content: [{ type: "text" as const, text: formatBoundedFallbackText(res) }],
          structuredContent: res as unknown as JsonValue,
          details: { count: res.count, ...(searchSourceIds.length > 0 ? { searchSourceIds } : {}) },
        };
      },
    });

    pi.registerTool({
      name: "acm_graft",
      label: "ACM Graft",
      description:
        'Graft onto "before_current_turn", safe "L<n>", or "root" with `headline` and a string or ordered { ref, images? } / { refs, view: "dialogue" } / { range: [start, end], view?: "dialogue" } / { text, refs? } blocks. Supports "current_user" and "leaf". Mid-cell barrier: commits atomically at turn_end if the batch succeeds; clears prior codemode VM bindings by default unless preserveVm: true.',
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
          const payloadErr = validateRawGraftPayload(rec.payload);
          if (payloadErr) {
            throw new Error(`acm_graft refused (${payloadErr.code}): ${payloadErr.message}`);
          }
        }
        return args as Static<typeof GraftParams>;
      },
      async execute(toolCallId, params: Static<typeof GraftParams>, _sig, _upd, ctx) {
        const sm = ctx.sessionManager as unknown as HostSessionManager;
        const state = getMetricState(sm as object);
        trackExecutedToolCall(state, toolCallId);
        state.turnTools.push("acm_graft");

        const entries = sm.getEntries();
        const activeBranch = sm.getBranch();
        const batch = findContainingAssistantBatch(activeBranch, toolCallId);
        const preTokens = state.lastViewport?.totalTokens;
        const preserveVm = params.preserveVm === true;
        const forceRoot = params.forceRoot === true;
        const rawHeadlineChars = typeof params.headline === "string" ? params.headline.trim().length : 0;

        if (!batch) {
          emitMetric(
            ctx,
            sm,
            {
              event: "acm_graft_attempt",
              stage: "preflight_rejected",
              ok: false,
              errorCode: "NO_ACTIVE_BATCH",
              errorMessage: "acm_graft failed: could not locate enclosing assistant turn.",
              rawTo: params.to,
              preserveVm,
              headlineChars: rawHeadlineChars,
              ...(preTokens !== undefined ? { preTokens } : {}),
            },
            { entries, toolCallId },
          );
          return {
            content: [{ type: "text" as const, text: "acm_graft failed: could not locate enclosing assistant turn." }],
            isError: true,
            details: { code: "NO_ACTIVE_BATCH" },
          };
        }
        const index = buildHostSessionIndex(sm, entries, activeBranch);
        index.extensionUserIds = dialogueExtensionIds(sm as object, index);
        const winInfo = resolveContextWindowInfo(ctx);
        const prep = prepareGraft(
          index,
          activeBranch,
          params.to,
          params.headline,
          params.payload as RawGraftPayload,
          winInfo.contextWindow,
          {
            activeBatchEntryId: batch.entryId,
          },
        );
        const diag: PrepareGraftDiagnostics | undefined = prep.diagnostics;
        const commonAttemptFields = {
          rawTo: diag?.rawTo ?? params.to,
          ...(diag?.targetKind ? { targetKind: diag.targetKind } : {}),
          ...(diag?.resolvedTarget !== undefined ? { resolvedTarget: diag.resolvedTarget } : {}),
          ...(diag?.resolvedTargetId !== undefined ? { resolvedTargetId: diag.resolvedTargetId } : {}),
          preserveVm,
          forceRoot,
          headlineChars: diag?.headlineChars ?? rawHeadlineChars,
          ...(diag?.blockStats ? { blockStats: diag.blockStats } : {}),
          ...(preTokens !== undefined ? { preTokens } : {}),
          ...(diag?.overheadTokens !== undefined ? { overheadTokens: diag.overheadTokens } : {}),
          ...(diag?.targetTokens !== undefined ? { targetTokens: diag.targetTokens } : {}),
          ...(diag?.payloadTokens !== undefined ? { payloadTokens: diag.payloadTokens } : {}),
          ...(diag?.estimatedResultTokens !== undefined ? { estimatedResultTokens: diag.estimatedResultTokens } : {}),
          ...(diag?.projectedBudgetLimit !== undefined ? { projectedBudgetLimit: diag.projectedBudgetLimit } : {}),
          ...(preTokens !== undefined && diag?.estimatedResultTokens !== undefined
            ? { estimatedSavings: preTokens - diag.estimatedResultTokens }
            : {}),
        };

        if (!prep.ok) {
          emitMetric(
            ctx,
            sm,
            {
              event: "acm_graft_attempt",
              stage: "preflight_rejected",
              ok: false,
              errorCode: prep.code,
              errorMessage: prep.message,
              ...commonAttemptFields,
            },
            { entries, index, toolCallId, batchEntryId: batch.entryId, windowInfo: winInfo },
          );
          return {
            content: [{ type: "text" as const, text: `acm_graft refused (${prep.code}): ${prep.message}` }],
            isError: true,
            details: { code: prep.code },
          };
        }

        const existing = pendingGrafts.get(sm as object);
        if (existing && existing.batchEntryId === batch.entryId) {
          const msg = `acm_graft refused (GRAFT_ALREADY_STAGED): a graft (-> ${existing.prepared.targetDisplay}) is already staged for this turn; wait for this turn to finish before grafting again.`;
          emitMetric(
            ctx,
            sm,
            {
              event: "acm_graft_attempt",
              stage: "already_staged",
              ok: false,
              errorCode: "GRAFT_ALREADY_STAGED",
              errorMessage: msg,
              ...commonAttemptFields,
            },
            { entries, index, toolCallId, batchEntryId: batch.entryId, windowInfo: winInfo },
          );
          return {
            content: [{ type: "text" as const, text: msg }],
            isError: true,
            details: { code: "GRAFT_ALREADY_STAGED" },
          };
        }
        const persisted = isSessionPersisted(sm);
        const boundaryId = resolveCurrentBoundaryId(activeBranch);
        const ambientCtx = {
          ...ambientJev.getViewportAmbientContext(
            sm as object,
            sm.getSessionId(),
            persisted,
            index,
            activeBranch,
            boundaryId,
          ),
          ...(state.runPromptUserId !== null ? { currentPromptUserId: state.runPromptUserId } : {}),
          ...(isBranchedHostSession(sm) ? { isBranchedSession: true } : {}),
        };
        const liveSystemProjection = buildLiveSystemProjection(ctx, state);
        const anchorEval =
          winInfo.contextWindow !== undefined && winInfo.contextWindow > 0
            ? computeEligibleSafeAnchors(
                activeBranch,
                entries,
                sm.getSessionId(),
                winInfo.contextWindow,
                ambientCtx,
                liveSystemProjection,
                true,
              )
            : { anchors: [], totalTokens: 0, overheadTokens: 0, pastRedline: false };
        const redlineThreshold =
          winInfo.contextWindow !== undefined && winInfo.contextWindow > 0
            ? Math.floor(winInfo.contextWindow * telemetryCfg.redlineRatio)
            : null;
        const liveHostTokens =
          typeof winInfo.hostUsageTokens === "number" &&
          Number.isFinite(winInfo.hostUsageTokens) &&
          winInfo.hostUsageTokens >= 0
            ? winInfo.hostUsageTokens
            : null;
        const effectivePreflightTokens =
          liveHostTokens !== null ? liveHostTokens : Math.max(anchorEval.totalTokens, preTokens ?? 0);
        const pastRedline = redlineThreshold !== null && effectivePreflightTokens >= redlineThreshold;

        const preflight = await ambientJev.evaluateGraftPreflight({
          smKey: sm as object,
          ctx,
          sessionId: sm.getSessionId(),
          persisted,
          index,
          activeBranch,
          prepared: prep.prepared,
          targetKind: diag?.targetKind ?? "unknown",
          forceRoot,
          eligibleAnchors: anchorEval.anchors,
          pastRedline,
          disableTelemetry,
        });
        emitMetric(
          ctx,
          sm,
          {
            event: "graft_preflight",
            rawTo: diag?.rawTo ?? params.to,
            ...(diag?.resolvedTarget !== undefined ? { resolvedTarget: diag.resolvedTarget } : {}),
            ...preflight.diagnostics,
          },
          { entries, index, toolCallId, batchEntryId: batch.entryId, windowInfo: winInfo },
        );
        if (!preflight.allowed) {
          const rejectCode = preflight.code ?? "GRAFT_PREFLIGHT_REJECTED";
          const rejectMsg = preflight.message ?? "Graft rejected by preflight check.";
          emitMetric(
            ctx,
            sm,
            {
              event: "acm_graft_attempt",
              stage: "preflight_rejected",
              ok: false,
              errorCode: rejectCode,
              errorMessage: rejectMsg,
              ...commonAttemptFields,
            },
            { entries, index, toolCallId, batchEntryId: batch.entryId, windowInfo: winInfo },
          );
          return {
            content: [{ type: "text" as const, text: `acm_graft refused (${rejectCode}): ${rejectMsg}` }],
            isError: true,
            details: { code: rejectCode },
          };
        }

        pendingGrafts.set(sm as object, {
          batchEntryId: batch.entryId,
          toolCallId,
          rawTo: params.to,
          prepared: prep.prepared,
          preserveVm,
        });
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_graft_attempt",
            stage: "staged",
            ok: true,
            ...commonAttemptFields,
          },
          { entries, index, toolCallId, batchEntryId: batch.entryId, windowInfo: winInfo },
        );
        const stagedHandedOffPageIds = collectDepartedPageIds(index, activeBranch, prep.prepared.targetId);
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
            targetId: prep.prepared.targetId,
            handedOffPageIds: stagedHandedOffPageIds,
            blocks: prep.prepared.blocks.length,
            estimatedTokens: prep.prepared.estimatedResultTokens,
            preserveVm,
          },
        };
      },
    });

    pi.on("tool_execution_end", (event, ctx) => {
      if (!event.isError || !event.toolName.startsWith("acm_")) return;
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const state = getMetricState(sm as object);
      if (state.executedToolCallIds.has(event.toolCallId)) return;

      state.turnTools.push(event.toolName);
      const activeBranch = sm.getBranch();
      const parentToolCallId =
        typeof (event as { parentToolCallId?: unknown }).parentToolCallId === "string"
          ? (event as { parentToolCallId: string }).parentToolCallId
          : undefined;
      const batch =
        findContainingAssistantBatch(activeBranch, event.toolCallId) ??
        (parentToolCallId ? findContainingAssistantBatch(activeBranch, parentToolCallId) : null);
      const envOpts = {
        branch: activeBranch,
        toolCallId: event.toolCallId,
        ...(batch?.entryId ? { batchEntryId: batch.entryId } : {}),
      };

      const errText = extractToolResultText(event.result);
      const parsedCode = extractErrorCodeFromMessage(errText) ?? "ARG_VALIDATION_ERROR";
      if (event.toolName === "acm_graft") {
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_graft_attempt",
            stage: "arg_rejected",
            ok: false,
            errorCode: parsedCode,
            ...(errText ? { errorMessage: errText } : {}),
          },
          envOpts,
        );
      } else if (
        event.toolName === "acm_tree" ||
        event.toolName === "acm_path" ||
        event.toolName === "acm_read" ||
        event.toolName === "acm_search"
      ) {
        const fixedCode = "ARG_VALIDATION_ERROR";
        const trustedFields = TRUSTED_QUERY_ARG_FIELDS[event.toolName];
        const safeFields = extractArgRejectionFieldNames(errText).filter((f) => trustedFields.has(f));
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_query",
            tool: event.toolName,
            ok: false,
            graftBoundaryId: resolveLatestAcmGraftId(sm.getBranch()),
            errorCode: fixedCode,
            ...(safeFields.length > 0 ? { errorMessage: `${fixedCode}: ${safeFields.join(", ")}` } : {}),
            elapsedMs: event.durationMs ?? 0,
          },
          envOpts,
        );
      }
    });

    pi.on("turn_start", (_event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const state = getMetricState(sm as object);
      state.turnSeq++;
      state.turnTools = [];
    });

    pi.on("input", (event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return { action: "continue" as const };
      const state = getMetricState(sm as object);
      if (event.streamingBehavior === undefined) {
        state.pendingInputSource = event.source;
      } else {
        state.queuedSources[event.streamingBehavior].push(event.source === "extension");
      }
      return { action: "continue" as const };
    });

    // Pi drains steering before follow-ups. The delivered message object is the one
    // appended to the session, but no longer carries the input event's source.
    pi.on("message_start", (event, ctx) => {
      if (event.message.role !== "user") return;
      const state = metricStates.get(ctx.sessionManager);
      if (!state || (state.runPromptUserId === null && state.turnSeq === 1)) return;
      const { steer, followUp } = state.queuedSources;
      if (steer.shift() ?? followUp.shift()) queuedExtensionMessages.add(event.message);
    });

    pi.on("before_agent_start", async (event, ctx) => {
      let sysResult: { systemPrompt: string } | undefined;
      let guidanceAction: "injected_section" | "appended_forced" | "already_present" = "already_present";
      if (event.systemPromptOptions.forceSystemPrompt !== undefined) {
        if (!event.systemPromptOptions.forceSystemPrompt.includes(ACM_DAO_GUIDANCE)) {
          sysResult = { systemPrompt: `${event.systemPromptOptions.forceSystemPrompt}\n\n${ACM_DAO_GUIDANCE}` };
          guidanceAction = "appended_forced";
        }
      } else if (!event.systemPrompt.includes(ACM_DAO_GUIDANCE)) {
        event.systemPromptOptions.sections = {
          ...event.systemPromptOptions.sections,
          acm_core: ACM_DAO_GUIDANCE,
        };
        guidanceAction = "injected_section";
      }

      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return sysResult;
      const smKey = sm as object;
      abortActiveShadow(smKey);
      const state = getMetricState(smKey);
      const inputSource = state.pendingInputSource;
      state.pendingInputSource = null;
      state.runId = createRunId();
      state.lastCommittedGraft = null;
      state.turnSeq = 0;
      state.llmCallSeq = 0;
      state.llmCallSeqAssignedInContext = false;
      state.turnTools = [];
      state.lastProjectionAnomalyKey = null;
      state.runSystemPromptOptions = event.systemPromptOptions ?? null;

      const ev = event as { messageType?: unknown; prompt?: unknown };
      const messageType = typeof ev.messageType === "string" ? ev.messageType : undefined;
      emitMetric(ctx, sm, {
        event: "prompt_guidance",
        action: guidanceAction,
        ...(messageType ? { messageType } : {}),
      });

      const leafIdBeforeUser = sm.getLeafId();
      if (ev.messageType === "custom" && typeof sm.appendCustomEntry === "function") {
        sm.appendCustomEntry(ACM_CUSTOM_RUN_START_ENTRY_TYPE);
      }
      const rawPrompt = typeof ev.prompt === "string" ? ev.prompt : "";
      const isRealHumanUserTrigger =
        ev.messageType === "user" &&
        inputSource !== "extension" &&
        !isSyntheticUserPrompt(rawPrompt) &&
        normalizePromptKey(rawPrompt).length > 0;
      state.runRealUserTriggered = isRealHumanUserTrigger;
      state.runExtensionUserTriggered = ev.messageType === "user" && inputSource === "extension";
      state.runLeafIdBeforeUser = leafIdBeforeUser;
      state.runPromptUserId = null;
      const persisted = isSessionPersisted(sm);
      void ambientJev.hydrateIfPersisted(smKey, sm.getSessionId(), persisted);

      if (disableTelemetry || !archiveHintsCfg.enabled) {
        bumpArchiveEpoch(smKey);
        archiveHintCache.delete(smKey);
        emitMetric(ctx, sm, {
          event: "archive_hints_eval",
          outcome: "skipped_disabled",
          elapsedMs: 0,
          leafIdBeforeUser,
          promptChars: rawPrompt.length,
          selectedHints: [],
        });
        return sysResult;
      }

      if (ev.messageType !== "user") {
        bumpArchiveEpoch(smKey);
        archiveHintCache.delete(smKey);
        emitMetric(ctx, sm, {
          event: "archive_hints_eval",
          outcome: "skipped_non_user",
          elapsedMs: 0,
          leafIdBeforeUser,
          promptChars: rawPrompt.length,
          selectedHints: [],
        });
        return sysResult;
      }

      if (isSyntheticUserPrompt(rawPrompt)) {
        bumpArchiveEpoch(smKey);
        archiveHintCache.delete(smKey);
        emitMetric(ctx, sm, {
          event: "archive_hints_eval",
          outcome: "skipped_synthetic_user",
          elapsedMs: 0,
          leafIdBeforeUser,
          promptChars: rawPrompt.length,
          selectedHints: [],
        });
        return sysResult;
      }

      const normalizedPrompt = normalizePromptKey(rawPrompt);
      const contextualRecall = process.env.PI_ACM_CONTEXTUAL_RECALL === "1";
      if (!normalizedPrompt || (contextualRecall && !shouldCheckArchive(rawPrompt))) {
        bumpArchiveEpoch(smKey);
        archiveHintCache.delete(smKey);
        emitMetric(ctx, sm, {
          event: "archive_hints_eval",
          outcome: normalizedPrompt ? "skipped_no_recall_cue" : "skipped_empty_prompt",
          elapsedMs: 0,
          leafIdBeforeUser,
          promptChars: rawPrompt.length,
          selectedHints: [],
        });
        return sysResult;
      }

      const cacheKey = `${leafIdBeforeUser ?? "root"}\0${normalizedPrompt}`;
      const existing = archiveHintCache.get(smKey);
      if (existing && existing.key === cacheKey) {
        emitMetric(ctx, sm, {
          event: "archive_hints_eval",
          outcome: "cache_hit",
          elapsedMs: 0,
          leafIdBeforeUser,
          promptChars: rawPrompt.length,
          selectedHints: existing.hints.map((h) => ({
            tip: h.tip,
            ...(h.forkTip ? { forkTip: h.forkTip } : {}),
            score: h.score,
          })),
        });
        return sysResult;
      }

      const runEpoch = bumpArchiveEpoch(smKey);
      const preEntries = sm.getEntries();
      const preBranch = sm.getBranch();
      const preIndex = buildHostSessionIndex(sm, preEntries, preBranch);
      const departedBranchMeta = ambientJev.getDepartedBranchMetaMap(smKey, sm.getSessionId(), persisted, preIndex);
      const extensionUserIds = contextualRecall ? dialogueExtensionIds(smKey, preIndex) : undefined;
      const { hints, diagnostics } = await evaluateArchiveHintsWithDiagnostics({
        allEntries: preEntries,
        activeBranch: preBranch,
        sessionId: sm.getSessionId(),
        activeLeafId: leafIdBeforeUser,
        userPrompt: rawPrompt,
        ctx,
        config: archiveHintsCfg,
        contextualRecall,
        extensionUserIds,
        departedBranchMeta,
      });

      // Only commit cache if no newer run / session_tree / agent_settled intervened and leaf stayed put.
      const committed = archiveHintEpoch.get(smKey) === runEpoch && sm.getLeafId() === leafIdBeforeUser;
      if (committed) {
        archiveHintCache.set(smKey, {
          key: cacheKey,
          evalRunId: state.runId,
          leafIdBeforeUser,
          normalizedPrompt,
          hints,
        });
      }
      emitMetric(ctx, sm, {
        event: "archive_hints_eval",
        outcome: !committed && diagnostics.outcome === "hit" ? "stale_dropped" : diagnostics.outcome,
        elapsedMs: diagnostics.elapsedMs,
        leafIdBeforeUser,
        promptChars: rawPrompt.length,
        ...(diagnostics.totalArchivedTips !== undefined ? { totalArchivedTips: diagnostics.totalArchivedTips } : {}),
        ...(diagnostics.validCandidates !== undefined ? { validCandidates: diagnostics.validCandidates } : {}),
        ...(diagnostics.redactedOmitted !== undefined ? { redactedOmitted: diagnostics.redactedOmitted } : {}),
        ...(diagnostics.keptFull !== undefined ? { keptFull: diagnostics.keptFull } : {}),
        ...(diagnostics.keptCompact !== undefined ? { keptCompact: diagnostics.keptCompact } : {}),
        ...(diagnostics.droppedByBudget !== undefined ? { droppedByBudget: diagnostics.droppedByBudget } : {}),
        ...(diagnostics.wireStateChars !== undefined ? { wireStateChars: diagnostics.wireStateChars } : {}),
        ...(diagnostics.estJevTokens !== undefined ? { estJevTokens: diagnostics.estJevTokens } : {}),
        ...(diagnostics.keptTips !== undefined ? { keptTips: diagnostics.keptTips } : {}),
        classifierProvider: diagnostics.classifierProvider,
        classifierModel: diagnostics.classifierModel,
        ...(diagnostics.stopReason !== undefined ? { stopReason: diagnostics.stopReason } : {}),
        ...(diagnostics.classifierAuthMissing ? { classifierAuthMissing: true } : {}),
        threshold: diagnostics.threshold,
        ...(diagnostics.boolProbs !== undefined ? { boolProbs: diagnostics.boolProbs } : {}),
        ...(diagnostics.gateScore !== undefined ? { gateScore: diagnostics.gateScore } : {}),
        ...(diagnostics.belowReason ? { belowReason: diagnostics.belowReason } : {}),
        ...(diagnostics.choiceTopK !== undefined ? { choiceTopK: diagnostics.choiceTopK } : {}),
        selectedHints: hints.map((h) => ({
          tip: h.tip,
          ...(h.forkTip ? { forkTip: h.forkTip } : {}),
          score: h.score,
        })),
        ...(diagnostics.errorMessage !== undefined ? { errorMessage: diagnostics.errorMessage } : {}),
      });

      // Opt-in out-of-band shadow evaluation: deferred off before_agent_start, never injects hints.
      if (archiveHintsShadowCfg.enabled && metricsWriter.shouldRecord(persisted)) {
        abortActiveShadow(smKey);
        const shadowAc = new AbortController();
        activeShadowControllers.set(smKey, shadowAc);
        const capturedRunId = state.runId;
        const capturedLeafId = leafIdBeforeUser;
        const capturedLiveOutcome = !committed && diagnostics.outcome === "hit" ? "stale_dropped" : diagnostics.outcome;
        const capturedLiveTips = hints.map((h) => h.tip);
        const capturedSessionId = sm.getSessionId();
        const capturedEnvelope = buildEnvelope(ctx, sm, {
          entries: preEntries,
          branch: preBranch,
          index: preIndex,
          leafId: capturedLeafId,
        });
        const shadowPromise = new Promise<void>((resolve) => {
          setImmediate(() => {
            void evaluateArchiveHintsShadow({
              allEntries: preEntries,
              activeBranch: preBranch,
              sessionId: capturedSessionId,
              activeLeafId: capturedLeafId,
              userPrompt: rawPrompt,
              ctx,
              config: archiveHintsShadowCfg,
              maxCandidates: archiveHintsCfg.maxCandidates,
              signal: shadowAc.signal,
            })
              .then((res) => {
                if (activeShadowControllers.get(smKey) === shadowAc) {
                  activeShadowControllers.delete(smKey);
                }
                if (res.outcome === "no_candidates") return;
                metricsWriter.record(
                  {
                    ...capturedEnvelope,
                    ts: new Date().toISOString(),
                    monoMs: Math.round(performance.now() * 100) / 100,
                  },
                  {
                    event: "archive_hints_shadow_eval",
                    promptVersion: res.promptVersion,
                    outcome: res.outcome,
                    elapsedMs: res.elapsedMs,
                    evalRunId: capturedRunId ?? "",
                    leafIdBeforeUser: capturedLeafId,
                    promptChars: rawPrompt.length,
                    liveOutcome: capturedLiveOutcome,
                    liveSelectedTips: capturedLiveTips,
                    classifierProvider: res.classifierProvider,
                    classifierModel: res.classifierModel,
                    threshold: res.threshold,
                    queryTermCount: res.queryTermCount,
                    matchedRefs: res.matchedRefs,
                    ...(res.scores ? { scores: res.scores } : {}),
                    ...(res.gateScore !== undefined ? { gateScore: res.gateScore } : {}),
                    wouldSelectRefs: res.wouldSelectRefs,
                    ...(res.stopReason !== undefined ? { stopReason: res.stopReason } : {}),
                    ...(res.classifierAuthMissing ? { classifierAuthMissing: true } : {}),
                    ...(res.errorMessage !== undefined ? { errorMessage: res.errorMessage } : {}),
                  },
                );
              })
              .catch(() => {
                if (activeShadowControllers.get(smKey) === shadowAc) {
                  activeShadowControllers.delete(smKey);
                }
              })
              .finally(resolve);
          });
        });
        activeShadowPromises.set(smKey, shadowPromise);
      }

      return sysResult;
    });

    pi.on("context_with_system", (event, ctx) => {
      const sm = ctx.sessionManager as unknown as HostSessionManager;
      const state = getMetricState(sm as object);
      state.llmCallSeq++;
      state.llmCallSeqAssignedInContext = false;
      const allEntries = sm.getEntries();
      const branch = sm.getBranch();
      const sessionId = sm.getSessionId();
      if (state.runPromptUserId === null) {
        const afterIdx = state.runLeafIdBeforeUser
          ? branch.findIndex((e) => e.id === state.runLeafIdBeforeUser)
          : -1;
        if (!state.runLeafIdBeforeUser || afterIdx >= 0) {
          for (let i = afterIdx + 1; i < branch.length; i++) {
            const e = branch[i]!;
            if (e.type === "message" && e.message.role === "user") {
              state.runPromptUserId = e.id;
              break;
            }
          }
        }
      } else {
        // Cancel pending shadow if followUp or steering delivered a new user message within the same run.
        let latestUserId: string | null = null;
        for (let i = branch.length - 1; i >= 0; i--) {
          const e = branch[i]!;
          if (e.type === "message" && e.message.role === "user") {
            latestUserId = e.id;
            break;
          }
        }
        if (latestUserId !== null && latestUserId !== state.runPromptUserId) {
          abortActiveShadow(sm as object);
          state.runPromptUserId = latestUserId;
        }
      }
      if (state.runExtensionUserTriggered) {
        const afterIdx = state.runLeafIdBeforeUser
          ? branch.findIndex((e) => e.id === state.runLeafIdBeforeUser)
          : -1;
        for (let i = afterIdx + 1; i < branch.length; i++) {
          const e = branch[i]!;
          if (e.type === "message" && e.message.role === "user") {
            ambientJev.markExtensionUserEntry(sm as object, sessionId, isSessionPersisted(sm), e.id);
            state.runExtensionUserTriggered = false;
            break;
          }
        }
      }
      const winInfo = resolveContextWindowInfo(ctx);

      // Project ACM graft branch_summary entries inside context_with_system so Pi never runs
      // restoreSystemMessages(), preserving mid-conversation system patches and tool-set deltas in place.
      const original = event.messages as AgentMessage[];
      const { messages: history, diagnostics: projDiag } = projectAcmContextWithDiagnostics(
        original,
        branch,
        allEntries,
        sessionId,
        ambientJev.extensionUserIds(sm as object, sessionId),
      );
      if (projDiag.missingRefs.length > 0) {
        const anomalyKey = `${sm.getLeafId() ?? "root"}::${projDiag.missingRefs
          .map((r) => `${r.summaryEntryId}:${r.entryId}:${r.line}`)
          .join(",")}`;
        if (state.lastProjectionAnomalyKey !== anomalyKey) {
          state.lastProjectionAnomalyKey = anomalyKey;
          emitMetric(
            ctx,
            sm,
            {
              event: "context_projection_anomaly",
              graftCount: projDiag.graftCount,
              projectedCount: projDiag.projectedCount,
              missingRefCount: projDiag.missingRefs.length,
              missingRefs: projDiag.missingRefs.slice(0, 32),
            },
            { entries: allEntries, branch },
          );
        }
      }
      const baseMessages = replyReminder ? projectReplyReminders(history, replyReminder) : history;
      const baseChanged = baseMessages.length !== original.length || baseMessages.some((m, i) => m !== original[i]);

      if (disableTelemetry) {
        emitMetric(
          ctx,
          sm,
          {
            event: "viewport_eval",
            route: "skipped_disabled",
            decision: "suppressed",
            suppressReason: "disabled",
            archiveHintsAttached: 0,
          },
          { entries: allEntries, windowInfo: winInfo },
        );
        return baseChanged ? { messages: baseMessages as typeof event.messages } : undefined;
      }

      // Replay persisted <acm_view> snapshots onto their original branch messages so prior turns
      // remain byte-for-byte identical across requests (preserving trailing prompt-cache checkpoints).
      const activeBranchWindow = resolveActiveBranchWindow(branch);
      const isBranchedSession = isBranchedHostSession(sm);
      const replayIndex = buildSessionIndex(allEntries, sessionId, branch, isBranchedSession ? { isBranchedSession: true } : undefined);
      const persistedSnapshots = collectEffectiveViewSnapshots(activeBranchWindow, replayIndex, {
        fullBranch: branch,
      });
      const msgIdxToEntryId = alignBranchMessageIds(baseMessages, activeBranchWindow);
      const replayed = replayPersistedAcmViews(baseMessages, persistedSnapshots, msgIdxToEntryId);
      const messages = replayed.messages;
      const changed = baseChanged || replayed.replayedCount > 0;
      const returnBase = () => (changed ? { messages: messages as typeof event.messages } : undefined);

      const lastNonCustomIdx = findLastNonCustomMessageIndex(messages);
      if (lastNonCustomIdx < 0) {
        emitMetric(
          ctx,
          sm,
          {
            event: "viewport_eval",
            route: "skipped_role",
            decision: "suppressed",
            suppressReason: "role",
            archiveHintsAttached: 0,
          },
          { entries: allEntries, windowInfo: winInfo },
        );
        return returnBase();
      }
      const lastRole = (messages[lastNonCustomIdx] as { role?: unknown }).role;
      const lastRoleStr = typeof lastRole === "string" ? lastRole : undefined;
      const midToolIdx =
        lastRole === "toolResult"
          ? lastNonCustomIdx
          : isHostToolSetUpdateSystemMessage(messages[lastNonCustomIdx])
            ? findTrailingMidTurnToolResultIndex(messages, lastNonCustomIdx - 1)
            : -1;
      let factualContinuation = false;
      if (lastRole !== "user") {
        const pendingCached = archiveHintCache.get(sm as object);
        if (midToolIdx >= 0 && pendingCached?.delivered && pendingCached.hints.some(h => h.factualRecall) &&
            resolveTrailingUserAnchorMatch(branch, pendingCached.leafIdBeforeUser).matched) {
          factualContinuation = true;
        } else if (pendingCached) {
          archiveHintCache.delete(sm as object);
          if (!pendingCached.delivered && pendingCached.hints.length > 0) {
            emitMetric(
              ctx,
              sm,
              {
                event: "archive_hints_delivery",
                status: "dropped_non_user_tail",
                ...(pendingCached.evalRunId ? { evalRunId: pendingCached.evalRunId } : {}),
                cachedLeafId: pendingCached.leafIdBeforeUser,
                hintCount: pendingCached.hints.length,
                tips: pendingCached.hints.map((h) => h.tip),
              },
              { entries: allEntries, branch, windowInfo: winInfo },
            );
          }
        }
      }
      if (lastRole !== "user" && midToolIdx < 0) {
        stagedMidViews.delete(sm as object);
        emitMetric(
          ctx,
          sm,
          {
            event: "viewport_eval",
            route: "skipped_role",
            decision: "suppressed",
            suppressReason: "role",
            ...(lastRoleStr ? { lastNonCustomRole: lastRoleStr } : {}),
            archiveHintsAttached: 0,
          },
          { entries: allEntries, branch, windowInfo: winInfo },
        );
        return returnBase();
      }
      const targetIdx = lastRole === "user" ? lastNonCustomIdx : midToolIdx;
      // Idempotency across re-entry using an ephemeral marker key preserved across
      // structuredClone in ExtensionRunner.emitContext (never scans literal prose).
      if (isAcmInjectedMessage(messages[targetIdx])) {
        emitMetric(
          ctx,
          sm,
          {
            event: "viewport_eval",
            route: "skipped_reentry",
            decision: "suppressed",
            suppressReason: "reentry",
            ...(lastRoleStr ? { lastNonCustomRole: lastRoleStr } : {}),
            archiveHintsAttached: 0,
          },
          { entries: allEntries, windowInfo: winInfo },
        );
        return returnBase();
      }

      const contextWindow = winInfo.contextWindow ?? 0;
      if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
        emitMetric(
          ctx,
          sm,
          {
            event: "viewport_eval",
            route: "skipped_no_window",
            decision: "suppressed",
            suppressReason: "invalid_window",
            ...(lastRoleStr ? { lastNonCustomRole: lastRoleStr } : {}),
            archiveHintsAttached: 0,
          },
          { entries: allEntries, windowInfo: winInfo },
        );
        return returnBase();
      }

      if (lastRole === "user") {
        stagedMidViews.delete(sm as object);
        const target = messages[lastNonCustomIdx] as { role: "user"; content: unknown };
        let matchedHints: ArchiveHint[] | undefined;
        let matchedCacheRecord: CachedArchiveHints | undefined;
        let matchedTrailingAnchorParentId: string | null = null;
        const cached = archiveHintCache.get(sm as object);
        if (!cached || cached.hints.length === 0) {
          emitMetric(
            ctx,
            sm,
            {
              event: "archive_hints_delivery",
              status: "cache_miss",
              ...(cached?.evalRunId ? { evalRunId: cached.evalRunId } : {}),
              ...(cached ? { cachedLeafId: cached.leafIdBeforeUser } : {}),
              hintCount: 0,
              tips: [],
            },
            { entries: allEntries, branch, windowInfo: winInfo },
          );
        } else {
          const msgNorm = normalizePromptKey(extractUserMessageTextForHintMatch(target.content));
          const anchorMatch = resolveTrailingUserAnchorMatch(branch, cached.leafIdBeforeUser);
          const trailingAnchorParentId = anchorMatch.anchorParentId;
          const leafMatches = anchorMatch.matched || cached.leafIdBeforeUser === sm.getLeafId();
          const promptMatches = msgNorm === cached.normalizedPrompt;
          const tips = cached.hints.map((h) => h.tip);
          if (promptMatches && leafMatches) {
            matchedHints = cached.hints;
            matchedCacheRecord = cached;
            matchedTrailingAnchorParentId = trailingAnchorParentId;
          } else {
            emitMetric(
              ctx,
              sm,
              {
                event: "archive_hints_delivery",
                status: !promptMatches ? "prompt_mismatch" : "leaf_mismatch",
                ...(cached.evalRunId ? { evalRunId: cached.evalRunId } : {}),
                cachedLeafId: cached.leafIdBeforeUser,
                trailingAnchorParentId,
                hintCount: cached.hints.length,
                tips,
              },
              { entries: allEntries, branch, windowInfo: winInfo },
            );
          }
        }
        const liveSystemProjection = buildLiveSystemProjection(ctx, state);
        const persisted = isSessionPersisted(sm);
        const viewIndex = replayIndex;
        const viewBoundaryId = resolveCurrentBoundaryId(branch);
        const ambientCtx = {
          ...ambientJev.getViewportAmbientContext(
            sm as object,
            sessionId,
            persisted,
            viewIndex,
            branch,
            viewBoundaryId,
          ),
          ...(state.runPromptUserId !== null ? { currentPromptUserId: state.runPromptUserId } : {}),
          ...(isBranchedSession ? { isBranchedSession: true } : {}),
        };
        const { text: viewText, diagnostics } = buildTurnViewportWithDiagnostics(
          branch,
          allEntries,
          sessionId,
          contextWindow,
          telemetryCfg,
          matchedHints,
          liveSystemProjection,
          { ...ambientCtx, projectedMessages: messages },
        );
        if (diagnostics.decision === "injected_expanded" && diagnostics.boundaryId) {
          ambientJev.recordRenderedSlot2(
            sm as object,
            sessionId,
            persisted,
            diagnostics.boundaryId,
            diagnostics.slot2EntryId ?? null,
          );
        }
        if (
          diagnostics.totalTokens !== undefined &&
          diagnostics.totalSource !== undefined &&
          diagnostics.zone !== undefined
        ) {
          state.lastViewport = {
            zone: diagnostics.zone,
            totalTokens: diagnostics.totalTokens,
            totalSource: diagnostics.totalSource,
            contextWindow,
            runId: state.runId,
            llmCallSeq: state.llmCallSeq,
            ...(diagnostics.boundaryId ? { boundaryId: diagnostics.boundaryId } : {}),
          };
        }

        // Append to a cloned trailing user message and persist a replay snapshot onto the branch so
        // subsequent requests keep the exact same prefix (cross-protocol safe and cache-preserving).
        const updatedUser = viewText === null ? target : appendAcmViewToMessage(target, viewText);
        const actuallyInjected = viewText !== null && updatedUser !== target;
        if (actuallyInjected && viewText !== null) {
          const targetEntryId = msgIdxToEntryId.get(lastNonCustomIdx);
          if (targetEntryId && typeof sm.appendCustomEntry === "function") {
            sm.appendCustomEntry(ACM_VIEW_SNAPSHOT_ENTRY_TYPE, {
              targetEntryId,
              targetRole: "user",
              viewText,
              sessionId,
              sourceEntryIds: diagnostics.sourceEntryIds ?? [],
            } satisfies AcmViewSnapshotData);
          }
        }

        if (matchedCacheRecord) {
          const tips = matchedCacheRecord.hints.map((h) => h.tip);
          if (actuallyInjected) {
            matchedCacheRecord.delivered = true;
            emitMetric(
              ctx,
              sm,
              {
                event: "archive_hints_delivery",
                status: "delivered",
                ...(matchedCacheRecord.evalRunId ? { evalRunId: matchedCacheRecord.evalRunId } : {}),
                cachedLeafId: matchedCacheRecord.leafIdBeforeUser,
                trailingAnchorParentId: matchedTrailingAnchorParentId,
                hintCount: matchedCacheRecord.hints.length,
                tips,
              },
              { entries: allEntries, branch, windowInfo: winInfo },
            );
          } else {
            emitMetric(
              ctx,
              sm,
              {
                event: "archive_hints_delivery",
                status: "dropped_non_user_tail",
                ...(matchedCacheRecord.evalRunId ? { evalRunId: matchedCacheRecord.evalRunId } : {}),
                cachedLeafId: matchedCacheRecord.leafIdBeforeUser,
                trailingAnchorParentId: matchedTrailingAnchorParentId,
                hintCount: matchedCacheRecord.hints.length,
                tips,
              },
              { entries: allEntries, branch, windowInfo: winInfo },
            );
          }
        }

        emitMetric(
          ctx,
          sm,
          {
            event: "viewport_eval",
            route: "user_turn",
            decision: actuallyInjected ? diagnostics.decision : "suppressed",
            ...(actuallyInjected && diagnostics.triggerReason ? { triggerReason: diagnostics.triggerReason } : {}),
            ...(!actuallyInjected ? { suppressReason: diagnostics.suppressReason ?? "no_content" } : {}),
            lastNonCustomRole: "user",
            ...(diagnostics.totalTokens !== undefined ? { totalTokens: diagnostics.totalTokens } : {}),
            ...(diagnostics.totalSource !== undefined ? { totalSource: diagnostics.totalSource } : {}),
            ...(diagnostics.estimatedTotal !== undefined ? { estimatedTotal: diagnostics.estimatedTotal } : {}),
            ...(diagnostics.liveScale !== undefined ? { liveScale: diagnostics.liveScale } : {}),
            ...(diagnostics.overheadTokens !== undefined ? { overheadTokens: diagnostics.overheadTokens } : {}),
            ...(diagnostics.hasBranchUsage !== undefined ? { hasBranchUsage: diagnostics.hasBranchUsage } : {}),
            ...(winInfo.hostUsageTokens !== undefined ? { hostContextUsageTokens: winInfo.hostUsageTokens } : {}),
            ...(winInfo.hostUsagePercent !== undefined ? { hostContextPercent: winInfo.hostUsagePercent } : {}),
            ...(diagnostics.utilizationRatio !== undefined ? { utilizationRatio: diagnostics.utilizationRatio } : {}),
            ...(diagnostics.zone !== undefined ? { zone: diagnostics.zone } : {}),
            ...(diagnostics.toolTokensScaled !== undefined ? { toolTokensScaled: diagnostics.toolTokensScaled } : {}),
            ...(diagnostics.assistantTokensScaled !== undefined
              ? { assistantTokensScaled: diagnostics.assistantTokensScaled }
              : {}),
            ...(diagnostics.userTokensScaled !== undefined ? { userTokensScaled: diagnostics.userTokensScaled } : {}),
            ...(diagnostics.stepTokensThreshold !== undefined
              ? { stepTokensThreshold: diagnostics.stepTokensThreshold }
              : {}),
            ...(diagnostics.crossedToolBucket !== undefined ? { crossedToolBucket: diagnostics.crossedToolBucket } : {}),
            ...(diagnostics.priorSegmentCount !== undefined ? { priorSegmentCount: diagnostics.priorSegmentCount } : {}),
            ...(diagnostics.compactedSegmentCount !== undefined
              ? { compactedSegmentCount: diagnostics.compactedSegmentCount }
              : {}),
            ...(diagnostics.selectedAnchorRefs ? { selectedAnchorRefs: diagnostics.selectedAnchorRefs } : {}),
            ...(diagnostics.openItemCount !== undefined ? { openItemCount: diagnostics.openItemCount } : {}),
            archiveHintsAttached: actuallyInjected ? diagnostics.archiveHintsAttached : 0,
            ...(actuallyInjected && diagnostics.viewChars !== undefined ? { viewChars: diagnostics.viewChars } : {}),
            ...(actuallyInjected && diagnostics.viewTokens !== undefined ? { viewTokens: diagnostics.viewTokens } : {}),
            ...(actuallyInjected && viewText ? { viewText } : {}),
          },
          {
            entries: allEntries,
            branch,
            ...(diagnostics.boundaryId ? { boundaryId: diagnostics.boundaryId } : {}),
            windowInfo: winInfo,
          },
        );
        if (!actuallyInjected) return returnBase();
        const projected = messages.slice();
        projected[lastNonCustomIdx] = updatedUser as unknown as AgentMessage;
        return { messages: projected as typeof event.messages };
      }

      // Mid-turn tool-loop route: clone the trailing toolResult and append an ephemeral
      // <acm_view> text block (cross-protocol safe on Anthropic, Bedrock, Gemini, and OpenAI).
      const sessionBaselines = midTurnBaselines.get(sm as object);
      const liveSystemProjection = buildLiveSystemProjection(ctx, state);
      const persisted = isSessionPersisted(sm);
      const midIndex = replayIndex;
      const midBoundaryId = resolveCurrentBoundaryId(branch);
      const midAmbientCtx = {
        ...ambientJev.getViewportAmbientContext(
          sm as object,
          sessionId,
          persisted,
          midIndex,
          branch,
          midBoundaryId,
        ),
        ...(state.runPromptUserId !== null ? { currentPromptUserId: state.runPromptUserId } : {}),
        ...(isBranchedSession ? { isBranchedSession: true } : {}),
      };
      const { result: midView, diagnostics } = evaluateMidTurnViewportWithDiagnostics(
        branch,
        allEntries,
        sessionId,
        contextWindow,
        sessionBaselines,
        telemetryCfg,
        liveSystemProjection,
        { ...midAmbientCtx, projectedMessages: messages },
      );
      if (diagnostics.decision === "injected_expanded" && diagnostics.boundaryId) {
        ambientJev.recordRenderedSlot2(
          sm as object,
          sessionId,
          persisted,
          diagnostics.boundaryId,
          diagnostics.slot2EntryId ?? null,
        );
      }
      if (
        diagnostics.totalTokens !== undefined &&
        diagnostics.totalSource !== undefined &&
        diagnostics.zone !== undefined
      ) {
        state.lastViewport = {
          zone: diagnostics.zone,
          totalTokens: diagnostics.totalTokens,
          totalSource: diagnostics.totalSource,
          contextWindow,
          runId: state.runId,
          llmCallSeq: state.llmCallSeq,
          ...(diagnostics.boundaryId ? { boundaryId: diagnostics.boundaryId } : {}),
        };
      }

      emitMetric(
        ctx,
        sm,
        {
          event: "viewport_eval",
          route: "mid_turn",
          decision: diagnostics.decision,
          ...(diagnostics.triggerReason ? { triggerReason: diagnostics.triggerReason } : {}),
          ...(diagnostics.suppressReason ? { suppressReason: diagnostics.suppressReason } : {}),
          ...(lastRoleStr ? { lastNonCustomRole: lastRoleStr } : {}),
          ...(diagnostics.totalTokens !== undefined ? { totalTokens: diagnostics.totalTokens } : {}),
          ...(diagnostics.totalSource !== undefined ? { totalSource: diagnostics.totalSource } : {}),
          ...(diagnostics.estimatedTotal !== undefined ? { estimatedTotal: diagnostics.estimatedTotal } : {}),
          ...(diagnostics.liveScale !== undefined ? { liveScale: diagnostics.liveScale } : {}),
          ...(diagnostics.overheadTokens !== undefined ? { overheadTokens: diagnostics.overheadTokens } : {}),
          ...(diagnostics.hasBranchUsage !== undefined ? { hasBranchUsage: diagnostics.hasBranchUsage } : {}),
          ...(winInfo.hostUsageTokens !== undefined ? { hostContextUsageTokens: winInfo.hostUsageTokens } : {}),
          ...(winInfo.hostUsagePercent !== undefined ? { hostContextPercent: winInfo.hostUsagePercent } : {}),
          ...(diagnostics.utilizationRatio !== undefined ? { utilizationRatio: diagnostics.utilizationRatio } : {}),
          ...(diagnostics.zone !== undefined ? { zone: diagnostics.zone } : {}),
          ...(diagnostics.toolTokensScaled !== undefined ? { toolTokensScaled: diagnostics.toolTokensScaled } : {}),
          ...(diagnostics.assistantTokensScaled !== undefined
            ? { assistantTokensScaled: diagnostics.assistantTokensScaled }
            : {}),
          ...(diagnostics.userTokensScaled !== undefined ? { userTokensScaled: diagnostics.userTokensScaled } : {}),
          ...(diagnostics.scopeKey !== undefined ? { scopeKey: diagnostics.scopeKey } : {}),
          ...(diagnostics.stepCount !== undefined ? { stepCount: diagnostics.stepCount } : {}),
          ...(diagnostics.stepsSinceLastView !== undefined ? { stepsSinceLastView: diagnostics.stepsSinceLastView } : {}),
          ...(diagnostics.deltaTokens !== undefined ? { deltaTokens: diagnostics.deltaTokens } : {}),
          ...(diagnostics.stepTokensThreshold !== undefined
            ? { stepTokensThreshold: diagnostics.stepTokensThreshold }
            : {}),
          ...(diagnostics.priorSegmentCount !== undefined ? { priorSegmentCount: diagnostics.priorSegmentCount } : {}),
          ...(diagnostics.compactedSegmentCount !== undefined
            ? { compactedSegmentCount: diagnostics.compactedSegmentCount }
            : {}),
          ...(diagnostics.selectedAnchorRefs ? { selectedAnchorRefs: diagnostics.selectedAnchorRefs } : {}),
          ...(diagnostics.openItemCount !== undefined ? { openItemCount: diagnostics.openItemCount } : {}),
          archiveHintsAttached: 0,
          ...(diagnostics.viewChars !== undefined ? { viewChars: diagnostics.viewChars } : {}),
          ...(diagnostics.viewTokens !== undefined ? { viewTokens: diagnostics.viewTokens } : {}),
          ...(midView?.text ? { viewText: midView.text } : {}),
        },
        {
          entries: allEntries,
          ...(diagnostics.boundaryId ? { boundaryId: diagnostics.boundaryId } : {}),
          windowInfo: winInfo,
        },
      );

      const toolView = factualContinuation
        ? (midView?.text ?? "<acm_view>\n</acm_view>").replace("\n</acm_view>", `\n${FACTUAL_RECALL_REMINDER}\n</acm_view>`)
        : midView?.text;
      if (!toolView) {
        stagedMidViews.delete(sm as object);
        return returnBase();
      }

      const targetTool = messages[midToolIdx] as { role: "toolResult"; content: unknown };
      const updatedTool = appendAcmViewToMessage(targetTool, toolView);
      if (updatedTool === targetTool) {
        stagedMidViews.delete(sm as object);
        return returnBase();
      }
      const targetToolEntryId = msgIdxToEntryId.get(midToolIdx);
      if (targetToolEntryId && typeof sm.appendCustomEntry === "function") {
        sm.appendCustomEntry(ACM_VIEW_SNAPSHOT_ENTRY_TYPE, {
          targetEntryId: targetToolEntryId,
          targetRole: "toolResult",
          viewText: toolView,
          sessionId,
          sourceEntryIds: midView?.sourceEntryIds ?? [],
        } satisfies AcmViewSnapshotData);
      }
      if (midView) stagedMidViews.set(sm as object, { staged: midView.staged, leafId: sm.getLeafId() });
      const projected = messages.slice();
      projected[midToolIdx] = updatedTool as unknown as AgentMessage;
      return { messages: projected as typeof event.messages };
    });

    pi.on("turn_end", (event, ctx) => {
      const sm = ctx.sessionManager as unknown as HostSessionManager;
      const state = getMetricState(sm as object);
      const aborted = Boolean((ctx as { signal?: AbortSignal }).signal?.aborted);
      const stagedRecord = stagedMidViews.get(sm as object);
      if (stagedRecord) stagedMidViews.delete(sm as object);

      // Consume the prior graft on the very next turn, even if that request has no usable measurement.
      const prevCommittedGraft = state.lastCommittedGraft;
      state.lastCommittedGraft = null;
      const pending = pendingGrafts.get(sm as object);
      const currentViewport =
        state.lastViewport &&
        state.lastViewport.runId === state.runId &&
        state.lastViewport.llmCallSeq === state.llmCallSeq
          ? state.lastViewport
          : null;
      const usage = event.outcome === "completed" && !aborted ? extractMessageUsage(event.message) : null;
      const graftingBatch = pending && pending.batchEntryId === event.messageEntryId;
      if (usage && (currentViewport || prevCommittedGraft || graftingBatch)) {
        const predicted = currentViewport?.totalTokens;
        const errorTokens = predicted !== undefined ? usage.inputTokens - predicted : undefined;
        const errorRatio =
          predicted !== undefined
            ? Math.round(((usage.inputTokens - predicted) / usage.inputTokens) * 10_000) / 10_000
            : undefined;
        const postGraftEst = prevCommittedGraft?.estimatedResultTokens;
        const postGraftErr = postGraftEst !== undefined ? usage.inputTokens - postGraftEst : undefined;
        const postGraftErrRatio =
          postGraftEst !== undefined
            ? Math.round(((usage.inputTokens - postGraftEst) / usage.inputTokens) * 10_000) / 10_000
            : undefined;

        emitMetric(
          ctx,
          sm,
          {
            event: "turn_calibration_check",
            turnOutcome: event.outcome,
            ...(predicted !== undefined ? { predictedTotalTokens: predicted } : {}),
            ...(currentViewport?.totalSource ? { predictedSource: currentViewport.totalSource } : {}),
            ...(currentViewport?.zone ? { predictedZone: currentViewport.zone } : {}),
            actualInputTokens: usage.inputTokens,
            ...(usage.cacheReadTokens !== undefined ? { actualCacheReadTokens: usage.cacheReadTokens } : {}),
            ...(usage.cacheWriteTokens !== undefined ? { actualCacheWriteTokens: usage.cacheWriteTokens } : {}),
            actualOutputTokens: usage.outputTokens,
            actualTotalTokens: usage.totalTokens,
            ...(errorTokens !== undefined ? { errorTokens } : {}),
            ...(errorRatio !== undefined ? { errorRatio } : {}),
            ...(prevCommittedGraft ? { postGraftSummaryEntryId: prevCommittedGraft.summaryEntryId } : {}),
            ...(postGraftEst !== undefined ? { postGraftEstimatedTokens: postGraftEst } : {}),
            ...(postGraftErr !== undefined ? { postGraftErrorTokens: postGraftErr } : {}),
            ...(postGraftErrRatio !== undefined ? { postGraftErrorRatio: postGraftErrRatio } : {}),
            acmToolsCalled: [...state.turnTools],
          },
          { batchEntryId: event.messageEntryId },
        );
      }

      let graftCommitted = false;
      let consumedBoundaryDrafts = false;
      if (pending) {
        pendingGrafts.delete(sm as object);
        const anyError = event.toolResults.some((r) => r.isError);
        const boundaryDrafts = Array.isArray(event.entries) ? event.entries : [];
        const baseOutcomeFields = {
          turnOutcome: event.outcome,
          anyToolError: anyError,
          aborted,
          boundaryDraftsCount: boundaryDrafts.length,
          rawTo: pending.rawTo,
          resolvedTarget: pending.prepared.targetDisplay,
          resolvedTargetId: pending.prepared.targetId,
          preserveVm: pending.preserveVm,
          estimatedResultTokens: pending.prepared.estimatedResultTokens,
        };

        if (event.outcome !== "completed") {
          emitMetric(
            ctx,
            sm,
            { event: "acm_graft_outcome", outcome: "dropped_outcome", ...baseOutcomeFields },
            { toolCallId: pending.toolCallId, batchEntryId: pending.batchEntryId },
          );
        } else if (aborted) {
          emitMetric(
            ctx,
            sm,
            { event: "acm_graft_outcome", outcome: "dropped_aborted", ...baseOutcomeFields },
            { toolCallId: pending.toolCallId, batchEntryId: pending.batchEntryId },
          );
        } else if (anyError) {
          emitMetric(
            ctx,
            sm,
            { event: "acm_graft_outcome", outcome: "dropped_error", ...baseOutcomeFields },
            { toolCallId: pending.toolCallId, batchEntryId: pending.batchEntryId },
          );
        } else if (event.messageEntryId !== pending.batchEntryId) {
          emitMetric(
            ctx,
            sm,
            { event: "acm_graft_outcome", outcome: "dropped_batch_mismatch", ...baseOutcomeFields },
            { toolCallId: pending.toolCallId, batchEntryId: pending.batchEntryId },
          );
        } else {
          const commitStartedAt = performance.now();
          let entries = sm.getEntries();
          let activeBranch = sm.getBranch();
          let index = buildHostSessionIndex(sm, entries, activeBranch);
          let boundaryBlocksGraft = false;
          if (boundaryDrafts.length > 0) {
            index.extensionUserIds = ambientJev.extensionUserIds(sm as object, index.sessionId);
            const exposedIds = collectGraftExposedIds(index, pending.prepared.targetId, pending.prepared.blocks);
            const canFlushAll = boundaryDrafts.every((d) => {
              if (d.type === "context_edit") {
                if (typeof d.targetId === "string" && exposedIds.has(d.targetId)) return false;
                return typeof sm.appendContextEdit === "function";
              }
              if (d.type === "custom") return typeof sm.appendCustomEntry === "function";
              // Model-visible custom_message drafts target the next LLM turn; flushing them onto
              // the departed branch before branching would strand them out of the active lineage.
              if (d.type === "custom_message") return false;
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
              index = buildHostSessionIndex(sm, entries, activeBranch);
            }
          }
          if (boundaryBlocksGraft) {
            emitMetric(
              ctx,
              sm,
              {
                event: "acm_graft_outcome",
                outcome: "dropped_boundary_drafts",
                consumedBoundaryDrafts: false,
                ...baseOutcomeFields,
              },
              { entries, index, toolCallId: pending.toolCallId, batchEntryId: pending.batchEntryId },
            );
          } else if (pending.prepared.targetId && index.hiddenIds.has(pending.prepared.targetId)) {
            emitMetric(
              ctx,
              sm,
              {
                event: "acm_graft_outcome",
                outcome: "dropped_target_hidden",
                consumedBoundaryDrafts,
                ...baseOutcomeFields,
              },
              { entries, index, toolCallId: pending.toolCallId, batchEntryId: pending.batchEntryId },
            );
          } else {
            const preCommitEntries = entries;
            const preCommitIndex = index;
            const preCommitLeafId = sm.getLeafId();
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
            const committedSummaryEntryId = sm.branchWithSummary(
              pending.prepared.targetId,
              plainSummary,
              details as unknown as Record<string, unknown>,
              true,
            );
            const postBarrierStats = appendPostBarrierEntries(sm, index, activeBranch, event);
            const commitMs = Math.round((performance.now() - commitStartedAt) * 100) / 100;
            graftCommitted = true;

            const postBarrierTokens = postBarrierStats.entriesForEstimate.reduce(
              (sum, entry) => sum + estimateEntryTokens(entry),
              0,
            );
            const departedStats = summarizeDepartedBranch(index, activeBranch, pending.prepared.targetId);
            const postCommitEntries = sm.getEntries();
            const committedSummaryLine =
              typeof committedSummaryEntryId === "string" && committedSummaryEntryId
                ? findLineNumber(postCommitEntries, committedSummaryEntryId)
                : null;
            const afterLeafId = sm.getLeafId();
            const afterLeafLine = findLineNumber(postCommitEntries, afterLeafId);

            if (typeof committedSummaryEntryId === "string" && committedSummaryEntryId) {
              state.lastCommittedGraft = {
                summaryEntryId: committedSummaryEntryId,
                summaryLine: committedSummaryLine,
                estimatedResultTokens: pending.prepared.estimatedResultTokens,
              };
            }

            emitMetric(
              ctx,
              sm,
              {
                event: "acm_graft_outcome",
                outcome: "committed",
                commitMs,
                consumedBoundaryDrafts,
                ...baseOutcomeFields,
                ...(typeof committedSummaryEntryId === "string" && committedSummaryEntryId
                  ? { committedSummaryEntryId }
                  : {}),
                committedSummaryLine,
                afterLeafId,
                afterLeafLine,
                originRef: origin ? `L${origin.line}` : null,
                handedOffPageIdsCount: handedOffPageIds.length,
                postBarrierCount: postBarrierStats.count,
                postBarrierOkCount: postBarrierStats.okCount,
                postBarrierErrorCount: postBarrierStats.errorCount,
                ...(postBarrierStats.count > 0 ? { postBarrierTokens } : {}),
                ...(postBarrierStats.entryIds.length > 0 ? { postBarrierEntryIds: postBarrierStats.entryIds } : {}),
                ...departedStats,
              },
              {
                entries: preCommitEntries,
                branch: activeBranch,
                index: preCommitIndex,
                leafId: preCommitLeafId,
                toolCallId: pending.toolCallId,
                batchEntryId: pending.batchEntryId,
              },
            );

            // Cancel stale background jobs from the departed branch and index the departed branch asynchronously.
            const persisted = isSessionPersisted(sm);
            abortActiveShadow(sm as object);
            ambientJev.cancelInFlight(sm as object, sm.getSessionId(), persisted);
            if (!disableTelemetry && preCommitLeafId) {
              const targetRawPath = pending.prepared.targetId
                ? getPathToEntry(preCommitIndex.byId, pending.prepared.targetId)
                : [];
              const targetView = createBranchIndexView(preCommitIndex, targetRawPath);
              const synthesis: string[] = [];
              const carried = new Map<string, Set<string>>();
              collectCarriedUserIdsInBlocks(targetView, pending.prepared.blocks, (entry, view) => {
                const line = view.lineById.get(entry.id);
                const txt = extractNodeText(entry, view.replacements).trim();
                if (line === undefined || !txt || isSyntheticUserPrompt(txt)) return;
                const ref = formatLine(line);
                const versions = carried.get(ref) ?? new Set<string>();
                versions.add(txt);
                carried.set(ref, versions);
              }, synthesis);
              const graftCarriedUserRefs = [...carried].flatMap(([ref, versions]) =>
                [...versions].map(preview => ({ ref, preview })));
              const synthesisOnlyText = synthesis.map(text => text.trim()).filter(Boolean).join("\n\n");
              ambientJev.scheduleDepartedBranchIndexing({
                smKey: sm as object,
                sm,
                ctx,
                sessionId: sm.getSessionId(),
                persisted,
                allEntries: postCommitEntries,
                departedTipId: preCommitLeafId,
                forkAncestorId: pending.prepared.targetId,
                headline: pending.prepared.headline,
                ...(synthesisOnlyText ? { graftCarriedSummary: synthesisOnlyText } : {}),
                ...(graftCarriedUserRefs.length > 0 ? { graftCarriedUserRefs } : {}),
              });
            }
          }
        }
      }

      if (stagedRecord) {
        const stagedMid = stagedRecord.staged;
        const canCommitMid = !graftCommitted && !disableTelemetry && event.outcome === "completed" && !aborted;
        if (canCommitMid) {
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
          emitMetric(
            ctx,
            sm,
            {
              event: "mid_turn_baseline_commit",
              committed: true,
              scopeKey: stagedMid.scopeKey,
              lastViewStepCount: stagedMid.lastViewStepCount,
              baselineTokens: stagedMid.baselineTokens,
              baselineSource: stagedMid.baselineSource,
              fogEmitted: stagedMid.fogEmitted,
              ...(stagedMid.checkpointEntryId !== undefined ? { checkpointEntryId: stagedMid.checkpointEntryId } : {}),
            },
            { batchEntryId: event.messageEntryId },
          );
        } else {
          const discardReason = graftCommitted
            ? "graft_committed"
            : disableTelemetry
              ? "disabled"
              : aborted
                ? "aborted"
                : "outcome_not_completed";
          emitMetric(
            ctx,
            sm,
            {
              event: "mid_turn_baseline_commit",
              committed: false,
              discardReason,
              scopeKey: stagedMid.scopeKey,
              lastViewStepCount: stagedMid.lastViewStepCount,
              baselineTokens: stagedMid.baselineTokens,
              baselineSource: stagedMid.baselineSource,
              fogEmitted: stagedMid.fogEmitted,
              ...(stagedMid.checkpointEntryId !== undefined ? { checkpointEntryId: stagedMid.checkpointEntryId } : {}),
            },
            { batchEntryId: event.messageEntryId },
          );
        }
      }

      // Pi retries and tool continuations reuse the prompt without another before_agent_start.
      if (aborted || graftCommitted || (event.outcome !== "error" && !event.toolResults.length)) {
        archiveHintCache.delete(sm as object);
      }
      state.turnTools = [];
      if (graftCommitted) return consumedBoundaryDrafts ? { entries: [] } : undefined;
      return undefined;
    });

    const flushAbandonedStaging = (cleanupEvent: string, ctx: ExtensionContext, sm: HostSessionManager): void => {
      const key = sm as object;
      const pending = pendingGrafts.get(key);
      if (pending) {
        pendingGrafts.delete(key);
        emitMetric(
          ctx,
          sm,
          {
            event: "acm_graft_outcome",
            outcome: "dropped_lifecycle_cleanup",
            cleanupEvent,
            rawTo: pending.rawTo,
            resolvedTarget: pending.prepared.targetDisplay,
            resolvedTargetId: pending.prepared.targetId,
            preserveVm: pending.preserveVm,
            estimatedResultTokens: pending.prepared.estimatedResultTokens,
          },
          { toolCallId: pending.toolCallId, batchEntryId: pending.batchEntryId },
        );
      }
      const staged = stagedMidViews.get(key);
      if (staged) {
        stagedMidViews.delete(key);
        emitMetric(ctx, sm, {
          event: "mid_turn_baseline_commit",
          committed: false,
          discardReason: "lifecycle_cleanup",
          cleanupEvent,
          scopeKey: staged.staged.scopeKey,
          lastViewStepCount: staged.staged.lastViewStepCount,
          baselineTokens: staged.staged.baselineTokens,
          baselineSource: staged.staged.baselineSource,
          fogEmitted: staged.staged.fogEmitted,
          ...(staged.staged.checkpointEntryId !== undefined
            ? { checkpointEntryId: staged.staged.checkpointEntryId }
            : {}),
        });
      }
    };

    const clearPendingState = (cleanupEvent: string, ctx: ExtensionContext): void => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const key = sm as object;
      flushAbandonedStaging(cleanupEvent, ctx, sm);
      midTurnBaselines.delete(key);
      bumpArchiveEpoch(key);
      archiveHintCache.delete(key);
      const state = metricStates.get(key);
      if (state) {
        state.runId = null;
        state.turnSeq = 0;
        state.llmCallSeq = 0;
        state.llmCallSeqAssignedInContext = false;
        state.turnTools = [];
        state.lastProjectionAnomalyKey = null;
        state.runSystemPromptOptions = null;
        state.pendingInputSource = null;
        state.queuedSources.steer.length = 0;
        state.queuedSources.followUp.length = 0;
        state.runRealUserTriggered = false;
        state.runLeafIdBeforeUser = null;
        state.runPromptUserId = null;
        state.lastCommittedGraft = null;
        if (cleanupEvent === "session_start" || cleanupEvent === "session_tree") {
          state.lastViewport = null;
        }
      }
    };

    pi.on("agent_end", (_e, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      flushAbandonedStaging("agent_end", ctx, sm);
    });
    pi.on("agent_settled", (event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      const prevState = sm ? metricStates.get(sm as object) : undefined;
      const wasRealUserTriggered = prevState?.runRealUserTriggered === true;
      const afterEntryId = prevState?.runLeafIdBeforeUser ?? null;
      clearPendingState("agent_settled", ctx);
      if (!sm || disableTelemetry) return;
      const aborted = Boolean((event as { aborted?: unknown } | undefined)?.aborted);
      if (aborted || !wasRealUserTriggered) return;
      ambientJev.scheduleTurnTagging({
        smKey: sm as object,
        sm,
        ctx,
        sessionId: sm.getSessionId(),
        persisted: isSessionPersisted(sm),
        allEntries: sm.getEntries(),
        activeBranch: sm.getBranch(),
        skipCurrentOpenTurn: false,
        afterEntryId,
      });
    });
    pi.on("session_start", (event, ctx) => {
      clearPendingState("session_start", ctx);
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const persisted = isSessionPersisted(sm);
      ambientJev.cancelInFlight(sm as object, sm.getSessionId(), persisted);
      void ambientJev.hydrateIfPersisted(sm as object, sm.getSessionId(), persisted);
      const ev = event as { reason?: unknown };
      emitMetric(ctx, sm, {
        event: "session_lifecycle",
        phase: "start",
        ...(typeof ev.reason === "string" ? { reason: ev.reason } : {}),
        configSnapshot: {
          disableTelemetry,
          fogRatio: telemetryCfg.fogRatio,
          redlineRatio: telemetryCfg.redlineRatio,
          stepRatio: telemetryCfg.stepRatio,
          maxStepTokens: telemetryCfg.maxStepTokens,
          minMidTurnSteps: resolveMidTurnStepBounds(telemetryCfg).minSteps,
          maxMidTurnSteps: resolveMidTurnStepBounds(telemetryCfg).maxSteps,
          archiveHintsEnabled: archiveHintsCfg.enabled,
          archiveHintsProvider: archiveHintsCfg.provider,
          archiveHintsModel: archiveHintsCfg.model,
          archiveHintsThreshold: archiveHintsCfg.threshold,
          archiveHintsTimeoutMs: archiveHintsCfg.timeoutMs,
          archiveHintsMaxHints: archiveHintsCfg.maxHints,
          archiveHintsMaxCandidates: archiveHintsCfg.maxCandidates,
        },
      });
    });
    pi.on("session_tree", (event, ctx) => {
      const treeSm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (treeSm) abortActiveShadow(treeSm as object);
      clearPendingState("session_tree", ctx);
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const ev = event as { oldLeafId?: string | null; newLeafId?: string | null; fromExtension?: boolean };
      const persisted = isSessionPersisted(sm);
      const entries = sm.getEntries();
      const idx = buildHostSessionIndex(sm, entries);
      const newPathIds = ev.newLeafId ? new Set(getPathToEntry(idx.byId, ev.newLeafId).map((e) => e.id)) : new Set<string>();
      const departedOldLeaf = Boolean(ev.oldLeafId && ev.oldLeafId !== ev.newLeafId && !newPathIds.has(ev.oldLeafId));
      if (departedOldLeaf) {
        ambientJev.cancelInFlight(sm as object, sm.getSessionId(), persisted);
      }
      if (!disableTelemetry && departedOldLeaf && ev.oldLeafId) {
        {
          // Find fork ancestor shared with newLeafId (if any) so indexing focuses on exclusive departed work.
          const oldPath = getPathToEntry(idx.byId, ev.oldLeafId);
          let forkAncestorId: string | null = null;
          for (let i = oldPath.length - 1; i >= 0; i--) {
            if (newPathIds.has(oldPath[i]!.id)) {
              forkAncestorId = oldPath[i]!.id;
              break;
            }
          }
          ambientJev.scheduleDepartedBranchIndexing({
            smKey: sm as object,
            sm,
            ctx,
            sessionId: sm.getSessionId(),
            persisted,
            allEntries: entries,
            departedTipId: ev.oldLeafId,
            forkAncestorId,
          });
        }
      }
      emitMetric(ctx, sm, {
        event: "session_lifecycle",
        phase: "tree",
        ...(ev.oldLeafId !== undefined ? { oldLeafId: ev.oldLeafId } : {}),
        ...(ev.newLeafId !== undefined ? { newLeafId: ev.newLeafId } : {}),
        ...(ev.fromExtension !== undefined ? { fromExtension: ev.fromExtension } : {}),
      });
    });
    pi.on("session_before_fork", (event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const ev = event as { entryId?: string; position?: "before" | "at" };
      emitMetric(ctx, sm, {
        event: "session_lifecycle",
        phase: "fork_before",
        ...(ev.entryId ? { forkEntryId: ev.entryId } : {}),
        ...(ev.position ? { forkPosition: ev.position } : {}),
      });
    });
    pi.on("session_shutdown", async (event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (sm) {
        abortActiveShadow(sm as object);
        clearPendingState("session_shutdown", ctx);
        const pendingShadow = activeShadowPromises.get(sm as object);
        if (pendingShadow) {
          activeShadowPromises.delete(sm as object);
          await pendingShadow.catch(() => undefined);
        }
        await ambientJev.shutdown(sm as object);
        const ev = event as { reason?: string; targetSessionFile?: string };
        emitMetric(ctx, sm, {
          event: "session_lifecycle",
          phase: "shutdown",
          ...(ev.reason ? { reason: ev.reason } : {}),
          ...(ev.targetSessionFile ? { targetSessionFile: ev.targetSessionFile } : {}),
        });
      }
      await metricsWriter.flush();
    });

    // Read-only host compaction observers (ultimate redline failure signal; never interfere with compaction).
    pi.on("session_before_compact", (event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return undefined;
      const state = getMetricState(sm as object);
      const ev = event as {
        reason: "manual" | "threshold" | "overflow";
        willRetry: boolean;
        preparation?: { tokensBefore?: number };
        branchEntries?: readonly unknown[];
      };
      emitMetric(ctx, sm, {
        event: "host_compaction",
        phase: "before",
        reason: ev.reason,
        willRetry: Boolean(ev.willRetry),
        ...(typeof ev.preparation?.tokensBefore === "number" ? { tokensBefore: ev.preparation.tokensBefore } : {}),
        ...(Array.isArray(ev.branchEntries) ? { branchEntriesCount: ev.branchEntries.length } : {}),
        ...(state.lastViewport ? { lastViewportZone: state.lastViewport.zone } : {}),
        ...(state.lastViewport ? { lastViewportTokens: state.lastViewport.totalTokens } : {}),
      });
      return undefined;
    });
    pi.on("session_compact", (event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const state = getMetricState(sm as object);
      const entries = sm.getEntries();
      const ev = event as {
        reason: "manual" | "threshold" | "overflow";
        willRetry: boolean;
        fromExtension?: boolean;
        compactionEntry?: { id?: string; tokensBefore?: number };
      };
      const compactionEntryId = ev.compactionEntry?.id;
      const compactionLine = compactionEntryId ? findLineNumber(entries, compactionEntryId) : null;
      emitMetric(
        ctx,
        sm,
        {
          event: "host_compaction",
          phase: "completed",
          reason: ev.reason,
          willRetry: Boolean(ev.willRetry),
          ...(ev.fromExtension !== undefined ? { fromExtension: ev.fromExtension } : {}),
          ...(typeof ev.compactionEntry?.tokensBefore === "number"
            ? { tokensBefore: ev.compactionEntry.tokensBefore }
            : {}),
          ...(state.lastViewport ? { lastViewportZone: state.lastViewport.zone } : {}),
          ...(state.lastViewport ? { lastViewportTokens: state.lastViewport.totalTokens } : {}),
          ...(compactionEntryId ? { compactionEntryId } : {}),
          compactionLine,
        },
        { entries },
      );
    });
    pi.on("session_compact_failed", (event, ctx) => {
      const sm = (ctx as unknown as { sessionManager?: HostSessionManager } | undefined)?.sessionManager;
      if (!sm) return;
      const state = getMetricState(sm as object);
      const ev = event as {
        reason: "manual" | "threshold" | "overflow";
        willRetry: boolean;
        fromExtension?: boolean;
        aborted?: boolean;
        errorMessage?: string;
      };
      emitMetric(ctx, sm, {
        event: "host_compaction",
        phase: "failed",
        reason: ev.reason,
        willRetry: Boolean(ev.willRetry),
        ...(ev.fromExtension !== undefined ? { fromExtension: ev.fromExtension } : {}),
        ...(ev.aborted !== undefined ? { aborted: ev.aborted } : {}),
        ...(state.lastViewport ? { lastViewportZone: state.lastViewport.zone } : {}),
        ...(state.lastViewport ? { lastViewportTokens: state.lastViewport.totalTokens } : {}),
        ...(ev.errorMessage ? { errorMessage: ev.errorMessage } : {}),
      });
    });
  };
}

const TRUSTED_QUERY_ARG_FIELDS: Record<"acm_tree" | "acm_path" | "acm_read" | "acm_search", ReadonlySet<string>> = {
  acm_tree: new Set<string>([]),
  acm_path: new Set<string>(["from", "view", "role", "offset", "includeText", "limit"]),
  acm_read: new Set<string>(["ref", "images", "offset", "limit", "lineNumbers", "charOffset", "maxChars"]),
  acm_search: new Set<string>(["pattern", "scope", "role", "regex", "literal", "ignoreCase", "caseSensitive", "limit"]),
};

function extractArgRejectionFieldNames(rawHostError: string): string[] {
  // Never persist host-echoed argument JSON (which may contain private search patterns/values).
  const headerOnly = rawHostError.split(/\r?\nReceived arguments:/i, 1)[0] ?? "";
  const fields: string[] = [];
  const seen = new Set<string>();
  for (const m of headerOnly.matchAll(/^\s*-\s*([A-Za-z_][A-Za-z0-9_.]*)\s*:/gm)) {
    const name = m[1]!;
    if (!seen.has(name)) {
      seen.add(name);
      fields.push(name);
    }
  }
  return fields;
}

const MAX_FALLBACK_TEXT_CHARS = 48_000;
const FALLBACK_TRUNC_SUFFIX = "\n… (truncated in text fallback; full structuredContent returned to JS)";
function formatBoundedFallbackText(res: unknown): string {
  const text = JSON.stringify(res, null, 2);
  if (text.length <= MAX_FALLBACK_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_FALLBACK_TEXT_CHARS - FALLBACK_TRUNC_SUFFIX.length)}${FALLBACK_TRUNC_SUFFIX}`;
}

export default createAcmExtension();