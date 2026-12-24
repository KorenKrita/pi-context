import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { sliceText } from "./coords.js";

export const ACM_VERSION = "4.0.0";
export const ACM_METRICS_SCHEMA_VERSION = 1;
export const DEFAULT_ACM_METRICS_DIR = join(homedir(), ".pi", "agent", "acm", "telemetry");
export const DEFAULT_MAX_VIEW_CHARS = 3_072;
export const DEFAULT_MAX_ERROR_CHARS = 400;
const ACM_METRICS_TRACER_REV = 2;
const MAX_PENDING_WRITES = 500;

export interface AcmMetricsConfig {
  /**
   * Enable out-of-band JSONL metrics recording.
   * Defaults to true for persisted sessions outside test runners; can be overridden via
   * `PI_ACM_TELEMETRY=0|1` or this option.
   */
  enabled?: boolean;
  /** Output directory for `events-YYYY-MM.jsonl`. Defaults to `~/.pi/agent/acm/telemetry` or `PI_ACM_TELEMETRY_DIR`. */
  dir?: string;
  /** Max characters retained for injected `<acm_view>` snapshots (default 3072). */
  maxViewChars?: number;
  /** Max characters retained for error strings (default 400). */
  maxErrorChars?: number;
  /** Optional sink callback (used by unit tests, acm-bench, or custom collectors). */
  sink?: (record: AcmMetricRecord) => void;
}

export interface AcmMetricEnvelope {
  v: typeof ACM_METRICS_SCHEMA_VERSION;
  ts: string;
  monoMs: number;
  procId: string;
  acmVersion: string;
  tracerRev?: number;
  sessionId: string;
  sessionFile: string | null;
  sessionFileExists?: boolean;
  parentSessionFile?: string;
  cwd?: string;
  isPersisted?: boolean;
  runtimeMode?: string;
  inT3: boolean;
  disableTelemetry: boolean;
  entriesCount: number;
  leafId: string | null;
  leafLine: number | null;
  boundaryId?: string;
  runId?: string;
  turnSeq?: number;
  llmCallSeq?: number;
  toolCallId?: string;
  batchEntryId?: string;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
  contextWindow?: number;
  contextWindowSource?: "usage" | "model" | "none";
}

export interface ArchiveHintCandidateMeta {
  tip: string;
  forkTip?: string;
  mode: "full" | "compact";
}

export interface GraftBlockStats {
  total: number;
  verbatim: number;
  verbatimRange: number;
  rangeExpandedNodes: number;
  synthesis: number;
  synthesisWithRefs: number;
  synthesisChars: number;
  imageCount: number;
}

export interface ProjectionMissingRef {
  summaryEntryId: string;
  targetSessionId: string;
  entryId: string;
  line: number;
}

