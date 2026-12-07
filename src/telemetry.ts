import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  entryRole,
  estimateEntryTokens,
  extractAssistantUsageTokens,
  extractNodeEffects,
  extractNodeText,
  findNearestSafeEntry,
  getAssistantToolCallIds,
  getPathToEntry,
  formatLine,
  isContentBearingEntry,
  previewText,
  sliceEffectiveBranch,
  type AssistantUsageTokens,
  type SessionIndex,
} from "./coords.js";
import type { AcmGraftDetails } from "./graft.js";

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

export function isExcludedBashExecution(entry: SessionEntry): boolean {
  return (
    entry.type === "message" &&
    (entry.message as { role?: unknown; excludeFromContext?: unknown }).role === "bashExecution" &&
    (entry.message as { excludeFromContext?: unknown }).excludeFromContext === true
  );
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
    if (isExcludedBashExecution(e)) continue;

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
  /** Soft fog-line fraction of contextWindow where attention begins to degrade (default 0.48). */
  fogRatio: number;
  /** Physical safety redline fraction of contextWindow (default 0.84). */
  redlineRatio: number;
}

export const DEFAULT_TELEMETRY_CONFIG: TelemetryConfig = {
  maxStepTokens: 60_000,
  stepRatio: 0.12,
  fogRatio: 0.48,
  redlineRatio: 0.84,
};

/**
 * Returns true when a persisted `acm:telemetry` entry may expose a preview of a node
 * redacted on the active branch via `context_edit(null)`. Entries with `previewEntryIds`
 * check exact source membership; legacy entries without it conservatively check whether
 * any causal ancestor of the pulse is currently hidden.
 */
export function isRedactedTelemetryEntry(entry: SessionEntry, index: SessionIndex): boolean {
  if (index.hiddenIds.size === 0) return false;
  if (entry.type !== "custom_message" || entry.customType !== ACM_TELEMETRY_CUSTOM_TYPE) return false;
  const det = entry.details as { previewEntryIds?: unknown } | undefined;
  const ids = Array.isArray(det?.previewEntryIds)
    ? det.previewEntryIds.filter((x): x is string => typeof x === "string")
    : null;
  if (ids !== null) return ids.some((id) => index.hiddenIds.has(id));
  const ancestors = getPathToEntry(index.byId, entry.id);
  return ancestors.some((a) => a.id !== entry.id && index.hiddenIds.has(a.id));
}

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
  previewEntryIds?: string[];
}

export interface TelemetryPulse {
  text: string;
  details: TelemetryDetails;
}

interface BranchSegment {
  startLine: number;
  endLine: number;
  tokens: number;
  toolTokens: number;
  toolCalls: number;
  toolResults: number;
  writes: number;
  commits: number;
  baseEntryId: string;
  basePreview: string;
  preview: string;
  turnCount: number;
  isUserTurn: boolean;
  isBoundary: boolean;
}

interface ScaledSegment extends BranchSegment {
  scaledTokens: number;
  scaledTool: number;
  displayCalls: number;
}

interface BranchMetrics {
  index: SessionIndex;
  totalTokens: number;
  totalSource: "actual" | "projected" | "estimated";
  liveScale: number;
  overheadTokens: number;
  hasBranchUsage: boolean;
  estimatedTotal: number;
  toolTokensScaled: number;
  assistantTokensScaled: number;
  userTokensScaled: number;
  safeLeaf: string | undefined;
  lastNonCustomRole: string | null;
  graftCount: number;
  segments: ScaledSegment[];
  deltaTokens: number;
  turnsSinceBaseline: number;
  redlineEmittedSinceBoundary: boolean;
}

function fmtK(tokens: number): string {
  if (tokens < 1000) return `${tokens}`;
  return `${Math.round(tokens / 1000)}k`;
}

const GIT_OPTS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

