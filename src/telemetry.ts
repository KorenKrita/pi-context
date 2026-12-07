import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  entryRole,
  estimateEntryTokens,
  estimateTextTokens,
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
  /** Max token growth before emitting a mid-turn view (actual step = min(maxStepTokens, max(20k, floor(window * stepRatio)))). */
  maxStepTokens: number;
  stepRatio: number;
  /** Soft fog-line fraction of contextWindow where attention begins to degrade (default 0.48). */
  fogRatio: number;
  /** Physical safety redline fraction of contextWindow (default 0.84). */
  redlineRatio: number;
  /** Minimum tool-loop steps since turn start / previous mid-turn view before emitting again (default 4; redline exempt). */
  minMidTurnSteps?: number;
  /** Fallback step count for emitting a mid-turn view when token growth hasn't reached stepTokens (default 10). */
  maxMidTurnSteps?: number;
}

export const DEFAULT_TELEMETRY_CONFIG: Required<TelemetryConfig> = {
  maxStepTokens: 60_000,
  stepRatio: 0.12,
  fogRatio: 0.48,
  redlineRatio: 0.84,
  minMidTurnSteps: 4,
  maxMidTurnSteps: 10,
};

export interface MidTurnBaseline {
  scopeKey: string;
  lastViewStepCount: number;
  baselineTokens: number;
  baselineSource: "actual" | "projected" | "estimated";
  fogEmitted: boolean;
  redlineEmitted: boolean;
}

export interface StagedMidTurnView extends MidTurnBaseline {
  viewTokens: number;
}

export interface MidTurnViewportResult {
  text: string;
  reason: "redline" | "fog" | "tokens" | "steps";
  staged: StagedMidTurnView;
}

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

interface RawTurnStep {
  startLine: number;
  endLine: number;
  tokens: number;
  writes: number;
  commits: number;
  hasError: boolean;
  label: string;
  toolCallIds?: Set<string>;
}

interface ScaledTurnStep extends RawTurnStep {
  scaledTokens: number;
}

interface BranchMetrics {
  index: SessionIndex;
  boundaryId: string;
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
  hasActiveUser: boolean;
  currentTurnSteps: ScaledTurnStep[];
  currentTurnFirstUsageInput: number | null;
  currentTurnPreUsageTokensScaled: number;
  currentTurnNonUserTokensScaled: number;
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

function extractToolCallBlocks(
  entry: SessionEntry,
  replacements: ReadonlyMap<string, unknown>,
): Array<{ id: string; name: string; arguments?: Record<string, unknown> | undefined }> {
  if (entry.type !== "message" || entry.message.role !== "assistant") return [];
  const raw = replacements.has(entry.id) ? replacements.get(entry.id) : entry.message.content;
  if (!Array.isArray(raw)) return [];
  const calls: Array<{ id: string; name: string; arguments?: Record<string, unknown> | undefined }> = [];
  for (const part of raw) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
    if (p.type === "toolCall" && typeof p.name === "string" && p.name.length > 0) {
      const args =
        p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments)
          ? (p.arguments as Record<string, unknown>)
          : undefined;
      calls.push({
        id: typeof p.id === "string" ? p.id : "",
        name: p.name,
        ...(args ? { arguments: args } : {}),
      });
    }
  }
  return calls;
}

function summarizeToolCallArg(toolName: string, args?: Record<string, unknown>): string {
  if (!args) return "";
  if (toolName === "codemode") {
    const desc = args.description;
    return typeof desc === "string" && desc.trim().length > 0 ? previewText(cleanText(desc), 48) : "";
  }
  for (const [, val] of Object.entries(args)) {
    if (typeof val === "string" && val.trim().length > 0) {
      return previewText(cleanText(val), 48);
    }
    if (typeof val === "number" || typeof val === "boolean") {
      return String(val);
    }
  }
  return "";
}