export type AcmMetricEvent =
  | {
      event: "session_lifecycle";
      phase: "start" | "tree" | "fork_before" | "shutdown";
      reason?: string;
      oldLeafId?: string | null;
      newLeafId?: string | null;
      fromExtension?: boolean;
      forkEntryId?: string;
      forkPosition?: "before" | "at";
      targetSessionFile?: string;
      configSnapshot?: {
        disableTelemetry: boolean;
        fogRatio: number;
        redlineRatio: number;
        stepRatio: number;
        maxStepTokens: number;
        minMidTurnSteps: number;
        maxMidTurnSteps: number;
        archiveHintsEnabled: boolean;
        archiveHintsProvider: string;
        archiveHintsModel: string;
        archiveHintsThreshold: number;
        archiveHintsTimeoutMs: number;
        archiveHintsMaxHints: number;
        archiveHintsMaxCandidates: number;
      };
    }
  | {
      event: "prompt_guidance";
      action: "injected_section" | "appended_forced" | "already_present";
      messageType?: string;
    }
  | {
      event: "archive_hints_eval";
      belowReason?: import("./archive-hints.js").EvaluateArchiveHintsDiagnostics["belowReason"];
      outcome:
        | "hit"
        | "below_threshold"
        | "no_candidates"
        | "budget_empty"
        | "cache_hit"
        | "skipped_disabled"
        | "skipped_non_user"
        | "skipped_synthetic_user"
        | "skipped_empty_prompt"
        | "skipped_no_recall_cue"
        | "no_classifier"
        | "timeout"
        | "error"
        | "bad_response"
        | "stale_dropped";
      elapsedMs: number;
      leafIdBeforeUser: string | null;
      promptChars: number;
      totalArchivedTips?: number;
      validCandidates?: number;
      redactedOmitted?: number;
      keptFull?: number;
      keptCompact?: number;
      droppedByBudget?: number;
      wireStateChars?: number;
      estJevTokens?: number;
      keptTips?: ArchiveHintCandidateMeta[];
      classifierProvider?: string;
      classifierModel?: string;
      stopReason?: string;
      classifierAuthMissing?: true;
      threshold?: number;
      boolProbs?: {
        resumes_archived: number;
        recalls_archived: number;
        repeats_dead_end: number;
      };
      gateScore?: number;
      choiceTopK?: Array<{ tip: string; prob: number }>;
      selectedHints: Array<{ tip: string; forkTip?: string; score: number }>;
      errorMessage?: string;
    }
  | {
      event: "archive_hints_shadow_eval";
      promptVersion: string;
      outcome:
        | "would_hit"
        | "below_threshold"
        | "no_keyword_match"
        | "no_candidates"
        | "skipped_disabled"
        | "no_classifier"
        | "timeout"
        | "error"
        | "bad_response"
        | "aborted";
      elapsedMs: number;
      evalRunId: string;
      leafIdBeforeUser: string | null;
      promptChars: number;
      liveOutcome: string;
      liveSelectedTips: string[];
      classifierProvider: string;
      classifierModel: string;
      threshold: number;
      queryTermCount: number;
      matchedRefs: Array<{ ref: string; tip: string; matchedTerms: number }>;
      scores?: { link: number; extra: number };
      gateScore?: number;
      wouldSelectRefs: Array<{ ref: string; tip: string; score: number }>;
      stopReason?: string;
      classifierAuthMissing?: true;
      errorMessage?: string;
    }
  | {
      event: "archive_hints_delivery";
      status: "delivered" | "cache_miss" | "prompt_mismatch" | "leaf_mismatch" | "dropped_non_user_tail";
      evalRunId?: string;
      cachedLeafId?: string | null;
      trailingAnchorParentId?: string | null;
      hintCount: number;
      tips: string[];
    }
  | {
      event: "viewport_eval";
      route: "user_turn" | "mid_turn" | "skipped_disabled" | "skipped_role" | "skipped_reentry" | "skipped_no_window";
      decision: "injected_expanded" | "injected_compact" | "injected_hints_only" | "suppressed";
      triggerReason?: "redline" | "fog" | "tokens_bucket" | "tokens_delta" | "steps" | "hints_only";
      suppressReason?: "no_prior_tools_no_hints" | "step_floor" | "no_trigger" | "no_content" | "invalid_window" | "disabled" | "role" | "reentry";
      lastNonCustomRole?: string;
      totalTokens?: number;
      totalSource?: "actual" | "projected" | "estimated";
      estimatedTotal?: number;
      liveScale?: number;
      overheadTokens?: number;
      hasBranchUsage?: boolean;
      hostContextUsageTokens?: number | null;
      hostContextPercent?: number | null;
      utilizationRatio?: number;
      zone?: "normal" | "fog" | "redline";
      toolTokensScaled?: number;
      assistantTokensScaled?: number;
      userTokensScaled?: number;
      scopeKey?: string;
      stepCount?: number;
      stepsSinceLastView?: number;
      deltaTokens?: number;
      stepTokensThreshold?: number;
      crossedToolBucket?: boolean;
      priorSegmentCount?: number;
      compactedSegmentCount?: number;
      selectedAnchorRefs?: string[];
      openItemCount?: number;
      archiveHintsAttached: number;
      viewChars?: number;
      viewTokens?: number;
      viewText?: string;
    }
  | {
      event: "mid_turn_baseline_commit";
      committed: boolean;
      discardReason?: "outcome_not_completed" | "aborted" | "graft_committed" | "disabled" | "lifecycle_cleanup";
      cleanupEvent?: string;
      scopeKey: string;
      lastViewStepCount: number;
      baselineTokens: number;
      baselineSource: "actual" | "projected" | "estimated";
      fogEmitted: boolean;
      checkpointEntryId?: string | null;
    }
  | {
      event: "acm_query";
      tool: "acm_tree" | "acm_path" | "acm_read" | "acm_search";
      ok: boolean;
      graftBoundaryId?: string | null;
      targetOnActivePath?: boolean;
      errorCode?: string;
      errorMessage?: string;
      elapsedMs: number;
      branchCount?: number;
      activeBranchTokens?: number;
      view?: string;
      from?: string;
      role?: string;
      offset?: number;
      limit?: number;
      includeText?: boolean;
      total?: number;
      returned?: number;
      truncated?: boolean;
      ref?: string;
      targetEntryId?: string;
      targetRole?: string;
      charOffset?: number;
      maxChars?: number;
      totalLines?: number;
      returnedChars?: number;
      imageCount?: number;
      scope?: string;
      isRegex?: boolean;
      ignoreCase?: boolean;
      patternLen?: number;
      count?: number;
      activeMatchCount?: number;
      archiveMatchCount?: number;
    }
  | {
      event: "acm_graft_attempt";
      stage: "arg_rejected" | "preflight_rejected" | "already_staged" | "staged";
      ok: boolean;
      errorCode?: string;
      errorMessage?: string;
      rawTo?: string;
      targetKind?: "root" | "before_current_turn" | "ancestor" | "other_branch_tip" | "same_branch" | "unknown";
      resolvedTarget?: string;
      resolvedTargetId?: string | null;
      preserveVm?: boolean;
      forceRoot?: boolean;
      headlineChars?: number;
      blockStats?: GraftBlockStats;
      preTokens?: number;
      overheadTokens?: number;
      targetTokens?: number;
      payloadTokens?: number;
      estimatedResultTokens?: number;
      projectedBudgetLimit?: number | null;
      estimatedSavings?: number;
    }
  | {
      event: "acm_graft_outcome";
      outcome:
        | "committed"
        | "dropped_error"
        | "dropped_aborted"
        | "dropped_outcome"
        | "dropped_batch_mismatch"
        | "dropped_boundary_drafts"
        | "dropped_target_hidden"
        | "dropped_lifecycle_cleanup";
      cleanupEvent?: string;
      turnOutcome?: string;
      anyToolError?: boolean;
      aborted?: boolean;
      boundaryDraftsCount?: number;
      consumedBoundaryDrafts?: boolean;
      rawTo?: string;
      resolvedTarget?: string;
      resolvedTargetId?: string | null;
      preserveVm?: boolean;
      estimatedResultTokens?: number;
      commitMs?: number;
      committedSummaryEntryId?: string;
      committedSummaryLine?: number | null;
      afterLeafId?: string | null;
      afterLeafLine?: number | null;
      originRef?: string | null;
      handedOffPageIdsCount?: number;
      postBarrierCount?: number;
      postBarrierOkCount?: number;
      postBarrierErrorCount?: number;
      postBarrierTokens?: number;
      postBarrierEntryIds?: string[];
      departedEntryCount?: number;
      departedUserTurns?: number;
      departedTokens?: number;
      departedEntryIds?: string[];
    }
  | {
      event: "ambient_jev_eval";
      trigger: "turn_tag" | "departed_branch";
      outcome:
        | "tagged"
        | "indexed"
        | "skipped_disabled"
        | "skipped_cached"
        | "skipped_no_target"
        | "no_classifier"
        | "timeout"
        | "error"
        | "bad_response"
        | "aborted";
      elapsedMs: number;
      targetEntryId?: string;
      targetRef?: string;
      estJevTokens?: number;
      classifierProvider?: string;
      classifierModel?: string;
      stopReason?: string;
      turnOutcome?: "completed" | "partial_ongoing" | "dead_end" | "chat_or_ack";
      pivotsFromPrev?: boolean;
      openedKind?: "deferred" | "unaddressed" | "constraint";
      resolvedCount?: number;
      branchStatus?: "completed" | "paused_unfinished" | "dead_end_failed";
      hasOpenAsk?: boolean;
      errorMessage?: string;
    }
  | {
      event: "graft_preflight";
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
      rawTo?: string;
      resolvedTarget?: string;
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
  | {
      event: "context_projection_anomaly";
      graftCount: number;
      projectedCount: number;
      missingRefCount: number;
      missingRefs: ProjectionMissingRef[];
    }
  | {
      event: "turn_calibration_check";
      turnOutcome: string;
      predictedTotalTokens?: number;
      predictedSource?: "actual" | "projected" | "estimated";
      predictedZone?: "normal" | "fog" | "redline";
      actualInputTokens: number;
      actualCacheReadTokens?: number;
      actualCacheWriteTokens?: number;
      actualOutputTokens: number;
      actualTotalTokens: number;
      errorTokens?: number;
      errorRatio?: number;
      postGraftSummaryEntryId?: string;
      postGraftEstimatedTokens?: number;
      postGraftErrorTokens?: number;
      postGraftErrorRatio?: number;
      acmToolsCalled: string[];
    }
  | {
      event: "host_compaction";
      phase: "before" | "completed" | "failed";
      reason: "manual" | "threshold" | "overflow";
      willRetry: boolean;
      fromExtension?: boolean;
      aborted?: boolean;
      tokensBefore?: number;
      branchEntriesCount?: number;
      lastViewportZone?: "normal" | "fog" | "redline";
      lastViewportTokens?: number;
      compactionEntryId?: string;
      compactionLine?: number | null;
      errorMessage?: string;
    };

export type AcmMetricRecord = AcmMetricEnvelope & AcmMetricEvent;

const SECRET_RE =
  /(?:Bearer\s+[A-Za-z0-9._\-+/=]{12,}|(?:sk|pk|ghp|gho|ghu|ghs|glpat|xoxb|xoxp|AIza)[A-Za-z0-9_\-]{12,})/g;

export function sanitizeMetricText(value: string, maxChars: number): string {
  const redacted = value.replace(SECRET_RE, "[REDACTED]");
  if (redacted.length <= maxChars) return redacted;
  return `${sliceText(redacted, 0, Math.max(0, maxChars - 1))}…`;
}

function monthFileName(now: Date): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `events-${yyyy}-${mm}.jsonl`;
}

