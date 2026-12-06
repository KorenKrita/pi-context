import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  estimateEntryTokens,
  extractAssistantUsageTokens,
  findNearestSafeEntry,
  formatLine,
  isContentBearingEntry,
  sliceEffectiveBranch,
  type AssistantUsageTokens,
  type SessionIndex,
} from "./coords.js";

export interface BranchCalibration {
  liveScale: number;
  overheadTokens: number;
  hasUsage: boolean;
}

function modelIdentityKey(entry: SessionEntry): string | null {
  if (entry.type === "model_change") {
    const raw = entry as { provider?: unknown; modelId?: unknown };
    if (typeof raw.provider === "string" && raw.provider && typeof raw.modelId === "string" && raw.modelId) {
      return `${raw.provider}\0${raw.modelId}`;
    }
    return "";
  }
  if (entry.type === "message" && entry.message.role === "assistant") {
    const raw = entry.message as { provider?: unknown; model?: unknown };
    if (typeof raw.provider === "string" && raw.provider && typeof raw.model === "string" && raw.model) {
      return `${raw.provider}\0${raw.model}`;
    }
  }
  return null;
}

/**
 * Returns raw branch positions and the index of the latest true context/model boundary.
 * No-op `model_change` entries repeating the already-active `(provider, modelId)` are ignored
 * so host reconnects/wakeups never reset telemetry baselines or live calibration.
 */
function scanBranchBoundaries(branch: readonly SessionEntry[]): {
  rawPos: Map<string, number>;
  boundaryRawIdx: number;
} {
  const rawPos = new Map<string, number>();
  let boundaryRawIdx = -1;
  let activeModelKey: string | null = null;
  for (let i = 0; i < branch.length; i++) {
    const e = branch[i]!;
    rawPos.set(e.id, i);
    if (e.type === "compaction" || e.type === "branch_summary" || e.type === "context_edit") {
      boundaryRawIdx = i;
    } else if (e.type === "model_change") {
      const key = modelIdentityKey(e);
      if (key === "") {
        boundaryRawIdx = i;
        activeModelKey = null;
      } else if (activeModelKey === null || key !== activeModelKey) {
        activeModelKey = key;
        boundaryRawIdx = i;
      }
    } else if (e.type === "message" && e.message.role === "assistant") {
      const key = modelIdentityKey(e);
      if (key) activeModelKey = key;
    }
  }
  return { rawPos, boundaryRawIdx };
}

/**
 * Derives live marginal token scale (`liveScale`) and static prompt/tools overhead (`overheadTokens`)
 * from real provider-reported assistant `usage` on the active post-boundary segment.
 */
export function computeBranchCalibration(
  index: SessionIndex,
  branch: readonly SessionEntry[],
): BranchCalibration {
  if (branch.length === 0) return { liveScale: 1, overheadTokens: 0, hasUsage: false };
  const active = sliceEffectiveBranch(branch);
  const { rawPos, boundaryRawIdx } = scanBranchBoundaries(branch);

  let firstSegUsageIdx = -1;
  let firstSegUsage: AssistantUsageTokens | null = null;
  let lastSegUsageIdx = -1;
  let lastSegUsage: AssistantUsageTokens | null = null;
  let lastSegUsageRawIdx = -1;
  const items: number[] = [];

  for (let i = 0; i < active.length; i++) {
    const e = active[i]!;
    if (index.hiddenIds.has(e.id) || !isContentBearingEntry(e)) continue;
    if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;
    if (
      e.type === "message" &&
      (e.message as { role?: unknown; excludeFromContext?: unknown }).role === "bashExecution" &&
      (e.message as { excludeFromContext?: unknown }).excludeFromContext === true
    ) {
      continue;
    }

    const pos = rawPos.get(e.id) ?? -1;
    const tok = estimateEntryTokens(e, index);
    const itemIdx = items.length;
    items.push(tok);

    if (e.type === "message" && e.message.role === "assistant") {
      const u = extractAssistantUsageTokens(e);
      if (u && pos > boundaryRawIdx) {
        if (firstSegUsageIdx < 0) {
          firstSegUsageIdx = itemIdx;
          firstSegUsage = u;
        }
        if (pos > lastSegUsageRawIdx) {
          lastSegUsageIdx = itemIdx;
          lastSegUsage = u;
          lastSegUsageRawIdx = pos;
        }
      }
    }
  }

  let liveScale = 1;
  if (firstSegUsageIdx >= 0 && lastSegUsageIdx > firstSegUsageIdx && firstSegUsage && lastSegUsage) {
    const realDelta = lastSegUsage.totalTokens - firstSegUsage.inputTokens;
    let estDelta = 0;
    for (let i = firstSegUsageIdx; i <= lastSegUsageIdx; i++) estDelta += items[i]!;
    if (realDelta > 0 && estDelta >= 4_000) {
      liveScale = Math.min(3, Math.max(0.5, realDelta / estDelta));
    }
  }

  let estBeforeFirst = 0;
  if (firstSegUsageIdx > 0) {
    for (let i = 0; i < firstSegUsageIdx; i++) estBeforeFirst += items[i]!;
  }
  const overheadTokens = firstSegUsage
    ? Math.max(0, Math.round(firstSegUsage.inputTokens - estBeforeFirst * liveScale))
    : 0;

  return { liveScale, overheadTokens, hasUsage: firstSegUsage !== null };
}