function formatAssistantStepLabel(
  entry: SessionEntry,
  replacements: ReadonlyMap<string, unknown>,
): string {
  const calls = extractToolCallBlocks(entry, replacements);
  if (calls.length === 0) return "step";
  if (calls.length === 1) {
    const c = calls[0]!;
    const arg = summarizeToolCallArg(c.name, c.arguments);
    return arg ? `${c.name} (${arg})` : c.name;
  }
  const names = calls.slice(0, 3).map((c) => c.name);
  const more = calls.length > 3 ? ` +${calls.length - 3}` : "";
  return `${calls.length} tools (${names.join(", ")}${more})`;
}

function formatStepLine(step: ScaledTurnStep): string {
  const range = step.startLine === step.endLine ? `L${step.startLine}` : `L${step.startLine}..L${step.endLine}`;
  const tags: string[] = [];
  if (step.writes > 0) tags.push(step.writes === 1 ? "write" : `${step.writes} writes`);
  if (step.commits > 0) tags.push(step.commits === 1 ? "commit" : `${step.commits} commits`);
  if (step.hasError) tags.push("err");
  const tagSuffix = tags.length > 0 ? `  [${tags.join(", ")}]` : "";
  return `  ${range}  ${fmtK(step.scaledTokens)}  ${step.label}${tagSuffix}`;
}

function formatFoldedStepsLine(steps: readonly ScaledTurnStep[]): string {
  const first = steps[0]!;
  const last = steps[steps.length - 1]!;
  const range = first.startLine === last.endLine ? `L${first.startLine}` : `L${first.startLine}..L${last.endLine}`;
  let totalTok = 0;
  let writes = 0;
  let commits = 0;
  let errs = 0;
  for (const s of steps) {
    totalTok += s.scaledTokens;
    writes += s.writes;
    commits += s.commits;
    if (s.hasError) errs++;
  }
  const bits: string[] = [`${steps.length} steps`];
  if (writes > 0) bits.push(writes === 1 ? "1 write" : `${writes} writes`);
  if (commits > 0) bits.push(commits === 1 ? "1 commit" : `${commits} commits`);
  if (errs > 0) bits.push(errs === 1 ? "1 err" : `${errs} err`);
  return `  ${range}  ${fmtK(totalTok)}  (${bits.join(" · ")})`;
}

/**
 * Selects the union of the heaviest 3 steps and the most recent 3 steps in chronological order,
 * collapsing unselected runs of >=2 steps into compact summary rows while keeping singletons expanded.
 */
