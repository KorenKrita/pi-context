import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  estimateEntryTokens,
  findNearestSafeEntry,
  formatLine,
  isContentBearingEntry,
  sliceEffectiveBranch,
} from "./coords.js";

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
 * or a single physical redline warning. Stateless across restarts: reads the last
 * baseline directly from the active branch's most recent `acm:telemetry`, `branch_summary`,
 * or `compaction` entry.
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

  let baselineIndex = -1;
  let baselineTokens = 0;
  let redlineEmittedSinceBoundary = false;

  for (let i = active.length - 1; i >= 0; i--) {
    const e = active[i]!;
    if (e.type === "branch_summary" || e.type === "compaction") {
      if (baselineIndex < 0) baselineIndex = i;
      break;
    }
    if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) {
      const det = e.details as Partial<TelemetryDetails> | undefined;
      if (det?.redline === true) redlineEmittedSinceBoundary = true;
      if (baselineIndex < 0) {
        baselineIndex = i;
        baselineTokens = typeof det?.totalTokens === "number" ? det.totalTokens : 0;
      }
    }
  }

  let totalTokens = 0;
  let toolTokens = 0;
  let userTokens = 0;
  let assistantTokens = 0;
  let turnsSinceBaseline = 0;
  let tokensAtBoundary = 0;

  for (let i = 0; i < active.length; i++) {
    const e = active[i]!;
    if (index.hiddenIds.has(e.id)) continue;
    if (!isContentBearingEntry(e)) continue;
    if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;

    const tok = estimateEntryTokens(e, index);
    totalTokens += tok;
    if (i <= baselineIndex) tokensAtBoundary += tok;

    if (e.type === "message") {
      const role = (e.message as { role?: string }).role;
      if (role === "toolResult" || role === "bashExecution") {
        toolTokens += tok;
      } else if (role === "user") {
        userTokens += tok;
      } else if (role === "assistant") {
        assistantTokens += tok;
        if (i > baselineIndex) turnsSinceBaseline++;
      }
    }
  }

  const effectiveBaseline = baselineTokens > 0 ? baselineTokens : tokensAtBoundary;
  const deltaTokens = Math.max(0, totalTokens - effectiveBaseline);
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
      contextWindow,
      deltaTokens,
      turnsSinceBaseline,
      redline: hitRedline,
      ...(safeLeaf ? { safeLeaf } : {}),
    },
  };
}