export const ACM_TELEMETRY_CUSTOM_TYPE = "acm:telemetry";

export interface TelemetryConfig {
  /** Max token growth before emitting a pulse (actual step = min(maxStepTokens, floor(window * stepRatio))). */
  maxStepTokens: number;
  stepRatio: number;
  /** Physical safety redline fraction of contextWindow (default 0.88). */
  redlineRatio: number;
}

export const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  maxStepTokens: 60_000,
  stepRatio: 0.12,
  redlineRatio: 0.88,
};

export interface TelemetryDetails {
  kind: "acm_telemetry";
  totalTokens: number;
  totalSource?: "actual" | "projected" | "estimated";
  liveScale?: number;
  contextWindow: number;
  deltaTokens: number;
  turnsSinceBaseline: number;
  redline: boolean;
  safeLeaf?: string;
}

export interface TelemetryPulse {
  text: string;
  details: TelemetryDetails;
}

function fmtK(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  return `${Math.round(tokens / 1000)}k`;
}

/**
 * Evaluates whether the active branch should emit a sparse objective telemetry pulse
 * or a single physical redline warning. Uses real provider-reported assistant `usage`
 * on the active post-boundary segment plus live-calibrated trailing tokens so totals,
 * deltas, and the 88% redline stay aligned with the model's true context window.
 */