function tokenizeSimpleShellCommand(cmd: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < cmd.length) {
        const next = cmd[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          cur += next;
          i++;
          continue;
        }
      }
      if (ch === '"') quote = null;
      else if (ch === "`" || (ch === "$" && cmd[i + 1] === "(")) return null;
      else cur += ch;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "\n" || ch === "\r" || ch === "`" || (ch === "$" && cmd[i + 1] === "(")) {
      return null;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[i + 1]!;
      inToken = true;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(cur);
  return tokens;
}

function isGitCommitCommand(cmd: string): boolean {
  const tokens = tokenizeSimpleShellCommand(cmd);
  if (!tokens || tokens.length === 0) return false;
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) i++;
  if (i >= tokens.length) return false;
  const bin = tokens[i]!;
  if (bin !== "git" && !bin.endsWith("/git")) return false;
  i++;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (!tok.startsWith("-")) return tok === "commit";
    if (GIT_OPTS_WITH_VALUE.has(tok)) {
      i += 2;
      continue;
    }
    i++;
  }
  return false;
}

function countEffectiveAssistantToolCalls(entry: SessionEntry, replacements: ReadonlyMap<string, unknown>): number {
  if (entry.type !== "message" || entry.message.role !== "assistant") return 0;
  if (!replacements.has(entry.id)) return getAssistantToolCallIds(entry).length;
  const raw = replacements.get(entry.id);
  if (!Array.isArray(raw)) return 0;
  let count = 0;
  for (const part of raw) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "toolCall" &&
      typeof (part as { id?: unknown }).id === "string" &&
      (part as { id: string }).id.length > 0
    ) {
      count++;
    }
  }
  return count;
}