function formatMidTurnStepLines(steps: readonly ScaledTurnStep[], heaviestCount = 3, recentCount = 3): string[] {
  if (steps.length === 0) return [];
  const selected = new Set<number>();
  for (let i = Math.max(0, steps.length - recentCount); i < steps.length; i++) {
    selected.add(i);
  }
  const byWeight = steps
    .map((s, idx) => ({ idx, tok: s.scaledTokens }))
    .sort((a, b) => (b.tok !== a.tok ? b.tok - a.tok : b.idx - a.idx));
  for (let k = 0; k < Math.min(heaviestCount, byWeight.length); k++) {
    selected.add(byWeight[k]!.idx);
  }

  const lines: string[] = [];
  let runStart = -1;
  const flushRun = (endExclusive: number) => {
    if (runStart < 0) return;
    const len = endExclusive - runStart;
    if (len === 1) {
      lines.push(formatStepLine(steps[runStart]!));
    } else if (len > 1) {
      lines.push(formatFoldedStepsLine(steps.slice(runStart, endExclusive)));
    }
    runStart = -1;
  };

  for (let i = 0; i < steps.length; i++) {
    if (selected.has(i)) {
      flushRun(i);
      lines.push(formatStepLine(steps[i]!));
    } else if (runStart < 0) {
      runStart = i;
    }
  }
  flushRun(steps.length);
  return lines;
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

  const boundaryId = boundaryRawIdx >= 0 ? branch[boundaryRawIdx]!.id : "root";
  const items: Array<{ pos: number; tok: number }> = [];
  const rawSegments: BranchSegment[] = [];
  let curSeg: BranchSegment | null = null;
  let lastNonCustomRole: string | null = null;
  let hasActiveUser = false;
  let curTurnSteps: RawTurnStep[] = [];
  let openStep: RawTurnStep | null = null;
  let curTurnFirstUsageInput: number | null = null;
  let curTurnPreUsageTokens = 0;
  let curTurnNonUserTokens = 0;
  const outOfScopeToolCallIds = new Set<string>();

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

    if (role === "user") hasActiveUser = true;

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
      curTurnSteps = [];
      openStep = null;
      curTurnFirstUsageInput = null;
      curTurnPreUsageTokens = 0;
      curTurnNonUserTokens = 0;
    } else {
      curSeg.endLine = line;
      curSeg.tokens += tok;
      if (isTool) curSeg.toolTokens += tok;
      curSeg.toolCalls += entryToolCalls;
      curSeg.toolResults += entryToolResults;
      curSeg.writes += writesCount;
      curSeg.commits += commitsCount;
    }

    if (pos <= boundaryRawIdx && role === "assistant") {
      for (const c of extractToolCallBlocks(e, index.replacements)) {
        if (c.id.length > 0) outOfScopeToolCallIds.add(c.id);
      }
    }

    if (!curSeg.isBoundary && pos > boundaryRawIdx) {
      if (role === "assistant") {
        const u = extractAssistantUsageTokens(e);
        if (u && curTurnFirstUsageInput === null) {
          curTurnFirstUsageInput = u.inputTokens;
        }
      }
      if (role !== "user" && !role.startsWith("custom:")) {
        curTurnNonUserTokens += tok;
        if (curTurnFirstUsageInput === null) {
          curTurnPreUsageTokens += tok;
        }
      }
      if (role === "assistant") {
        if (entryToolCalls > 0) {
          const callIds = new Set(
            extractToolCallBlocks(e, index.replacements)
              .map((c) => c.id)
              .filter((id) => id.length > 0),
          );
          const nextStep: RawTurnStep = {
            startLine: line,
            endLine: line,
            tokens: tok,
            writes: writesCount,
            commits: commitsCount,
            hasError: false,
            label: formatAssistantStepLabel(e, index.replacements),
            ...(callIds.size > 0 ? { toolCallIds: callIds } : {}),
          };
          openStep = nextStep;
          curTurnSteps.push(nextStep);
        } else {
          openStep = null;
        }
      } else if (role === "toolResult") {
        const isErr = e.type === "message" && (e.message as { isError?: unknown }).isError === true;
        const trCallId =
          e.type === "message" && typeof (e.message as { toolCallId?: unknown }).toolCallId === "string"
            ? (e.message as { toolCallId: string }).toolCallId
            : "";
        const matchesOpen =
          openStep !== null &&
          (!openStep.toolCallIds || (trCallId.length > 0 && openStep.toolCallIds.has(trCallId)));
        if (matchesOpen && openStep) {
          openStep.endLine = line;
          openStep.tokens += tok;
          openStep.writes += writesCount;
          openStep.commits += commitsCount;
          if (isErr) openStep.hasError = true;
        } else {
          openStep = null;
          if (trCallId.length > 0 && outOfScopeToolCallIds.has(trCallId)) {
            // Result belongs to an in-flight batch initiated before the latest effective boundary.
          } else {
            const toolName =
              e.type === "message" && typeof (e.message as { toolName?: unknown }).toolName === "string"
                ? (e.message as { toolName: string }).toolName
                : "toolResult";
            curTurnSteps.push({
              startLine: line,
              endLine: line,
              tokens: tok,
              writes: writesCount,
              commits: commitsCount,
              hasError: isErr,
              label: toolName,
            });
          }
        }
      } else if (role === "bashExecution") {
        const cmd =
          e.type === "message" && typeof (e.message as { command?: unknown }).command === "string"
            ? previewText(cleanText((e.message as { command: string }).command), 48)
            : "bash";
        openStep = null;
        curTurnSteps.push({
          startLine: line,
          endLine: line,
          tokens: tok,
          writes: writesCount,
          commits: commitsCount,
          hasError: false,
          label: `$ ${cmd}`,
        });
      }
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

  const currentTurnSteps: ScaledTurnStep[] = curTurnSteps.map((s) => ({
    ...s,
    scaledTokens: Math.round(s.tokens * segScale),
  }));

  return {
    index,
    boundaryId,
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
    hasActiveUser,
    currentTurnSteps,
    currentTurnFirstUsageInput: curTurnFirstUsageInput,
    currentTurnPreUsageTokensScaled: Math.round(curTurnPreUsageTokens * segScale),
    currentTurnNonUserTokensScaled: Math.round(curTurnNonUserTokens * segScale),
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
    `- If prior segments are settled ground or spent scouting -> cross first via: await acm.graft(to, [{ text, refs? }, { ref: "current_user" }], { clearVm? }) (to = ancestor to KEEP — "root" sheds all prior segments; "L<n>" keeps through L<n> and sheds after it; use { range: ["L<start>", "leaf"] } to carry a causal slice verbatim).`,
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

/**
 * Evaluates whether an in-flight tool loop should receive an ephemeral mid-turn `<acm_view>`
 * with a step-level breakdown of the current turn.
 *
 * Cadence (in-memory per `(boundaryId, currentTurnBaseEntryId)` scope):
 * - Regular floor: at least `minMidTurnSteps` (default 4) tool-loop steps since turn start / previous view.
 * - Regular trigger (once floor met): token growth >= `min(maxStepTokens, max(20k, floor(window * stepRatio)))`,
 *   OR accumulated steps >= `maxMidTurnSteps` (default 10), OR first crossing of the 48% fog line.
 * - Physical safety exemption: first crossing of the 84% redline bypasses the step floor immediately.
 */
export function evaluateMidTurnViewport(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  baseline: MidTurnBaseline | ReadonlyMap<string, MidTurnBaseline> | undefined,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
): MidTurnViewportResult | null {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || branch.length === 0) return null;

  const m = collectBranchMetrics(branch, allEntries, sessionId);
  if (m.lastNonCustomRole !== "toolResult" || m.segments.length === 0) return null;

  const lastSeg = m.segments[m.segments.length - 1]!;
  if (lastSeg.isBoundary || m.currentTurnSteps.length === 0) return null;

  const scopeKey = `${m.boundaryId}::${lastSeg.baseEntryId}`;
  const candidate = baseline instanceof Map ? baseline.get(scopeKey) : (baseline as MidTurnBaseline | undefined);
  const activeBaseline = candidate && candidate.scopeKey === scopeKey ? candidate : undefined;

  const stepCount = m.currentTurnSteps.length;
  const stepsSinceLastView = activeBaseline
    ? Math.max(0, stepCount - activeBaseline.lastViewStepCount)
    : stepCount;

  const deltaTokens = activeBaseline
    ? Math.max(0, m.totalTokens - activeBaseline.baselineTokens)
    : m.currentTurnFirstUsageInput !== null
      ? Math.max(0, m.totalTokens - m.currentTurnFirstUsageInput) + m.currentTurnPreUsageTokensScaled
      : m.currentTurnNonUserTokensScaled;

  const stepTokens = Math.min(cfg.maxStepTokens, Math.max(20_000, Math.floor(contextWindow * cfg.stepRatio)));
  const fogThreshold = Math.floor(contextWindow * cfg.fogRatio);
  const redlineThreshold = Math.floor(contextWindow * cfg.redlineRatio);
  const minSteps = Math.max(1, cfg.minMidTurnSteps ?? DEFAULT_TELEMETRY_CONFIG.minMidTurnSteps);
  const maxSteps = Math.max(minSteps, cfg.maxMidTurnSteps ?? DEFAULT_TELEMETRY_CONFIG.maxMidTurnSteps);

  const pastRedline = m.totalTokens >= redlineThreshold;
  const pastFog = !pastRedline && m.totalTokens >= fogThreshold;

  const hitRedline = pastRedline && !(activeBaseline?.redlineEmitted ?? false);
  if (!hitRedline && stepsSinceLastView < minSteps) return null;

  const hitFog = pastFog && !(activeBaseline?.fogEmitted ?? false);
  const hitTokens = deltaTokens >= stepTokens;
  const hitSteps = stepsSinceLastView >= maxSteps;

  let reason: "redline" | "fog" | "tokens" | "steps" | null = null;
  if (hitRedline) reason = "redline";
  else if (hitFog) reason = "fog";
  else if (hitTokens) reason = "tokens";
  else if (hitSteps) reason = "steps";
  if (!reason) return null;

  const fogPct = Math.round(cfg.fogRatio * 100);
  const redlinePct = Math.round(cfg.redlineRatio * 100);
  const pct = Math.min(100, Math.round((m.totalTokens / contextWindow) * 100));
  const leafRef = m.safeLeaf ?? `L${lastSeg.endLine}`;

  const statusTag = pastRedline
    ? ` / ${fmtK(contextWindow)} (${pct}%, past ${redlinePct}% limit)`
    : pastFog
      ? ` (past ${fogPct}% fog line · ${fmtK(fogThreshold)})`
      : "";

  const priorSegments = m.segments.slice(0, -1);
  const shownPrior = priorSegments.length > 0 ? compactSegments(priorSegments, 4, 2) : [];

  const curRange = lastSeg.startLine === lastSeg.endLine ? `L${lastSeg.startLine}` : `L${lastSeg.startLine}..L${lastSeg.endLine}`;
  const curBits: string[] = [`${stepCount} ${stepCount === 1 ? "step" : "steps"}`];
  if (lastSeg.writes > 0) curBits.push(lastSeg.writes === 1 ? "1 write" : `${lastSeg.writes} writes`);
  if (lastSeg.commits > 0) curBits.push(lastSeg.commits === 1 ? "1 commit" : `${lastSeg.commits} commits`);
  const curLabel = lastSeg.preview ? `  "${lastSeg.preview}"` : "";

  const payloadExample = m.hasActiveUser
    ? `[{ text, refs? }, { ref: "current_user" }, { range: ["L<start>", "leaf"] }]`
    : `[{ text, refs? }, { range: ["L<start>", "leaf"] }]`;

  const lines = [
    `<acm_view>`,
    `branch: ${fmtK(m.totalTokens)} live${statusTag} (tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)}) · leaf ${leafRef} · grafts: ${m.graftCount}`,
  ];

  if (shownPrior.length > 0) {
    lines.push(`prior turns:`);
    lines.push(...shownPrior.map(formatSegmentLine));
  }

  lines.push(`current turn: ${curRange}  ${fmtK(lastSeg.scaledTokens)} (${curBits.join(" · ")})${curLabel}`);
  lines.push(...formatMidTurnStepLines(m.currentTurnSteps, 3, 3));
  lines.push(`Before continuing, ask silently: has earlier scouting in this turn or prior turns already served its purpose?`);
  lines.push(`- If the full raw trail is still needed right now -> continue on ${leafRef}.`);
  lines.push(
    `- If earlier scouting is spent -> shed it via: await acm.graft(to, ${payloadExample}, { clearVm? }) (use "before_current_turn" to keep prior turns, "root" to shed all, and { range: ["L<start>", "leaf"] } to carry the live working tail verbatim).`,
  );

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
  const text = lines.join("\n");

  return {
    text,
    reason,
    staged: {
      scopeKey,
      lastViewStepCount: stepCount,
      baselineTokens: m.totalTokens,
      baselineSource: m.totalSource,
      fogEmitted: (activeBaseline?.fogEmitted ?? false) || pastFog || pastRedline,
      redlineEmitted: (activeBaseline?.redlineEmitted ?? false) || pastRedline,
      viewTokens: estimateTextTokens(text),
    },
  };
}