export function evaluateTelemetryPulse(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
): TelemetryPulse | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || branch.length === 0) return null;

  const index = buildSessionIndex(allEntries, sessionId, branch);
  const active = sliceEffectiveBranch(branch);
  const { rawPos, boundaryRawIdx } = scanBranchBoundaries(branch);

  let baselineRawIdx = boundaryRawIdx;
  let baselineTokens = 0;
  let baselineFromTelemetry = false;
  let baselineSource: "actual" | "projected" | "estimated" | "legacy" = "legacy";
  let redlineEmittedSinceBoundary = false;

  for (let i = branch.length - 1; i > boundaryRawIdx; i--) {
    const e = branch[i]!;
    if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) {
      const det = e.details as Partial<TelemetryDetails> | undefined;
      if (det?.redline === true) redlineEmittedSinceBoundary = true;
      if (!baselineFromTelemetry) {
        baselineRawIdx = i;
        baselineFromTelemetry = true;
        baselineTokens = typeof det?.totalTokens === "number" ? det.totalTokens : 0;
        baselineSource =
          det?.totalSource === "actual" || det?.totalSource === "projected" || det?.totalSource === "estimated"
            ? det.totalSource
            : "legacy";
      }
    }
  }

  // Single pass over effective content entries: estimate once, collect usage anchors & role breakdown
  let estimatedTotal = 0;
  let toolTokens = 0;
  let userTokens = 0;
  let assistantTokens = 0;
  let turnsSinceBaseline = 0;
  let tokensAtBoundary = 0;

  let firstSegUsageIdx = -1;
  let firstSegUsage: AssistantUsageTokens | null = null;
  let lastSegUsageIdx = -1;
  let lastSegUsage: AssistantUsageTokens | null = null;
  let lastSegUsageRawIdx = -1;

  let firstUsageAfterBaselineRawIdx = -1;
  let firstUsageAfterBaselineInput = 0;

  const items: Array<{ pos: number; tok: number }> = [];

  for (let i = 0; i < active.length; i++) {
    const e = active[i]!;
    if (index.hiddenIds.has(e.id) || !isContentBearingEntry(e)) continue;
    if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;

    const pos = rawPos.get(e.id) ?? -1;
    const tok = estimateEntryTokens(e, index);
    const itemIdx = items.length;
    items.push({ pos, tok });
    estimatedTotal += tok;
    if (pos <= baselineRawIdx) tokensAtBoundary += tok;

    if (e.type === "message") {
      const role = (e.message as { role?: string }).role;
      if (role === "toolResult" || role === "bashExecution") {
        toolTokens += tok;
      } else if (role === "user") {
        userTokens += tok;
      } else if (role === "assistant") {
        assistantTokens += tok;
        if (pos > baselineRawIdx) turnsSinceBaseline++;
        const u = extractAssistantUsageTokens(e);
        if (u && pos > boundaryRawIdx) {
          if (firstSegUsageIdx < 0) {
            firstSegUsageIdx = itemIdx;
            firstSegUsage = u;
          }
          if (pos > lastSegUsageRawIdx) {
            lastSegUsageIdx = itemIdx;
            lastSegUsage = u;
            lastSegUsageRawIdx = pos;
          }
          if (pos > baselineRawIdx && firstUsageAfterBaselineRawIdx < 0) {
            firstUsageAfterBaselineRawIdx = pos;
            firstUsageAfterBaselineInput = u.inputTokens;
          }
        }
      }
    }
  }

  // Live marginal calibration ratio from real API growth vs estimated content growth in this segment
  let liveScale = 1;
  if (firstSegUsageIdx >= 0 && lastSegUsageIdx > firstSegUsageIdx && firstSegUsage && lastSegUsage) {
    const realDelta = lastSegUsage.totalTokens - firstSegUsage.inputTokens;
    let estDelta = 0;
    for (let i = firstSegUsageIdx; i <= lastSegUsageIdx; i++) estDelta += items[i]!.tok;
    if (realDelta > 0 && estDelta >= 4_000) {
      liveScale = Math.min(3, Math.max(0.5, realDelta / estDelta));
    }
  }

  let trailingAfterLastUsage = 0;
  let estimatedUncoveredAfterBaseline = 0;
  for (const { pos, tok } of items) {
    if (lastSegUsageRawIdx >= 0 && pos > lastSegUsageRawIdx) trailingAfterLastUsage += tok;
    if (pos > baselineRawIdx && (firstUsageAfterBaselineRawIdx < 0 || pos < firstUsageAfterBaselineRawIdx)) {
      estimatedUncoveredAfterBaseline += tok;
    }
  }

  const hasBranchUsage = lastSegUsage !== null;
  const totalTokens =
    lastSegUsage !== null
      ? Math.round(lastSegUsage.totalTokens + trailingAfterLastUsage * liveScale)
      : Math.round(estimatedTotal * liveScale);
  const totalSource: "actual" | "projected" | "estimated" = hasBranchUsage
    ? trailingAfterLastUsage === 0
      ? "actual"
      : "projected"
    : "estimated";

  let deltaTokens: number;
  if (hasBranchUsage) {
    if (baselineFromTelemetry && baselineSource === "actual" && baselineTokens > 0) {
      deltaTokens = Math.max(0, totalTokens - baselineTokens);
    } else {
      const actualGrowth = firstUsageAfterBaselineInput > 0 ? Math.max(0, totalTokens - firstUsageAfterBaselineInput) : 0;
      deltaTokens = actualGrowth + Math.round(estimatedUncoveredAfterBaseline * liveScale);
    }
  } else {
    const effectiveBaseline =
      baselineFromTelemetry && baselineSource === "estimated" && baselineTokens > 0
        ? baselineTokens
        : Math.round(tokensAtBoundary * liveScale);
    deltaTokens = Math.max(0, totalTokens - effectiveBaseline);
  }

  const stepTokens = Math.min(cfg.maxStepTokens, Math.max(20_000, Math.floor(contextWindow * cfg.stepRatio)));
  const redlineThreshold = Math.floor(contextWindow * cfg.redlineRatio);

  const hitRedline = totalTokens >= redlineThreshold && !redlineEmittedSinceBoundary;
  const hitPulse = deltaTokens >= stepTokens;

  if (!hitRedline && !hitPulse) return null;

  const pct = Math.min(100, Math.round((totalTokens / contextWindow) * 100));
  const denom = Math.max(1, toolTokens + userTokens + assistantTokens);
  const toolPct = Math.round((toolTokens / denom) * 100);
  const userPct = Math.round((userTokens / denom) * 100);
  const asstPct = Math.max(0, 100 - toolPct - userPct);
  const leafId = branch.at(-1)?.id ?? null;
  const safeLeafEntry = findNearestSafeEntry(index.byId, leafId, index.hiddenIds);
  const safeLeafLine = safeLeafEntry ? index.lineById.get(safeLeafEntry.id) : undefined;
  const safeLeaf = safeLeafLine !== undefined ? formatLine(safeLeafLine) : undefined;
  const leafSegment = safeLeaf ? ` · leaf ${safeLeaf}` : "";

  const stepLabel = turnsSinceBaseline === 1 ? "1 step" : `${turnsSinceBaseline} steps`;
  const baseLine = `[context: ${fmtK(totalTokens)} / ${fmtK(contextWindow)} (${pct}%) · +${fmtK(deltaTokens)} in ${stepLabel} · tool ${toolPct}% / user ${userPct}% / assistant ${asstPct}%${leafSegment}]`;
  const text = hitRedline
    ? `${baseLine} — approaching model context limit; call acm.graft(...) to stay within the model window.`
    : baseLine;

  return {
    text,
    details: {
      kind: "acm_telemetry",
      totalTokens,
      totalSource,
      liveScale: Number(liveScale.toFixed(2)),
      contextWindow,
      deltaTokens,
      turnsSinceBaseline,
      redline: hitRedline,
      ...(safeLeaf ? { safeLeaf } : {}),
    },
  };
}