const TEST_FILE_RE = /(?:^|[/\\])(?:[^/\\]+[._-](?:test|spec)|test|spec)\.[cm]?[jt]sx?$/i;

function isTestRunnerEnv(): boolean {
  if (
    process.env.BUN_ENV === "test" ||
    process.env.NODE_ENV === "test" ||
    process.env.VITEST ||
    process.env.JEST_WORKER_ID
  ) {
    return true;
  }
  const bunGlobal = (globalThis as { Bun?: { main?: unknown; isStandaloneExecutable?: unknown } }).Bun;
  if (bunGlobal && bunGlobal.isStandaloneExecutable !== true) {
    if (typeof bunGlobal.main === "string" && TEST_FILE_RE.test(bunGlobal.main)) return true;
  }
  if (typeof process.argv[1] === "string" && TEST_FILE_RE.test(process.argv[1])) return true;
  return false;
}

function resolveEnvToggle(): boolean | undefined {
  const raw = process.env.PI_ACM_TELEMETRY?.trim().toLowerCase();
  if (!raw) return undefined;
  if (raw === "0" || raw === "false" || raw === "off") return false;
  if (raw === "1" || raw === "true" || raw === "on") return true;
  return undefined;
}

export function createBootProcId(): string {
  return `${process.pid}-${randomBytes(4).toString("hex")}`;
}