function compactSegments(segments: readonly ScaledSegment[], maxHead = 5, tailKeep = 2): ScaledSegment[] {
  if (segments.length <= maxHead + tailKeep) {
    return segments.map((s) => ({ ...s }));
  }
  const boundaryLines = segments.filter((s) => s.isBoundary).map((s) => s.startLine);
  const keep = Math.min(tailKeep, segments.length);
  const head = segments.slice(0, segments.length - keep).map((s) => ({ ...s }));
  const tail = segments.slice(segments.length - keep).map((s) => ({ ...s }));

  while (head.length > maxHead) {
    let bestIdx = -1;
    let bestSum = Infinity;
    for (let i = 0; i < head.length - 1; i++) {
      const left = head[i]!;
      const right = head[i + 1]!;
      if (left.isBoundary || right.isBoundary || left.endLine > right.startLine) continue;
      if (boundaryLines.some((bl) => bl >= left.startLine && bl <= right.endLine)) continue;
      const sum = left.scaledTokens + right.scaledTokens;
      if (sum < bestSum) {
        bestSum = sum;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const a = head[bestIdx]!;
    const b = head[bestIdx + 1]!;
    a.endLine = b.endLine;
    a.scaledTokens += b.scaledTokens;
    a.scaledTool += b.scaledTool;
    a.tokens += b.tokens;
    a.toolTokens += b.toolTokens;
    a.toolCalls += b.toolCalls;
    a.toolResults += b.toolResults;
    a.displayCalls += b.displayCalls;
    a.writes += b.writes;
    a.commits += b.commits;
    a.turnCount += b.turnCount;
    a.preview = `${a.basePreview.slice(0, 26)} (+${a.turnCount - 1} turns)`;
    head.splice(bestIdx + 1, 1);
  }
  return [...head, ...tail];
}

function formatSegmentLine(seg: ScaledSegment): string {
  const calls = seg.displayCalls;
  const bits: string[] = [`tool ${fmtK(seg.scaledTool)}`];
  if (calls > 0) bits.push(`${calls} calls`);
  if (seg.writes > 0) bits.push(`${seg.writes} writes`);
  if (seg.commits > 0) bits.push(`${seg.commits} commit`);
  const range = seg.startLine === seg.endLine ? `L${seg.startLine}` : `L${seg.startLine}..L${seg.endLine}`;
  const label = seg.preview ? `  "${seg.preview}"` : "";
  return `  ${range}  ${fmtK(seg.scaledTokens)} (${bits.join(" · ")})${label}`;
}

function collectBranchMetrics(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
): BranchMetrics {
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

  let graftCount = 0;
  for (const e of allEntries) {
    if (e.type === "branch_summary") {
      const d = e.details as Partial<AcmGraftDetails> | undefined;
      if (d?.kind === "acm_graft") graftCount++;
    }
  }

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
  const rawSegments: BranchSegment[] = [];
  let curSeg: BranchSegment | null = null;
  let lastNonCustomRole: string | null = null;

  for (let i = 0; i < active.length; i++) {
    const e = active[i]!;
    if (index.hiddenIds.has(e.id) || !isContentBearingEntry(e)) continue;
    if (e.type === "custom_message" && e.customType === ACM_TELEMETRY_CUSTOM_TYPE) continue;
    if (isExcludedBashExecution(e)) continue;
    // Superseded compaction entries inside a later compaction's kept range do not enter model context
    if (e.type === "compaction" && i > 0) continue;

    const pos = rawPos.get(e.id) ?? -1;
    const tok = estimateEntryTokens(e, index);
    const line = index.lineById.get(e.id) ?? 0;
    const itemIdx = items.length;
    items.push({ pos, tok });
    estimatedTotal += tok;
    if (pos <= baselineRawIdx) tokensAtBoundary += tok;

    const role = entryRole(e);
    if (!role.startsWith("custom:")) lastNonCustomRole = role;
    const isTool = role === "toolResult" || role === "bashExecution";
    if (isTool) {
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

    const eff = extractNodeEffects(e);
    const writesCount = eff?.writes?.length ?? 0;
    const commitsCount = (eff?.commands ?? []).filter(
      (c) => typeof c.cmd === "string" && c.exitCode === 0 && isGitCommitCommand(c.cmd),
    ).length;
    const entryToolCalls =
      e.type === "message" && e.message.role === "assistant"
        ? countEffectiveAssistantToolCalls(e, index.replacements)
        : role === "bashExecution"
          ? 1
          : 0;
    const entryToolResults = role === "toolResult" ? 1 : 0;

    const isBoundaryEntry = role === "summary" || role === "compaction";
    const startsNewSegment =
      role === "user" ||
      isBoundaryEntry ||
      curSeg === null ||
      curSeg.isBoundary ||
      line < curSeg.endLine;

    if (startsNewSegment || curSeg === null) {
      const rawText = cleanText(extractNodeText(e, index.replacements));
      const preview = previewText(rawText, 46);
      curSeg = {
        startLine: line,
        endLine: line,
        tokens: tok,
        toolTokens: isTool ? tok : 0,
        toolCalls: entryToolCalls,
        toolResults: entryToolResults,
        writes: writesCount,
        commits: commitsCount,
        baseEntryId: e.id,
        basePreview: preview,
        preview,
        turnCount: 1,
        isUserTurn: role === "user",
        isBoundary: isBoundaryEntry,
      };
      rawSegments.push(curSeg);
    } else {
      curSeg.endLine = line;
      curSeg.tokens += tok;
      if (isTool) curSeg.toolTokens += tok;
      curSeg.toolCalls += entryToolCalls;
      curSeg.toolResults += entryToolResults;
      curSeg.writes += writesCount;
      curSeg.commits += commitsCount;
    }
  }

  let liveScale = 1;
  if (firstSegUsageIdx >= 0 && lastSegUsageIdx > firstSegUsageIdx && firstSegUsage && lastSegUsage) {
    const realDelta = lastSegUsage.totalTokens - firstSegUsage.inputTokens;
    let estDelta = 0;
    for (let i = firstSegUsageIdx; i <= lastSegUsageIdx; i++) estDelta += items[i]!.tok;
    if (realDelta > 0 && estDelta >= 4_000) {
      liveScale = Math.min(3, Math.max(0.5, realDelta / estDelta));
    }
  }

  let estBeforeFirst = 0;
  if (firstSegUsageIdx > 0) {
    for (let i = 0; i < firstSegUsageIdx; i++) estBeforeFirst += items[i]!.tok;
  }
  const overheadTokens = firstSegUsage
    ? Math.max(0, Math.round(firstSegUsage.inputTokens - estBeforeFirst * liveScale))
    : 0;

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

  const contentActual =
    hasBranchUsage && totalTokens > overheadTokens
      ? totalTokens - overheadTokens
      : estimatedTotal * liveScale;
  const segScale = estimatedTotal > 0 ? contentActual / estimatedTotal : liveScale;

  const segments: ScaledSegment[] = rawSegments.map((s) => ({
    ...s,
    scaledTokens: Math.round(s.tokens * segScale),
    scaledTool: Math.round(s.toolTokens * segScale),
    displayCalls: s.toolCalls > 0 ? s.toolCalls : s.toolResults,
  }));

  const leafId = branch.at(-1)?.id ?? null;
  const safeLeafEntry = findNearestSafeEntry(index.byId, leafId, index.hiddenIds);
  const safeLeafLine = safeLeafEntry ? index.lineById.get(safeLeafEntry.id) : undefined;
  const safeLeaf = safeLeafLine !== undefined ? formatLine(safeLeafLine) : undefined;

  return {
    index,
    totalTokens,
    totalSource,
    liveScale,
    overheadTokens,
    hasBranchUsage,
    estimatedTotal,
    toolTokensScaled: Math.round(toolTokens * segScale),
    assistantTokensScaled: Math.round(assistantTokens * segScale),
    userTokensScaled: Math.round(userTokens * segScale),
    safeLeaf,
    lastNonCustomRole,
    graftCount,
    segments,
    deltaTokens,
    turnsSinceBaseline,
    redlineEmittedSinceBoundary,
  };
}

/**
 * Evaluates whether the active branch should emit a sparse objective topology pulse
 * or a single physical redline warning (84% default). Normal pulses omit the window
 * percentage denominator to avoid 1M-window anesthesia while showing exact L<n> segment weights.
 */
export function evaluateTelemetryPulse(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
): TelemetryPulse | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || branch.length === 0) return null;

  const m = collectBranchMetrics(branch, allEntries, sessionId);
  const stepTokens = Math.min(cfg.maxStepTokens, Math.max(20_000, Math.floor(contextWindow * cfg.stepRatio)));
  const fogThreshold = Math.floor(contextWindow * cfg.fogRatio);
  const redlineThreshold = Math.floor(contextWindow * cfg.redlineRatio);

  const hitRedline = m.totalTokens >= redlineThreshold && !m.redlineEmittedSinceBoundary;
  const hitPulse = m.deltaTokens >= stepTokens;

  if (!hitRedline && !hitPulse) return null;

  const pct = Math.min(100, Math.round((m.totalTokens / contextWindow) * 100));
  const fogPct = Math.round(cfg.fogRatio * 100);
  const redlinePct = Math.round(cfg.redlineRatio * 100);
  const stepLabel = m.turnsSinceBaseline === 1 ? "1 step" : `${m.turnsSinceBaseline} steps`;
  const leafSegment = m.safeLeaf ? ` · leaf ${m.safeLeaf}` : "";

  const shown = compactSegments(m.segments, 5, 2);
  const body = shown.map(formatSegmentLine).join("\n");
  const previewEntryIds = shown.map((s) => s.baseEntryId);

  let header: string;
  if (hitRedline) {
    header = `[branch: ${fmtK(m.totalTokens)} / ${fmtK(contextWindow)} (${pct}%) · +${fmtK(m.deltaTokens)} in ${stepLabel} · tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)}${leafSegment}] — approaching model context limit (${redlinePct}%); call acm.graft(...) to stay within the model window.`;
  } else {
    const fogTag = m.totalTokens >= fogThreshold ? ` · past ${fogPct}% fog line (${fmtK(fogThreshold)})` : "";
    header = `[branch: ${fmtK(m.totalTokens)} live${fogTag} · +${fmtK(m.deltaTokens)} in ${stepLabel} · tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)}${leafSegment}]`;
  }

  const text = body ? `${header}\n${body}` : header;

  return {
    text,
    details: {
      kind: "acm_telemetry",
      totalTokens: m.totalTokens,
      totalSource: m.totalSource,
      liveScale: Number(m.liveScale.toFixed(2)),
      contextWindow,
      deltaTokens: m.deltaTokens,
      turnsSinceBaseline: m.turnsSinceBaseline,
      redline: hitRedline,
      ...(m.safeLeaf ? { safeLeaf: m.safeLeaf } : {}),
      ...(previewEntryIds.length > 0 ? { previewEntryIds } : {}),
    },
  };
}

/**
 * Builds an ephemeral `<acm_view>` snapshot for new user-turn boundaries once prior
 * tool activity exists on the active branch. Never persisted to `.jsonl`; stays
 * denominator-free below the 48% fog line and flags fog (48%) / physical limit (84%).
 */
export function buildTurnViewport(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
): string | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || branch.length === 0) return null;

  const m = collectBranchMetrics(branch, allEntries, sessionId);
  if (m.lastNonCustomRole !== "user" || m.segments.length < 2) return null;

  const lastSeg = m.segments[m.segments.length - 1]!;
  if (!lastSeg.isUserTurn) return null;

  const priorSegments = m.segments.slice(0, -1);
  const hasPriorToolActivity = priorSegments.some((s) => s.toolCalls > 0 || s.toolResults > 0 || s.toolTokens > 0);
  if (!hasPriorToolActivity) return null;

  const fogThreshold = Math.floor(contextWindow * cfg.fogRatio);
  const redlineThreshold = Math.floor(contextWindow * cfg.redlineRatio);
  const fogPct = Math.round(cfg.fogRatio * 100);
  const redlinePct = Math.round(cfg.redlineRatio * 100);
  const pct = Math.min(100, Math.round((m.totalTokens / contextWindow) * 100));

  const pastRedline = m.totalTokens >= redlineThreshold;
  const pastFog = !pastRedline && m.totalTokens >= fogThreshold;

  const leafRef = m.safeLeaf ?? `L${lastSeg.endLine}`;
  const shownPrior = compactSegments(priorSegments, 5, 2);

  const statusTag = pastRedline
    ? ` / ${fmtK(contextWindow)} (${pct}%, past ${redlinePct}% limit)`
    : pastFog
      ? ` (past ${fogPct}% fog line · ${fmtK(fogThreshold)})`
      : "";

  const lines = [
    `<acm_view>`,
    `branch: ${fmtK(m.totalTokens)} live${statusTag} (tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)}) · leaf ${leafRef} · grafts: ${m.graftCount}`,
    `prior ancestry:`,
    ...shownPrior.map(formatSegmentLine),
    `current ask: L${lastSeg.startLine} "${lastSeg.preview}"`,
    `Before acting, ask silently: which prior segments above still feed the live ask, and which are already settled form?`,
    `- If prior trail feeds this ask (or this is a direct Q&A answerable in place) -> remain on ${leafRef}.`,
    `- If prior segments are settled ground or spent scouting -> cross first via: await acm.graft(to, [{ text, refs? }, { ref: "current_user" }], { clearVm? }) (to = ancestor to KEEP — "root" sheds all prior segments; "L<n>" keeps through L<n> and sheds after it).`,
  ];

  if (pastRedline) {
    lines.push(
      `limit: Branch is past the ${redlinePct}% physical context limit (${fmtK(redlineThreshold)}); graft settled segments now to stay within the model window.`,
    );
  } else if (pastFog) {
    lines.push(
      `fog: Branch has crossed the ${fogPct}% fog line (${fmtK(fogThreshold)}) where long-range attention degrades; unless the full raw trail is actively needed right now, graft settled segments before continuing.`,
    );
  }

  lines.push(`</acm_view>`);
  return lines.join("\n");
}