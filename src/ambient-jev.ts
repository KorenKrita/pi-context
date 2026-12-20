import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ClassifierAnswer, ClassifierQuestion, JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  collectBranchEdits,
  collectCarriedUserIdsInBlocks,
  matchingUserIds,
  visibleUserText,
  visitVisibleUsers,
  createBranchIndexView,
  dialogueSourceView,
  dialogueText,
  extractNodeContentBlocks,
  entryRole,
  extractNodeEffects,
  extractNodeText,
  formatLine,
  getPathToEntry,
  isContentBearingEntry,
  parseLineRef,
  previewText,
  sliceText,
  resolveDurableRefLine,
  sliceEffectiveBranch,
  type SessionIndex,
} from "./coords.js";
import {
  collectCarriedUserIdsInGraft,
  collectDroppedUserEntries,
  isGraftStagedToolResult,
  type AcmGraftDetails,
  type PreparedGraft,
} from "./graft.js";
import {
  clipFlex,
  DEFAULT_ARCHIVE_HINTS_CONFIG,
  estimateJevRequestTokens,
  isSyntheticUserPrompt,
  MAX_ESTIMATED_JEV_TOKENS,
  MAX_STATE_CHARS,
} from "./archive-hints.js";
import {
  isExcludedBashExecution,
  type OpenLedgerItem,
  type SafeAnchorRecommendation,
  type TurnTagSummary,
  type ViewportAmbientContext,
} from "./telemetry.js";

export type DepartedBranchStatus = "completed" | "paused_unfinished" | "dead_end_failed";

export const ACM_CUSTOM_RUN_START_ENTRY_TYPE = "acm_custom_run_start";

export interface DepartedBranchIndexEntry {
  tipId: string;
  editFingerprint: string;
  carriedRefDepIds?: string[];
  carriedRefFingerprint?: string;
  status?: DepartedBranchStatus;
  hasOpenAsk?: boolean;
  updatedAt: number;
}

export interface TurnTagRecord extends TurnTagSummary {
  entryId: string;
  sourceEntryIds?: string[];
  editFingerprint: string;
  ref: string;
  line: number;
  preview: string;
  /** Per-obligation resolution keys of the form `${entryId}:${kind}`. */
  resolvedItemKeys?: string[];
  /** Legacy bare entryId resolution list (retained only for schema tolerance; never clears all kinds). */
  resolvedItemIds?: string[];
  updatedAt: number;
}

export interface AmbientJevConfig {
  /** Enable background ambient Jev tagging, graft preflight gate, and departed-branch indexing (default true). */
  enabled?: boolean;
  /** Classifier provider id under Pi's modelRegistry (default "typesafe"). */
  provider?: string;
  /** Classifier model id under Pi's modelRegistry (default "jev-latest"). */
  model?: string;
  /** Timeout budget in ms for background tagging/indexing and graft preflight (default 3000). */
  timeoutMs?: number;
  /** Optional sidecar cache directory for persisted sessions (default ~/.pi/agent/acm/ambient; pass null to disable disk cache). */
  cacheDir?: string | null;
}

export const DEFAULT_AMBIENT_JEV_CONFIG: Required<Omit<AmbientJevConfig, "cacheDir">> & { cacheDir: string | null } = {
  enabled: true,
  provider: DEFAULT_ARCHIVE_HINTS_CONFIG.provider,
  model: DEFAULT_ARCHIVE_HINTS_CONFIG.model,
  timeoutMs: 3000,
  cacheDir: join(homedir(), ".pi", "agent", "acm", "ambient"),
};

export interface AmbientJevEvalDiag {
  trigger: "turn_tag" | "departed_branch";
  outcome: "tagged" | "indexed" | "skipped_disabled" | "skipped_cached" | "skipped_no_target" | "no_classifier" | "timeout" | "error" | "bad_response" | "aborted";
  elapsedMs: number;
  targetEntryId?: string;
  targetRef?: string;
  estJevTokens?: number;
  classifierProvider?: string;
  classifierModel?: string;
  stopReason?: string;
  turnOutcome?: Exclude<TurnTagSummary["outcome"], undefined>;
  pivotsFromPrev?: boolean;
  openedKind?: OpenLedgerItem["kind"];
  resolvedCount?: number;
  branchStatus?: DepartedBranchStatus;
  hasOpenAsk?: boolean;
  errorMessage?: string;
}

export interface GraftPreflightResult {
  allowed: boolean;
  code?: "DROPPED_OPEN_USER_THREAD" | "PREFER_SAFE_ANCHOR";
  message?: string;
  diagnostics: GraftPreflightDiagnostics;
}

export interface GraftPreflightDiagnostics {
  outcome:
    | "fast_pass"
    | "allowed"
    | "blocked_dropped_open"
    | "blocked_prefer_anchor"
    | "bypassed_redline"
    | "skipped_disabled"
    | "no_classifier"
    | "timeout"
    | "error"
    | "bad_response";
  elapsedMs: number;
  droppedUserCount: number;
  candidateDroppedRefs: string[];
  checkedSameThread: boolean;
  forceRoot: boolean;
  estJevTokens?: number;
  droppedHasOpenProb?: number;
  payloadCoversProb?: number;
  continuesAnchorProb?: number;
  recommendedAnchorRef?: string;
  classifierAuthMissing?: true;
  errorMessage?: string;
}

interface ClassifierRegistryLike {
  findOfType?: (type: "classifier", provider: string, id: string) => unknown;
  classify?: (
    model: unknown,
    context: { state: JsonObject; questions: Record<string, ClassifierQuestion> },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
    },
  ) => Promise<{
    stopReason?: string;
    model?: string;
    answers?: Record<string, ClassifierAnswer | undefined>;
    errorMessage?: string;
  }>;
}

interface PersistedAmbientPayload {
  version: 1;
  sessionId: string;
  turnTags: TurnTagRecord[];
  departedBranches: DepartedBranchIndexEntry[];
}

const MAX_PERSISTED_TURN_TAGS = 256;

// Adaptive descending budget ladders (near-full -> generous -> compact -> minimal).
// Each call site selects the first tier whose outbound payload fits within
// MAX_ESTIMATED_JEV_TOKENS (27,000) and MAX_STATE_CHARS (72,000).
const TURN_TAG_TIERS = [
  { prevUser: 2_000, user: 10_000, reply: 16_000, openItem: 800 },
  { prevUser: 1_200, user: 6_000, reply: 12_000, openItem: 500 },
  { prevUser: 400, user: 1_200, reply: 3_000, openItem: 240 },
  { prevUser: 200, user: 600, reply: 1_200, openItem: 120 },
] as const;

const PREFLIGHT_TIERS = [
  { synth: 12_000, carriedMax: 12, carriedChars: 2_000, dropMax: 10, dropUser: 2_000, dropReply: 6_000, dropNext: 600, anchorPreview: 400 },
  { synth: 8_000, carriedMax: 8, carriedChars: 1_200, dropMax: 8, dropUser: 1_200, dropReply: 3_000, dropNext: 400, anchorPreview: 300 },
  { synth: 4_000, carriedMax: 6, carriedChars: 400, dropMax: 6, dropUser: 500, dropReply: 1_200, dropNext: 200, anchorPreview: 160 },
  { synth: 2_000, carriedMax: 4, carriedChars: 200, dropMax: 6, dropUser: 240, dropReply: 500, dropNext: 120, anchorPreview: 100 },
] as const;

const DEPARTED_BRANCH_TIERS = [
  { headline: 400, userAsksMax: 8, userAskChars: 1_500, conclusion: 14_000, errorsMax: 5, errorChars: 500, carriedSummary: 8_000, carriedRefsMax: 10, carriedRefChars: 1_000 },
  { headline: 300, userAsksMax: 5, userAskChars: 1_000, conclusion: 8_000, errorsMax: 5, errorChars: 400, carriedSummary: 4_000, carriedRefsMax: 8, carriedRefChars: 600 },
  { headline: 160, userAsksMax: 3, userAskChars: 240, conclusion: 1_800, errorsMax: 3, errorChars: 160, carriedSummary: 400, carriedRefsMax: 6, carriedRefChars: 240 },
  { headline: 120, userAsksMax: 2, userAskChars: 160, conclusion: 800, errorsMax: 2, errorChars: 120, carriedSummary: 240, carriedRefsMax: 4, carriedRefChars: 160 },
] as const;

const MAX_PREFLIGHT_CARRIED = PREFLIGHT_TIERS[0].carriedMax;
const MAX_PERSISTED_DEPARTED = 128;
const SIDECAR_DEBOUNCE_MS = 250;

// Thresholds calibrated empirically against live jev-1.14.0
const PIVOT_THRESHOLD = 0.70;
const OUTCOME_THRESHOLD = 0.65;
const DEFER_THRESHOLD = 0.68;
const UNADDRESSED_THRESHOLD = 0.78;
const CONSTRAINT_THRESHOLD = 0.75;
const RESOLVE_OPEN_THRESHOLD = 0.68;
const RESOLVE_CONSTRAINT_THRESHOLD = 0.65;
const DROPPED_OPEN_THRESHOLD = 0.80;
const PAYLOAD_COVERS_FAIL_THRESHOLD = 0.40;
const MISSED_ITEM_THRESHOLD = 0.78;
const CONTINUES_ANCHOR_THRESHOLD = 0.75;
const BRANCH_STATUS_THRESHOLD = 0.55;
const BRANCH_OPEN_ASK_THRESHOLD = 0.70;

