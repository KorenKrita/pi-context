#!/usr/bin/env bun
/**
 * Offline content-free telemetry summary for pi-context (ACM).
 * Focuses on graft effectiveness, post-graft archive recall / re-read rates,
 * observed pre/post request input, commit & recall latencies, and query/viewport/calibration health.
 *
 * Usage:
 *   bun scripts/telemetry-stats.ts [days=7] [telemetryDir] [--json] [--all] [--top=8]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ACM_METRICS_DIR, type AcmMetricRecord, type GraftBlockStats } from "../src/metrics.js";

const EVENT_FILE_RE = /^events-\d{4}-\d{2}\.jsonl$/;
const LINE_REF_RE = /^L(\d+)$/i;

const KNOWN_ERROR_CODES = new Set([
  "ARG_VALIDATION_ERROR",
  "BUDGET_EXCEEDED",
  "DROPPED_OPEN_USER_THREAD",
  "EMPTY_BLOCK",
  "EMPTY_PAYLOAD",
  "EMPTY_RANGE",
  "GRAFT_ALREADY_STAGED",
  "HEADLINE_REQUIRED",
  "INVALID_BLOCK",
  "INVALID_HEADLINE",
  "INVALID_INTEGER",
  "INVALID_PAYLOAD",
  "INVALID_RANGE",
  "INVALID_REF",
  "INVALID_REFS",
  "INVALID_REGEX",
  "INVALID_TARGET",
  "NO_ACTIVE_BATCH",
  "PATH_ERROR",
  "PREFER_SAFE_ANCHOR",
  "RANGE_TOO_LARGE",
  "READ_ERROR",
  "REF_NOT_CONTENT",
  "REF_NOT_FOUND",
  "SEARCH_ERROR",
  "TARGET_HIDDEN",
  "TARGET_NOT_FOUND",
  "TOOL_ERROR",
  "TOO_MANY_BLOCKS",
  "UNKNOWN",
  "UNSAFE_TARGET",
]);

function normalizeMetricErrorCode(code: string | undefined): string {
  if (!code) return "UNKNOWN";
  return KNOWN_ERROR_CODES.has(code) ? code : "OTHER_ERROR";
}

export interface CliOptions {
  days: number;
  all: boolean;
  dir: string;
  json: boolean;
  top: number;
  help: boolean;
}

export interface NumericSummary {
  count: number;
  sum: number;
  avg: number;
  min: number;
  p50: number;
  p95: number;
  max: number;
}

export interface GraftRecallRecord {
  sessionId: string;
  ts: string;
  summaryEntryId: string | null;
  summaryLine: number | null;
  originLine: number | null;
  targetKind: string;
  resolvedTarget: string | null;
  preserveVm: boolean;
  payloadPattern: string;
  estimatedPreTokens: number | null;
  estimatedResultTokens: number | null;
  estimatedSavings: number | null;
  estimatedReductionRatio: number | null;
  actualPreTokens: number | null;
  actualPostTokens: number | null;
  actualPreCacheReadTokens: number | null;
  actualPostCacheReadTokens: number | null;
  actualPreCacheWriteTokens: number | null;
  actualPostCacheWriteTokens: number | null;
  observedInputReductionTokens: number | null;
  observedInputReductionRatio: number | null;
  postGraftErrorRatio: number | null;
  postGraftAdjustedErrorRatio: number | null;
  departedTokens: number | null;
  departedEntryCount: number | null;
  departedUserTurns: number | null;
  payloadTokens: number | null;
  commitMs: number | null;
  stagedToOutcomeMs: number | null;
  postBarrierCount: number;
  postBarrierErrorCount: number;
  postBarrierTokens: number | null;
  archiveSearchCalls: number;
  archiveSearchHitCalls: number;
  archiveSearchHits: number;
  exactRereadCalls: number;
  recentRereadCalls: number;
  earlierRereadCalls: number;
  unknownAgeRereadCalls: number;
  uniqueRereadRefs: number;
  rereadChars: number;
  rereadImages: number;
  archivePathCalls: number;
  recallQueryMs: number;
  firstRecallAfterMs: number | null;
  hadArchiveSearch: boolean;
  hadExactReread: boolean;
  hadRecentReread: boolean;
  hadAnyRecall: boolean;
  hadAnyArchiveTouch: boolean;
}

export interface GraftBucketStats {
  key: string;
  grafts: number;
  recallGrafts: number;
  recallRate: number;
  exactRereadGrafts: number;
  exactRereadRate: number;
  recentRereadGrafts: number;
  recentRereadRate: number;
  avgExactRereads: number;
  actualPairCount: number;
  avgInputReductionTokens: number | null;
  avgPreTokens: number | null;
  avgPostTokens: number | null;
  avgReductionRatio: number | null;
  avgPayloadTokens: number | null;
}

export interface AcmTelemetrySummary {
  window: {
    days: number | null;
    dir: string | null;
    totalEvents: number;
    parseErrors: number;
    uniqueSessions: number;
    firstTs: string | null;
    lastTs: string | null;
  };
  eventCounts: Record<string, number>;
  tracerRevisionCounts: Array<[string, number]>;
  grafts: {
    attemptsTotal: number;
    attemptsByStage: Array<[string, number]>;
    attemptErrors: Array<[string, number]>;
    outcomesTotal: number;
    outcomesByOutcome: Array<[string, number]>;
    committedCount: number;
    droppedOutcomeCount: number;
    committedWithContinuationErrors: number;
    actualPairCount: number;
    actualPairUnavailableCount: number;
    preserveVmTrueCount: number;
    postBarrierTotal: number;
    postBarrierErrorTotal: number;
    recall: {
      graftsWithAnyRecall: number;
      recallRate: number;
      graftsWithExactReread: number;
      exactRereadRate: number;
      graftsWithRecentReread: number;
      recentRereadRate: number;
      graftsWithEarlierReread: number;
      graftsWithArchiveSearch: number;
      archiveSearchRate: number;
      graftsWithAnyArchiveTouch: number;
      anyArchiveTouchRate: number;
      totalExactRereadCalls: number;
      totalRecentRereadCalls: number;
      totalEarlierRereadCalls: number;
      totalUnknownAgeRereadCalls: number;
      totalUniqueRereadRefs: number;
      totalRereadChars: number;
      totalArchiveSearchCalls: number;
      totalArchiveSearchHitCalls: number;
      totalArchiveSearchHits: number;
      totalArchivePathCalls: number;
      exactRereadsPerRecalledGraft: NumericSummary | null;
      firstRecallAfterMs: NumericSummary | null;
      recallQueryMsPerRecalledGraft: NumericSummary | null;
    };
    attemptEstimates: {
      estimatedPreTokens: NumericSummary | null;
      estimatedResultTokens: NumericSummary | null;
      estimatedSavings: NumericSummary | null;
      estimatedReductionRatio: NumericSummary | null;
    };
    volumeAndLatency: {
      actualPreTokens: NumericSummary | null;
      actualPostTokens: NumericSummary | null;
      pairedPreTokens: NumericSummary | null;
      pairedPostTokens: NumericSummary | null;
      observedInputReductionTokens: NumericSummary | null;
      observedInputReductionRatio: NumericSummary | null;
      actualPreCacheReadTokens: NumericSummary | null;
      actualPostCacheReadTokens: NumericSummary | null;
      actualPreCacheWriteTokens: NumericSummary | null;
      actualPostCacheWriteTokens: NumericSummary | null;
      departedTokens: NumericSummary | null;
      payloadTokens: NumericSummary | null;
      postBarrierTokens: NumericSummary | null;
      commitMs: NumericSummary | null;
      stagedToOutcomeMs: NumericSummary | null;
    };
    byTargetKind: GraftBucketStats[];
    byPayloadPattern: GraftBucketStats[];
    byPreserveVm: GraftBucketStats[];
    byPreTokensBucket: GraftBucketStats[];
    topRecalledGrafts: GraftRecallRecord[];
  };
  queries: {
    total: number;
    byTool: Array<{
      tool: string;
      total: number;
      ok: number;
      okRate: number;
      elapsedMs: NumericSummary | null;
      topErrors: Array<[string, number]>;
    }>;
    search: {
      okTotal: number;
      byScope: Array<[string, number]>;
      regexCount: number;
      zeroHitCount: number;
      archiveMatchCalls: number;
      totalArchiveMatches: number;
      totalActiveMatches: number;
    };
    read: {
      okTotal: number;
      truncatedCount: number;
      emptyTextCount: number;
      withImagesCount: number;
      returnedChars: NumericSummary | null;
    };
  };
  viewport: {
    total: number;
    byRoute: Array<[string, number]>;
    byDecision: Array<[string, number]>;
    byZone: Array<[string, number]>;
    byTriggerReason: Array<[string, number]>;
    bySuppressReason: Array<[string, number]>;
    utilizationRatio: NumericSummary | null;
    viewTokens: NumericSummary | null;
    midTurnBaselineTotal: number;
    midTurnCommitted: number;
    midTurnDiscardReasons: Array<[string, number]>;
  };
  calibration: {
    total: number;
    byPredictedSource: Array<[string, number]>;
    absErrorRatio: NumericSummary | null;
    signedErrorRatioAvg: number | null;
    postGraftCount: number;
    postGraftAbsErrorRatio: NumericSummary | null;
    postGraftSignedErrorRatioAvg: number | null;
    postGraftAdjustedCount: number;
    postGraftAdjustedAbsErrorRatio: NumericSummary | null;
    postGraftAdjustedSignedErrorRatioAvg: number | null;
    postGraftUnadjustedPostBarrierCount: number;
  };
  archiveHints: {
    evalTotal: number;
    belowReasons: Array<[string, number]>;
    byOutcome: Array<[string, number]>;
    candidatesPresentCount: number;
    hitCount: number;
    hitRateWhenCandidates: number | null;
    hitWithCandidatesCount: number;
    elapsedMs: NumericSummary | null;
    classifierAuthMissingCount: number;
    candidateWaitCount: number;
    candidateWaitByOutcome: Array<[string, number]>;
    candidateWaitElapsedMs: NumericSummary | null;
    gateScore: NumericSummary | null;
    deliveryTotal: number;
    deliveryByStatus: Array<[string, number]>;
    shadowTotal: number;
    shadowByOutcome: Array<[string, number]>;
    shadowWouldHitCount: number;
    shadowDisagreementWithLiveCount: number;
    shadowElapsedMs: NumericSummary | null;
  };
  graftPreflight: {
    total: number;
    byOutcome: Array<[string, number]>;
    elapsedMs: NumericSummary | null;
    forceRootCount: number;
    sameThreadRequestedCount: number;
    sameThreadScoredCount: number;
    classifierAuthMissingCount: number;
    classifierResultElapsedMs: NumericSummary | null;
  };
  ambientJev: {
    total: number;
    byTrigger: Array<[string, number]>;
    byOutcome: Array<[string, number]>;
    elapsedMs: NumericSummary | null;
  };
  safetyAndLifecycle: {
    hostCompactionTotal: number;
    hostCompactionByPhaseReason: Array<[string, number]>;
    projectionAnomalyTotal: number;
    projectionMissingRefsTotal: number;
    promptGuidanceByAction: Array<[string, number]>;
    sessionLifecycleByPhase: Array<[string, number]>;
  };
}

export function defaultTelemetryDir(): string {
  const envDir = process.env.PI_ACM_TELEMETRY_DIR?.trim();
  if (envDir) return envDir;
  return DEFAULT_ACM_METRICS_DIR;
}

export function parseCliArgs(argv: readonly string[]): CliOptions {
  let days = 7;
  let all = false;
  let dir = "";
  let json = false;
  let top = 8;
  let help = false;
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--days" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) days = Math.max(1, Math.floor(parsed));
    } else if (arg.startsWith("--days=")) {
      const parsed = Number(arg.slice("--days=".length));
      if (Number.isFinite(parsed) && parsed > 0) days = Math.max(1, Math.floor(parsed));
    } else if (arg === "--dir" && i + 1 < argv.length) {
      dir = argv[++i]!;
    } else if (arg.startsWith("--dir=")) {
      dir = arg.slice("--dir=".length);
    } else if (arg === "--top" && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 0) top = Math.floor(parsed);
    } else if (arg.startsWith("--top=")) {
      const parsed = Number(arg.slice("--top=".length));
      if (Number.isFinite(parsed) && parsed >= 0) top = Math.floor(parsed);
    } else if (!arg.startsWith("-")) {
      positionals.push(arg);
    }
  }

  if (positionals[0] !== undefined) {
    if (positionals[0] === "all") {
      all = true;
    } else {
      const parsed = Number(positionals[0]);
      if (Number.isFinite(parsed) && parsed > 0) {
        days = Math.max(1, parsed);
      } else if (!dir) {
        dir = positionals[0];
      }
    }
  }
  if (positionals[1] !== undefined && !dir) {
    dir = positionals[1];
  }

  return {
    days,
    all,
    dir: dir || defaultTelemetryDir(),
    json,
    top,
    help,
  };
}

export function parseTelemetryLines(
  raw: string,
  cutoffMs: number | null,
): { events: AcmMetricRecord[]; parseErrors: number } {
  const events: AcmMetricRecord[] = [];
  let parseErrors = 0;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as AcmMetricRecord;
      if (!obj || typeof obj !== "object" || typeof obj.event !== "string") {
        parseErrors++;
        continue;
      }
      if (cutoffMs !== null) {
        const t = Date.parse(obj.ts);
        if (!Number.isFinite(t) || t < cutoffMs) continue;
      }
      events.push(obj);
    } catch {
      parseErrors++;
    }
  }
  return { events, parseErrors };
}

function topCounts(items: readonly string[], limit = 8): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const item of items) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit);
}

function finiteNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

function nonnegativeNumber(n: unknown): number | null {
  return finiteNumber(n) && n >= 0 ? n : null;
}

function summarizeNumbers(values: readonly (number | null | undefined)[]): NumericSummary | null {
  const clean = values.filter(finiteNumber).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  let sum = 0;
  for (const n of clean) sum += n;
  const pick = (p: number): number => {
    const idx = Math.min(clean.length - 1, Math.max(0, Math.ceil(p * clean.length) - 1));
    return clean[idx]!;
  };
  return {
    count: clean.length,
    sum,
    avg: sum / clean.length,
    min: clean[0]!,
    p50: pick(0.5),
    p95: pick(0.95),
    max: clean[clean.length - 1]!,
  };
}

function parseLineRef(ref: string | null | undefined): number | null {
  if (!ref) return null;
  const m = LINE_REF_RE.exec(ref.trim());
  if (!m) return null;
  const line = Number(m[1]);
  return Number.isInteger(line) && line >= 1 ? line : null;
}

function classifyPayloadPattern(stats: GraftBlockStats | undefined): string {
  if (!stats) return "unknown";
  const hasRange = stats.verbatimRange > 0;
  const hasVerbatim = stats.verbatim > 0 || hasRange;
  const hasSynthesis = stats.synthesis > 0;
  const hasRefs = stats.synthesisWithRefs > 0;
  if (hasVerbatim && hasSynthesis) {
    return hasRange ? "range+synthesis" : "verbatim+synthesis";
  }
  if (hasVerbatim) {
    return hasRange ? "range_only" : "verbatim_only";
  }
  if (hasSynthesis) {
    return hasRefs ? "synthesis_with_refs" : "synthesis_only";
  }
  return "empty_or_other";
}

function classifyPreTokensBucket(preTokens: number | null): string {
  if (preTokens === null) return "unknown";
  if (preTokens < 150_000) return "<150k";
  if (preTokens < 300_000) return "150k-300k";
  return ">=300k";
}

function elapsedBetween(
  start: { ts: string; monoMs?: number; procId?: string },
  end: { ts: string; monoMs?: number; procId?: string },
): number | null {
  if (
    start.procId &&
    end.procId &&
    start.procId === end.procId &&
    typeof start.monoMs === "number" &&
    typeof end.monoMs === "number" &&
    Number.isFinite(start.monoMs) &&
    Number.isFinite(end.monoMs)
  ) {
    const diff = end.monoMs - start.monoMs;
    if (diff >= 0) return Math.round(diff * 100) / 100;
  }
  const s = Date.parse(start.ts);
  const e = Date.parse(end.ts);
  if (Number.isFinite(s) && Number.isFinite(e) && e >= s) {
    return e - s;
  }
  return null;
}

type RereadClassification = "not_archive" | "departed_recent" | "archived_earlier" | "archived_unknown";

function classifyLineForGraft(
  line: number,
  graft: {
    targetKind: string;
    resolvedTargetLine: number | null;
    summaryLine: number | null;
    originLine: number | null;
    prevSummaryLine: number | null;
    hadPrevBoundary: boolean;
  },
): RereadClassification {
  if (line <= 1) return "not_archive";
  if (graft.summaryLine !== null && line >= graft.summaryLine) return "not_archive";

  const isAncestorTarget =
    graft.targetKind === "ancestor" ||
    graft.targetKind === "before_current_turn" ||
    graft.targetKind === "same_branch";

  if (isAncestorTarget && graft.resolvedTargetLine !== null) {
    if (line <= graft.resolvedTargetLine) return "not_archive";
    if (graft.originLine === null || line <= graft.originLine) return "departed_recent";
    return "archived_unknown";
  }

  if (graft.targetKind === "other_branch_tip") {
    if (graft.resolvedTargetLine !== null && line === graft.resolvedTargetLine) return "not_archive";
    if (
      graft.prevSummaryLine !== null &&
      graft.originLine !== null &&
      line > graft.prevSummaryLine &&
      line <= graft.originLine
    ) {
      return "departed_recent";
    }
    return "archived_earlier";
  }

  // targetKind === "root" or unknown
  if (graft.prevSummaryLine !== null) {
    if (graft.originLine !== null && line > graft.prevSummaryLine && line <= graft.originLine) {
      return "departed_recent";
    }
    if (line <= graft.prevSummaryLine) {
      return "archived_earlier";
    }
    return "archived_unknown";
  }

  if (!graft.hadPrevBoundary) {
    if (graft.originLine === null || line <= graft.originLine) return "departed_recent";
  }

  return "archived_unknown";
}

function buildGraftBuckets(
  records: readonly GraftRecallRecord[],
  keyFn: (r: GraftRecallRecord) => string,
): GraftBucketStats[] {
  const groups = new Map<string, GraftRecallRecord[]>();
  for (const r of records) {
    const key = keyFn(r);
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const rows: GraftBucketStats[] = [];
  for (const [key, list] of groups.entries()) {
    const grafts = list.length;
    const recallGrafts = list.filter((r) => r.hadAnyRecall).length;
    const exactRereadGrafts = list.filter((r) => r.hadExactReread).length;
    const recentRereadGrafts = list.filter((r) => r.hadRecentReread).length;
    const totalExact = list.reduce((acc, r) => acc + r.exactRereadCalls, 0);
    const paired = list.filter((r) => r.observedInputReductionRatio !== null);
    const preStats = summarizeNumbers(paired.map((r) => r.actualPreTokens));
    const postStats = summarizeNumbers(paired.map((r) => r.actualPostTokens));
    const redStats = summarizeNumbers(paired.map((r) => r.observedInputReductionRatio));
    const payloadStats = summarizeNumbers(
      list.map((r) => r.payloadTokens).filter((v): v is number => v !== null),
    );
    rows.push({
      key,
      grafts,
      recallGrafts,
      recallRate: grafts > 0 ? recallGrafts / grafts : 0,
      exactRereadGrafts,
      exactRereadRate: grafts > 0 ? exactRereadGrafts / grafts : 0,
      recentRereadGrafts,
      recentRereadRate: grafts > 0 ? recentRereadGrafts / grafts : 0,
      avgExactRereads: grafts > 0 ? totalExact / grafts : 0,
      actualPairCount: paired.length,
      avgInputReductionTokens: summarizeNumbers(paired.map((r) => r.observedInputReductionTokens))?.avg ?? null,
      avgPreTokens: preStats ? preStats.avg : null,
      avgPostTokens: postStats ? postStats.avg : null,
      avgReductionRatio: redStats ? redStats.avg : null,
      avgPayloadTokens: payloadStats ? payloadStats.avg : null,
    });
  }
  return rows.sort((a, b) => b.grafts - a.grafts || b.recallRate - a.recallRate || a.key.localeCompare(b.key));
}

type GraftAttempt = Extract<AcmMetricRecord, { event: "acm_graft_attempt" }>;
type GraftOutcome = Extract<AcmMetricRecord, { event: "acm_graft_outcome" }>;
type Calibration = Extract<AcmMetricRecord, { event: "turn_calibration_check" }>;

function indexUnique<T>(index: Map<string, T | null>, key: string | undefined, event: T): void {
  if (key) index.set(key, index.has(key) ? null : event);
}

function isMeasuredCalibration(cal: Calibration): boolean {
  return cal.turnOutcome === "completed" && finiteNumber(cal.actualInputTokens) && cal.actualInputTokens > 0;
}

function isMatchingTurn(outcome: GraftOutcome, evidence: GraftAttempt | Calibration, offset: 0 | 1): boolean {
  if (outcome.procId !== evidence.procId || outcome.runId !== evidence.runId) return false;
  if (outcome.turnSeq !== undefined && evidence.turnSeq !== undefined &&
      outcome.turnSeq + offset !== evidence.turnSeq) return false;
  const dt = finiteNumber(outcome.monoMs) && finiteNumber(evidence.monoMs)
    ? evidence.monoMs - outcome.monoMs : Date.parse(evidence.ts) - Date.parse(outcome.ts);
  return offset === 0 ? dt <= 0 : dt >= 0;
}

export function summarizeAcmTelemetry(
  events: readonly AcmMetricRecord[],
  meta: { days: number | null; dir: string | null; parseErrors: number; top?: number },
): AcmTelemetrySummary {
  const topLimit = meta.top ?? 8;
  const eventCounts: Record<string, number> = {};
  const sessions = new Set<string>();
  let firstTs: string | null = null;
  let lastTs: string | null = null;

  for (const ev of events) {
    eventCounts[ev.event] = (eventCounts[ev.event] ?? 0) + 1;
    if (ev.sessionId) sessions.add(ev.sessionId);
    if (ev.ts) {
      if (firstTs === null || ev.ts < firstTs) firstTs = ev.ts;
      if (lastTs === null || ev.ts > lastTs) lastTs = ev.ts;
    }
  }

  // Group events per session in stable chronological order for graft -> post-graft recall attribution
  type IndexedEvent = { idx: number; t: number; ev: AcmMetricRecord };
  const bySession = new Map<string, IndexedEvent[]>();
  events.forEach((ev, idx) => {
    const sid = ev.sessionId || "__unknown__";
    const t = Date.parse(ev.ts);
    const list = bySession.get(sid);
    const item: IndexedEvent = { idx, t: Number.isFinite(t) ? t : 0, ev };
    if (list) list.push(item);
    else bySession.set(sid, [item]);
  });

  const graftRecords: GraftRecallRecord[] = [];
  const graftAttempts: GraftAttempt[] = [];
  const graftOutcomes: GraftOutcome[] = [];

  for (const [sid, rawList] of bySession.entries()) {
    const list = rawList.slice().sort((a, b) => a.t - b.t || a.idx - b.idx);

    const stagedByToolCall = new Map<string, GraftAttempt | null>();
    const stagedByBatch = new Map<string, GraftAttempt | null>();
    const outcomeByBatch = new Map<string, GraftOutcome | null>();
    const outcomeBySummary = new Map<string, GraftOutcome | null>();
    const preCalByBatch = new Map<string, Calibration | null>();
    const postCalBySummary = new Map<string, Calibration | null>();

    for (const { ev } of list) {
      if (ev.event === "acm_graft_attempt") {
        graftAttempts.push(ev);
        if (ev.stage === "staged" && ev.ok) {
          indexUnique(stagedByToolCall, ev.toolCallId, ev);
          indexUnique(stagedByBatch, ev.batchEntryId, ev);
        }
      } else if (ev.event === "acm_graft_outcome") {
        graftOutcomes.push(ev);
        indexUnique(outcomeByBatch, ev.batchEntryId, ev);
        indexUnique(outcomeBySummary, ev.committedSummaryEntryId, ev);
      } else if (ev.event === "turn_calibration_check") {
        indexUnique(preCalByBatch, ev.batchEntryId, ev);
        indexUnique(postCalBySummary, ev.postGraftSummaryEntryId, ev);
      }
    }

    // Collect committed grafts in chronological order for this session
    interface CommittedGraftSlot {
      pos: number;
      outcome: GraftOutcome;
      attempt: GraftAttempt | null;
      summaryEntryId: string | null;
      summaryLine: number | null;
      originLine: number | null;
      targetKind: string;
      resolvedTarget: string | null;
      resolvedTargetLine: number | null;
      prevSummaryLine: number | null;
      hadPrevBoundary: boolean;
      departedEntryIdSet: ReadonlySet<string> | null;
    }

    const committedSlots: CommittedGraftSlot[] = [];
    const summaryLineById = new Map<string, number>();
    const consumedStaged = new Set<GraftAttempt>();

    for (let pos = 0; pos < list.length; pos++) {
      const ev = list[pos]!.ev;
      if (ev.event !== "acm_graft_outcome" || ev.outcome !== "committed") continue;

      const byBatch = ev.batchEntryId ? stagedByBatch.get(ev.batchEntryId) : undefined;
      const byToolCall = ev.toolCallId ? stagedByToolCall.get(ev.toolCallId) : undefined;
      const staged = byBatch === undefined ||
        (byBatch === null && byToolCall?.batchEntryId === ev.batchEntryId) ? byToolCall : byBatch;
      const attempt = staged && ev.sessionId && !consumedStaged.has(staged) &&
        (!ev.batchEntryId || outcomeByBatch.get(ev.batchEntryId) === ev) &&
        !(ev.batchEntryId && staged.batchEntryId && ev.batchEntryId !== staged.batchEntryId) &&
        !(ev.toolCallId && staged.toolCallId && ev.toolCallId !== staged.toolCallId) &&
        isMatchingTurn(ev, staged, 0) ? staged : null;
      if (attempt) consumedStaged.add(attempt);

      const summaryEntryId = ev.committedSummaryEntryId ?? null;
      const summaryLine = typeof ev.committedSummaryLine === "number" ? ev.committedSummaryLine : null;
      const originLine = parseLineRef(ev.originRef);
      const resolvedTarget = attempt?.resolvedTarget ?? ev.resolvedTarget ?? null;
      const resolvedTargetLine = parseLineRef(resolvedTarget);
      const targetKind =
        attempt?.targetKind ??
        (resolvedTarget === "root" || ev.rawTo === "root"
          ? "root"
          : ev.rawTo === "before_current_turn"
            ? "before_current_turn"
            : "unknown");

      const prevBoundaryId = ev.boundaryId ?? attempt?.boundaryId;
      const prevSummaryLine =
        prevBoundaryId && summaryLineById.has(prevBoundaryId)
          ? summaryLineById.get(prevBoundaryId)!
          : null;

      const departedEntryIdSet = Array.isArray(ev.departedEntryIds) ? new Set(ev.departedEntryIds) : null;

      committedSlots.push({
        pos,
        outcome: ev,
        attempt,
        summaryEntryId,
        summaryLine,
        originLine,
        targetKind,
        resolvedTarget,
        resolvedTargetLine,
        prevSummaryLine,
        hadPrevBoundary: Boolean(prevBoundaryId),
        departedEntryIdSet,
      });

      if (summaryEntryId && summaryLine !== null) {
        summaryLineById.set(summaryEntryId, summaryLine);
      }
    }

    const priorDepartedIds = new Set<string>();
    for (let i = 0; i < committedSlots.length; i++) {
      const slot = committedSlots[i]!;
      const nextSlotPos = i + 1 < committedSlots.length ? committedSlots[i + 1]!.pos : list.length;

      let archiveSearchCalls = 0;
      let archiveSearchHitCalls = 0;
      let archiveSearchHits = 0;
      let exactRereadCalls = 0;
      let recentRereadCalls = 0;
      let earlierRereadCalls = 0;
      let unknownAgeRereadCalls = 0;
      const uniqueRefs = new Set<string>();
      let rereadChars = 0;
      let rereadImages = 0;
      let archivePathCalls = 0;
      let recallQueryMs = 0;
      let firstRecallEvent: AcmMetricRecord | null = null;

      for (let pos = slot.pos + 1; pos < list.length; pos++) {
        const ev = list[pos]!.ev;
        if (ev.event !== "acm_query" || !ev.ok) continue;

        // Primary attribution: exact graftBoundaryId (survives model switches/edits on same branch),
        // falling back to boundaryId for legacy records without graftBoundaryId.
        if (slot.summaryEntryId !== null) {
          const queryGraftBoundary = ev.graftBoundaryId !== undefined ? ev.graftBoundaryId : ev.boundaryId;
          if (queryGraftBoundary !== slot.summaryEntryId) continue;
        } else if (pos >= nextSlotPos) {
          break;
        }

        if (ev.tool === "acm_search") {
          const archiveMatches = ev.archiveMatchCount ?? 0;
          const isArchiveSearchAttempt = ev.scope === "archive" || (ev.scope === "all" && archiveMatches > 0);
          if (isArchiveSearchAttempt) {
            archiveSearchCalls++;
            if (archiveMatches > 0) {
              archiveSearchHitCalls++;
              archiveSearchHits += archiveMatches;
              recallQueryMs += ev.elapsedMs;
              if (firstRecallEvent === null) firstRecallEvent = ev;
            }
          }
        } else if (ev.tool === "acm_read") {
          const refLine = parseLineRef(ev.ref);
          if (refLine !== null) {
            let cls: RereadClassification;
            if (ev.targetOnActivePath === true) {
              cls = "not_archive";
            } else if (ev.targetOnActivePath === false) {
              if (slot.departedEntryIdSet && ev.targetEntryId) {
                cls = slot.departedEntryIdSet.has(ev.targetEntryId)
                  ? "departed_recent"
                  : priorDepartedIds.has(ev.targetEntryId)
                    ? "archived_earlier"
                    : "archived_unknown";
              } else {
                const fallback = classifyLineForGraft(refLine, slot);
                cls = fallback === "not_archive" ? "archived_unknown" : fallback;
              }
            } else {
              if (slot.departedEntryIdSet && ev.targetEntryId && slot.departedEntryIdSet.has(ev.targetEntryId)) {
                cls = "departed_recent";
              } else {
                cls = classifyLineForGraft(refLine, slot);
              }
            }
            if (cls !== "not_archive") {
              exactRereadCalls++;
              if (cls === "departed_recent") recentRereadCalls++;
              else if (cls === "archived_earlier") earlierRereadCalls++;
              else unknownAgeRereadCalls++;
              uniqueRefs.add(`L${refLine}`);
              rereadChars += ev.returnedChars ?? 0;
              rereadImages += ev.imageCount ?? 0;
              recallQueryMs += ev.elapsedMs;
              if (firstRecallEvent === null) firstRecallEvent = ev;
            }
          }
        } else if (ev.tool === "acm_path") {
          const fromLine = parseLineRef(ev.from);
          if (fromLine !== null && classifyLineForGraft(fromLine, slot) !== "not_archive") {
            archivePathCalls++;
            recallQueryMs += ev.elapsedMs;
          }
        }
      }

      const outcome = slot.outcome;
      const estimatedPreTokens = nonnegativeNumber(slot.attempt?.preTokens);
      const estimatedResultTokens = nonnegativeNumber(slot.attempt?.estimatedResultTokens) ??
        nonnegativeNumber(outcome.estimatedResultTokens);
      const estimatedSavings = finiteNumber(slot.attempt?.estimatedSavings) ? slot.attempt.estimatedSavings :
        estimatedPreTokens !== null && estimatedResultTokens !== null ? estimatedPreTokens - estimatedResultTokens : null;
      const estimatedReductionRatio =
        estimatedPreTokens !== null && estimatedPreTokens > 0 && estimatedSavings !== null
          ? estimatedSavings / estimatedPreTokens
          : null;

      const eligible = outcome.sessionId && !outcome.aborted && !outcome.anyToolError &&
        (outcome.turnOutcome === undefined || outcome.turnOutcome === "completed");
      const batch = outcome.batchEntryId;
      const summary = outcome.committedSummaryEntryId;
      const pre = eligible && batch && outcomeByBatch.get(batch) === outcome ? preCalByBatch.get(batch) : null;
      const post = eligible && summary && outcomeBySummary.get(summary) === outcome ? postCalBySummary.get(summary) : null;
      const preCal = pre && isMeasuredCalibration(pre) && isMatchingTurn(outcome, pre, 0) ? pre : null;
      const postCal = post &&
        (!post.batchEntryId || (post.batchEntryId !== batch && preCalByBatch.get(post.batchEntryId) === post)) &&
        isMeasuredCalibration(post) && isMatchingTurn(outcome, post, 1) ? post : null;
      const actualPreTokens = preCal?.actualInputTokens ?? null;
      const actualPostTokens = postCal?.actualInputTokens ?? null;
      const observedInputReductionTokens = actualPreTokens !== null && actualPostTokens !== null
        ? actualPreTokens - actualPostTokens : null;
      const observedInputReductionRatio = observedInputReductionTokens !== null && actualPreTokens !== null
        ? observedInputReductionTokens / actualPreTokens : null;
      const postGraftErrorRatio = finiteNumber(postCal?.postGraftErrorRatio) ? postCal.postGraftErrorRatio : null;
      const postBarrierCount = outcome.postBarrierCount ?? 0;
      const postBarrierTokens = nonnegativeNumber(outcome.postBarrierTokens) ??
        (outcome.postBarrierCount === 0 ? 0 : null);
      const postGraftBaseEst = nonnegativeNumber(postCal?.postGraftEstimatedTokens) ?? estimatedResultTokens;
      const postGraftAdjustedErrorRatio =
        actualPostTokens !== null && postGraftBaseEst !== null && postBarrierTokens !== null
          ? (actualPostTokens - (postGraftBaseEst + postBarrierTokens)) / actualPostTokens
          : null;

      const commitMs = nonnegativeNumber(outcome.commitMs);
      const stagedToOutcomeMs = slot.attempt ? elapsedBetween(slot.attempt, outcome) : null;
      const firstRecallAfterMs = firstRecallEvent ? elapsedBetween(slot.outcome, firstRecallEvent) : null;

      const hadArchiveSearch = archiveSearchHitCalls > 0;
      const hadExactReread = exactRereadCalls > 0;
      const hadRecentReread = recentRereadCalls > 0;
      const hadAnyRecall = hadArchiveSearch || hadExactReread;
      const hadAnyArchiveTouch = hadAnyRecall || archiveSearchCalls > 0 || archivePathCalls > 0;

      graftRecords.push({
        sessionId: sid,
        ts: slot.outcome.ts,
        summaryEntryId: slot.summaryEntryId,
        summaryLine: slot.summaryLine,
        originLine: slot.originLine,
        targetKind: slot.targetKind,
        resolvedTarget: slot.resolvedTarget,
        preserveVm: Boolean(slot.outcome.preserveVm ?? slot.attempt?.preserveVm),
        payloadPattern: classifyPayloadPattern(slot.attempt?.blockStats),
        estimatedPreTokens,
        estimatedResultTokens,
        estimatedSavings,
        estimatedReductionRatio,
        actualPreTokens,
        actualPostTokens,
        actualPreCacheReadTokens: nonnegativeNumber(preCal?.actualCacheReadTokens),
        actualPostCacheReadTokens: nonnegativeNumber(postCal?.actualCacheReadTokens),
        actualPreCacheWriteTokens: nonnegativeNumber(preCal?.actualCacheWriteTokens),
        actualPostCacheWriteTokens: nonnegativeNumber(postCal?.actualCacheWriteTokens),
        observedInputReductionTokens,
        observedInputReductionRatio,
        postGraftErrorRatio,
        postGraftAdjustedErrorRatio,
        departedTokens: typeof slot.outcome.departedTokens === "number" ? slot.outcome.departedTokens : null,
        departedEntryCount:
          typeof slot.outcome.departedEntryCount === "number" ? slot.outcome.departedEntryCount : null,
        departedUserTurns:
          typeof slot.outcome.departedUserTurns === "number" ? slot.outcome.departedUserTurns : null,
        payloadTokens: typeof slot.attempt?.payloadTokens === "number" ? slot.attempt.payloadTokens : null,
        commitMs,
        stagedToOutcomeMs,
        postBarrierCount,
        postBarrierErrorCount: slot.outcome.postBarrierErrorCount ?? 0,
        postBarrierTokens,
        archiveSearchCalls,
        archiveSearchHitCalls,
        archiveSearchHits,
        exactRereadCalls,
        recentRereadCalls,
        earlierRereadCalls,
        unknownAgeRereadCalls,
        uniqueRereadRefs: uniqueRefs.size,
        rereadChars,
        rereadImages,
        archivePathCalls,
        recallQueryMs: Math.round(recallQueryMs * 100) / 100,
        firstRecallAfterMs,
        hadArchiveSearch,
        hadExactReread,
        hadRecentReread,
        hadAnyRecall,
        hadAnyArchiveTouch,
      });
      if (slot.departedEntryIdSet) {
        for (const id of slot.departedEntryIdSet) priorDepartedIds.add(id);
      }
    }
  }

  const committedCount = graftRecords.length;
  const paired = graftRecords.filter((r) => r.observedInputReductionRatio !== null);
  const recalledGrafts = graftRecords.filter((r) => r.hadAnyRecall);
  const exactRereadGrafts = graftRecords.filter((r) => r.hadExactReread);
  const recentRereadGrafts = graftRecords.filter((r) => r.hadRecentReread);
  const earlierRereadGrafts = graftRecords.filter((r) => r.earlierRereadCalls > 0);
  const archiveSearchGrafts = graftRecords.filter((r) => r.hadArchiveSearch);
  const anyTouchGrafts = graftRecords.filter((r) => r.hadAnyArchiveTouch);

  const topRecalledGrafts = graftRecords
    .filter((r) => r.hadAnyArchiveTouch)
    .sort(
      (a, b) =>
        b.exactRereadCalls - a.exactRereadCalls ||
        b.archiveSearchCalls - a.archiveSearchCalls ||
        b.archivePathCalls - a.archivePathCalls ||
        b.ts.localeCompare(a.ts),
    )
    .slice(0, topLimit);

  // [2] Queries
  const queryEvents = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "acm_query" }> => e.event === "acm_query",
  );
  const toolOrder = ["acm_read", "acm_search", "acm_path", "acm_tree"] as const;
  const queriesByTool = toolOrder
    .map((tool) => {
      const subset = queryEvents.filter((q) => q.tool === tool);
      const okCount = subset.filter((q) => q.ok).length;
      const errCodes = subset
        .filter((q) => !q.ok)
        .map((q) => normalizeMetricErrorCode(q.errorCode));
      return {
        tool,
        total: subset.length,
        ok: okCount,
        okRate: subset.length > 0 ? okCount / subset.length : 0,
        elapsedMs: summarizeNumbers(subset.map((q) => q.elapsedMs)),
        topErrors: topCounts(errCodes, 5),
      };
    })
    .filter((row) => row.total > 0);

  const okSearches = queryEvents.filter((q) => q.tool === "acm_search" && q.ok);
  const okReads = queryEvents.filter((q) => q.tool === "acm_read" && q.ok);

  // [3] Viewport & mid-turn baselines
  const viewports = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "viewport_eval" }> => e.event === "viewport_eval",
  );
  const midTurns = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "mid_turn_baseline_commit" }> =>
      e.event === "mid_turn_baseline_commit",
  );

  // [4] Token calibration
  const calibrations = events.filter((e): e is Calibration => e.event === "turn_calibration_check");
  const errorRatios = calibrations.filter(isMeasuredCalibration).map((c) => c.errorRatio).filter(finiteNumber);
  const measuredPostGrafts = graftRecords.filter((r) => r.actualPostTokens !== null);
  const postGraftRatios = measuredPostGrafts.map((r) => r.postGraftErrorRatio).filter(finiteNumber);
  const postGraftAdjustedRatios = measuredPostGrafts.map((r) => r.postGraftAdjustedErrorRatio).filter(finiteNumber);
  const postGraftUnadjustedPostBarrierCount = measuredPostGrafts.filter(
    (r) => r.postBarrierCount > 0 && r.postBarrierTokens === null,
  ).length;

  // [5] Archive hints
  const hintEvals = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "archive_hints_eval" }> => e.event === "archive_hints_eval",
  );
  const hintDeliveries = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "archive_hints_delivery" }> =>
      e.event === "archive_hints_delivery",
  );
  const hintShadows = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "archive_hints_shadow_eval" }> =>
      e.event === "archive_hints_shadow_eval",
  );
  const shadowWouldHits = hintShadows.filter((e) => e.outcome === "would_hit");
  const shadowDisagreements = shadowWouldHits.filter((e) => e.liveOutcome !== "hit");
  const evalsWithCandidates = hintEvals.filter((e) => finiteNumber(e.validCandidates) && e.validCandidates > 0);
  const candidateWaits = evalsWithCandidates.filter((e) =>
    e.classifierAuthMissing !== true &&
    ["hit", "below_threshold", "timeout", "error", "bad_response", "stale_dropped"].includes(e.outcome),
  );
  const hitsWithCandidates = evalsWithCandidates.filter((e) => e.outcome === "hit").length;
  const preflights = events.filter((e) => e.event === "graft_preflight");
  // The generic error outcome may be a local budget failure, not a classifier result.
  const preflightClassifierResults = preflights.filter((e) =>
    e.classifierAuthMissing !== true &&
    ["allowed", "blocked_dropped_open", "blocked_prefer_anchor", "timeout", "bad_response"].includes(e.outcome),
  );
  const ambientEvals = events.filter((e) => e.event === "ambient_jev_eval");
  const evalHits = hintEvals.filter((e) => e.outcome === "hit").length;

  // [6] Safety & lifecycle
  const compactions = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "host_compaction" }> => e.event === "host_compaction",
  );
  const anomalies = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "context_projection_anomaly" }> =>
      e.event === "context_projection_anomaly",
  );
  const guidances = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "prompt_guidance" }> => e.event === "prompt_guidance",
  );
  const lifecycles = events.filter(
    (e): e is Extract<AcmMetricRecord, { event: "session_lifecycle" }> => e.event === "session_lifecycle",
  );

  return {
    window: {
      days: meta.days,
      dir: meta.dir,
      totalEvents: events.length,
      parseErrors: meta.parseErrors,
      uniqueSessions: sessions.size,
      firstTs,
      lastTs,
    },
    eventCounts,
    tracerRevisionCounts: topCounts(events.map((e) =>
      finiteNumber(e.tracerRev) && Number.isInteger(e.tracerRev) && e.tracerRev > 0 ? String(e.tracerRev) : "legacy/unknown",
    ), Infinity),
    grafts: {
      attemptsTotal: graftAttempts.length,
      attemptsByStage: topCounts(graftAttempts.map((a) => a.stage)),
      attemptErrors: topCounts(
        graftAttempts
          .filter((a) => !a.ok)
          .map((a) => `${a.stage}:${normalizeMetricErrorCode(a.errorCode)}`),
      ),
      outcomesTotal: graftOutcomes.length,
      outcomesByOutcome: topCounts(graftOutcomes.map((o) => o.outcome)),
      committedCount,
      droppedOutcomeCount: graftOutcomes.length - committedCount,
      committedWithContinuationErrors: graftRecords.filter((r) => r.postBarrierErrorCount > 0).length,
      actualPairCount: paired.length,
      actualPairUnavailableCount: committedCount - paired.length,
      preserveVmTrueCount: graftRecords.filter((r) => r.preserveVm).length,
      postBarrierTotal: graftRecords.reduce((acc, r) => acc + r.postBarrierCount, 0),
      postBarrierErrorTotal: graftRecords.reduce((acc, r) => acc + r.postBarrierErrorCount, 0),
      recall: {
        graftsWithAnyRecall: recalledGrafts.length,
        recallRate: committedCount > 0 ? recalledGrafts.length / committedCount : 0,
        graftsWithExactReread: exactRereadGrafts.length,
        exactRereadRate: committedCount > 0 ? exactRereadGrafts.length / committedCount : 0,
        graftsWithRecentReread: recentRereadGrafts.length,
        recentRereadRate: committedCount > 0 ? recentRereadGrafts.length / committedCount : 0,
        graftsWithEarlierReread: earlierRereadGrafts.length,
        graftsWithArchiveSearch: archiveSearchGrafts.length,
        archiveSearchRate: committedCount > 0 ? archiveSearchGrafts.length / committedCount : 0,
        graftsWithAnyArchiveTouch: anyTouchGrafts.length,
        anyArchiveTouchRate: committedCount > 0 ? anyTouchGrafts.length / committedCount : 0,
        totalExactRereadCalls: graftRecords.reduce((acc, r) => acc + r.exactRereadCalls, 0),
        totalRecentRereadCalls: graftRecords.reduce((acc, r) => acc + r.recentRereadCalls, 0),
        totalEarlierRereadCalls: graftRecords.reduce((acc, r) => acc + r.earlierRereadCalls, 0),
        totalUnknownAgeRereadCalls: graftRecords.reduce((acc, r) => acc + r.unknownAgeRereadCalls, 0),
        totalUniqueRereadRefs: graftRecords.reduce((acc, r) => acc + r.uniqueRereadRefs, 0),
        totalRereadChars: graftRecords.reduce((acc, r) => acc + r.rereadChars, 0),
        totalArchiveSearchCalls: graftRecords.reduce((acc, r) => acc + r.archiveSearchCalls, 0),
        totalArchiveSearchHitCalls: graftRecords.reduce((acc, r) => acc + r.archiveSearchHitCalls, 0),
        totalArchiveSearchHits: graftRecords.reduce((acc, r) => acc + r.archiveSearchHits, 0),
        totalArchivePathCalls: graftRecords.reduce((acc, r) => acc + r.archivePathCalls, 0),
        exactRereadsPerRecalledGraft: summarizeNumbers(exactRereadGrafts.map((r) => r.exactRereadCalls)),
        firstRecallAfterMs: summarizeNumbers(
          graftRecords.map((r) => r.firstRecallAfterMs).filter((n): n is number => n !== null),
        ),
        recallQueryMsPerRecalledGraft: summarizeNumbers(recalledGrafts.map((r) => r.recallQueryMs)),
      },
      attemptEstimates: {
        estimatedPreTokens: summarizeNumbers(graftRecords.map((r) => r.estimatedPreTokens)),
        estimatedResultTokens: summarizeNumbers(graftRecords.map((r) => r.estimatedResultTokens)),
        estimatedSavings: summarizeNumbers(graftRecords.map((r) => r.estimatedSavings)),
        estimatedReductionRatio: summarizeNumbers(graftRecords.map((r) => r.estimatedReductionRatio)),
      },
      volumeAndLatency: {
        actualPreTokens: summarizeNumbers(graftRecords.map((r) => r.actualPreTokens)),
        actualPostTokens: summarizeNumbers(graftRecords.map((r) => r.actualPostTokens)),
        pairedPreTokens: summarizeNumbers(paired.map((r) => r.actualPreTokens)),
        pairedPostTokens: summarizeNumbers(paired.map((r) => r.actualPostTokens)),
        observedInputReductionTokens: summarizeNumbers(paired.map((r) => r.observedInputReductionTokens)),
        observedInputReductionRatio: summarizeNumbers(paired.map((r) => r.observedInputReductionRatio)),
        actualPreCacheReadTokens: summarizeNumbers(graftRecords.map((r) => r.actualPreCacheReadTokens)),
        actualPostCacheReadTokens: summarizeNumbers(graftRecords.map((r) => r.actualPostCacheReadTokens)),
        actualPreCacheWriteTokens: summarizeNumbers(graftRecords.map((r) => r.actualPreCacheWriteTokens)),
        actualPostCacheWriteTokens: summarizeNumbers(graftRecords.map((r) => r.actualPostCacheWriteTokens)),
        departedTokens: summarizeNumbers(
          graftRecords.map((r) => r.departedTokens).filter((n): n is number => n !== null),
        ),
        payloadTokens: summarizeNumbers(
          graftRecords.map((r) => r.payloadTokens).filter((n): n is number => n !== null),
        ),
        postBarrierTokens: summarizeNumbers(
          graftRecords
            .map((r) => r.postBarrierTokens)
            .filter((n): n is number => n !== null && n > 0),
        ),
        commitMs: summarizeNumbers(graftRecords.map((r) => r.commitMs)),
        stagedToOutcomeMs: summarizeNumbers(graftRecords.map((r) => r.stagedToOutcomeMs)),
      },
      byTargetKind: buildGraftBuckets(graftRecords, (r) => r.targetKind),
      byPayloadPattern: buildGraftBuckets(graftRecords, (r) => r.payloadPattern),
      byPreserveVm: buildGraftBuckets(graftRecords, (r) => (r.preserveVm ? "preserveVm=true" : "preserveVm=false")),
      byPreTokensBucket: buildGraftBuckets(graftRecords, (r) => classifyPreTokensBucket(r.estimatedPreTokens)),
      topRecalledGrafts,
    },
    queries: {
      total: queryEvents.length,
      byTool: queriesByTool,
      search: {
        okTotal: okSearches.length,
        byScope: topCounts(okSearches.map((q) => q.scope ?? "unknown")),
        regexCount: okSearches.filter((q) => q.isRegex).length,
        zeroHitCount: okSearches.filter((q) => (q.count ?? 0) === 0).length,
        archiveMatchCalls: okSearches.filter((q) => (q.archiveMatchCount ?? 0) > 0).length,
        totalArchiveMatches: okSearches.reduce((acc, q) => acc + (q.archiveMatchCount ?? 0), 0),
        totalActiveMatches: okSearches.reduce((acc, q) => acc + (q.activeMatchCount ?? 0), 0),
      },
      read: {
        okTotal: okReads.length,
        truncatedCount: okReads.filter((q) => q.truncated).length,
        emptyTextCount: okReads.filter((q) => (q.returnedChars ?? 0) === 0).length,
        withImagesCount: okReads.filter((q) => (q.imageCount ?? 0) > 0).length,
        returnedChars: summarizeNumbers(
          okReads.map((q) => q.returnedChars).filter((n): n is number => typeof n === "number"),
        ),
      },
    },
    viewport: {
      total: viewports.length,
      byRoute: topCounts(viewports.map((v) => v.route)),
      byDecision: topCounts(viewports.map((v) => v.decision)),
      byZone: topCounts(viewports.map((v) => v.zone ?? "none")),
      byTriggerReason: topCounts(
        viewports.map((v) => v.triggerReason).filter((s): s is NonNullable<typeof s> => Boolean(s)),
      ),
      bySuppressReason: topCounts(
        viewports.map((v) => v.suppressReason).filter((s): s is NonNullable<typeof s> => Boolean(s)),
      ),
      utilizationRatio: summarizeNumbers(
        viewports.map((v) => v.utilizationRatio).filter((n): n is number => typeof n === "number"),
      ),
      viewTokens: summarizeNumbers(
        viewports.map((v) => v.viewTokens).filter((n): n is number => typeof n === "number"),
      ),
      midTurnBaselineTotal: midTurns.length,
      midTurnCommitted: midTurns.filter((m) => m.committed).length,
      midTurnDiscardReasons: topCounts(
        midTurns
          .filter((m) => !m.committed)
          .map((m) => m.discardReason ?? "unknown"),
      ),
    },
    calibration: {
      total: calibrations.length,
      byPredictedSource: topCounts(calibrations.map((c) => c.predictedSource ?? "none")),
      absErrorRatio: summarizeNumbers(errorRatios.map((r) => Math.abs(r))),
      signedErrorRatioAvg:
        errorRatios.length > 0 ? errorRatios.reduce((a, b) => a + b, 0) / errorRatios.length : null,
      postGraftCount: measuredPostGrafts.length,
      postGraftAbsErrorRatio: summarizeNumbers(postGraftRatios.map((r) => Math.abs(r))),
      postGraftSignedErrorRatioAvg:
        postGraftRatios.length > 0
          ? postGraftRatios.reduce((a, b) => a + b, 0) / postGraftRatios.length
          : null,
      postGraftAdjustedCount: postGraftAdjustedRatios.length,
      postGraftAdjustedAbsErrorRatio: summarizeNumbers(postGraftAdjustedRatios.map((r) => Math.abs(r))),
      postGraftAdjustedSignedErrorRatioAvg:
        postGraftAdjustedRatios.length > 0
          ? postGraftAdjustedRatios.reduce((a, b) => a + b, 0) / postGraftAdjustedRatios.length
          : null,
      postGraftUnadjustedPostBarrierCount,
    },
    archiveHints: {
      evalTotal: hintEvals.length,
      belowReasons: topCounts(hintEvals.filter(e => e.outcome === "below_threshold").map(e => e.belowReason ?? "unknown"), Infinity),
      byOutcome: topCounts(hintEvals.map((e) => e.outcome), Infinity),
      candidatesPresentCount: evalsWithCandidates.length,
      hitCount: evalHits,
      hitRateWhenCandidates: evalsWithCandidates.length > 0 ? hitsWithCandidates / evalsWithCandidates.length : null,
      hitWithCandidatesCount: hitsWithCandidates,
      elapsedMs: summarizeNumbers(hintEvals.map((e) => nonnegativeNumber(e.elapsedMs))),
      classifierAuthMissingCount: hintEvals.filter((e) => e.classifierAuthMissing === true).length,
      candidateWaitCount: candidateWaits.length,
      candidateWaitByOutcome: topCounts(candidateWaits.map((e) => e.outcome), Infinity),
      candidateWaitElapsedMs: summarizeNumbers(candidateWaits.map((e) => nonnegativeNumber(e.elapsedMs))),
      gateScore: summarizeNumbers(
        hintEvals.map((e) => e.gateScore).filter((n): n is number => typeof n === "number"),
      ),
      deliveryTotal: hintDeliveries.length,
      deliveryByStatus: topCounts(hintDeliveries.map((d) => d.status)),
      shadowTotal: hintShadows.length,
      shadowByOutcome: topCounts(hintShadows.map((e) => e.outcome), Infinity),
      shadowWouldHitCount: shadowWouldHits.length,
      shadowDisagreementWithLiveCount: shadowDisagreements.length,
      shadowElapsedMs: summarizeNumbers(hintShadows.map((e) => nonnegativeNumber(e.elapsedMs))),
    },
    graftPreflight: {
      total: preflights.length,
      byOutcome: topCounts(preflights.map((e) => e.outcome), Infinity),
      elapsedMs: summarizeNumbers(preflights.map((e) => nonnegativeNumber(e.elapsedMs))),
      forceRootCount: preflights.filter((e) => e.forceRoot === true).length,
      sameThreadRequestedCount: preflights.filter((e) => e.checkedSameThread === true).length,
      sameThreadScoredCount: preflights.filter((e) => e.checkedSameThread === true && finiteNumber(e.continuesAnchorProb)).length,
      classifierAuthMissingCount: preflights.filter((e) => e.classifierAuthMissing === true).length,
      classifierResultElapsedMs: summarizeNumbers(preflightClassifierResults.map((e) => nonnegativeNumber(e.elapsedMs))),
    },
    ambientJev: {
      total: ambientEvals.length,
      byTrigger: topCounts(ambientEvals.map((e) => e.trigger), Infinity),
      byOutcome: topCounts(ambientEvals.map((e) => e.outcome), Infinity),
      elapsedMs: summarizeNumbers(ambientEvals.map((e) => nonnegativeNumber(e.elapsedMs))),
    },
    safetyAndLifecycle: {
      hostCompactionTotal: compactions.length,
      hostCompactionByPhaseReason: topCounts(compactions.map((c) => `${c.phase}:${c.reason}`)),
      projectionAnomalyTotal: anomalies.length,
      projectionMissingRefsTotal: anomalies.reduce((acc, a) => acc + a.missingRefCount, 0),
      promptGuidanceByAction: topCounts(guidances.map((g) => g.action)),
      sessionLifecycleByPhase: topCounts(lifecycles.map((l) => l.phase)),
    },
  };
}

function fmtPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function fmtTok(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return "-";
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (abs >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  return String(Math.round(n));
}

function fmtMs(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return "-";
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)}m`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(2)}s`;
  return `${ms.toFixed(ms < 10 ? 2 : 1)}ms`;
}

function fmtTokenStats(label: string, stats: NumericSummary | null): string {
  return stats ? `${label} avg=${fmtTok(stats.avg)}, p50=${fmtTok(stats.p50)} (n=${stats.count})` : `${label}=- (n=0)`;
}

function fmtTimingSummary(label: string, stats: NumericSummary | null): string {
  return stats
    ? `${label} (n=${stats.count}): p50=${fmtMs(stats.p50)}, p95=${fmtMs(stats.p95)}, max=${fmtMs(stats.max)}`
    : `${label} (n=0): -`;
}

function fmtSignedChangePct(reductionRatio: number): string {
  if (reductionRatio === 0) return fmtPct(0);
  return reductionRatio > 0
    ? `-${fmtPct(reductionRatio)}`
    : `+${fmtPct(Math.abs(reductionRatio))}`;
}

function fmtPairs(pairs: readonly [string, number][]): string {
  if (pairs.length === 0) return "(none)";
  return pairs.map(([k, v]) => `${k}=${v}`).join(", ");
}

function formatBucketSection(title: string, buckets: readonly GraftBucketStats[]): string[] {
  if (buckets.length === 0) return [];
  const lines = [`    ${title}:`];
  for (const b of buckets) {
    const vol = b.avgReductionRatio !== null
      ? `${fmtTok(b.avgPreTokens)}->${fmtTok(b.avgPostTokens)} (reduction=${fmtTok(b.avgInputReductionTokens)}, change=${fmtSignedChangePct(b.avgReductionRatio)})` : "-";
    lines.push(
      `      - ${b.key}: n=${b.grafts} | recall=${b.recallGrafts}/${b.grafts} (${fmtPct(b.recallRate)}) | exactRead=${b.exactRereadGrafts}/${b.grafts} (${fmtPct(b.exactRereadRate)}, recent=${b.recentRereadGrafts}, avgCalls=${b.avgExactRereads.toFixed(1)}) | paired input=${vol} (pairs=${b.actualPairCount}/${b.grafts}) | payload=${fmtTok(b.avgPayloadTokens)}`,
    );
  }
  return lines;
}

export function formatAcmTelemetryReport(s: AcmTelemetrySummary): string {
  const out: string[] = [];
  const winLabel = s.window.days === null ? "all" : `last ${s.window.days}d`;
  out.push(
    `=== pi-context (ACM) telemetry (${winLabel} | ${s.window.totalEvents} events | ${s.window.uniqueSessions} sessions${s.window.parseErrors ? ` | ${s.window.parseErrors} parseErr` : ""}${s.window.dir ? ` | ${s.window.dir}` : ""}) ===`,
  );
  if (s.window.firstTs && s.window.lastTs) {
    out.push(`    Range: ${s.window.firstTs} .. ${s.window.lastTs}`);
  }

  out.push(`    Tracer revisions: ${fmtPairs(s.tracerRevisionCounts)}`);

  // [1] Grafts & Post-Graft Recall
  const g = s.grafts;
  const r = g.recall;
  const v = g.volumeAndLatency;
  out.push(
    `\n[1] Grafts & Post-Graft Recall: ${g.attemptsTotal} attempts -> ${g.committedCount}/${g.outcomesTotal} committed (preserveVm=${g.preserveVmTrueCount}/${g.committedCount})`,
  );
  if (g.attemptsTotal > 0) {
    out.push(`    Attempts by stage: ${fmtPairs(g.attemptsByStage)}`);
    if (g.attemptErrors.length > 0) {
      out.push(`    Attempt rejections: ${fmtPairs(g.attemptErrors)}`);
    }
  }
  if (g.outcomesTotal > 0) {
    out.push(
      `    Outcomes: ${fmtPairs(g.outcomesByOutcome)} | dropped grafts=${g.droppedOutcomeCount} | continuations=${g.postBarrierTotal} (errors=${g.postBarrierErrorTotal} across ${g.committedWithContinuationErrors} committed grafts)`,
    );
  }
  if (g.committedCount > 0) {
    out.push(
      `    Post-graft recall rate (search|read archive): ${r.graftsWithAnyRecall}/${g.committedCount} (${fmtPct(r.recallRate)})` +
        ` | exact acm_read: ${r.graftsWithExactReread}/${g.committedCount} (${fmtPct(r.exactRereadRate)})` +
        ` [recent departed: ${r.graftsWithRecentReread}/${g.committedCount} (${fmtPct(r.recentRereadRate)}), earlier archive: ${r.graftsWithEarlierReread}/${g.committedCount}]`,
    );
    out.push(
      `    Archive search rate: ${r.graftsWithArchiveSearch}/${g.committedCount} (${fmtPct(r.archiveSearchRate)})` +
        ` | any archive touch (incl. acm_path): ${r.graftsWithAnyArchiveTouch}/${g.committedCount} (${fmtPct(r.anyArchiveTouchRate)})`,
    );
    out.push(
      `    Recall volume: exactReads=${r.totalExactRereadCalls} (recent=${r.totalRecentRereadCalls}, earlier=${r.totalEarlierRereadCalls}${r.totalUnknownAgeRereadCalls ? `, unknownAge=${r.totalUnknownAgeRereadCalls}` : ""}, uniqueRefs=${r.totalUniqueRereadRefs}, chars=${r.totalRereadChars})` +
        ` | archiveSearches=${r.totalArchiveSearchCalls} (hits=${r.totalArchiveSearchHitCalls}/${r.totalArchiveSearchCalls}, matches=${r.totalArchiveSearchHits}) | archivePaths=${r.totalArchivePathCalls}`,
    );
    const recallTimingParts: string[] = [];
    if (r.exactRereadsPerRecalledGraft) {
      const er = r.exactRereadsPerRecalledGraft;
      recallTimingParts.push(`Exact re-reads per recalled graft: avg=${er.avg.toFixed(1)}, p50=${er.p50}, max=${er.max}`);
    }
    if (r.firstRecallAfterMs) {
      recallTimingParts.push(
        `time-to-first-recall: min=${fmtMs(r.firstRecallAfterMs.min)}, p50=${fmtMs(r.firstRecallAfterMs.p50)}, max=${fmtMs(r.firstRecallAfterMs.max)}`,
      );
    }
    if (r.recallQueryMsPerRecalledGraft) {
      recallTimingParts.push(
        `recall query ms: p50=${fmtMs(r.recallQueryMsPerRecalledGraft.p50)}, sum=${fmtMs(r.recallQueryMsPerRecalledGraft.sum)}`,
      );
    }
    if (recallTimingParts.length > 0) {
      out.push(`    ${recallTimingParts.join(" | ")}`);
    }
    const est = g.attemptEstimates;
    out.push(`    Attempt estimates (committed grafts): ${[
      fmtTokenStats("pre", est.estimatedPreTokens),
      fmtTokenStats("result", est.estimatedResultTokens),
      fmtTokenStats("reduction", est.estimatedSavings),
      est.estimatedReductionRatio
        ? `change avg=${fmtSignedChangePct(est.estimatedReductionRatio.avg)} (n=${est.estimatedReductionRatio.count})`
        : "change=- (n=0)",
    ].join(" | ")}`);
    out.push(`    Measured request input (incl. cache reads/writes): pre=${v.actualPreTokens?.count ?? 0}/${g.committedCount}, post=${v.actualPostTokens?.count ?? 0}/${g.committedCount} | exact pairs=${g.actualPairCount}/${g.committedCount}, unavailable=${g.actualPairUnavailableCount}`);
    out.push(`    Available input: ${fmtTokenStats("pre", v.actualPreTokens)} | ${fmtTokenStats("post", v.actualPostTokens)}`);
    if (v.pairedPreTokens && v.pairedPostTokens && v.observedInputReductionTokens && v.observedInputReductionRatio) {
      out.push(
        `    Paired input (n=${g.actualPairCount}): avg ${fmtTok(v.pairedPreTokens.avg)}->${fmtTok(v.pairedPostTokens.avg)} | observed reduction avg=${fmtTok(v.observedInputReductionTokens.avg)}, p50=${fmtTok(v.observedInputReductionTokens.p50)} | avg change=${fmtSignedChangePct(v.observedInputReductionRatio.avg)}, p50=${fmtSignedChangePct(v.observedInputReductionRatio.p50)}`,
      );
    }
    out.push(`    Cache reads (per side): ${fmtTokenStats("pre", v.actualPreCacheReadTokens)} | ${fmtTokenStats("post", v.actualPostCacheReadTokens)}`);
    out.push(`    Cache writes (per side): ${fmtTokenStats("pre", v.actualPreCacheWriteTokens)} | ${fmtTokenStats("post", v.actualPostCacheWriteTokens)}`);
    const footprint = [
      v.departedTokens && fmtTokenStats("departed", v.departedTokens),
      v.payloadTokens && fmtTokenStats("payload", v.payloadTokens),
      v.postBarrierTokens && fmtTokenStats("postBarrier", v.postBarrierTokens),
    ].filter(Boolean);
    if (footprint.length > 0) out.push(`    Graft footprint: ${footprint.join(" | ")}`);
    out.push(`    Graft latency: ${fmtTimingSummary("commit work", v.commitMs)} | ${fmtTimingSummary("staged-to-outcome (incl. continuation)", v.stagedToOutcomeMs)}`);
    out.push(...formatBucketSection("By targetKind", g.byTargetKind));
    out.push(...formatBucketSection("By payload pattern", g.byPayloadPattern));
    if (g.byPreserveVm.length > 1) {
      out.push(...formatBucketSection("By preserveVm", g.byPreserveVm));
    }
    out.push(...formatBucketSection("By estimated pre-input bucket", g.byPreTokensBucket));

    if (g.topRecalledGrafts.length > 0) {
      out.push(`    Top recalled grafts (content-free, limit=${g.topRecalledGrafts.length}):`);
      for (const item of g.topRecalledGrafts) {
        const sid = item.sessionId.slice(0, 8);
        const actual = item.observedInputReductionRatio !== null
          ? `${fmtTok(item.actualPreTokens)}->${fmtTok(item.actualPostTokens)} (reduction=${fmtTok(item.observedInputReductionTokens)}, change=${fmtSignedChangePct(item.observedInputReductionRatio)})`
          : `pre=${fmtTok(item.actualPreTokens)} post=${fmtTok(item.actualPostTokens)} (unpaired)`;
        out.push(
          `      - [${item.ts}] sess=${sid} ${item.targetKind}(${item.resolvedTarget ?? "-"}) actual input=${actual}` +
            ` | cache read pre=${fmtTok(item.actualPreCacheReadTokens)} post=${fmtTok(item.actualPostCacheReadTokens)}` +
            ` | cache write pre=${fmtTok(item.actualPreCacheWriteTokens)} post=${fmtTok(item.actualPostCacheWriteTokens)}` +
            ` | estimate pre=${fmtTok(item.estimatedPreTokens)} result=${fmtTok(item.estimatedResultTokens)} payload=${fmtTok(item.payloadTokens)}[${item.payloadPattern}]` +
            ` | commit work=${fmtMs(item.commitMs)} staged-to-outcome=${fmtMs(item.stagedToOutcomeMs)}` +
            ` | read=${item.exactRereadCalls}(recent=${item.recentRereadCalls},earlier=${item.earlierRereadCalls},uniq=${item.uniqueRereadRefs},chars=${item.rereadChars}) search=${item.archiveSearchCalls}(hits=${item.archiveSearchHitCalls}) path=${item.archivePathCalls} firstAfter=${fmtMs(item.firstRecallAfterMs)}`,
        );
      }
    }
  }

  // [2] Queries
  const q = s.queries;
  out.push(`\n[2] ACM Query Tools: ${q.total} calls`);
  for (const row of q.byTool) {
    const lat = row.elapsedMs
      ? `p50=${fmtMs(row.elapsedMs.p50)}, p95=${fmtMs(row.elapsedMs.p95)}, max=${fmtMs(row.elapsedMs.max)}`
      : "-";
    out.push(
      `    - ${row.tool}: ${row.ok}/${row.total} ok (${fmtPct(row.okRate)}) | ${lat}` +
        (row.topErrors.length > 0 ? ` | errors: ${fmtPairs(row.topErrors)}` : ""),
    );
  }
  if (q.search.okTotal > 0) {
    out.push(
      `    acm_search detail: scopes=[${fmtPairs(q.search.byScope)}] | regex=${q.search.regexCount}/${q.search.okTotal} | zeroHit=${q.search.zeroHitCount}/${q.search.okTotal} (${fmtPct(q.search.zeroHitCount / q.search.okTotal)}) | archiveHits=${q.search.archiveMatchCalls}/${q.search.okTotal} (matches: archive=${q.search.totalArchiveMatches}, active=${q.search.totalActiveMatches})`,
    );
  }
  if (q.read.okTotal > 0) {
    const rc = q.read.returnedChars;
    out.push(
      `    acm_read detail: truncated=${q.read.truncatedCount}/${q.read.okTotal} | empty=${q.read.emptyTextCount}/${q.read.okTotal} | images=${q.read.withImagesCount}` +
        (rc ? ` | chars avg=${Math.round(rc.avg)}, p50=${Math.round(rc.p50)}, sum=${Math.round(rc.sum)}` : ""),
    );
  }

  // [3] Viewport & Mid-turn
  const vp = s.viewport;
  out.push(
    `\n[3] Viewport Telemetry: ${vp.total} evals | mid-turn baselines: ${vp.midTurnCommitted}/${vp.midTurnBaselineTotal} committed`,
  );
  if (vp.total > 0) {
    out.push(`    By route: ${fmtPairs(vp.byRoute)} | by zone: ${fmtPairs(vp.byZone)}`);
    out.push(`    By decision: ${fmtPairs(vp.byDecision)}`);
    if (vp.byTriggerReason.length > 0) out.push(`    Triggers: ${fmtPairs(vp.byTriggerReason)}`);
    if (vp.bySuppressReason.length > 0) out.push(`    Suppressions: ${fmtPairs(vp.bySuppressReason)}`);
    const utilPart = vp.utilizationRatio
      ? `utilization p50=${fmtPct(vp.utilizationRatio.p50)}, p95=${fmtPct(vp.utilizationRatio.p95)}, max=${fmtPct(vp.utilizationRatio.max)}`
      : null;
    const tokPart = vp.viewTokens
      ? `viewTokens avg=${Math.round(vp.viewTokens.avg)}, p95=${Math.round(vp.viewTokens.p95)}`
      : null;
    if (utilPart || tokPart) {
      out.push(`    Metrics: ${[utilPart, tokPart].filter(Boolean).join(" | ")}`);
    }
  }
  if (vp.midTurnDiscardReasons.length > 0) {
    out.push(`    Mid-turn discards: ${fmtPairs(vp.midTurnDiscardReasons)}`);
  }

  // [4] Calibration
  const cal = s.calibration;
  out.push(`\n[4] Token Calibration: ${cal.total} checks (post-graft first-turn=${cal.postGraftCount})`);
  if (cal.total > 0) {
    out.push(`    By predictedSource: ${fmtPairs(cal.byPredictedSource)}`);
    if (cal.absErrorRatio) {
      out.push(
        `    Overall |err| (n=${cal.absErrorRatio.count}): p50=${fmtPct(cal.absErrorRatio.p50)}, p95=${fmtPct(cal.absErrorRatio.p95)}, max=${fmtPct(cal.absErrorRatio.max)}` +
          (cal.signedErrorRatioAvg !== null ? ` (signed avg=${fmtPct(cal.signedErrorRatioAvg)})` : ""),
      );
    }
    if (cal.postGraftAbsErrorRatio) {
      out.push(
        `    Post-graft |err| (raw, barrier-est vs next-turn actual, n=${cal.postGraftAbsErrorRatio.count}): p50=${fmtPct(cal.postGraftAbsErrorRatio.p50)}, p95=${fmtPct(cal.postGraftAbsErrorRatio.p95)}, max=${fmtPct(cal.postGraftAbsErrorRatio.max)}` +
          (cal.postGraftSignedErrorRatioAvg !== null
            ? ` (signed avg=${fmtPct(cal.postGraftSignedErrorRatioAvg)})`
            : ""),
      );
    }
    if (cal.postGraftAdjustedAbsErrorRatio) {
      const legacySuffix =
        cal.postGraftUnadjustedPostBarrierCount > 0
          ? ` | legacy w/ unmeasured post-barrier=${cal.postGraftUnadjustedPostBarrierCount}`
          : "";
      out.push(
        `    Post-graft |err| (incl. post-barrier est, n=${cal.postGraftAdjustedCount}): p50=${fmtPct(cal.postGraftAdjustedAbsErrorRatio.p50)}, p95=${fmtPct(cal.postGraftAdjustedAbsErrorRatio.p95)}, max=${fmtPct(cal.postGraftAdjustedAbsErrorRatio.max)}` +
          (cal.postGraftAdjustedSignedErrorRatioAvg !== null
            ? ` (signed avg=${fmtPct(cal.postGraftAdjustedSignedErrorRatioAvg)})`
            : "") +
          legacySuffix,
      );
    } else if (cal.postGraftUnadjustedPostBarrierCount > 0) {
      out.push(
        `    Post-graft note: ${cal.postGraftUnadjustedPostBarrierCount}/${cal.postGraftCount} grafts had unmeasured legacy post-barrier output (raw delta includes post-barrier work).`,
      );
    }
  }

  // [5] Archive Hints
  const ah = s.archiveHints;
  out.push(`\n[5] Archive Hints: ${ah.evalTotal} evals | ${ah.deliveryTotal} deliveries`);
  if (ah.evalTotal > 0) {
    out.push(`    Eval outcomes: ${fmtPairs(ah.byOutcome)} | classifier auth missing=${ah.classifierAuthMissingCount}`);
    if (ah.belowReasons.length) out.push(`    Below threshold: ${fmtPairs(ah.belowReasons)}`);
    const parts: string[] = [];
    if (ah.hitRateWhenCandidates !== null) {
      parts.push(`hitRate(with candidates)=${ah.hitWithCandidatesCount}/${ah.candidatesPresentCount} (${fmtPct(ah.hitRateWhenCandidates)})`);
    }
    parts.push(fmtTimingSummary("eval elapsed (includes skips)", ah.elapsedMs));
    out.push(`    Candidate classifier waits: ${ah.candidateWaitCount}/${ah.evalTotal} (${fmtPairs(ah.candidateWaitByOutcome)}) | ${fmtTimingSummary("waited eval elapsed", ah.candidateWaitElapsedMs)}`);
    if (ah.gateScore) {
      parts.push(`gateScore p50=${ah.gateScore.p50.toFixed(2)}, p95=${ah.gateScore.p95.toFixed(2)}`);
    }
    if (parts.length > 0) out.push(`    Eval metrics: ${parts.join(" | ")}`);
  }
  if (ah.deliveryTotal > 0) {
    out.push(`    Delivery status: ${fmtPairs(ah.deliveryByStatus)}`);
  }
  if (ah.shadowTotal > 0) {
    out.push(`    Shadow evals (${ah.shadowTotal}): ${fmtPairs(ah.shadowByOutcome)} | would_hit=${ah.shadowWouldHitCount}, live_missed_disagreements=${ah.shadowDisagreementWithLiveCount} | ${fmtTimingSummary("shadow elapsed", ah.shadowElapsedMs)}`);
  }

  // [6] Jev preflight and background
  const pf = s.graftPreflight;
  const aj = s.ambientJev;
  out.push(`\n[6] Jev: ${pf.total} graft preflights | ${aj.total} background evals`);
  if (pf.total > 0) {
    out.push(`    Preflight outcomes: ${fmtPairs(pf.byOutcome)} | forceRoot=${pf.forceRootCount}/${pf.total} | same-thread requested=${pf.sameThreadRequestedCount}/${pf.total}, scored=${pf.sameThreadScoredCount}/${pf.total} | classifier auth missing=${pf.classifierAuthMissingCount}`);
    out.push(`    ${fmtTimingSummary("all preflight elapsed", pf.elapsedMs)} | ${fmtTimingSummary("preflight with known classifier outcome", pf.classifierResultElapsedMs)}`);
  }
  if (aj.total > 0) {
    out.push(`    Ambient Jev (background): ${fmtPairs(aj.byTrigger)} | outcomes: ${fmtPairs(aj.byOutcome)} | ${fmtTimingSummary("background elapsed", aj.elapsedMs)}`);
  }

  // [7] Safety & Lifecycle
  const sl = s.safetyAndLifecycle;
  out.push(
    `\n[7] Safety & Lifecycle: hostCompactions=${sl.hostCompactionTotal} | projectionAnomalies=${sl.projectionAnomalyTotal} (missingRefs=${sl.projectionMissingRefsTotal})`,
  );
  if (sl.hostCompactionByPhaseReason.length > 0) {
    out.push(`    Host compactions: ${fmtPairs(sl.hostCompactionByPhaseReason)}`);
  }
  if (sl.promptGuidanceByAction.length > 0) {
    out.push(`    Prompt guidance: ${fmtPairs(sl.promptGuidanceByAction)}`);
  }
  if (sl.sessionLifecycleByPhase.length > 0) {
    out.push(`    Session lifecycle: ${fmtPairs(sl.sessionLifecycleByPhase)}`);
  }

  return out.join("\n");
}

export function loadTelemetryEvents(
  dir: string,
  days: number | null,
  nowMs: number = Date.now(),
): { events: AcmMetricRecord[]; parseErrors: number; filesRead: number } {
  const cutoffMs = days === null ? null : nowMs - days * 86_400_000;
  const files = readdirSync(dir)
    .filter((f) => EVENT_FILE_RE.test(f))
    .sort();

  const events: AcmMetricRecord[] = [];
  let parseErrors = 0;
  for (const f of files) {
    const raw = readFileSync(join(dir, f), "utf8");
    const parsed = parseTelemetryLines(raw, cutoffMs);
    for (const ev of parsed.events) events.push(ev);
    parseErrors += parsed.parseErrors;
  }
  return { events, parseErrors, filesRead: files.length };
}

function printHelp(): void {
  console.log(`Usage: bun scripts/telemetry-stats.ts [days=7|all] [telemetryDir] [options]

Options:
  --days <N>     Lookback window in days (default: 7)
  --all          Include all events across all events-YYYY-MM.jsonl files
  --dir <path>   Telemetry directory (default: $PI_ACM_TELEMETRY_DIR or ~/.pi/agent/acm/telemetry)
  --top <N>      Max recalled grafts shown in hotspot table (default: 8)
  --json         Emit structured JSON summary (content-free)
  -h, --help     Show this help message`);
}

function main(): void {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    process.exit(0);
  }
  if (!existsSync(opts.dir)) {
    if (opts.json) {
      console.log(JSON.stringify({ error: "TELEMETRY_DIR_NOT_FOUND", dir: opts.dir }, null, 2));
    } else {
      console.log(`No telemetry directory found at ${opts.dir}`);
    }
    process.exit(0);
  }
  const loaded = loadTelemetryEvents(opts.dir, opts.all ? null : opts.days);
  const summary = summarizeAcmTelemetry(loaded.events, {
    days: opts.all ? null : opts.days,
    dir: opts.dir,
    parseErrors: loaded.parseErrors,
    top: opts.top,
  });
  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(formatAcmTelemetryReport(summary));
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main();
}