export function createRunId(): string {
  return `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

export class AcmMetricsWriter {
  readonly dir: string;
  readonly maxViewChars: number;
  readonly maxErrorChars: number;
  private readonly explicitEnabled: boolean | undefined;
  private readonly sink: ((record: AcmMetricRecord) => void) | undefined;
  private readonly writeToDisk: boolean;
  private dirEnsured = false;
  private writeChain: Promise<void> = Promise.resolve();
  private pendingCount = 0;

  constructor(config: AcmMetricsConfig = {}) {
    const envDir = process.env.PI_ACM_TELEMETRY_DIR?.trim() || undefined;
    this.dir = config.dir ?? envDir ?? DEFAULT_ACM_METRICS_DIR;
    this.maxViewChars = Math.max(1, Math.floor(config.maxViewChars ?? DEFAULT_MAX_VIEW_CHARS));
    this.maxErrorChars = Math.max(1, Math.floor(config.maxErrorChars ?? DEFAULT_MAX_ERROR_CHARS));
    this.sink = config.sink;

    const envToggle = resolveEnvToggle();
    if (config.enabled !== undefined) {
      this.explicitEnabled = config.enabled;
    } else if (envToggle !== undefined) {
      this.explicitEnabled = envToggle;
    } else {
      this.explicitEnabled = undefined;
    }

    // Only skip disk when a caller passed a custom sink without requesting a disk dir (option or env).
    this.writeToDisk = config.sink === undefined || config.dir !== undefined || envDir !== undefined;
  }

  shouldRecord(isPersisted: boolean | undefined): boolean {
    if (this.explicitEnabled === false) return false;
    if (this.explicitEnabled === true) return true;
    if (isTestRunnerEnv()) return false;
    return isPersisted === true;
  }

  sanitizeEvent(ev: AcmMetricEvent): AcmMetricEvent {
    switch (ev.event) {
      case "viewport_eval":
        return ev.viewText !== undefined
          ? { ...ev, viewText: sanitizeMetricText(ev.viewText, this.maxViewChars) }
          : ev;
      case "archive_hints_eval":
      case "archive_hints_shadow_eval":
      case "graft_preflight":
      case "ambient_jev_eval":
        return ev.errorMessage !== undefined
          ? { ...ev, errorMessage: sanitizeMetricText(ev.errorMessage, this.maxErrorChars) }
          : ev;
      case "acm_query":
        return {
          ...ev,
          ...(ev.errorMessage !== undefined
            ? { errorMessage: sanitizeMetricText(ev.errorMessage, this.maxErrorChars) }
            : {}),
          ...(ev.ref !== undefined ? { ref: sanitizeMetricText(ev.ref, this.maxErrorChars) } : {}),
          ...(ev.from !== undefined ? { from: sanitizeMetricText(ev.from, this.maxErrorChars) } : {}),
        };
      case "acm_graft_attempt":
        return {
          ...ev,
          ...(ev.errorMessage !== undefined
            ? { errorMessage: sanitizeMetricText(ev.errorMessage, this.maxErrorChars) }
            : {}),
          ...(!ev.ok && ev.rawTo !== undefined
            ? { rawTo: sanitizeMetricText(ev.rawTo, this.maxErrorChars) }
            : {}),
        };
      case "host_compaction":
        return ev.errorMessage !== undefined
          ? { ...ev, errorMessage: sanitizeMetricText(ev.errorMessage, this.maxErrorChars) }
          : ev;
      default:
        return ev;
    }
  }

  record(envelope: AcmMetricEnvelope, ev: AcmMetricEvent): void {
    if (!this.shouldRecord(envelope.isPersisted)) return;
    if (this.pendingCount >= MAX_PENDING_WRITES) return;

    const clean = this.sanitizeEvent(ev);
    const fullRecord: AcmMetricRecord = { ...envelope, ...clean, tracerRev: ACM_METRICS_TRACER_REV };

    const filePath = join(this.dir, monthFileName(new Date(envelope.ts)));
    const resolvedTarget = resolve(filePath);
    const sameAsSession =
      (envelope.sessionFile !== null && resolve(envelope.sessionFile) === resolvedTarget) ||
      (envelope.parentSessionFile !== undefined && resolve(envelope.parentSessionFile) === resolvedTarget);

    let line: string | null = null;
    if (this.writeToDisk && !sameAsSession) {
      try {
        line = `${JSON.stringify(fullRecord)}\n`;
      } catch {
        line = null;
      }
    }

    if (!this.sink && line === null) return;

    const sinkFn = this.sink;
    const yieldTurn = this.pendingCount === 0;
    this.pendingCount++;
    this.writeChain = this.writeChain
      .then(async () => {
        if (yieldTurn) {
          await new Promise<void>((r) => setImmediate(r));
        }
        try {
          if (sinkFn) {
            try {
              await (sinkFn(fullRecord) as unknown);
            } catch {
              // Best-effort sink must never interfere with extension execution.
            }
          }
          if (line !== null) {
            try {
              if (!this.dirEnsured) {
                mkdirSync(this.dir, { recursive: true, mode: 0o700 });
                try {
                  chmodSync(this.dir, 0o700);
                } catch {}
                this.dirEnsured = true;
              }
              await appendFile(filePath, line, { encoding: "utf8", mode: 0o600 });
              try {
                chmodSync(filePath, 0o600);
              } catch {}
            } catch {
              // Telemetry is strictly best-effort and must never interfere with session execution.
            }
          }
        } finally {
          this.pendingCount = Math.max(0, this.pendingCount - 1);
        }
      })
      .catch(() => {
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      });
  }

  async flush(): Promise<void> {
    await this.writeChain;
  }
}