function clipText(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${sliceText(cleaned, 0, Math.max(1, maxChars - 1))}…`;
}



function fitsJevBudget(
  state: JsonObject,
  questions: Record<string, ClassifierQuestion>,
): { estTokens: number; fits: boolean } {
  const estTokens = estimateJevRequestTokens(state, questions);
  const fits = estTokens <= MAX_ESTIMATED_JEV_TOKENS && JSON.stringify(state).length <= MAX_STATE_CHARS;
  return { estTokens, fits };
}

function isInTurnAcmCustomMessage(e: SessionEntry): boolean {
  return e.type === "custom_message" && (e as { customType?: unknown }).customType === "acm:post_barrier";
}

function isAssistantToolUse(e: SessionEntry): boolean {
  if (e.type !== "message" || e.message.role !== "assistant") return false;
  const msg = e.message as { stopReason?: unknown; content?: unknown };
  if (msg.stopReason === "toolUse") return true;
  if (msg.stopReason === undefined && Array.isArray(msg.content)) {
    return msg.content.some(
      (part) => part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall",
    );
  }
  return false;
}

function isAssistantRunEnding(e: SessionEntry): boolean {
  if (e.type !== "message" || e.message.role !== "assistant") return false;
  return !isAssistantToolUse(e);
}

function isEffectiveAssistantRunEnding(
  e: SessionEntry,
  viewIndex: SessionIndex,
  activeIndex?: SessionIndex,
): boolean {
  if (!isAssistantRunEnding(e)) return false;
  const stopReason = (e as { message?: { stopReason?: unknown } }).message?.stopReason;
  const hidden = viewIndex.hiddenIds.has(e.id) || Boolean(activeIndex?.hiddenIds.has(e.id));
  // Pi auto-retry hides superseded error/aborted attempts via context_edit(null) before retrying in the same turn.
  if (hidden && (stopReason === "error" || stopReason === "aborted")) return false;
  return true;
}

type ActiveTailState =
  | { kind: "human"; userId: string; runEnded: boolean }
  | { kind: "custom_run" }
  | { kind: "non_human" }
  | { kind: "none" };

/**
 * Resolves the active human turn at the tail of `effective`, bridging mid-turn continuation
 * summaries (including synthesis-only hops) while stopping on new user turns or independent
 * post-run-end extension `custom_message` runs.
 */
function resolveActiveTurnAtTail(
  effective: readonly SessionEntry[],
  viewIndex: SessionIndex,
  rootIndex: SessionIndex,
  seenSummaries = new Set<string>(),
): ActiveTailState {
  let state: ActiveTailState = { kind: "none" };
  // Both boundaries replace the prior state. Expanding earlier summaries here would
  // recursively revisit their shared prefixes on every subsequent graft.
  const boundary = effective.findLastIndex(
    (e) =>
      (e.type === "message" && e.message.role === "user") ||
      (e.type === "branch_summary" && !viewIndex.hiddenIds.has(e.id) && !rootIndex.hiddenIds.has(e.id)),
  );
  for (let i = Math.max(0, boundary); i < effective.length; i++) {
    const e = effective[i]!;
    if (e.type === "message" && e.message.role === "user") {
      if (viewIndex.hiddenIds.has(e.id) || rootIndex.hiddenIds.has(e.id)) {
        state = { kind: "non_human" };
      } else {
        state = { kind: "human", userId: e.id, runEnded: false };
      }
      continue;
    }
    if (e.type === "branch_summary") {
      if (viewIndex.hiddenIds.has(e.id) || rootIndex.hiddenIds.has(e.id)) continue;
      if (seenSummaries.has(e.id)) {
        state = { kind: "non_human" };
        continue;
      }
      const fromId = (e as { fromId?: unknown }).fromId;
      if (typeof fromId !== "string" || !fromId || fromId === "root") {
        state = { kind: "non_human" };
        continue;
      }
      const fromPath = getPathToEntry(rootIndex.byId, fromId);
      if (fromPath.length === 0) {
        state = { kind: "non_human" };
        continue;
      }
      seenSummaries.add(e.id);
      let prev: ActiveTailState;
      try {
        const fromView = createBranchIndexView(rootIndex, fromPath);
        prev = resolveActiveTurnAtTail(sliceEffectiveBranch(fromPath), fromView, rootIndex, seenSummaries);
      } finally {
        seenSummaries.delete(e.id);
      }
      if (prev.kind === "human" && !viewIndex.hiddenIds.has(prev.userId) && !rootIndex.hiddenIds.has(prev.userId)) {
        state = { kind: "human", userId: prev.userId, runEnded: false };
      } else if (prev.kind === "custom_run") {
        state = { kind: "custom_run" };
      } else {
        state = { kind: "non_human" };
      }
      continue;
    }
    if (e.type === "custom_message") {
      if (!isInTurnAcmCustomMessage(e) && (state.kind === "none" || state.kind === "custom_run" || (state.kind === "human" && state.runEnded))) {
        state = { kind: "custom_run" };
      }
      continue;
    }
    if (state.kind === "human" && isEffectiveAssistantRunEnding(e, viewIndex, rootIndex)) {
      state = { kind: "human", userId: state.userId, runEnded: true };
    }
  }
  return state;
}

/**
 * Returns the active human turn user ID only when `summary` both continues that turn along its
 * source lineage (even across intermediate synthesis-only hops) AND carries that user ID verbatim.
 */
function resolveCarriedActiveUserId(
  summary: SessionEntry,
  viewIndex: SessionIndex,
  rootIndex: SessionIndex,
): string | null {
  if (summary.type !== "branch_summary" || viewIndex.hiddenIds.has(summary.id) || rootIndex.hiddenIds.has(summary.id)) {
    return null;
  }
  const tail = resolveActiveTurnAtTail([summary], viewIndex, rootIndex);
  if (tail.kind !== "human") return null;
  const carried = new Set<string>();
  collectCarriedUserIdsInGraft(viewIndex, summary, carried);
  return carried.has(tail.userId) && !viewIndex.hiddenIds.has(tail.userId) && !rootIndex.hiddenIds.has(tail.userId)
    ? tail.userId
    : null;
}

/**
 * Returns true when `summary` is a mid-turn continuation graft of `userEntryId` (even if
 * `summary` omitted `{ ref: "current_user" }` and wrote synthesis-only), meaning its departed
 * source path ends in `userEntryId`'s human turn without an intervening user turn or independent
 * extension run.
 */
function isSameTurnContinuationSummary(
  summary: SessionEntry,
  userEntryId: string,
  rootIndex: SessionIndex,
  seenSummaries = new Set<string>(),
): boolean {
  if (summary.type !== "branch_summary" || seenSummaries.has(summary.id)) return false;
  const fromId = (summary as { fromId?: unknown }).fromId;
  if (typeof fromId !== "string" || !fromId || fromId === "root") return false;
  const sourcePath = getPathToEntry(rootIndex.byId, fromId);
  if (sourcePath.length === 0) return false;
  seenSummaries.add(summary.id);
  try {
    const sourceView = createBranchIndexView(rootIndex, sourcePath);
    const tail = resolveActiveTurnAtTail(sliceEffectiveBranch(sourcePath), sourceView, rootIndex, seenSummaries);
    return tail.kind === "human" && tail.userId === userEntryId;
  } finally {
    seenSummaries.delete(summary.id);
  }
}

function scanTurnReply(
  path: readonly SessionEntry[],
  startIdx: number,
  viewIndex: SessionIndex,
  activeIndex: SessionIndex,
  continuationUserId?: string,
  seenDepartedSummaries = new Set<string>(),
  initialTurnEnded = false,
): string {
  let reply = "";
  let turnEnded = initialTurnEnded;
  for (let i = startIdx; i < path.length; i++) {
    const e = path[i]!;
    // Check turn boundaries BEFORE visibility filtering so a hidden user turn, independent custom run,
    // or hidden terminal reply never lets a subsequent turn or background run bleed into the prior turn.
    if (e.type === "message" && e.message.role === "user") {
      break;
    }
    if (e.type === "custom" && (e as { customType?: unknown }).customType === ACM_CUSTOM_RUN_START_ENTRY_TYPE) {
      break;
    }
    if (e.type === "branch_summary") {
      if (
        continuationUserId &&
        !viewIndex.hiddenIds.has(e.id) &&
        !activeIndex.hiddenIds.has(e.id) &&
        isSameTurnContinuationSummary(e, continuationUserId, activeIndex)
      ) {
        continue;
      }
      // When a later graft re-anchored on an anchor within this turn (either the carrying branch_summary
      // or a safe tool/assistant anchor reached in this turn), this turn's settled reply lives on that
      // subsequent summary's departed fromId lineage immediately after reAnchorId.
      const reAnchorId = i > 0 ? path[i - 1]?.id : undefined;
      if (
        !reply &&
        reAnchorId &&
        e.parentId === reAnchorId &&
        !seenDepartedSummaries.has(e.id) &&
        !viewIndex.hiddenIds.has(e.id) &&
        !activeIndex.hiddenIds.has(e.id)
      ) {
        const fromId = (e as { fromId?: unknown }).fromId;
        if (typeof fromId === "string" && fromId && fromId !== "root") {
          seenDepartedSummaries.add(e.id);
          const fromPath = getPathToEntry(activeIndex.byId, fromId);
          const fromAnchorIdx = fromPath.findIndex((x) => x.id === reAnchorId);
          if (fromAnchorIdx >= 0) {
            const fromView = createBranchIndexView(activeIndex, fromPath);
            const fromEffective = sliceEffectiveBranch(fromPath);
            const effAnchorIdx = fromEffective.findIndex((x) => x.id === reAnchorId);
            if (effAnchorIdx >= 0) {
              const departedReply = scanTurnReply(
                fromEffective,
                effAnchorIdx + 1,
                fromView,
                activeIndex,
                continuationUserId,
                seenDepartedSummaries,
                turnEnded,
              );
              if (departedReply) reply = departedReply;
            }
          }
        }
      }
      break;
    }
    if (e.type === "custom_message") {
      if (!isInTurnAcmCustomMessage(e) && turnEnded) break;
      continue;
    }
    const runEnding = isEffectiveAssistantRunEnding(e, viewIndex, activeIndex);
    if (runEnding) turnEnded = true;
    if (viewIndex.hiddenIds.has(e.id) || activeIndex.hiddenIds.has(e.id) || isExcludedBashExecution(e)) {
      continue;
    }
    if (entryRole(e) === "assistant") {
      const stopReason = (e as { message?: { stopReason?: unknown } }).message?.stopReason;
      if (stopReason === "error" || stopReason === "aborted" || !runEnding) continue;
      const reps = activeIndex.replacements.has(e.id) ? activeIndex.replacements : viewIndex.replacements;
      const t = extractAssistantText(e, reps).trim();
      if (t) reply = t;
    }
  }
  return reply;
}

function extractDroppedTurnReply(
  entryId: string,
  effective: readonly SessionEntry[],
  index: SessionIndex,
): string {
  const seenSummaries = new Set<string>();

  const searchPath = (path: readonly SessionEntry[], viewIndex: SessionIndex): string => {
    // Check carrying summaries newest-first so mid-turn grafts anchored on a same-turn ancestor (where entryId
    // is still physically on path) or repeated references (where an earlier summary still carries the reply)
    // resolve post-graft continuations and full source-branch replies before falling back to direct scan.
    for (let i = path.length - 1; i >= 0; i--) {
      const e = path[i]!;
      if (e.type !== "branch_summary" || viewIndex.hiddenIds.has(e.id) || index.hiddenIds.has(e.id)) continue;
      if (seenSummaries.has(e.id)) continue;
      const carried = new Set<string>();
      collectCarriedUserIdsInGraft(viewIndex, e, carried);
      if (!carried.has(entryId)) continue;
      seenSummaries.add(e.id);

      const fromId = (e as { fromId?: unknown }).fromId;
      if (typeof fromId === "string" && fromId && fromId !== "root") {
        const sourcePath = getPathToEntry(index.byId, fromId);
        if (sourcePath.length > 0) {
          const sourceView = createBranchIndexView(index, sourcePath);
          const sourceEffective = sliceEffectiveBranch(sourcePath);
          const tail = resolveActiveTurnAtTail(sourceEffective, sourceView, index);
          if (tail.kind === "human" && tail.userId === entryId) {
            const postGraftReply = scanTurnReply(path, i + 1, viewIndex, index, entryId);
            if (postGraftReply) return postGraftReply;
          }
          const found = searchPath(sourceEffective, sourceView);
          if (found) return found;
        }
      }
    }

    const pos = path.findIndex((e) => e.id === entryId);
    if (pos >= 0) {
      return scanTurnReply(path, pos + 1, viewIndex, index, entryId);
    }
    return "";
  };

  return searchPath(effective, index);
}

function readBoolProb(answers: Record<string, ClassifierAnswer | undefined>, key: string): number {
  const ans = answers[key];
  if (ans && ans.type === "bool" && typeof ans.probability === "number" && Number.isFinite(ans.probability)) {
    return ans.probability;
  }
  return 0;
}

function readChoiceWinner(
  answers: Record<string, ClassifierAnswer | undefined>,
  key: string,
): { choice: string; prob: number } | null {
  const ans = answers[key];
  if (!ans || ans.type !== "choice" || typeof ans.choice !== "string") return null;
  const prob =
    ans.probabilities && typeof ans.probabilities[ans.choice] === "number" && Number.isFinite(ans.probabilities[ans.choice])
      ? ans.probabilities[ans.choice]!
      : typeof ans.confidence === "number" && Number.isFinite(ans.confidence)
        ? ans.confidence
        : 0;
  return { choice: ans.choice, prob };
}

function resolveClassifier(
  ctx: ExtensionContext,
  provider: string,
  modelId: string,
): { registry: ClassifierRegistryLike; model: unknown } | { error?: string } {
  const registry = (ctx as { modelRegistry?: unknown }).modelRegistry as ClassifierRegistryLike | undefined;
  if (!registry || typeof registry.findOfType !== "function" || typeof registry.classify !== "function") {
    return {};
  }
  try {
    const model = registry.findOfType("classifier", provider, modelId);
    if (!model) return {};
    return { registry, model };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

async function runClassifierWithTimeout(
  registry: ClassifierRegistryLike,
  model: unknown,
  state: JsonObject,
  questions: Record<string, ClassifierQuestion>,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<
  | { ok: true; stopReason: string; answers: Record<string, ClassifierAnswer | undefined> }
  | { ok: false; kind: "timeout" | "aborted" | "error" | "bad_response"; errorMessage?: string; stopReason?: string }
> {
  if (externalSignal?.aborted) return { ok: false, kind: "aborted" };
  const ac = new AbortController();
  const onExternalAbort = () => ac.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;

  type RaceVal =
    | { kind: "timeout" }
    | { kind: "aborted" }
    | { kind: "error"; errorMessage: string }
    | { kind: "done"; stopReason: string; answers?: Record<string, ClassifierAnswer | undefined>; errorMessage?: string };

  const deadline = new Promise<RaceVal>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve({ kind: "timeout" });
    }, timeoutMs);
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  });

  const work = (async (): Promise<RaceVal> => {
    try {
      const res = await registry.classify!(model, { state, questions }, { signal: ac.signal, timeoutMs });
      if (externalSignal?.aborted) return { kind: "aborted" };
      return {
        kind: "done",
        stopReason: typeof res?.stopReason === "string" ? res.stopReason : "unknown",
        ...(res?.answers ? { answers: res.answers } : {}),
        ...(typeof res?.errorMessage === "string" ? { errorMessage: res.errorMessage } : {}),
      };
    } catch (err) {
      if (externalSignal?.aborted) return { kind: "aborted" };
      return { kind: "error", errorMessage: err instanceof Error ? err.message : String(err) };
    }
  })();

  try {
    const raced = await Promise.race([work, deadline]);
    if (raced.kind === "timeout") return { ok: false, kind: "timeout" };
    if (raced.kind === "aborted") return { ok: false, kind: "aborted" };
    if (raced.kind === "error") return { ok: false, kind: "error", errorMessage: raced.errorMessage };
    if (raced.stopReason !== "stop" || !raced.answers) {
      return {
        ok: false,
        kind: "bad_response",
        stopReason: raced.stopReason,
        ...(raced.errorMessage ? { errorMessage: raced.errorMessage } : {}),
      };
    }
    return { ok: true, stopReason: raced.stopReason, answers: raced.answers };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Deterministic fingerprint of context_edit visibility/replacements affecting a set of entry IDs.
 * Any redaction (`context_edit(null)`) or replacement touching the turn/branch invalidates its cache entry.
 */
function hashReplacementValue(value: unknown): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? "undefined";
  } catch {
    serialized = String(value);
  }
  return createHash("sha256").update(serialized).digest("hex").slice(0, 12);
}

export function computeEntriesEditFingerprint(
  branchIndex: SessionIndex,
  entryIds: readonly string[],
): string {
  const parts: string[] = [];
  for (const id of entryIds) {
    if (branchIndex.hiddenIds.has(id)) {
      parts.push(`H:${id}`);
    } else if (branchIndex.replacements.has(id)) {
      parts.push(`R:${id}:${hashReplacementValue(branchIndex.replacements.get(id))}`);
    }
  }
  if (parts.length === 0) return "clean";
  parts.sort();
  return parts.join(",");
}

function collectRawCarriedRefIdsInGraft(
  index: SessionIndex,
  graftEntry: SessionEntry,
  out: Set<string>,
  visited = new Set<string>(),
): void {
  if (visited.has(graftEntry.id)) return;
  visited.add(graftEntry.id);
  if (graftEntry.type !== "branch_summary") return;
  const details = (graftEntry as { details?: unknown }).details as
    | {
        kind?: unknown;
        blocks?: Array<{
          kind?: string;
          ref?: { sessionId?: string; entryId?: string };
          refs?: Array<{ sessionId?: string; entryId?: string }>;
        }>;
      }
    | undefined;
  if (!details || details.kind !== "acm_graft" || !Array.isArray(details.blocks)) return;
  const visitRef = (ref?: { sessionId?: string; entryId?: string }) => {
    if (!ref || typeof ref.entryId !== "string") return;
    if (ref.sessionId && ref.sessionId !== index.sessionId) return;
    const target = index.byId.get(ref.entryId);
    if (!target) return;
    if (target.type === "message" && target.message.role === "user") {
      out.add(target.id);
    } else if (target.type === "branch_summary") {
      out.add(target.id);
      collectRawCarriedRefIdsInGraft(index, target, out, visited);
    }
  };
  for (const block of details.blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.kind === "verbatim" && block.ref) visitRef(block.ref);
    else if (block.kind === "verbatim_range" && Array.isArray(block.refs)) {
      for (const r of block.refs) visitRef(r);
    }
  }
}

function computeDepartedBranchFingerprint(
  branchView: SessionIndex,
  path: readonly SessionEntry[],
): string {
  const depIds = new Set<string>();
  for (const e of path) {
    depIds.add(e.id);
    if (e.type === "branch_summary") {
      collectRawCarriedRefIdsInGraft(branchView, e, depIds);
    }
  }
  return computeEntriesEditFingerprint(branchView, [...depIds]);
}

function isTurnTagValidForIndex(
  rec: TurnTagRecord,
  index: SessionIndex,
  directEffectiveIds?: ReadonlySet<string>,
  requireDirectFullSource = false,
): boolean {
  if (index.hiddenIds.has(rec.entryId)) return false;
  if (!Array.isArray(rec.sourceEntryIds) || rec.sourceEntryIds.length === 0) return false;
  if (directEffectiveIds) {
    const isDirect = directEffectiveIds.has(rec.entryId);
    if (isDirect) {
      if (!rec.sourceEntryIds.every((id) => directEffectiveIds.has(id))) return false;
    } else if (requireDirectFullSource) {
      // Graft-carried turn: rec.entryId lives via a carrying branch_summary rather than directly on effectiveBranch.
      // Valid as full-source live only when every non-entryId source node (summary + turn replies) is live on this branch.
      const liveSources = rec.sourceEntryIds.filter((id) => id !== rec.entryId);
      if (liveSources.length === 0 || !liveSources.every((id) => directEffectiveIds.has(id))) return false;
    }
  }
  return computeEntriesEditFingerprint(index, rec.sourceEntryIds) === rec.editFingerprint;
}

/**
 * Verifies that a graft-carried turn's settled tag (completed or chat_or_ack with zero open kinds)
 * actually derives its visible settlement evidence from the carrying summary's fromId source lineage
 * (not from an unrelated sibling branch left behind after /tree rollback).
 */
function isCarriedTurnTagSettledOnSource(
  rec: TurnTagRecord,
  effectiveBranch: readonly SessionEntry[],
  index: SessionIndex,
): boolean {
  if (rec.outcome !== "completed" && rec.outcome !== "chat_or_ack") return false;
  if (extractOpenKinds(rec).length > 0) return false;
  if (!isTurnTagValidForIndex(rec, index)) return false;

  const sourceIds = rec.sourceEntryIds;
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) return false;
  const evidenceIds = sourceIds.filter((id) => id !== rec.entryId);
  if (evidenceIds.length === 0) return false;

  const seenSummaries = new Set<string>();
  const hasVisibleEvidenceOnSource = (path: readonly SessionEntry[], viewIndex: SessionIndex): boolean => {
    for (let i = path.length - 1; i >= 0; i--) {
      const e = path[i]!;
      if (e.type !== "branch_summary" || viewIndex.hiddenIds.has(e.id) || index.hiddenIds.has(e.id)) continue;
      if (seenSummaries.has(e.id)) continue;
      const carried = new Set<string>();
      collectCarriedUserIdsInGraft(viewIndex, e, carried);
      if (!carried.has(rec.entryId)) continue;
      seenSummaries.add(e.id);

      const fromId = (e as { fromId?: unknown }).fromId;
      if (typeof fromId !== "string" || !fromId || fromId === "root") continue;
      const sourcePath = getPathToEntry(index.byId, fromId);
      if (sourcePath.length === 0) continue;
      const sourceView = createBranchIndexView(index, sourcePath);
      const sourceEffective = sliceEffectiveBranch(sourcePath);
      const visibleSourceIds = new Set<string>();
      for (const se of sourceEffective) {
        if (!sourceView.hiddenIds.has(se.id) && !index.hiddenIds.has(se.id)) {
          visibleSourceIds.add(se.id);
        }
      }
      // Entries already hidden in both current and source views (e.g. Pi auto-retry hidden failures)
      // stay in editFingerprint but are not required to be visible settlement evidence.
      const requiredEvidenceIds = evidenceIds.filter(
        (id) => !(index.hiddenIds.has(id) && sourceView.hiddenIds.has(id)),
      );
      if (requiredEvidenceIds.length > 0 && requiredEvidenceIds.every((id) => visibleSourceIds.has(id))) {
        return true;
      }
      if (hasVisibleEvidenceOnSource(sourceEffective, sourceView)) {
        return true;
      }
    }
    return false;
  };

  return hasVisibleEvidenceOnSource(effectiveBranch, index);
}

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val) ?? "undefined";
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(val as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function exactToolOperationKey(toolName: string, args: unknown): string {
  return `${toolName}:${canonicalJson(args ?? {})}`;
}

interface TrackedToolError<T> {
  batchIdx: number;
  key: string | null;
  payload: T;
}

function createToolErrorTracker<T>() {
  let batchIdx = 0;
  const callMetaById = new Map<string, { batchIdx: number; key: string }>();
  let unresolved: Array<TrackedToolError<T>> = [];

  return {
    recordAssistantEntry(entry: SessionEntry, replacements: ReadonlyMap<string, unknown>): void {
      const content = replacements.has(entry.id)
        ? replacements.get(entry.id)
        : (entry as { message?: { content?: unknown } }).message?.content;
      if (!Array.isArray(content)) return;
      const calls = content.filter(
        (p): p is { type: "toolCall"; id?: unknown; name?: unknown; arguments?: unknown } =>
          Boolean(p && typeof p === "object" && (p as { type?: unknown }).type === "toolCall"),
      );
      if (calls.length === 0) return;
      batchIdx++;
      for (const c of calls) {
        if (typeof c.id === "string" && typeof c.name === "string") {
          callMetaById.set(c.id, { batchIdx, key: exactToolOperationKey(c.name, c.arguments) });
        }
      }
    },
    recordToolResult(
      entry: SessionEntry,
      replacements: ReadonlyMap<string, unknown>,
      onErrorPayload: () => T | null,
    ): void {
      const msg = (
        entry as {
          message?: {
            toolCallId?: unknown;
            toolName?: unknown;
            isError?: unknown;
            details?: { postBarrier?: { tool?: unknown; hasContent?: unknown } };
          };
        }
      ).message;
      const meta = typeof msg?.toolCallId === "string" ? callMetaById.get(msg.toolCallId) : undefined;
      const opKey = meta?.key ?? null;
      const resultBatchIdx = meta?.batchIdx ?? batchIdx;
      if (msg?.isError === true) {
        const payload = onErrorPayload();
        if (payload !== null) unresolved.push({ batchIdx: resultBatchIdx, key: opKey, payload });
        return;
      }
      const isPureGraftBarrier =
        msg?.toolName === "acm_graft" ||
        isGraftStagedToolResult(entry, replacements) ||
        (msg?.details?.postBarrier?.tool === "acm_graft" && msg?.details?.postBarrier?.hasContent === false);
      // Only a subsequent batch with a verified identical toolCall (name + args) clears an earlier failure.
      if (!isPureGraftBarrier && opKey !== null) {
        unresolved = unresolved.filter(
          (err) => !(err.key !== null && err.key === opKey && err.batchIdx < resultBatchIdx),
        );
      }
    },
    getUnresolved(): ReadonlyArray<TrackedToolError<T>> {
      return unresolved;
    },
  };
}

function sanitizeSessionIdForFile(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 128);
  return safe.length > 0 ? safe : "session";
}

function extractAssistantText(entry: SessionEntry, replacements: ReadonlyMap<string, unknown>): string {
  if (entry.type !== "message" || entry.message.role !== "assistant") return "";
  const raw = replacements.has(entry.id) ? replacements.get(entry.id) : entry.message.content;
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const chunks: string[] = [];
  for (const part of raw) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      chunks.push((part as { text: string }).text);
    }
  }
  return chunks.join("\n");
}

function isGitCommitCmd(cmd: string): boolean {
  return /(?:^|\s)git(?:\s+[^\n|;&]+)?\s+commit(?:\s|$)/.test(cmd);
}

interface ExtractedSettledTurn {
  entryId: string;
  anchorId: string;
  sourceEntryIds: string[];
  ref: string;
  line: number;
  editFingerprint: string;
  prevUserAsk?: string;
  userAsk: string;
  assistantReply: string;
  effectsSummary: string;
  priorBranchSlice: SessionEntry[];
}

function extractLatestSettledHumanTurn(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  skipCurrentOpenTurn = false,
  afterEntryId?: string | null,
  targetTurn?: { entryId: string; anchorId: string },
): ExtractedSettledTurn | null {
  const effective = sliceEffectiveBranch(activeBranch);
  if (effective.length === 0) return null;

  // Locate human user turns (direct messages OR active user turns carried verbatim by a branch_summary)
  const userPositions: Array<{ idx: number; entry: SessionEntry; text: string; isGrafted: boolean; summaryId?: string }> = [];
  for (let i = 0; i < effective.length; i++) {
    const e = effective[i]!;
    if (index.hiddenIds.has(e.id)) continue;
    if (e.type === "message" && e.message.role === "user") {
      const rawText = extractNodeText(e, index.replacements);
      if (!rawText.trim() || isSyntheticUserPrompt(rawText)) continue;
      userPositions.push({ idx: i, entry: e, text: rawText, isGrafted: false });
      continue;
    }
    if (e.type === "branch_summary") {
      const prev = userPositions[userPositions.length - 1];
      if (prev && isSameTurnContinuationSummary(e, prev.entry.id, index)) {
        // Mid-turn continuation of the same human turn; do not split into a second turn.
        continue;
      }
      const carriedUid = resolveCarriedActiveUserId(e, index, index);
      if (!carriedUid || index.hiddenIds.has(carriedUid)) continue;
      const uEntry = index.byId.get(carriedUid);
      if (!uEntry || uEntry.type !== "message" || uEntry.message.role !== "user") continue;
      const rawText = visibleUserText(index, [e]).get(carriedUid) ?? "";
      if (!rawText.trim() || isSyntheticUserPrompt(rawText)) continue;
      userPositions.push({ idx: i, entry: uEntry, text: rawText, isGrafted: true, summaryId: e.id });
    }
  }
  if (userPositions.length === 0) return null;

  let targetPosIdx: number;
  if (targetTurn) {
    targetPosIdx = userPositions.findIndex(
      (p) => p.entry.id === targetTurn.entryId && (p.isGrafted ? p.summaryId : p.entry.id) === targetTurn.anchorId,
    );
  } else {
    targetPosIdx = skipCurrentOpenTurn ? userPositions.length - 2 : userPositions.length - 1;
  }
  if (targetPosIdx < 0) return null;

  const target = userPositions[targetPosIdx]!;
  const anchorId = target.isGrafted ? target.summaryId! : target.entry.id;
  let nextTurnBoundaryIdx = effective.length;
  let turnEnded = false;
  for (let i = target.idx + 1; i < effective.length; i++) {
    const e = effective[i]!;
    // Check user boundary BEFORE hiddenIds so a hidden user turn cannot bleed its reply into the prior turn.
    if (e.type === "message" && e.message.role === "user") {
      nextTurnBoundaryIdx = i;
      break;
    }
    if (e.type === "custom_message") {
      // Allow pre-reply custom_message (e.g. acm:post_barrier or host auxiliary context), stop after run end.
      if (!isInTurnAcmCustomMessage(e) && turnEnded) {
        nextTurnBoundaryIdx = i;
        break;
      }
      continue;
    }
    const runEnding = isEffectiveAssistantRunEnding(e, index);
    if (runEnding) turnEnded = true;
    if (index.hiddenIds.has(e.id)) continue;
    if (e.type === "branch_summary") {
      if (isSameTurnContinuationSummary(e, target.entry.id, index)) continue;
      nextTurnBoundaryIdx = i;
      break;
    }
  }

  if (!targetTurn && afterEntryId !== undefined && afterEntryId !== null) {
    const afterRawIdx = activeBranch.findIndex((e) => e.id === afterEntryId);
    if (afterRawIdx >= 0) {
      const targetRawIdx = activeBranch.findIndex((e) => e.id === anchorId);
      if (targetRawIdx <= afterRawIdx) return null;
    } else {
      let lastSummaryIdx = -1;
      for (let i = effective.length - 1; i >= 0; i--) {
        if (effective[i]!.type === "branch_summary") {
          lastSummaryIdx = i;
          break;
        }
      }
      if (nextTurnBoundaryIdx <= lastSummaryIdx) return null;
    }
  }

  const turnEntries = effective.slice(target.idx, nextTurnBoundaryIdx);

  // Require at least one non-aborted/non-error/non-toolUse terminal assistant text reply in this turn
  let replyText = "";
  let writes = 0;
  let commits = 0;
  const errTracker = createToolErrorTracker<true>();
  const turnEntryIds: string[] = target.isGrafted ? [target.entry.id] : [];

  for (const e of turnEntries) {
    turnEntryIds.push(e.id);
    if (index.hiddenIds.has(e.id) || isExcludedBashExecution(e)) continue;
    const role = entryRole(e);
    if (role === "assistant") {
      errTracker.recordAssistantEntry(e, index.replacements);
      const stopReason = (e as { message?: { stopReason?: unknown } }).message?.stopReason;
      if (stopReason === "error" || stopReason === "aborted" || isAssistantToolUse(e)) continue;
      const t = extractAssistantText(e, index.replacements).trim();
      if (t) replyText = t;
    } else if (role === "toolResult") {
      errTracker.recordToolResult(e, index.replacements, () => true);
    }
    const eff = extractNodeEffects(e);
    if (eff) {
      writes += eff.writes?.length ?? 0;
      for (const c of eff.commands ?? []) {
        if (typeof c.cmd === "string" && c.exitCode === 0 && isGitCommitCmd(c.cmd)) commits++;
      }
    }
  }

  if (!replyText) return null;
  const line = index.lineById.get(target.entry.id);
  if (line === undefined) return null;

  const prevUser = targetPosIdx > 0 ? userPositions[targetPosIdx - 1] : undefined;
  const effectsSummary = `${writes} writes, ${commits} commits, ${errTracker.getUnresolved().length} unresolved errors`;
  const editFingerprint = computeEntriesEditFingerprint(index, turnEntryIds);

  return {
    entryId: target.entry.id,
    anchorId,
    sourceEntryIds: turnEntryIds,
    ref: formatLine(line),
    line,
    editFingerprint,
    ...(prevUser ? { prevUserAsk: prevUser.text } : {}),
    userAsk: target.text,
    assistantReply: replyText,
    effectsSummary,
    priorBranchSlice: effective.slice(0, target.idx),
  };
}

// Only the tagged user's final answer can prove a resolution. Omitted tool traffic
// must still form complete, successful batches in the original turn.
function resolutionReply(rec: TurnTagRecord, index: SessionIndex): SessionEntry | undefined {
  const ids = rec.sourceEntryIds;
  if (!Array.isArray(ids) || ids[0] !== rec.entryId || rec.editFingerprint !== "clean") return;
  const user = index.byId.get(rec.entryId);
  if (user?.type !== "message" || user.message.role !== "user" ||
      !extractNodeContentBlocks(user, index.replacements, false).some(p => p.type === "text")) return;
  const pending = new Map<string, string>();
  let reply: SessionEntry | undefined;
  for (const id of ids.slice(1)) {
    const entry = index.byId.get(id);
    if (!entry || entry.type === "branch_summary" || entry.type === "compaction") return;
    if (entry.type !== "message") continue;
    if (reply) return;
    const msg = entry.message;
    if (msg.role === "toolResult") {
      if (msg.isError !== false || pending.get(msg.toolCallId) !== msg.toolName || !pending.delete(msg.toolCallId)) return;
      continue;
    }
    if (msg.role !== "assistant" || pending.size || !Array.isArray(msg.content)) return;
    const calls = msg.content.filter(p => p.type === "toolCall");
    if (msg.stopReason === "toolUse") {
      if (!calls.length) return;
      for (const call of calls) {
        if (!call.id || !call.name || pending.has(call.id)) return;
        pending.set(call.id, call.name);
      }
    } else {
      if (calls.length || msg.stopReason !== "stop" || !extractAssistantText(entry, index.replacements).trim()) return;
      reply = entry;
    }
  }
  return reply;
}

// A quote can prove an existing resolution, never import the resolving turn's tasks or permissions.
function collectQuotedResolutions(
  index: SessionIndex,
  effective: readonly SessionEntry[],
  candidates: ReadonlyMap<string, TurnTagRecord>,
  validTags: ReadonlyMap<string, TurnTagRecord>,
  directIds: ReadonlySet<string>,
  resolvedKeys: Set<string>,
  proofOnly?: Set<string>,
): void {
  const replies = new Map<string, string>();
  for (const [uid, rec] of candidates) {
    const reply = resolutionReply(rec, index);
    if (reply && isTurnTagValidForIndex(rec, index)) replies.set(uid, reply.id);
  }
  if (!replies.size) return;
  const conflicts = new Set<string>();
  const proven = new Map<string, string[]>();
  const visiting = new Set<string>();
  const edits = new Set<string>();
  const changed = (rec: TurnTagRecord) => rec.sourceEntryIds!.some(id => edits.has(id));
  // Proof only accepts unchanged text. Check each quote's local edits without copying
  // unrelated archived edits into a new SessionIndex at every dialogue hop.
  const layers: ReturnType<typeof collectBranchEdits>[] = [];
  const replaced = (id: string) => index.replacements.has(id) || layers.some(layer => layer.replacements.has(id));
  const inspect = (summary: SessionEntry, dialogue: boolean, lineage: boolean) => {
    if (summary.type !== "branch_summary" || visiting.has(summary.id) || index.hiddenIds.has(summary.id) || replaced(summary.id)) return;
    const d = summary.details as Partial<AcmGraftDetails> | undefined;
    if (d?.kind !== "acm_graft" || !Array.isArray(d.blocks)) return;
    const quoted = new Set<string>();
    const users = new Set<string>();
    let origin: { source: SessionIndex; branch: SessionEntry[]; positions: Map<string, number> } | undefined;
    const getOrigin = () => {
      if (!origin) {
        const path = getPathToEntry(index.byId, summary.fromId);
        const branch = sliceEffectiveBranch(path);
        origin = { source: createBranchIndexView(index, path), branch, positions: new Map(branch.map((e, i) => [e.id, i])) };
      }
      return origin;
    };
    visiting.add(summary.id);
    for (const block of d.blocks) {
      if (!block || (block.kind !== "verbatim" && block.kind !== "verbatim_range")) continue;
      const range = block.kind === "verbatim_range";
      if (range && !Array.isArray(block.refs)) continue;
      const sourceId = range && block.source?.sessionId === index.sessionId ? block.source.entryId : undefined;
      if (sourceId) layers.push(collectBranchEdits(getPathToEntry(index.byId, sourceId)));
      const inDialogue = dialogue || (range && block.view === "dialogue");
      for (const ref of range ? block.refs : [block.ref]) {
        if (!resolveDurableRefLine(ref, index) || layers.some(layer => layer.hiddenIds.has(ref.entryId))) continue;
        const entry = index.byId.get(ref.entryId)!;
        if (entry.type === "branch_summary") {
          // Follow only the intervening source suffix, not every shared prefix at every hop.
          let cursor = index.byId.get(summary.fromId);
          const added: string[] = [];
          let crossedCompaction = false;
          while (cursor && cursor !== entry) {
            if (cursor.type === "compaction") crossedCompaction = true;
            if (cursor.type === "context_edit" && !edits.has(cursor.targetId)) {
              edits.add(cursor.targetId);
              added.push(cursor.targetId);
            }
            if (!cursor.parentId || index.lineById.get(cursor.parentId)! >= index.lineById.get(cursor.id)!) break;
            cursor = index.byId.get(cursor.parentId);
          }
          const inherited = cursor === entry && (!crossedCompaction || getOrigin().positions.has(entry.id));
          inspect(entry, inDialogue, lineage && inherited && !edits.has(entry.id));
          for (const id of added) edits.delete(id);
          continue;
        }
        if (inDialogue && dialogueText(entry, index)?.role !== entryRole(entry)) continue;
        if (replies.has(entry.id)) {
          if (replaced(entry.id)) conflicts.add(entry.id);
          users.add(entry.id);
        }
        if (isAssistantRunEnding(entry)) {
          let parent = entry.parentId ? index.byId.get(entry.parentId) : undefined;
          while (parent && parent.type !== "branch_summary" && entryRole(parent) !== "user") {
            if (parent.type === "custom" && parent.customType === ACM_CUSTOM_RUN_START_ENTRY_TYPE) break;
            const next = parent.parentId ? index.byId.get(parent.parentId) : undefined;
            if (!next || index.lineById.get(next.id)! >= index.lineById.get(parent.id)!) break;
            parent = next;
          }
          if (parent && replies.has(parent.id) && (replies.get(parent.id) !== entry.id || replaced(entry.id))) conflicts.add(parent.id);
        }
        if (!replaced(entry.id)) quoted.add(entry.id);
      }
      if (sourceId) layers.pop();
    }
    visiting.delete(summary.id);
    // Do not stitch together fragments from sibling quotes or an unrelated /tree branch.
    if (!lineage) return;
    for (const uid of users) {
      if (!quoted.has(uid) || !quoted.has(replies.get(uid)!)) continue;
      const rec = candidates.get(uid)!;
      const ids = rec.sourceEntryIds!;
      if (changed(rec)) continue;
      const { source, branch, positions } = getOrigin();
      const start = positions.get(uid);
      if (start === undefined || !ids.every((id, i) => branch[start + i]?.id === id) || !isTurnTagValidForIndex(rec, source)) continue;
      for (let i = start + ids.length; i < branch.length; i++) {
        const entry = branch[i]!;
        if (entryRole(entry) === "user" || entry.type === "branch_summary" ||
            (entry.type === "custom_message" && !isInTurnAcmCustomMessage(entry))) break;
        if (isAssistantRunEnding(entry)) conflicts.add(uid);
      }
      for (const key of rec.resolvedItemKeys ?? []) {
        if (typeof key !== "string" || resolvedKeys.has(key)) continue;
        const split = key.lastIndexOf(":");
        const kind = key.slice(split + 1);
        if (kind !== "deferred" && kind !== "unaddressed") continue;
        const opened = validTags.get(key.slice(0, split));
        if (!opened || opened.editFingerprint !== "clean" ||
            changed(opened) || !isTurnTagValidForIndex(opened, source)) continue;
        // A current_user graft owns the turn via its summary and reply, not the archived user node.
        const sources = opened.sourceEntryIds!.filter(id => id !== opened.entryId || directIds.has(id));
        if (!sources.every(id => (positions.get(id) ?? Infinity) < start)) continue;
        const keys = proven.get(uid) ?? [];
        keys.push(key);
        proven.set(uid, keys);
      }
    }
  };
  for (const e of effective) if (e.type === "branch_summary") inspect(e, false, true);
  for (const [uid, keys] of proven) {
    if (conflicts.has(uid)) continue;
    if (!directIds.has(uid)) proofOnly?.add(uid);
    for (const key of keys) resolvedKeys.add(key);
  }
}

function openItemKey(entryId: string, kind: OpenLedgerItem["kind"]): string {
  return `${entryId}:${kind}`;
}

function extractOpenKinds(tag: TurnTagSummary): OpenLedgerItem["kind"][] {
  const kinds: OpenLedgerItem["kind"][] = [];
  if (tag.defersFutureTopic) kinds.push("deferred");
  if (tag.leavesUnaddressedAsk) kinds.push("unaddressed");
  if (tag.setsStandingConstraint) kinds.push("constraint");
  return kinds;
}

function primaryOpenKind(tag: TurnTagSummary): OpenLedgerItem["kind"] | null {
  return extractOpenKinds(tag)[0] ?? null;
}

interface SessionAmbientState {
  sessionId: string;
  persisted: boolean;
  loadedFromDisk: boolean;
  epoch: number;
  inFlightAbort: AbortController | null;
  inFlightPromise: Promise<void> | null;
  pendingJobs: Array<() => Promise<void>>;
  turnTags: Map<string, TurnTagRecord>;
  departedBranches: Map<string, DepartedBranchIndexEntry>;
  slot2ByBoundary: Map<string, string | null>;
  extensionUserIds: Set<string>;
  saveTimer: ReturnType<typeof setTimeout> | null;
  dirty: boolean;
}

/**
 * Coordinates background ambient Jev tagging (Call Site A), synchronous/on-demand graft preflight
 * gating (Call Site B), and background departed-branch indexing (Call Site C).
 *
 * Strictly zero .jsonl mutation: state lives in memory with optional debounced atomic sidecar
 * persistence for persisted sessions, invalidated by context_edit fingerprints.
 */
export class AmbientJevCoordinator {
  private readonly cfg: Required<Omit<AmbientJevConfig, "cacheDir">> & { cacheDir: string | null };
  private readonly states = new WeakMap<object, SessionAmbientState>();
  private readonly onEvalDiag: ((ctx: ExtensionContext, sm: unknown, diag: AmbientJevEvalDiag) => void) | undefined;

  constructor(
    config?: AmbientJevConfig,
    onEvalDiag?: (ctx: ExtensionContext, sm: unknown, diag: AmbientJevEvalDiag) => void,
  ) {
    this.cfg = {
      enabled: config?.enabled ?? DEFAULT_AMBIENT_JEV_CONFIG.enabled,
      provider: config?.provider ?? DEFAULT_AMBIENT_JEV_CONFIG.provider,
      model: config?.model ?? DEFAULT_AMBIENT_JEV_CONFIG.model,
      timeoutMs: config?.timeoutMs ?? DEFAULT_AMBIENT_JEV_CONFIG.timeoutMs,
      cacheDir: config?.cacheDir === undefined ? DEFAULT_AMBIENT_JEV_CONFIG.cacheDir : config.cacheDir,
    };
    this.onEvalDiag = onEvalDiag;
  }

  private getState(smKey: object, sessionId: string, persisted: boolean): SessionAmbientState {
    let st = this.states.get(smKey);
    if (!st || st.sessionId !== sessionId) {
      st = {
        sessionId,
        persisted,
        loadedFromDisk: false,
        epoch: 0,
        inFlightAbort: null,
        inFlightPromise: null,
        pendingJobs: [],
        turnTags: new Map(),
        departedBranches: new Map(),
        slot2ByBoundary: new Map(),
        extensionUserIds: new Set(),
        saveTimer: null,
        dirty: false,
      };
      this.states.set(smKey, st);
    }
    return st;
  }

  private sidecarPath(sessionId: string): string | null {
    if (!this.cfg.cacheDir) return null;
    return join(this.cfg.cacheDir, `${sanitizeSessionIdForFile(sessionId)}.json`);
  }

  /** Best-effort async hydration from sidecar JSON for persisted sessions (non-authoritative). */
  async hydrateIfPersisted(smKey: object, sessionId: string, persisted: boolean): Promise<void> {
    if (!this.cfg.enabled || !persisted) return;
    const st = this.getState(smKey, sessionId, persisted);
    if (st.loadedFromDisk) return;
    st.loadedFromDisk = true;
    const path = this.sidecarPath(sessionId);
    if (!path) return;
    try {
      const raw = await readFile(path, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedAmbientPayload>;
      if (parsed.version !== 1 || parsed.sessionId !== sessionId) return;
      if (Array.isArray(parsed.turnTags)) {
        for (const t of parsed.turnTags) {
          if (t && typeof t.entryId === "string" && typeof t.editFingerprint === "string" && !st.turnTags.has(t.entryId)) {
            st.turnTags.set(t.entryId, t);
          }
        }
      }
      if (Array.isArray(parsed.departedBranches)) {
        for (const b of parsed.departedBranches) {
          if (b && typeof b.tipId === "string" && typeof b.editFingerprint === "string" && !st.departedBranches.has(b.tipId)) {
            st.departedBranches.set(b.tipId, b);
          }
        }
      }
    } catch {
      // Missing or corrupt sidecar degrades cleanly to empty cache.
    }
  }

  private scheduleSave(st: SessionAmbientState): void {
    if (!st.persisted || !this.cfg.cacheDir) return;
    st.dirty = true;
    if (st.saveTimer !== null) return;
    st.saveTimer = setTimeout(() => {
      st.saveTimer = null;
      void this.flushStateToDisk(st);
    }, SIDECAR_DEBOUNCE_MS);
    if (typeof (st.saveTimer as { unref?: () => void }).unref === "function") {
      (st.saveTimer as { unref: () => void }).unref();
    }
  }

  private async flushStateToDisk(st: SessionAmbientState): Promise<void> {
    if (!st.dirty || !st.persisted) return;
    const path = this.sidecarPath(st.sessionId);
    if (!path) return;
    st.dirty = false;
    try {
      const turnTags = [...st.turnTags.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_PERSISTED_TURN_TAGS);
      const departedBranches = [...st.departedBranches.values()]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, MAX_PERSISTED_DEPARTED);
      const payload: PersistedAmbientPayload = {
        version: 1,
        sessionId: st.sessionId,
        turnTags,
        departedBranches,
      };
      await mkdir(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(tmp, JSON.stringify(payload), "utf8");
      await rename(tmp, path);
    } catch {
      // Non-authoritative cache: never fail host session on disk write issues.
    }
  }

  /** Cancels in-flight background work (e.g. on session_tree, session_switch, graft commit). */
  cancelInFlight(smKey: object, sessionId?: string, persisted = false): void {
    const st = sessionId ? this.getState(smKey, sessionId, persisted) : this.states.get(smKey);
    if (!st) return;
    st.epoch++;
    st.pendingJobs.length = 0;
    if (st.inFlightAbort) {
      st.inFlightAbort.abort();
      st.inFlightAbort = null;
    }
  }

  async shutdown(smKey: object): Promise<void> {
    const st = this.states.get(smKey);
    if (!st) return;
    this.cancelInFlight(smKey);
    if (st.saveTimer !== null) {
      clearTimeout(st.saveTimer);
      st.saveTimer = null;
    }
    await this.flushStateToDisk(st);
  }

  private enqueueBackground(st: SessionAmbientState, job: (signal: AbortSignal, epoch: number) => Promise<void>): void {
    const capturedEpoch = st.epoch;
    // Keep queue bounded to at most 2 pending jobs (e.g. 1 departed-branch + 1 turn-tag)
    if (st.pendingJobs.length >= 2) st.pendingJobs.shift();
    st.pendingJobs.push(async () => {
      if (st.epoch !== capturedEpoch) return;
      const ac = new AbortController();
      st.inFlightAbort = ac;
      try {
        await job(ac.signal, capturedEpoch);
      } finally {
        if (st.inFlightAbort === ac) st.inFlightAbort = null;
      }
    });
    if (!st.inFlightPromise) {
      const drain = async () => {
        try {
          while (st.pendingJobs.length > 0) {
            const next = st.pendingJobs.shift()!;
            await next();
          }
        } finally {
          st.inFlightPromise = null;
        }
      };
      st.inFlightPromise = drain();
    }
  }

  /** Awaits completion of currently queued background tasks (for deterministic tests). */
  async waitForIdle(smKey: object): Promise<void> {
    const st = this.states.get(smKey);
    if (!st) return;
    while (st.inFlightPromise) {
      await st.inFlightPromise;
    }
  }

  /** Records the rendered Slot 2 anchor for anti-flapping hysteresis across mid-turn steps. */
  recordRenderedSlot2(smKey: object, sessionId: string, persisted: boolean, boundaryId: string, slot2EntryId: string | null): void {
    const st = this.getState(smKey, sessionId, persisted);
    st.slot2ByBoundary.set(boundaryId, slot2EntryId);
  }

  /**
   * Computes active unresolved open items along \`activeBranch\` strictly from immutable per-turn tags
   * verified against current context_edit fingerprints.
   */
  computeActiveOpenItems(
    smKey: object,
    sessionId: string,
    persisted: boolean,
    index: SessionIndex,
    activeBranch: readonly SessionEntry[],
    preflight?: { proofOnly: Set<string>; resolvedKeys: Set<string> },
  ): OpenLedgerItem[] {
    const st = this.getState(smKey, sessionId, persisted);
    if (st.turnTags.size === 0) return [];
    const effective = sliceEffectiveBranch(activeBranch);

    const visible = visibleUserText(index, effective, st.turnTags);
    const visibleUserIds = [...visible.keys()];

    const directEffectiveIds = new Set<string>();
    for (const e of effective) {
      if (!index.hiddenIds.has(e.id)) directEffectiveIds.add(e.id);
    }

    // Collect valid tags and resolved keys only from turns whose full source slice is live on effectiveBranch
    const resolvedKeys = preflight?.resolvedKeys ?? new Set<string>();
    const validTagByUserId = new Map<string, TurnTagRecord>();
    const candidates = new Map<string, TurnTagRecord>();
    for (const uid of visibleUserIds) {
      const rec = st.turnTags.get(uid);
      if (!rec) continue;
      if (!isTurnTagValidForIndex(rec, index, directEffectiveIds, true)) {
        if (!st.extensionUserIds.has(uid) &&
            Array.isArray(rec.resolvedItemKeys) && rec.resolvedItemKeys.length) candidates.set(uid, rec);
        continue;
      }
      validTagByUserId.set(uid, rec);
      for (const k of rec.resolvedItemKeys ?? []) resolvedKeys.add(k);
    }

    if (candidates.size && validTagByUserId.size) {
      collectQuotedResolutions(index, effective, candidates, validTagByUserId, directEffectiveIds, resolvedKeys, preflight?.proofOnly);
    }

    const items: OpenLedgerItem[] = [];
    for (const uid of visibleUserIds) {
      const rec = validTagByUserId.get(uid);
      if (!rec) continue;
      const kinds = extractOpenKinds(rec);
      if (kinds.length === 0) continue;
      const line = index.lineById.get(uid) ?? rec.line;
      const freshPreview = previewText(cleanText(visible.get(uid)!), 72);
      if (!freshPreview) continue;
      for (const kind of kinds) {
        if (resolvedKeys.has(openItemKey(uid, kind))) continue;
        items.push({
          entryId: uid,
          ref: formatLine(line),
          line,
          kind,
          preview: freshPreview,
        });
      }
    }

    items.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.kind.localeCompare(b.kind)));
    return items;
  }

  extensionUserIds(smKey: object, sessionId: string): ReadonlySet<string> | undefined {
    const state = this.states.get(smKey);
    return state?.sessionId === sessionId ? state.extensionUserIds : undefined;
  }

  markExtensionUserEntry(smKey: object, sessionId: string, persisted: boolean, entryId: string): void {
    this.getState(smKey, sessionId, persisted).extensionUserIds.add(entryId);
  }

  getViewportAmbientContext(
    smKey: object,
    sessionId: string,
    persisted: boolean,
    index: SessionIndex,
    activeBranch: readonly SessionEntry[],
    boundaryId: string,
  ): ViewportAmbientContext {
    const st = this.getState(smKey, sessionId, persisted);
    const directEffectiveIds = new Set<string>();
    for (const e of sliceEffectiveBranch(activeBranch)) {
      if (!index.hiddenIds.has(e.id)) directEffectiveIds.add(e.id);
    }
    const turnTags = new Map<string, TurnTagSummary>();
    for (const [entryId, rec] of st.turnTags.entries()) {
      if (!isTurnTagValidForIndex(rec, index, directEffectiveIds, true)) continue;
      turnTags.set(entryId, rec);
    }
    const openItems = this.computeActiveOpenItems(smKey, sessionId, persisted, index, activeBranch);
    return {
      turnTags,
      openItems,
      priorSlot2EntryId: st.slot2ByBoundary.get(boundaryId) ?? null,
    };
  }

  /**
   * Returns a read-only map of valid departed-branch index metadata verified against each branch's
   * current context_edit fingerprint (zero leakage across redactions).
   */
  getDepartedBranchMetaMap(
    smKey: object,
    sessionId: string,
    persisted: boolean,
    index: SessionIndex,
  ): Map<string, { status?: DepartedBranchStatus; hasOpenAsk?: boolean }> {
    const st = this.getState(smKey, sessionId, persisted);
    const out = new Map<string, { status?: DepartedBranchStatus; hasOpenAsk?: boolean }>();
    for (const [tipId, rec] of st.departedBranches.entries()) {
      const path = getPathToEntry(index.byId, tipId);
      if (path.length === 0) continue;
      const branchView = createBranchIndexView(index, path);
      if (branchView.hiddenIds.has(tipId)) continue;
      const fp = computeDepartedBranchFingerprint(branchView, path);
      if (fp !== rec.editFingerprint) continue;
      if (rec.carriedRefDepIds && rec.carriedRefDepIds.length > 0) {
        if (
          typeof rec.carriedRefFingerprint !== "string" ||
          computeEntriesEditFingerprint(index, rec.carriedRefDepIds) !== rec.carriedRefFingerprint
        ) {
          continue;
        }
      }
      if (rec.status !== undefined || rec.hasOpenAsk !== undefined) {
        out.set(tipId, {
          ...(rec.status ? { status: rec.status } : {}),
          ...(rec.hasOpenAsk !== undefined ? { hasOpenAsk: rec.hasOpenAsk } : {}),
        });
      }
    }
    return out;
  }

  /**
   * Call Site A: Schedules fire-and-forget ambient Jev tagging for the latest settled human turn.
   * Never blocks the caller; cancels cleanly on branch switch/shutdown.
   */
  scheduleTurnTagging(params: {
    smKey: object;
    sm: unknown;
    ctx: ExtensionContext;
    sessionId: string;
    persisted: boolean;
    allEntries: readonly SessionEntry[];
    activeBranch: readonly SessionEntry[];
    skipCurrentOpenTurn?: boolean;
    afterEntryId?: string | null;
  }): void {
    if (!this.cfg.enabled) return;
    const st = this.getState(params.smKey, params.sessionId, params.persisted);
    const index = buildSessionIndex(params.allEntries, params.sessionId, params.activeBranch);
    const initialTurn = extractLatestSettledHumanTurn(
      index,
      params.activeBranch,
      params.skipCurrentOpenTurn ?? false,
      params.afterEntryId,
    );
    if (!initialTurn) return;

    const hasMatchingTag = (candidate: ExtractedSettledTurn): boolean => {
      const existing = st.turnTags.get(candidate.entryId);
      return Boolean(
        existing &&
          existing.editFingerprint === candidate.editFingerprint &&
          Array.isArray(existing.sourceEntryIds) &&
          existing.sourceEntryIds.length === candidate.sourceEntryIds.length &&
          existing.sourceEntryIds.every((id, i) => id === candidate.sourceEntryIds[i]),
      );
    };
    if (hasMatchingTag(initialTurn)) return;

    const initialPriorOpenItems = this.computeActiveOpenItems(
      params.smKey,
      params.sessionId,
      params.persisted,
      index,
      initialTurn.priorBranchSlice,
    );

    this.enqueueBackground(st, async (signal, capturedEpoch) => {
      const startedAt = performance.now();
      let turn: ExtractedSettledTurn = initialTurn;
      let priorOpenItems: OpenLedgerItem[] = initialPriorOpenItems;

      const liveSm = params.sm as { getEntries?: () => SessionEntry[]; getBranch?: () => SessionEntry[] } | null | undefined;
      if (typeof liveSm?.getEntries === "function" && typeof liveSm?.getBranch === "function") {
        const liveEntries = liveSm.getEntries();
        const liveBranch = liveSm.getBranch();
        const liveIndex = buildSessionIndex(liveEntries, params.sessionId, liveBranch);
        const refreshed = extractLatestSettledHumanTurn(liveIndex, liveBranch, false, undefined, {
          entryId: initialTurn.entryId,
          anchorId: initialTurn.anchorId,
        });
        if (!refreshed || hasMatchingTag(refreshed)) return;
        turn = refreshed;
        priorOpenItems = this.computeActiveOpenItems(
          params.smKey,
          params.sessionId,
          params.persisted,
          liveIndex,
          refreshed.priorBranchSlice,
        );
      }
      const emit = (diag: Omit<AmbientJevEvalDiag, "trigger" | "elapsedMs">) => {
        this.onEvalDiag?.(params.ctx, params.sm, {
          trigger: "turn_tag",
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
          targetEntryId: turn.entryId,
          targetRef: turn.ref,
          classifierProvider: this.cfg.provider,
          classifierModel: this.cfg.model,
          ...diag,
        });
      };

      const resolved = resolveClassifier(params.ctx, this.cfg.provider, this.cfg.model);
      if (!("registry" in resolved)) {
        emit({ outcome: "no_classifier", ...(resolved.error ? { errorMessage: resolved.error } : {}) });
        return;
      }

      const openItemByKey = new Map<string, OpenLedgerItem>();
      for (const item of priorOpenItems) {
        openItemByKey.set(`${item.ref}_${item.kind}`, item);
      }

      const questions: Record<string, ClassifierQuestion> = {
        ...(turn.prevUserAsk
          ? {
              pivots_from_prev_turn: {
                type: "bool",
                instructions: "Does `turn_user_ask` start a distinct new topic or task unrelated to `prev_user_ask`?",
                criteria: {
                  true: "User shifts to a different repo, bug, or independent topic from `prev_user_ask`",
                  false: "User continues, refines, approves, or follows up on the work in `prev_user_ask`",
                },
              },
            }
          : {}),
        turn_outcome: {
          type: "choice",
          instructions: "What is the outcome of `turn_user_ask` in `turn_assistant_reply` and `turn_effects`?",
          criteria: {
            completed: "Concrete requested answer, analysis, or code change was delivered without unresolved failure",
            partial_ongoing: "Partial progress made, follow-up pending, or waiting on user confirmation",
            dead_end: "Attempted approach failed, errored out, or was disproven/abandoned without resolving the ask",
            chat_or_ack: "Acknowledgement, greeting, or banter with no genuine task or question",
          },
        },
        defers_future_topic: {
          type: "bool",
          instructions: "Does `turn_user_ask` explicitly defer a topic or task to be handled or discussed later?",
          criteria: {
            true: "User genuinely requests later work or discussion, even in a playful tone (e.g., 后面单独讨论)",
            false: "No actual follow-up is intended; fictional banter (e.g. a CPU opening its own PR) is not a plan",
          },
        },
        leaves_unaddressed_ask: {
          type: "bool",
          instructions:
            "Does `turn_user_ask` contain a concrete request or question that was not yet answered or completed in `turn_assistant_reply`?",
          criteria: {
            true: "A genuine request or question remains open, even with humor, technical jokes around a real task, or a request for creative work",
            false: "All actual requests were addressed, or this is just acknowledgement, fictional banter or a rhetorical joke without a request",
          },
        },
        sets_standing_constraint: {
          type: "bool",
          instructions:
            "Does `turn_user_ask` introduce a NEW multi-turn rule or standing boundary meant to constrain future turns beyond this single turn?",
          criteria: {
            true: "User establishes a new ongoing cross-turn rule, prohibition, or scope boundary (e.g., 'from now on do not touch X', 'never commit/push') that is not already listed in `open_items`",
            false:
              "User only gives task instructions for this turn (e.g., 'read every file completely', 'report only without editing this turn') or briefly reminds of an existing rule already in `open_items`",
          },
        },
      };

      for (const [key] of openItemByKey.entries()) {
        questions[`resolve_${key}`] = {
          type: "bool",
          instructions: `Based on \`turn_user_ask\` and \`turn_assistant_reply\`, is the remaining open/deferred work or restriction tracked by \`open_items.${key}\` now closed, completed, confirmed done, or lifted?`,
          criteria: {
            true: `This turn finished the remaining part of \`open_items.${key}\`, the user confirmed it is settled/clear/cancelled, or the user explicitly lifted/replaced the restriction in \`open_items.${key}\``,
            false: `This turn is unrelated to \`open_items.${key}\`, only made partial progress leaving work still pending, or the standing rule in \`open_items.${key}\` still applies`,
          },
        };
      }

      let state: JsonObject = {};
      let estTokens = Number.POSITIVE_INFINITY;
      let fits = false;
      for (const tier of TURN_TAG_TIERS) {
        const openItemsMap: JsonObject = {};
        for (const [key, item] of openItemByKey.entries()) {
          openItemsMap[key] = clipText(item.preview, tier.openItem);
        }
        const candidateState: JsonObject = {
          ...(turn.prevUserAsk ? { prev_user_ask: clipFlex(turn.prevUserAsk, tier.prevUser) } : {}),
          turn_user_ask: clipFlex(turn.userAsk, tier.user),
          turn_assistant_reply: clipFlex(turn.assistantReply, tier.reply),
          turn_effects: turn.effectsSummary,
          ...(priorOpenItems.length > 0 ? { open_items: openItemsMap } : {}),
        };
        const m = fitsJevBudget(candidateState, questions);
        state = candidateState;
        estTokens = m.estTokens;
        fits = m.fits;
        if (fits) break;
      }
      if (!fits) {
        emit({ outcome: "error", estJevTokens: estTokens, errorMessage: "turn_tag_exceeded_token_budget" });
        return;
      }

      const res = await runClassifierWithTimeout(
        resolved.registry,
        resolved.model,
        state,
        questions,
        this.cfg.timeoutMs,
        signal,
      );
      if (st.epoch !== capturedEpoch) {
        emit({ outcome: "aborted", estJevTokens: estTokens });
        return;
      }
      if (!res.ok) {
        emit({
          outcome: res.kind,
          estJevTokens: estTokens,
          ...(res.stopReason ? { stopReason: res.stopReason } : {}),
          ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        });
        return;
      }

      const answers = res.answers;
      const pivotsFromPrev = turn.prevUserAsk ? readBoolProb(answers, "pivots_from_prev_turn") >= PIVOT_THRESHOLD : false;
      const winner = readChoiceWinner(answers, "turn_outcome");
      const outcome =
        winner &&
        winner.prob >= OUTCOME_THRESHOLD &&
        (winner.choice === "completed" ||
          winner.choice === "partial_ongoing" ||
          winner.choice === "dead_end" ||
          winner.choice === "chat_or_ack")
          ? winner.choice
          : undefined;
      const defersFutureTopic = readBoolProb(answers, "defers_future_topic") >= DEFER_THRESHOLD;
      const leavesUnaddressedAsk = readBoolProb(answers, "leaves_unaddressed_ask") >= UNADDRESSED_THRESHOLD;
      const setsStandingConstraint = readBoolProb(answers, "sets_standing_constraint") >= CONSTRAINT_THRESHOLD;

      const resolvedItemKeys: string[] = [];
      for (const [key, item] of openItemByKey.entries()) {
        const threshold = item.kind === "constraint" ? RESOLVE_CONSTRAINT_THRESHOLD : RESOLVE_OPEN_THRESHOLD;
        if (readBoolProb(answers, `resolve_${key}`) >= threshold) {
          resolvedItemKeys.push(openItemKey(item.entryId, item.kind));
        }
      }

      const record: TurnTagRecord = {
        entryId: turn.entryId,
        sourceEntryIds: turn.sourceEntryIds,
        editFingerprint: turn.editFingerprint,
        ref: turn.ref,
        line: turn.line,
        preview: previewText(cleanText(turn.userAsk), 72),
        pivotsFromPrev,
        ...(outcome ? { outcome } : {}),
        defersFutureTopic,
        leavesUnaddressedAsk,
        setsStandingConstraint,
        ...(resolvedItemKeys.length > 0 ? { resolvedItemKeys } : {}),
        updatedAt: Date.now(),
      };
      st.turnTags.set(turn.entryId, record);
      this.scheduleSave(st);

      const openedKind = primaryOpenKind(record) ?? undefined;
      emit({
        outcome: "tagged",
        estJevTokens: estTokens,
        stopReason: res.stopReason,
        ...(outcome ? { turnOutcome: outcome } : {}),
        pivotsFromPrev,
        ...(openedKind ? { openedKind } : {}),
        resolvedCount: resolvedItemKeys.length,
      });
    });
  }

  /**
   * Call Site B: On-demand preflight gate for `acm_graft` (Strict Option A).
   * - 0ms fast-pass when nothing open/untagged is dropped and not an unforced same-thread `"root"` graft.
   * - Always bypasses at HARD REDLINE (>= redlineRatio) so host compaction is never triggered.
   * - Fail-open on classifier absence, timeout, or error.
   */
  async evaluateGraftPreflight(params: {
    smKey: object;
    ctx: ExtensionContext;
    sessionId: string;
    persisted: boolean;
    index: SessionIndex;
    activeBranch: readonly SessionEntry[];
    prepared: PreparedGraft;
    targetKind: "root" | "before_current_turn" | "ancestor" | "other_branch_tip" | "same_branch" | "unknown";
    forceRoot: boolean;
    eligibleAnchors: readonly SafeAnchorRecommendation[];
    pastRedline: boolean;
    disableTelemetry: boolean;
  }): Promise<GraftPreflightResult> {
    const startedAt = performance.now();
    const elapsed = () => Math.round((performance.now() - startedAt) * 100) / 100;

    if (params.disableTelemetry || !this.cfg.enabled) {
      return {
        allowed: true,
        diagnostics: {
          outcome: "skipped_disabled",
          elapsedMs: 0,
          droppedUserCount: 0,
          candidateDroppedRefs: [],
          checkedSameThread: false,
          forceRoot: params.forceRoot,
        },
      };
    }

    if (params.pastRedline) {
      return {
        allowed: true,
        diagnostics: {
          outcome: "bypassed_redline",
          elapsedMs: 0,
          droppedUserCount: 0,
          candidateDroppedRefs: [],
          checkedSameThread: false,
          forceRoot: params.forceRoot,
        },
      };
    }

    const st = this.getState(params.smKey, params.sessionId, params.persisted);
    const rawDropped = collectDroppedUserEntries(
      params.index,
      params.activeBranch,
      params.prepared.targetId,
      params.prepared.blocks,
    );
    const humanDropped = rawDropped.filter((d) => {
      if (st.extensionUserIds.has(d.entryId)) return false;
      const txt = d.text;
      return txt.trim().length > 0 && !isSyntheticUserPrompt(txt);
    });

    const proofOnly = new Set<string>();
    const resolvedKeys = new Set<string>();
    const activeItems = this.computeActiveOpenItems(
      params.smKey, params.sessionId, params.persisted, params.index, params.activeBranch, { proofOnly, resolvedKeys },
    );
    const activeOpenIds = new Set(activeItems.map(i => i.entryId));

    const effectiveBranchForTrust = sliceEffectiveBranch(params.activeBranch);
    const directEffectiveIds = new Set<string>();
    for (const e of effectiveBranchForTrust) {
      if (!params.index.hiddenIds.has(e.id)) directEffectiveIds.add(e.id);
    }

    // Check dropped user turns that are either flagged open OR untagged/invalidated (never skip untagged turns!).
    // For graft-carried turns whose replies already moved off effectiveBranch via an earlier anchored graft,
    // trust a cleanly-settled tag (completed/chat_or_ack with zero open kinds) ONLY when its visible
    // settlement evidence actually lies on the carrying summary's fromId source lineage.
    const candidateDropped = humanDropped.filter((d) => {
      if (activeOpenIds.has(d.entryId)) return true;
      if (proofOnly.has(d.entryId)) return false;
      const tag = st.turnTags.get(d.entryId);
      if (!tag) return true;
      if (directEffectiveIds.has(d.entryId)) {
        return !isTurnTagValidForIndex(tag, params.index, directEffectiveIds, true);
      }
      if (tag.outcome !== "completed" && tag.outcome !== "chat_or_ack") return true;
      if (extractOpenKinds(tag).length > 0) return true;
      if (isTurnTagValidForIndex(tag, params.index, directEffectiveIds, true)) return false;
      return !isCarriedTurnTagSettledOnSource(tag, effectiveBranchForTrust, params.index);
    });

    const checkSameThread =
      params.targetKind === "root" && !params.forceRoot && params.eligibleAnchors.length > 0;

    if (candidateDropped.length === 0 && !checkSameThread) {
      return {
        allowed: true,
        diagnostics: {
          outcome: "fast_pass",
          elapsedMs: elapsed(),
          droppedUserCount: humanDropped.length,
          candidateDroppedRefs: [],
          checkedSameThread: false,
          forceRoot: params.forceRoot,
        },
      };
    }

    const resolved = resolveClassifier(params.ctx, this.cfg.provider, this.cfg.model);
    if (!("registry" in resolved)) {
      return {
        allowed: true,
        diagnostics: {
          outcome: "no_classifier",
          elapsedMs: elapsed(),
          droppedUserCount: humanDropped.length,
          candidateDroppedRefs: candidateDropped.map((d) => d.ref),
          checkedSameThread: checkSameThread,
          forceRoot: params.forceRoot,
          ...(resolved.error ? { errorMessage: resolved.error } : {}),
        },
      };
    }

    // Build compact wire state — intentionally omit graft_headline (which describes the departed branch,
    // not upcoming carried work) so continues_anchor_thread evaluates carried payload cleanly.
    // Resolve carried verbatim refs against the target branch's actual projection so target-hidden refs
    // are never treated as covering dropped obligations.
    const targetRawPath = params.prepared.targetId ? getPathToEntry(params.index.byId, params.prepared.targetId) : [];
    const targetIndex = createBranchIndexView(params.index, targetRawPath);
    const synthParts: string[] = [];
    const carriedRaw: Array<{ ref: string; text: string }> = [];
    for (const blk of params.prepared.blocks) {
      if (blk.kind === "verbatim" && carriedRaw.length < MAX_PREFLIGHT_CARRIED) {
        const lineStr = resolveDurableRefLine(blk.ref, targetIndex);
        const entry = lineStr ? targetIndex.byId.get(blk.ref.entryId) : undefined;
        if (lineStr && entry && !targetIndex.hiddenIds.has(entry.id)) {
          carriedRaw.push({ ref: lineStr, text: extractNodeText(entry, targetIndex.replacements) });
        }
      } else if (blk.kind === "verbatim_range" && carriedRaw.length < MAX_PREFLIGHT_CARRIED) {
        const view = dialogueSourceView(targetIndex, blk.source);
        for (const r of blk.refs) {
          if (carriedRaw.length >= MAX_PREFLIGHT_CARRIED) break;
          const lineStr = resolveDurableRefLine(r, view);
          const entry = lineStr ? view.byId.get(r.entryId) : undefined;
          if (lineStr && entry && !view.hiddenIds.has(entry.id) && entryRole(entry) === "user") {
            carriedRaw.push({ ref: lineStr, text: extractNodeText(entry, view.replacements) });
          }
        }
      }
    }
    // Fill remaining evidence slots from nested quotes without displacing explicit refs.
    collectCarriedUserIdsInBlocks(targetIndex, params.prepared.blocks, (entry, view) => {
      if (carriedRaw.length >= MAX_PREFLIGHT_CARRIED) return;
      const line = view.lineById.get(entry.id);
      if (line === undefined) return;
      const ref = formatLine(line);
      const text = extractNodeText(entry, view.replacements);
      if (!carriedRaw.some(item => item.ref === ref && item.text === text)) carriedRaw.push({ ref, text });
    }, synthParts);
    const rawSynthesis = synthParts.join("\n\n") || "(no synthesis text)";

    // Prioritize known-open obligations first within each tier's sample cap so recent untagged turns never evict them.
    const knownOpenDropped = candidateDropped.filter((d) => activeOpenIds.has(d.entryId));
    const untaggedDropped = candidateDropped.filter((d) => !activeOpenIds.has(d.entryId));
    const effectiveBranch = sliceEffectiveBranch(params.activeBranch);
    const timelineUsers = [...visibleUserText(params.index, effectiveBranch)].flatMap(([id, text]) => {
      const line = params.index.lineById.get(id);
      if (line === undefined || st.extensionUserIds.has(id) || !text.trim() || isSyntheticUserPrompt(text)) return [];
      return [{ ref: formatLine(line), line, text: text.trim() }];
    }).sort((a, b) => a.line - b.line);
    type DroppedTurnData = {
      userText: string;
      replyText: string;
      nextUser: { ref: string; line: number; text: string } | undefined;
    };
    const droppedTextCache = new Map<string, DroppedTurnData>();
    const getDroppedData = (d: (typeof candidateDropped)[number]): DroppedTurnData => {
      const existing = droppedTextCache.get(d.entryId);
      if (existing) return existing;
      const computed: DroppedTurnData = {
        userText: d.text,
        replyText: extractDroppedTurnReply(d.entryId, effectiveBranch, params.index),
        nextUser: timelineUsers.find((u) => u.line > d.line),
      };
      droppedTextCache.set(d.entryId, computed);
      return computed;
    };

    let droppedSample: typeof candidateDropped = [];
    let state: JsonObject = {};
    let questions: Record<string, ClassifierQuestion> = {};
    let estTokens = Number.POSITIVE_INFINITY;
    let fits = false;

    for (const tier of PREFLIGHT_TIERS) {
      const carriedVerbatim: JsonObject = {};
      for (const item of carriedRaw.slice(0, tier.carriedMax)) {
        const prior = carriedVerbatim[item.ref];
        carriedVerbatim[item.ref] = clipFlex(prior ? prior + "\n" + item.text : item.text, tier.carriedChars);
      }
      const pickedKnown = knownOpenDropped.slice(-tier.dropMax);
      const remainingSlots = Math.max(0, tier.dropMax - pickedKnown.length);
      const pickedUntagged = remainingSlots > 0 ? untaggedDropped.slice(-remainingSlots) : [];
      const tierDroppedSample = [...pickedKnown, ...pickedUntagged].sort((a, b) => a.line - b.line);

      const droppedMap: JsonObject = {};
      for (const d of tierDroppedSample) {
        const data = getDroppedData(d);
        const open = activeItems.filter(i => i.entryId === d.entryId).map(i => i.kind);
        const resolved = open.length ? extractOpenKinds(st.turnTags.get(d.entryId)!)
          .filter(kind => resolvedKeys.has(openItemKey(d.entryId, kind))) : [];
        droppedMap[d.ref] = {
          ...(open.length ? { open_kinds: open } : {}),
          ...(resolved.length ? { resolved_kinds: resolved } : {}),
          user: clipFlex(data.userText, tier.dropUser),
          assistant_reply_end: data.replyText ? clipFlex(data.replyText, tier.dropReply) : "(no assistant reply yet)",
          ...(data.nextUser ? { next_user_turn: `${data.nextUser.ref}: ${clipText(data.nextUser.text, tier.dropNext)}` } : {}),
        };
      }

      const anchorsMap: JsonObject = {};
      if (checkSameThread) {
        for (const a of params.eligibleAnchors.slice(0, 3)) {
          const prevPart = a.preview ? `; topic: ${clipText(a.preview, tier.anchorPreview)}` : "";
          const cachePart = a.prefixCached ? "prefix cached" : "prefix changed";
          anchorsMap[a.ref] = `keeps through ${a.ref} (~${Math.round(a.targetTokens / 1000)}k tok, ${cachePart}; ${a.reason}${prevPart})`;
        }
      }

      const tierState: JsonObject = {
        graft_target: params.prepared.targetDisplay,
        graft_synthesis: clipFlex(rawSynthesis, tier.synth),
        ...(Object.keys(carriedVerbatim).length > 0 ? { carried_verbatim_refs: carriedVerbatim } : {}),
        ...(tierDroppedSample.length > 0 ? { dropped_user_turns: droppedMap } : {}),
        ...(checkSameThread ? { safe_anchors: anchorsMap } : {}),
      };

      const tierQuestions: Record<string, ClassifierQuestion> = {};
      if (tierDroppedSample.length > 0) {
        const ledgerRule = tierDroppedSample.some(d => activeOpenIds.has(d.entryId))
          ? " Preserve open_kinds; resolved_kinds are closed and need not be carried, even if the earlier reply says pending."
          : "";
        tierQuestions.dropped_has_open_obligation = {
          type: "bool",
          instructions:
            "Does `dropped_user_turns` contain an unfinished request, deferred topic, or active standing rule that still applies?" + ledgerRule,
          criteria: {
            true: "At least one entry in `dropped_user_turns` asks for unfinished work, explicitly defers a topic for later, or states an active rule",
            false: "Every entry in `dropped_user_turns` is already completed, superseded, or purely conversational acknowledgement",
          },
        };
        tierQuestions.payload_covers_dropped = {
          type: "bool",
          instructions:
            "Do `graft_synthesis` and `carried_verbatim_refs` preserve (or explicitly mark resolved/closed) every open obligation from `dropped_user_turns`?" + ledgerRule,
          criteria: {
            true: "Every open ask, deferred topic, and active rule in `dropped_user_turns` is explicitly stated in `graft_synthesis`, quoted in `carried_verbatim_refs`, or explicitly noted as completed/closed",
            false: "At least one open ask, deferred topic, or active rule in `dropped_user_turns` is omitted from `graft_synthesis` and `carried_verbatim_refs`",
          },
        };
        if (tierDroppedSample.length > 1) {
          for (const d of tierDroppedSample) {
            tierQuestions[`missed_${d.ref}`] = {
              type: "bool",
              instructions: `Does \`dropped_user_turns.${d.ref}\` contain an active open request, deferred topic, or standing rule that is omitted from \`graft_synthesis\` and \`carried_verbatim_refs\`?` + ledgerRule,
              criteria: {
                true: `\`dropped_user_turns.${d.ref}\` has an open request, deferred topic, or active rule that is NOT preserved or closed in \`graft_synthesis\` or \`carried_verbatim_refs\``,
                false: `\`dropped_user_turns.${d.ref}\` has no active open obligation, OR its obligation is explicitly preserved or marked closed in \`graft_synthesis\` or \`carried_verbatim_refs\``,
              },
            };
          }
        }
      }
      if (checkSameThread) {
        tierQuestions.continues_anchor_thread = {
          type: "bool",
          instructions:
            "Does the upcoming work carried in `graft_synthesis` and `carried_verbatim_refs` continue the same project, task, or discussion thread as `safe_anchors`?",
          criteria: {
            true: "The carried work continues, follows up on, reviews, or builds directly on the ongoing task or discussion in `safe_anchors`",
            false: "The carried work switches to an unrelated new topic or task where the ancestry in `safe_anchors` is no longer relevant",
          },
        };
      }

      const m = fitsJevBudget(tierState, tierQuestions);
      droppedSample = tierDroppedSample;
      state = tierState;
      questions = tierQuestions;
      estTokens = m.estTokens;
      fits = m.fits;
      if (fits) break;
    }

    if (!fits) {
      return {
        allowed: true,
        diagnostics: {
          outcome: "error",
          elapsedMs: elapsed(),
          droppedUserCount: humanDropped.length,
          candidateDroppedRefs: droppedSample.map((d) => d.ref),
          checkedSameThread: checkSameThread,
          forceRoot: params.forceRoot,
          estJevTokens: estTokens,
          errorMessage: "preflight_exceeded_token_budget",
        },
      };
    }

    const res = await runClassifierWithTimeout(resolved.registry, resolved.model, state, questions, this.cfg.timeoutMs);
    if (!res.ok) {
      return {
        allowed: true,
        diagnostics: {
          outcome: res.kind === "timeout" ? "timeout" : res.kind === "bad_response" ? "bad_response" : "error",
          elapsedMs: elapsed(),
          droppedUserCount: humanDropped.length,
          candidateDroppedRefs: droppedSample.map((d) => d.ref),
          checkedSameThread: checkSameThread,
          forceRoot: params.forceRoot,
          estJevTokens: estTokens,
          ...(res.kind === "bad_response" &&
          res.stopReason === "error" &&
          res.errorMessage === `Provider is not configured: ${this.cfg.provider}`
            ? { classifierAuthMissing: true }
            : {}),
          ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        },
      };
    }

    const answers = res.answers;
    const droppedHasOpenProb = droppedSample.length > 0 ? readBoolProb(answers, "dropped_has_open_obligation") : undefined;
    const payloadCoversProb = droppedSample.length > 0 ? readBoolProb(answers, "payload_covers_dropped") : undefined;
    const continuesAnchorProb = checkSameThread ? readBoolProb(answers, "continues_anchor_thread") : undefined;
    const topAnchor = params.eligibleAnchors[0];

    // Check 1: DROPPED_OPEN_USER_THREAD
    if (
      droppedSample.length > 0 &&
      droppedHasOpenProb !== undefined &&
      payloadCoversProb !== undefined &&
      droppedHasOpenProb >= DROPPED_OPEN_THRESHOLD &&
      payloadCoversProb <= PAYLOAD_COVERS_FAIL_THRESHOLD
    ) {
      const missedItems =
        droppedSample.length > 1
          ? droppedSample.filter((d) => readBoolProb(answers, `missed_${d.ref}`) >= MISSED_ITEM_THRESHOLD)
          : droppedSample;
      if (missedItems.length > 0) {
      const excerpts = missedItems
        .map((d) => `${d.ref}: "${clipText(d.text, 120)}"`)
        .join("; ");
      const missed = new Map(missedItems.map(d => [d.entryId, d.text]));
      const keepingAnchor = params.eligibleAnchors.find((a) => {
        const targetRawPath = getPathToEntry(params.index.byId, a.entryId);
        const targetIndex = createBranchIndexView(params.index, targetRawPath);
        const retained = new Set<string>();
        visitVisibleUsers(targetIndex, sliceEffectiveBranch(targetRawPath), matchingUserIds(missed, retained));
        return missedItems.every((d) => retained.has(d.entryId));
      });
      const anchorHint = keepingAnchor
        ? ` Recommended safe anchor preserving it: ${keepingAnchor.ref} (~${Math.round(keepingAnchor.targetTokens / 1000)}k tok, ${keepingAnchor.prefixCached ? "prefix KV-cached" : "prefix changed"}).`
        : "";
      return {
        allowed: false,
        code: "DROPPED_OPEN_USER_THREAD",
        message: `Graft to "${params.prepared.targetDisplay}" would drop uncarried open/deferred user thread(s): ${excerpts}.${anchorHint} Fix by: (1) targeting a safe anchor that keeps them, (2) adding { ref: "${missedItems[0]!.ref}" } to payload, or (3) explicitly carrying/marking their disposition in payload synthesis.`,
        diagnostics: {
          outcome: "blocked_dropped_open",
          elapsedMs: elapsed(),
          droppedUserCount: humanDropped.length,
          candidateDroppedRefs: missedItems.map((d) => d.ref),
          checkedSameThread: checkSameThread,
          forceRoot: params.forceRoot,
          estJevTokens: estTokens,
          droppedHasOpenProb,
          payloadCoversProb,
          ...(continuesAnchorProb !== undefined ? { continuesAnchorProb } : {}),
          ...(keepingAnchor ? { recommendedAnchorRef: keepingAnchor.ref } : {}),
        },
      };
      }
    }

    // Check 2: PREFER_SAFE_ANCHOR (Strict Option A)
    if (
      checkSameThread &&
      topAnchor &&
      continuesAnchorProb !== undefined &&
      continuesAnchorProb >= CONTINUES_ANCHOR_THRESHOLD
    ) {
      const anchorSummary = params.eligibleAnchors
        .slice(0, 2)
        .map(
          (a) =>
            `${a.ref} (${a.reason}, ~${Math.round(a.targetTokens / 1000)}k tok, sheds ~${Math.round(a.shedTokens / 1000)}k · ${a.prefixCached ? "prefix KV-cached" : "prefix changed"})`,
        )
        .join("; ");
      return {
        allowed: false,
        code: "PREFER_SAFE_ANCHOR",
        message: `Graft to "root" resets prefix KV cache while continuing the same thread. Prefer a safe anchor instead: ${anchorSummary}. If you intentionally want to discard all ancestry on this thread, re-call acm.graft("root", headline, payload, { forceRoot: true }).`,
        diagnostics: {
          outcome: "blocked_prefer_anchor",
          elapsedMs: elapsed(),
          droppedUserCount: humanDropped.length,
          candidateDroppedRefs: droppedSample.map((d) => d.ref),
          checkedSameThread: checkSameThread,
          forceRoot: params.forceRoot,
          estJevTokens: estTokens,
          ...(droppedHasOpenProb !== undefined ? { droppedHasOpenProb } : {}),
          ...(payloadCoversProb !== undefined ? { payloadCoversProb } : {}),
          continuesAnchorProb,
          recommendedAnchorRef: topAnchor.ref,
        },
      };
    }

    return {
      allowed: true,
      diagnostics: {
        outcome: "allowed",
        elapsedMs: elapsed(),
        droppedUserCount: humanDropped.length,
        candidateDroppedRefs: droppedSample.map((d) => d.ref),
        checkedSameThread: checkSameThread,
        forceRoot: params.forceRoot,
        estJevTokens: estTokens,
        ...(droppedHasOpenProb !== undefined ? { droppedHasOpenProb } : {}),
        ...(payloadCoversProb !== undefined ? { payloadCoversProb } : {}),
        ...(continuesAnchorProb !== undefined ? { continuesAnchorProb } : {}),
      },
    };
  }

  /**
   * Call Site C: Schedules fire-and-forget background indexing for a departed branch tip
   * (on `acm_graft_outcome: committed` or `session_tree` switch away from a non-ancestor tip).
   */
  scheduleDepartedBranchIndexing(params: {
    smKey: object;
    sm: unknown;
    ctx: ExtensionContext;
    sessionId: string;
    persisted: boolean;
    allEntries: readonly SessionEntry[];
    departedTipId: string;
    forkAncestorId?: string | null;
    headline?: string;
    graftCarriedSummary?: string;
    graftCarriedUserRefs?: Array<{ ref: string; preview: string }>;
  }): void {
    if (!this.cfg.enabled) return;
    const st = this.getState(params.smKey, params.sessionId, params.persisted);
    const index = buildSessionIndex(params.allEntries, params.sessionId);
    const path = getPathToEntry(index.byId, params.departedTipId);
    if (path.length === 0) return;

    const branchView = createBranchIndexView(index, path);
    if (branchView.hiddenIds.has(params.departedTipId)) return;

    // Extract exclusive span after forkAncestorId (if provided)
    let startIdx = 0;
    if (params.forkAncestorId) {
      const fIdx = path.findIndex((e) => e.id === params.forkAncestorId);
      if (fIdx >= 0) startIdx = fIdx + 1;
    }
    const effective = sliceEffectiveBranch(path);
    const exclusiveIds = new Set(path.slice(startIdx).map((e) => e.id));
    const visible = visibleUserText(branchView, effective);
    const carriedUserRefSet = new Set<string>();
    for (const { ref, preview } of params.graftCarriedUserRefs ?? []) {
      const line = parseLineRef(ref);
      const uid = line === null ? undefined : index.idByLine.get(line);
      if (uid && visible.get(uid)?.trim() === preview) carriedUserRefSet.add(ref);
    }
    const formatEntryRef = (uid: string): string => {
      const uLine = index.lineById.get(uid);
      return uLine !== undefined ? formatLine(uLine) : uid;
    };

    const userAskEntries: Array<{ ref: string; text: string }> = [];
    const seenAskRefs = new Set<string>();
    const addUserAsk = (uid: string) => {
      const ref = formatEntryRef(uid);
      if (seenAskRefs.has(ref)) return;
      const txt = visible.get(uid) ?? "";
      if (!txt.trim() || isSyntheticUserPrompt(txt)) return;
      seenAskRefs.add(ref);
      userAskEntries.push({ ref, text: txt });
    };

    const getVisibleAssistantText = (e: SessionEntry): string => {
      const stopReason = (e as { message?: { stopReason?: unknown } }).message?.stopReason;
      if (stopReason === "error" || stopReason === "aborted") return "";
      return extractAssistantText(e, branchView.replacements).trim();
    };

    const firstExclusiveIdx = effective.findIndex((e) => exclusiveIds.has(e.id));
    if (firstExclusiveIdx < 0) return;

    // Boundary evidence from shared anchor prefix only (never sampled into departed asks/conclusion):
    // 1) whether any earlier human turn in the shared prefix reached a visible settled reply (INC3),
    // 2) the active turn ownership at the end of the shared prefix (INC3/INC4).
    const sharedPrefix = effective.slice(0, firstExclusiveIdx);
    const sharedTail = resolveActiveTurnAtTail(sharedPrefix, branchView, index);
    let seenSettledReply = false;
    {
      let sharedHuman = false;
      let sharedRunEnded = false;
      let sharedCustom = false;
      for (const e of sharedPrefix) {
        if (e.type === "message" && e.message.role === "user") {
          sharedHuman = !branchView.hiddenIds.has(e.id);
          sharedRunEnded = false;
          sharedCustom = false;
          continue;
        }
        if (e.type === "branch_summary") {
          if (branchView.hiddenIds.has(e.id)) continue;
          const tail = resolveActiveTurnAtTail([e], branchView, index);
          sharedCustom = tail.kind === "custom_run";
          sharedHuman = tail.kind === "human";
          sharedRunEnded = false;
          continue;
        }
        if (e.type === "custom_message") {
          if (!isInTurnAcmCustomMessage(e) && (!sharedHuman || sharedRunEnded)) {
            sharedCustom = true;
            sharedHuman = false;
          }
          continue;
        }
        if (sharedCustom) continue;
        const runEnding = isEffectiveAssistantRunEnding(e, branchView);
        if (runEnding) {
          sharedRunEnded = true;
          if (!branchView.hiddenIds.has(e.id) && !isExcludedBashExecution(e) && getVisibleAssistantText(e)) {
            seenSettledReply = true;
          }
        }
      }
    }

    // Partition exclusive entries into host-bounded human turn segments (preserving shared-anchor in-flight
    // turn ownership and dropping independent custom_message runs, including reminders that graft).
    const segments: Array<{ entries: SessionEntry[]; inheritedUserId: string | null }> = [];
    let currentSegment: { entries: SessionEntry[]; inheritedUserId: string | null } | null = null;
    let currentTurnUserId: string | null = sharedTail.kind === "human" ? sharedTail.userId : null;
    let currentRunEnded = sharedTail.kind === "human" ? sharedTail.runEnded : false;
    let inIndependentCustomRun = sharedTail.kind === "custom_run";
    if (sharedTail.kind === "human" && !sharedTail.runEnded) {
      currentSegment = { entries: [], inheritedUserId: sharedTail.userId };
      segments.push(currentSegment);
    }

    for (let i = firstExclusiveIdx; i < effective.length; i++) {
      const e = effective[i]!;
      if (e.type === "message" && e.message.role === "user") {
        currentRunEnded = false;
        inIndependentCustomRun = false;
        if (branchView.hiddenIds.has(e.id)) {
          currentSegment = null;
          currentTurnUserId = null;
          continue;
        }
        currentSegment = { entries: [e], inheritedUserId: null };
        currentTurnUserId = e.id;
        segments.push(currentSegment);
        continue;
      }
      if (e.type === "branch_summary") {
        if (branchView.hiddenIds.has(e.id)) continue;
        const summaryTail = resolveActiveTurnAtTail([e], branchView, index);
        const carried = new Set<string>();
        collectCarriedUserIdsInGraft(branchView, e, carried);
        if (summaryTail.kind === "custom_run" && carried.size === 0) {
          inIndependentCustomRun = true;
          currentSegment = null;
          currentTurnUserId = null;
          continue;
        }
        inIndependentCustomRun = false;
        if (currentSegment && currentTurnUserId && !currentRunEnded && isSameTurnContinuationSummary(e, currentTurnUserId, index)) {
          currentSegment.entries.push(e);
          continue;
        }
        currentRunEnded = false;
        currentSegment = { entries: [e], inheritedUserId: null };
        currentTurnUserId = resolveCarriedActiveUserId(e, branchView, index);
        segments.push(currentSegment);
        continue;
      }
      if (e.type === "custom_message") {
        if (!isInTurnAcmCustomMessage(e) && (!currentSegment || currentRunEnded)) {
          inIndependentCustomRun = true;
          currentSegment = null;
          currentTurnUserId = null;
        }
        continue;
      }
      if (inIndependentCustomRun) continue;
      if (isEffectiveAssistantRunEnding(e, branchView)) currentRunEnded = true;
      if (!currentSegment) {
        currentSegment = { entries: [], inheritedUserId: null };
        segments.push(currentSegment);
      }
      currentSegment.entries.push(e);
    }

    // Locally sample each segment; derive settlement & handoff exclusion directly from segment evidence.
    const rawErrors: string[] = [];
    let lastSettledConclusion = "";
    let fallbackConclusion = "";

    for (const seg of segments) {
      const segAsks: string[] = [];
      let segSettled = "";
      let segFallback = "";
      const segErrTracker = createToolErrorTracker<string>();
      if (seg.inheritedUserId !== null) {
        for (const pe of sharedPrefix) {
          if (branchView.hiddenIds.has(pe.id) || isExcludedBashExecution(pe)) continue;
          if (entryRole(pe) === "assistant") segErrTracker.recordAssistantEntry(pe, branchView.replacements);
        }
      }
      let handedOffId: string | null =
        seg.inheritedUserId && carriedUserRefSet.has(formatEntryRef(seg.inheritedUserId)) ? seg.inheritedUserId : null;

      for (const e of seg.entries) {
        if (branchView.hiddenIds.has(e.id) || isExcludedBashExecution(e)) continue;
        if (e.type === "message" && e.message.role === "user") {
          segAsks.push(e.id);
          if (carriedUserRefSet.has(formatEntryRef(e.id))) handedOffId = e.id;
          continue;
        }
        if (e.type === "branch_summary") {
          const carried = new Set<string>();
          collectCarriedUserIdsInGraft(branchView, e, carried);
          const carriedList = [...carried]
            .filter((uid) => !branchView.hiddenIds.has(uid))
            .sort((a, b) => (index.lineById.get(a) ?? 0) - (index.lineById.get(b) ?? 0));
          segAsks.push(...carriedList);
          const activeCarriedUid = resolveCarriedActiveUserId(e, branchView, index);
          if (
            (activeCarriedUid && carriedUserRefSet.has(formatEntryRef(activeCarriedUid))) ||
            (carriedList.length > 0 && carriedList.every((uid) => carriedUserRefSet.has(formatEntryRef(uid))))
          ) {
            handedOffId = activeCarriedUid ?? carriedList[carriedList.length - 1] ?? handedOffId;
          }
          continue;
        }
        if (!isContentBearingEntry(e)) continue;
        const role = entryRole(e);
        if (role === "assistant") {
          segErrTracker.recordAssistantEntry(e, branchView.replacements);
          const txt = getVisibleAssistantText(e);
          if (txt) {
            segFallback = txt;
            if (isEffectiveAssistantRunEnding(e, branchView)) segSettled = txt;
          }
        } else if (role === "toolResult") {
          segErrTracker.recordToolResult(e, branchView.replacements, () => {
            const txt = cleanText(extractNodeText(e, branchView.replacements)).trim();
            return txt || null;
          });
        }
      }

      if (seenSettledReply && !segSettled && handedOffId !== null) {
        // Drop the handed-off unsettled turn and its preflight rejection errors, while preserving any
        // independent uncarried historical asks that were explicitly carried in the same summary (A4).
        for (const uid of segAsks) {
          if (!carriedUserRefSet.has(formatEntryRef(uid))) addUserAsk(uid);
        }
        continue;
      }
      for (const uid of segAsks) addUserAsk(uid);
      for (const err of segErrTracker.getUnresolved()) rawErrors.push(err.payload);
      if (segFallback) fallbackConclusion = segFallback;
      if (segSettled) {
        lastSettledConclusion = segSettled;
        seenSettledReply = true;
      }
    }
    const lastConclusion = lastSettledConclusion || fallbackConclusion;
    if (userAskEntries.length === 0 && !lastConclusion && rawErrors.length === 0) return;

    const allCarried = (params.graftCarriedUserRefs ?? []).filter((item) => item.ref && item.preview);
    const selectCarriedForTier = (
      tierAskRefSet: ReadonlySet<string>,
      maxRefs: number,
    ): Array<{ ref: string; preview: string }> => {
      const matching = allCarried.filter((item) => tierAskRefSet.has(item.ref));
      const other = allCarried.filter((item) => !tierAskRefSet.has(item.ref));
      return [...matching, ...other].slice(0, maxRefs);
    };
    // Cover all carried user refs that any tier could select in a separate carrying-side edit fingerprint.
    const carriedRefDepIds: string[] = [];
    for (const tier of DEPARTED_BRANCH_TIERS) {
      const tierAskRefSet = new Set(userAskEntries.slice(-tier.userAsksMax).map((a) => a.ref));
      for (const item of selectCarriedForTier(tierAskRefSet, tier.carriedRefsMax)) {
        const ln = parseLineRef(item.ref);
        const id = ln !== null ? index.idByLine.get(ln) : undefined;
        if (id && !carriedRefDepIds.includes(id)) carriedRefDepIds.push(id);
      }
    }

    const editFingerprint = computeDepartedBranchFingerprint(branchView, path);
    const carriedTargetPath = params.forkAncestorId ? getPathToEntry(index.byId, params.forkAncestorId) : [];
    const carriedView = createBranchIndexView(index, carriedTargetPath);
    const carriedRefFingerprint =
      carriedRefDepIds.length > 0 ? computeEntriesEditFingerprint(carriedView, carriedRefDepIds) : undefined;
    const existing = st.departedBranches.get(params.departedTipId);
    if (
      existing &&
      existing.editFingerprint === editFingerprint &&
      existing.carriedRefFingerprint === carriedRefFingerprint
    ) {
      return;
    }

    const tipLine = index.lineById.get(params.departedTipId);
    const tipRef = tipLine !== undefined ? formatLine(tipLine) : params.departedTipId;

    this.enqueueBackground(st, async (signal, capturedEpoch) => {
      const startedAt = performance.now();
      const emit = (diag: Omit<AmbientJevEvalDiag, "trigger" | "elapsedMs">) => {
        this.onEvalDiag?.(params.ctx, params.sm, {
          trigger: "departed_branch",
          elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
          targetEntryId: params.departedTipId,
          targetRef: tipRef,
          classifierProvider: this.cfg.provider,
          classifierModel: this.cfg.model,
          ...diag,
        });
      };

      const resolved = resolveClassifier(params.ctx, this.cfg.provider, this.cfg.model);
      if (!("registry" in resolved)) {
        emit({ outcome: "no_classifier", ...(resolved.error ? { errorMessage: resolved.error } : {}) });
        return;
      }
      const viaGraft = Boolean(
        (params.graftCarriedSummary && params.graftCarriedSummary.trim().length > 0) || allCarried.length > 0,
      );

      const questions: Record<string, ClassifierQuestion> = {
        branch_status: {
          type: "choice",
          instructions:
            "What is the ending state of THIS departed branch's own work (`user_asks` vs `last_conclusion`)? Ignore any separate next-turn task mentioned in `headline`, `graft_carried_summary`, or `graft_carried_user_refs`.",
          criteria: {
            completed:
              "The branch's own task(s) reached a clear answer, analysis, or verified deliverable in `last_conclusion` (earlier turns in `user_asks` that were already completed in their own turns do not make the branch unfinished; ignore new tasks starting on the next branch)",
            paused_unfinished:
              "The branch's latest task in `user_asks` is only partially done or awaiting user confirmation, OR an earlier ask in `user_asks` is explicitly still left pending/unresolved",
            dead_end_failed:
              "Branch ended in unresolved `errors`, a disproven hypothesis, or an abandoned approach without fulfilling its task",
          },
        },
        ...(viaGraft
          ? {
              has_uncarried_open_ask: {
                type: "bool",
                instructions:
                  "Did this departed branch leave a user request or deferred topic that was neither completed in `last_conclusion` nor carried into `graft_carried_summary` or `graft_carried_user_refs`?",
                criteria: {
                  true: "A user request or deferred topic in `user_asks` remains unfinished and is absent from both `graft_carried_summary` and `graft_carried_user_refs`",
                  false: "All user requests in `user_asks` were completed/disproven in `last_conclusion` or carried forward in `graft_carried_summary` or `graft_carried_user_refs`",
                },
              },
            }
          : {
              has_unfinished_ask: {
                type: "bool",
                instructions:
                  "Did this departed branch leave a user request or deferred topic unfinished when work paused?",
                criteria: {
                  true: "At least one user request or deferred topic in `user_asks` remained unfinished in `last_conclusion`",
                  false: "All user requests in `user_asks` were completed, answered, or cleanly abandoned in `last_conclusion`",
                },
              },
            }),
      };

      let state: JsonObject = {};
      let estTokens = Number.POSITIVE_INFINITY;
      let fits = false;
      for (const tier of DEPARTED_BRANCH_TIERS) {
        const tierAskEntries = userAskEntries.slice(-tier.userAsksMax);
        const tierAskRefSet = new Set(tierAskEntries.map((a) => a.ref));
        const tierAsks = tierAskEntries.map((a) => clipFlex(a.text, tier.userAskChars));
        const tierErrors = rawErrors.slice(-tier.errorsMax).map((err) => clipText(err, tier.errorChars));
        const carriedUserMap: JsonObject = {};
        for (const item of selectCarriedForTier(tierAskRefSet, tier.carriedRefsMax)) {
          const prior = carriedUserMap[item.ref];
          carriedUserMap[item.ref] = clipFlex(prior ? prior + "\n" + item.preview : item.preview, tier.carriedRefChars);
        }
        const hasCarriedUserRefs = Object.keys(carriedUserMap).length > 0;
        const tierState: JsonObject = {
          ...(params.headline ? { headline: clipText(params.headline, tier.headline) } : {}),
          ...(tierAsks.length > 0 ? { user_asks: tierAsks } : {}),
          ...(lastConclusion ? { last_conclusion: clipFlex(lastConclusion, tier.conclusion) } : {}),
          ...(tierErrors.length > 0 ? { errors: tierErrors } : {}),
          ...(params.graftCarriedSummary && params.graftCarriedSummary.trim().length > 0
            ? { graft_carried_summary: clipFlex(params.graftCarriedSummary, tier.carriedSummary) }
            : {}),
          ...(hasCarriedUserRefs ? { graft_carried_user_refs: carriedUserMap } : {}),
        };
        const m = fitsJevBudget(tierState, questions);
        state = tierState;
        estTokens = m.estTokens;
        fits = m.fits;
        if (fits) break;
      }
      if (!fits) {
        emit({ outcome: "error", estJevTokens: estTokens, errorMessage: "departed_branch_exceeded_token_budget" });
        return;
      }

      const res = await runClassifierWithTimeout(
        resolved.registry,
        resolved.model,
        state,
        questions,
        this.cfg.timeoutMs,
        signal,
      );
      if (st.epoch !== capturedEpoch) {
        emit({ outcome: "aborted", estJevTokens: estTokens });
        return;
      }
      if (!res.ok) {
        emit({
          outcome: res.kind,
          estJevTokens: estTokens,
          ...(res.stopReason ? { stopReason: res.stopReason } : {}),
          ...(res.errorMessage ? { errorMessage: res.errorMessage } : {}),
        });
        return;
      }

      const winner = readChoiceWinner(res.answers, "branch_status");
      const status =
        winner &&
        winner.prob >= BRANCH_STATUS_THRESHOLD &&
        (winner.choice === "completed" ||
          winner.choice === "paused_unfinished" ||
          winner.choice === "dead_end_failed")
          ? winner.choice
          : undefined;
      const openAskProb = viaGraft
        ? readBoolProb(res.answers, "has_uncarried_open_ask")
        : readBoolProb(res.answers, "has_unfinished_ask");
      const hasOpenAsk = openAskProb >= BRANCH_OPEN_ASK_THRESHOLD;

      const entry: DepartedBranchIndexEntry = {
        tipId: params.departedTipId,
        editFingerprint,
        ...(carriedRefDepIds.length > 0 && carriedRefFingerprint !== undefined ? { carriedRefDepIds, carriedRefFingerprint } : {}),
        ...(status ? { status } : {}),
        hasOpenAsk,
        updatedAt: Date.now(),
      };
      st.departedBranches.set(params.departedTipId, entry);
      this.scheduleSave(st);

      emit({
        outcome: "indexed",
        estJevTokens: estTokens,
        stopReason: res.stopReason,
        ...(status ? { branchStatus: status } : {}),
        hasOpenAsk,
      });
    });
  }
}