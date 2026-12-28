import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { buildProjectedContent, findLatestVisibleUserEntry, type AcmGraftDetails } from "./graft.js";
import { sanitizeMetricText } from "./metrics.js";
import {
  buildSessionIndex,
  cleanText,
  matchingUserIds,
  visibleUserText,
  collectCarriedUserIdsInGraft,
  collectEffectiveViewSnapshots,
  createBranchIndexView,
  entryRole,
  estimateEntryTokens,
  estimateTextTokens,
  extractAssistantUsageTokens,
  extractNodeEffects,
  extractNodeImages,
  extractNodeText,
  findNearestSafeEntry,
  getAssistantToolCallIds,
  getPathToEntry,
  formatLine,
  isContentBearingEntry,
  isSafeGraftTarget,
  isSyntheticUserPrompt,
  parseLineRef,
  previewText,
  sliceText,
  resolveBeforeCurrentTurnTarget,
  sliceEffectiveBranch,
  type AssistantUsageTokens,
  type EffectiveViewSnapshot,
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
 * so host reconnects/wakeups never reset mid-turn baselines or live calibration.
 */
function isUnreplayedAssistant(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  const stopReason = (entry.message as { stopReason?: unknown }).stopReason;
  return stopReason === "error" || stopReason === "aborted";
}

function scanBranchBoundaries(branch: readonly SessionEntry[]): {
  rawPos: Map<string, number>;
  boundaryRawIdx: number;
} {
  const rawPos = new Map<string, number>();
  let boundaryRawIdx = -1;
  let selectedModelKey: string | null = null;
  let physicalModelKey: string | null = null;
  for (let i = 0; i < branch.length; i++) {
    const e = branch[i]!;
    rawPos.set(e.id, i);
    if (e.type === "compaction" || e.type === "branch_summary") {
      boundaryRawIdx = i;
      selectedModelKey = null;
      physicalModelKey = null;
    } else if (e.type === "context_edit") {
      boundaryRawIdx = i;
    } else if (e.type === "model_change") {
      const key = modelIdentityKey(e);
      const matchesCurrent =
        (selectedModelKey !== null && key === selectedModelKey) ||
        (physicalModelKey !== null && key === physicalModelKey);
      if (key === "") {
        boundaryRawIdx = i;
        selectedModelKey = null;
        physicalModelKey = null;
      } else if (!matchesCurrent) {
        selectedModelKey = key;
        physicalModelKey = null;
        boundaryRawIdx = i;
      } else {
        selectedModelKey = key;
      }
    } else if (e.type === "message" && e.message.role === "assistant" && !isUnreplayedAssistant(e)) {
      const key = modelIdentityKey(e);
      if (key) {
        if (physicalModelKey !== null && key !== physicalModelKey) {
          // Physical provider/model switched: start new segment at this reply.
          // Preserve an explicit virtual selection (selectedModelKey !== old physicalModelKey) so
          // re-selecting that same virtual model stays a no-op; clear when the departed physical model
          // was itself the selected model so switching back to it opens a new segment.
          boundaryRawIdx = i - 1;
          if (selectedModelKey === physicalModelKey) {
            selectedModelKey = null;
          }
        }
        physicalModelKey = key;
      }
    }
  }
  return { rawPos, boundaryRawIdx };
}

export function resolveCurrentBoundaryId(branch: readonly SessionEntry[]): string {
  if (branch.length === 0) return "root";
  const { boundaryRawIdx } = scanBranchBoundaries(branch);
  return boundaryRawIdx >= 0 ? branch[boundaryRawIdx]!.id : "root";
}

export function resolveMidTurnStepBounds(cfg: TelemetryConfig): { minSteps: number; maxSteps: number } {
  const minSteps = Math.max(1, cfg.minMidTurnSteps ?? DEFAULT_TELEMETRY_CONFIG.minMidTurnSteps);
  const maxSteps = Math.max(minSteps, cfg.maxMidTurnSteps ?? DEFAULT_TELEMETRY_CONFIG.maxMidTurnSteps);
  return { minSteps, maxSteps };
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
  const activeViewSnaps = collectEffectiveViewSnapshots(active, index, { fullBranch: branch });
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
    if (isExcludedBashExecution(e) || isUnreplayedAssistant(e)) continue;

    const pos = rawPos.get(e.id) ?? -1;
    const tok = estimateEntryTokens(e, index) + (activeViewSnaps.get(e.id)?.tokens ?? 0);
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

export interface ArchiveHint {
  tip: string;
  factualRecall?: boolean;
  refs?: string[];
  forkTip?: string;
  label: string;
  score: number;
}

export interface TurnTagSummary {
  pivotsFromPrev?: boolean;
  outcome?: "completed" | "partial_ongoing" | "dead_end" | "chat_or_ack";
  defersFutureTopic?: boolean;
  leavesUnaddressedAsk?: boolean;
  setsStandingConstraint?: boolean;
}

export interface OpenLedgerItem {
  entryId: string;
  ref: string;
  line: number;
  kind: "deferred" | "unaddressed" | "constraint";
  preview: string;
}

export interface ViewportAmbientContext {
  projectedMessages?: readonly unknown[];
  turnTags?: ReadonlyMap<string, TurnTagSummary>;
  openItems?: readonly OpenLedgerItem[];
  priorSlot2EntryId?: string | null;
  currentPromptUserId?: string | null;
  isBranchedSession?: boolean;
}

export interface CrossedMilestoneInfo {
  ref: string;
  headline: string;
}

export interface SafeAnchorRecommendation {
  slot: "before_current_turn" | "clean_phase_boundary" | "milestone_summary";
  ref: string;
  entryId: string;
  line: number;
  targetTokens: number;
  shedTokens: number;
  retained: Footprint;
  shedToolTokens: number;
  shedNonToolTokens: number;
  droppedUserTurns: number;
  crossedMilestones: CrossedMilestoneInfo[];
  prefixCached: boolean;
  reason: string;
  preview: string;
  dropsOpenRefs: string[];
  score: number;
}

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
  checkpointEntryId?: string | null;
}

export interface StagedMidTurnView extends MidTurnBaseline {
  viewTokens: number;
}

export interface MidTurnViewportResult {
  text: string;
  reason: "redline" | "fog" | "tokens" | "steps";
  staged: StagedMidTurnView;
  sourceEntryIds: string[];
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
  endEntryId: string;
  basePreview: string;
  rawHeadline?: string;
  preview: string;
  replyPreview: string;
  replySourceEntryId?: string;
  extraSourceEntryIds?: string[];
  turnCount: number;
  userLines: number[];
  isUserTurn: boolean;
  isSyntheticUser: boolean;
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
  sourceEntryId?: string;
  toolCallIds?: Set<string>;
}

interface ScaledTurnStep extends RawTurnStep {
  scaledTokens: number;
}

interface Footprint {
  images: number;
  bytes: number;
  tool: number;
}

function addFootprint(total: Footprint, entry: SessionEntry, index: SessionIndex, tokens: number): void {
  const role = entryRole(entry);
  if (role === "toolResult" || role === "bashExecution") total.tool += tokens;
  // A verbatim graft can reintroduce images; dialogue ranges only project placeholders.
  const d = entry.type === "branch_summary" ? entry.details as AcmGraftDetails | undefined : undefined;
  const parts = d?.kind === "acm_graft" && Array.isArray(d.blocks)
    ? buildProjectedContent(d, index, undefined, undefined, (tokens) => { total.tool += tokens; })
    : extractNodeImages(entry, index.replacements);
  for (const part of parts) {
    if (part.type !== "image") continue;
    total.images++;
    total.bytes += part.data.length;
  }
}

function activeImages(fallback: Footprint, ambient?: ViewportAmbientContext): string {
  if (!ambient?.projectedMessages) return formatImages(fallback);
  const actual = { images: 0, bytes: 0, tool: 0 };
  for (const msg of ambient.projectedMessages) {
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type !== "image" || typeof part.data !== "string") continue;
      actual.images++;
      actual.bytes += part.data.length;
    }
  }
  return formatImages(actual);
}

function formatImages({ images, bytes }: Footprint, showZero = false): string {
  if (!images) return showZero ? " · 0 imgs" : "";
  const size = bytes < 10000 ? `${bytes} B` : `${(bytes / 1e6).toFixed(2)} MB`;
  return ` · ${images} img${images === 1 ? "" : "s"} ${size} b64`;
}

interface BranchMetrics {
  segScale: number;
  footprint: Footprint;
  index: SessionIndex;
  boundaryId: string;
  totalTokens: number;
  totalSource: "actual" | "projected" | "estimated";
  liveScale: number;
  overheadTokens: number;
  hasBranchUsage: boolean;
  compactionSnapshot: { id: string; tokens: number } | undefined;
  estimatedTotal: number;
  toolTokensScaled: number;
  assistantTokensScaled: number;
  userTokensScaled: number;
  safeLeaf: string | undefined;
  lastNonCustomRole: string | null;
  segments: ScaledSegment[];
  currentTurnSteps: ScaledTurnStep[];
  currentTurnFirstUsageInput: number | null;
  currentTurnPreUsageTokensScaled: number;
  currentTurnNonUserTokensScaled: number;
  effectiveSnapshots: Map<string, EffectiveViewSnapshot>;
  visibleItems: Array<{ id: string; pos: number; tok: number; prefix: Footprint }>;
  lastVisibleEntryId: string | null;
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
    if (!tok.startsWith("-")) {
      if (tok !== "commit") return false;
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j] === "--") break;
        if (tokens[j] === "-m" || tokens[j] === "--message") {
          j++;
          continue;
        }
        if (tokens[j] === "--dry-run") return false;
      }
      return true;
    }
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

function compactSegments(
  segments: readonly ScaledSegment[],
  maxHead = 5,
  tailKeep = 2,
  pinnedBaseIds?: ReadonlySet<string>,
): ScaledSegment[] {
  if (segments.length <= maxHead + tailKeep) {
    return segments.map((s) => ({ ...s }));
  }
  const boundaryLines = segments
    .filter((s) => s.isBoundary || pinnedBaseIds?.has(s.baseEntryId))
    .map((s) => s.startLine);
  const keep = Math.min(tailKeep, segments.length);
  const head = segments.slice(0, segments.length - keep).map((s) => ({ ...s }));
  const tail = segments.slice(segments.length - keep).map((s) => ({ ...s }));

  while (head.length > maxHead) {
    let bestIdx = -1;
    let bestSum = Infinity;
    for (let i = 0; i < head.length - 1; i++) {
      const left = head[i]!;
      const right = head[i + 1]!;
      if (
        left.isBoundary ||
        right.isBoundary ||
        pinnedBaseIds?.has(left.baseEntryId) ||
        pinnedBaseIds?.has(right.baseEntryId) ||
        left.endLine > right.startLine
      ) {
        continue;
      }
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
    a.endEntryId = b.endEntryId;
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
    a.userLines = [...a.userLines, ...b.userLines];
    const mergedSources = new Set<string>([
      ...(a.extraSourceEntryIds ?? []),
      a.baseEntryId,
      b.baseEntryId,
      ...(b.extraSourceEntryIds ?? []),
    ]);
    if ((!a.isUserTurn || a.isSyntheticUser) && b.isUserTurn && !b.isSyntheticUser && b.basePreview) {
      a.basePreview = b.basePreview;
      a.isUserTurn = true;
      a.isSyntheticUser = false;
    }
    a.extraSourceEntryIds = [...mergedSources];
    a.replyPreview = "";
    delete a.replySourceEntryId;
    a.preview = `${sliceText(a.basePreview, 0, 26)} (+${a.turnCount - 1} turns)`;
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
function formatMidTurnStepLines(
  steps: readonly ScaledTurnStep[],
  heaviestCount = 3,
  recentCount = 3,
): { lines: string[]; expandedSteps: ScaledTurnStep[] } {
  if (steps.length === 0) return { lines: [], expandedSteps: [] };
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
  const expandedSteps: ScaledTurnStep[] = [];
  let runStart = -1;
  const flushRun = (endExclusive: number) => {
    if (runStart < 0) return;
    const len = endExclusive - runStart;
    if (len === 1) {
      const step = steps[runStart]!;
      lines.push(formatStepLine(step));
      expandedSteps.push(step);
    } else if (len > 1) {
      lines.push(formatFoldedStepsLine(steps.slice(runStart, endExclusive)));
    }
    runStart = -1;
  };

  for (let i = 0; i < steps.length; i++) {
    if (selected.has(i)) {
      flushRun(i);
      const step = steps[i]!;
      lines.push(formatStepLine(step));
      expandedSteps.push(step);
    } else if (runStart < 0) {
      runStart = i;
    }
  }
  flushRun(steps.length);
  return { lines, expandedSteps };
}

function extractAssistantReplyText(entry: SessionEntry, replacements: ReadonlyMap<string, unknown>): string {
  if (entry.type !== "message" || entry.message.role !== "assistant") return "";
  const raw = replacements.has(entry.id) ? replacements.get(entry.id) : entry.message.content;
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  const texts: string[] = [];
  for (const part of raw) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      texts.push((part as { text: string }).text);
    }
  }
  return texts.join("\n");
}

function formatSegmentLine(seg: ScaledSegment): string {
  const calls = seg.displayCalls;
  const bits: string[] = [`tool ${fmtK(seg.scaledTool)}`];
  if (calls > 0) bits.push(`${calls} calls`);
  if (seg.writes > 0) bits.push(`${seg.writes} writes`);
  if (seg.commits > 0) bits.push(`${seg.commits} commit`);
  const range = seg.startLine === seg.endLine ? `L${seg.startLine}` : `L${seg.startLine}..L${seg.endLine}`;
  const reply = !seg.isBoundary && seg.turnCount === 1 && seg.replyPreview ? ` -> "${seg.replyPreview}"` : "";
  const foldedUsers =
    seg.turnCount > 1 && seg.userLines.length > 0
      ? seg.userLines.length <= 6
        ? ` [user: ${seg.userLines.map((l) => `L${l}`).join(", ")}]`
        : ` [${seg.userLines.length} user msgs: L${seg.userLines[0]}..L${seg.userLines[seg.userLines.length - 1]}]`
      : "";
  const label = seg.preview ? `  "${seg.preview}"${reply}` : "";
  return `  ${range}  ${fmtK(seg.scaledTokens)} (${bits.join(" · ")})${label}${foldedUsers}`;
}

interface EffectiveSystemState {
  contentParts: string[];
  sections: Map<string, string>;
  tools: Map<string, unknown>;
}

function createEffectiveSystemState(): EffectiveSystemState {
  return { contentParts: [], sections: new Map(), tools: new Map() };
}

function applySystemMessageState(state: EffectiveSystemState, msg: unknown): void {
  if (!msg || typeof msg !== "object") return;
  const m = msg as {
    content?: unknown;
    sections?: Record<string, unknown>;
    toolsAdded?: Array<unknown>;
    toolsRemoved?: Array<unknown>;
  };
  if (typeof m.content === "string") {
    if (m.content.length > 0) state.contentParts.push(m.content);
  } else if (Array.isArray(m.content)) {
    const parts: string[] = [];
    for (const b of m.content) {
      if (
        b &&
        typeof b === "object" &&
        (b as { type?: unknown }).type === "text" &&
        typeof (b as { text?: unknown }).text === "string"
      ) {
        parts.push((b as { text: string }).text);
      }
    }
    const joined = parts.join("\n");
    if (joined.length > 0) state.contentParts.push(joined);
  }
  if (m.sections && typeof m.sections === "object" && !Array.isArray(m.sections)) {
    for (const [k, v] of Object.entries(m.sections)) {
      if (v === null) state.sections.delete(k);
      else if (typeof v === "string") state.sections.set(k, v);
    }
  }
  if (Array.isArray(m.toolsRemoved)) {
    for (const t of m.toolsRemoved) {
      const name =
        typeof t === "string"
          ? t
          : t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string"
            ? (t as { name: string }).name
            : null;
      if (name) state.tools.delete(name);
    }
  }
  if (Array.isArray(m.toolsAdded)) {
    for (const t of m.toolsAdded) {
      const name =
        typeof t === "string"
          ? t
          : t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string"
            ? (t as { name: string }).name
            : null;
      if (name) state.tools.set(name, t);
    }
  }
}

export interface EffectiveSystemProjection {
  /** Effective rendered system prompt text from the host (`ctx.getSystemPrompt()`). */
  systemPrompt?: string;
  /** Tool names whose declarations the host hides from provider requests. */
  hiddenTools?: ReadonlySet<string>;
}

function renderEffectiveSystemPrompt(state: EffectiveSystemState): string {
  const parts: string[] = [];
  for (const part of state.contentParts) {
    if (part.length > 0) parts.push(part);
  }
  for (const sec of state.sections.values()) {
    if (sec.length > 0) parts.push(sec);
  }
  return parts.join("\n\n");
}

function estimateEffectiveSystemPromptTokens(state: EffectiveSystemState): number {
  const rendered = renderEffectiveSystemPrompt(state);
  return rendered.length > 0 ? estimateTextTokens(rendered) : 0;
}

function estimateEffectiveSystemToolTokens(
  state: EffectiveSystemState,
  hiddenTools?: ReadonlySet<string>,
): number {
  if (state.tools.size === 0) return 0;
  const visible =
    hiddenTools && hiddenTools.size > 0
      ? [...state.tools.entries()].filter(([name]) => !hiddenTools.has(name)).map(([, tool]) => tool)
      : [...state.tools.values()];
  if (visible.length === 0) return 0;
  try {
    return estimateTextTokens(JSON.stringify(visible));
  } catch {
    return 0;
  }
}

function collectBranchMetrics(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  systemProjection?: EffectiveSystemProjection,
  isBranchedSession?: boolean,
): BranchMetrics {
  const index = buildSessionIndex(allEntries, sessionId, branch, isBranchedSession ? { isBranchedSession: true } : undefined);
  return measureBranch(branch, index, systemProjection);
}

// Queries need context totals without building a viewport for every tip.
export function measureBranch(
  branch: readonly SessionEntry[], index: SessionIndex, systemProjection: EffectiveSystemProjection | undefined,
  totalsOnly: { estimates?: Map<SessionEntry, number> },
): number;
export function measureBranch(
  branch: readonly SessionEntry[], index: SessionIndex, systemProjection?: EffectiveSystemProjection,
): BranchMetrics;
export function measureBranch(
  branch: readonly SessionEntry[],
  index: SessionIndex,
  systemProjection?: EffectiveSystemProjection,
  totalsOnly?: { estimates?: Map<SessionEntry, number> },
): BranchMetrics | number {
  const active = sliceEffectiveBranch(branch);
  const { rawPos, boundaryRawIdx } = scanBranchBoundaries(branch);

  let estimatedTotal = 0;
  let userTokens = 0;
  let assistantTokens = 0;

  let firstSegUsageIdx = -1;
  let firstSegUsage: AssistantUsageTokens | null = null;
  let lastSegUsageIdx = -1;
  let lastSegUsage: AssistantUsageTokens | null = null;
  let lastSegUsageRawIdx = -1;

  const boundaryId = boundaryRawIdx >= 0 ? branch[boundaryRawIdx]!.id : "root";
  const compactionRawIdx =
    active.length > 0 && active[0]!.type === "compaction" ? (rawPos.get(active[0]!.id) ?? -1) : -1;
  const effectiveSystemEvents: Array<{ pos: number; msg: unknown }> = [];
  if (active.length > 0 && active[0]!.type === "compaction" && !index.hiddenIds.has(active[0]!.id)) {
    const compSys = (active[0] as { systemMessage?: unknown }).systemMessage;
    if (compSys && typeof compSys === "object") {
      effectiveSystemEvents.push({ pos: compactionRawIdx, msg: compSys });
    }
  }
  const items: BranchMetrics["visibleItems"] = [];
  const footprint = { images: 0, bytes: 0, tool: 0 };
  let directToolTokens = 0;
  const rawSegments: BranchSegment[] = [];
  let curSeg: BranchSegment | null = null;
  let curSegPreCompaction = false;
  let lastNonCustomRole: string | null = null;
  let curTurnSteps: RawTurnStep[] = [];
  let openStep: RawTurnStep | null = null;
  let curTurnFirstUsageInput: number | null = null;
  let curTurnPreUsageTokens = 0;
  let curTurnNonUserTokens = 0;
  const outOfScopeToolCallIds = new Set<string>();

  const effectiveSnapshots = collectEffectiveViewSnapshots(active, index, { fullBranch: branch });
  for (let i = 0; i < active.length; i++) {
    const e = active[i]!;
    if (index.hiddenIds.has(e.id)) continue;
    if (e.type === "message" && (e.message as { role?: unknown }).role === "system") {
      const sysPos = rawPos.get(e.id) ?? -1;
      // Pi's buildContextEntries omits pre-compaction system entries in the kept range
      // because compaction.systemMessage already holds their replayed state.
      if (compactionRawIdx < 0 || sysPos > compactionRawIdx) {
        const msg = index.replacements.has(e.id)
          ? { ...(e.message as Record<string, unknown>), content: index.replacements.get(e.id) }
          : e.message;
        effectiveSystemEvents.push({ pos: sysPos, msg });
      }
      continue;
    }
    if (!isContentBearingEntry(e)) continue;
    if (isExcludedBashExecution(e) || isUnreplayedAssistant(e)) continue;
    // Superseded compaction entries inside a later compaction's kept range do not enter model context
    if (e.type === "compaction" && i > 0) continue;

    const pos = rawPos.get(e.id) ?? -1;
    // An edited ancestor can have different content on sibling branches.
    const cache = totalsOnly?.estimates && e.type === "message" && index.globalEdits && !index.globalEdits.has(e.id)
      ? totalsOnly.estimates : undefined;
    let count = cache?.get(e);
    if (count === undefined) {
      count = estimateEntryTokens(e, index, undefined, false, true);
      cache?.set(e, count);
    }
    const tok = count + (effectiveSnapshots.get(e.id)?.tokens ?? 0);
    const line = index.lineById.get(e.id) ?? 0;
    const itemIdx = items.length;
    if (!totalsOnly) addFootprint(footprint, e, index, tok);
    items.push({ id: e.id, pos, tok, prefix: { ...footprint } });
    estimatedTotal += tok;

    const role = entryRole(e);
    if (!role.startsWith("custom:")) lastNonCustomRole = role;
    const isTool = role === "toolResult" || role === "bashExecution";
    if (isTool) directToolTokens += tok;
    if (role === "user") {
      userTokens += tok;
    } else if (role === "assistant") {
      assistantTokens += tok;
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

    if (totalsOnly) continue;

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
    const entryPreCompaction = compactionRawIdx >= 0 && pos >= 0 && pos < compactionRawIdx;
    const crossedCompactionBoundary =
      curSeg !== null && !curSeg.isBoundary && entryPreCompaction !== curSegPreCompaction;
    const startsNewSegment =
      role === "user" ||
      isBoundaryEntry ||
      curSeg === null ||
      curSeg.isBoundary ||
      crossedCompactionBoundary ||
      line < curSeg.endLine;

    if (startsNewSegment || curSeg === null) {
      let summaryText: string | null = null;
      if (e.type === "branch_summary" && !index.replacements.has(e.id)) {
        const d = e.details as { kind?: unknown; headline?: unknown; blocks?: unknown } | undefined;
        if (d?.kind === "acm_graft") {
          if (typeof d.headline === "string" && cleanText(d.headline).replace(/\s+/g, " ").trim().length > 0) {
            summaryText = cleanText(d.headline).replace(/\s+/g, " ").trim();
          } else if (Array.isArray(d.blocks)) {
            for (const b of d.blocks) {
              if (b && typeof b === "object" && (b as { kind?: unknown }).kind === "synthesis") {
                const t = typeof (b as { text?: unknown }).text === "string" ? cleanText((b as { text: string }).text).trim() : "";
                if (t.length > 0) {
                  summaryText = t;
                  break;
                }
              }
            }
          }
        }
      }
      const rawNodeText = extractNodeText(e, index.replacements);
      const rawText = cleanText(summaryText ?? rawNodeText);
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
        endEntryId: e.id,
        basePreview: preview,
        ...(isBoundaryEntry ? { rawHeadline: rawText } : {}),
        preview,
        replyPreview: "",
        turnCount: 1,
        userLines: role === "user" ? [line] : [],
        isUserTurn: role === "user",
        isSyntheticUser: role === "user" && isSyntheticUserPrompt(rawNodeText),
        isBoundary: isBoundaryEntry,
      };
      rawSegments.push(curSeg);
      curSegPreCompaction = entryPreCompaction;
      curTurnSteps = [];
      openStep = null;
      curTurnFirstUsageInput = null;
      curTurnPreUsageTokens = 0;
      curTurnNonUserTokens = 0;
    } else {
      curSeg.endLine = line;
      curSeg.endEntryId = e.id;
      curSeg.tokens += tok;
      if (isTool) curSeg.toolTokens += tok;
      curSeg.toolCalls += entryToolCalls;
      curSeg.toolResults += entryToolResults;
      curSeg.writes += writesCount;
      curSeg.commits += commitsCount;
      if (!curSeg.isBoundary && curSeg.isUserTurn && role === "assistant") {
        const replyText = cleanText(extractAssistantReplyText(e, index.replacements));
        if (replyText.length > 0) {
          curSeg.replyPreview = previewText(replyText, 56);
          curSeg.replySourceEntryId = e.id;
        }
      }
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
            sourceEntryId: e.id,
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
              sourceEntryId: e.id,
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
          sourceEntryId: e.id,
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
  for (const { pos, tok } of items) {
    if (lastSegUsageRawIdx >= 0 && pos > lastSegUsageRawIdx) trailingAfterLastUsage += tok;
  }

  const hasBranchUsage = lastSegUsage !== null;
  const hiddenTools = systemProjection?.hiddenTools;
  const livePrompt = typeof systemProjection?.systemPrompt === "string" ? systemProjection.systemPrompt : undefined;
  const hasSystemInput = effectiveSystemEvents.length > 0 || livePrompt !== undefined;
  let sysTokensAtEnd = 0;
  let sysDeltaAfterLastUsage = 0;
  let hasUsageSysBaseline = false;
  let compactionSnapshot: BranchMetrics["compactionSnapshot"];
  if (hasSystemInput) {
    const systemTokens = (state: EffectiveSystemState, prompt?: string) =>
      (prompt !== undefined ? estimateTextTokens(prompt) : estimateEffectiveSystemPromptTokens(state))
      + estimateEffectiveSystemToolTokens(state, hiddenTools);
    const endState = createEffectiveSystemState();
    const usageState = hasBranchUsage ? createEffectiveSystemState() : null;
    for (const ev of effectiveSystemEvents) {
      applySystemMessageState(endState, ev.msg);
      if (!hasBranchUsage && ev.pos === compactionRawIdx) {
        compactionSnapshot = { id: active[0]!.id, tokens: systemTokens(endState) };
      }
      if (usageState && ev.pos <= lastSegUsageRawIdx) {
        applySystemMessageState(usageState, ev.msg);
        hasUsageSysBaseline = true;
      }
    }
    sysTokensAtEnd = compactionSnapshot && effectiveSystemEvents.length === 1 && livePrompt === undefined
      ? compactionSnapshot.tokens : systemTokens(endState, livePrompt);
    if (usageState && hasUsageSysBaseline) {
      const usagePromptTokens = estimateEffectiveSystemPromptTokens(usageState);
      const usageToolTokens = estimateEffectiveSystemToolTokens(usageState, hiddenTools);
      sysDeltaAfterLastUsage = sysTokensAtEnd - (usagePromptTokens + usageToolTokens);
    }
  }

  const sysBaselineComparable = !hasSystemInput || hasUsageSysBaseline;
  const visibleEstimate = Math.round((estimatedTotal + sysTokensAtEnd) * liveScale);
  const visibleContentFloor = Math.round(estimatedTotal * liveScale);
  let totalTokens: number;
  let fellBackToVisible = false;
  if (lastSegUsage !== null) {
    const projectedRaw = Math.round(
      lastSegUsage.totalTokens + (trailingAfterLastUsage + sysDeltaAfterLastUsage) * liveScale,
    );
    const belowVisibleFloor =
      sysDeltaAfterLastUsage < 0 &&
      (projectedRaw < visibleContentFloor || (visibleEstimate > 0 && projectedRaw <= 0));
    if (!sysBaselineComparable || belowVisibleFloor) {
      totalTokens = visibleEstimate;
      fellBackToVisible = true;
    } else {
      totalTokens = Math.max(0, projectedRaw);
    }
  } else {
    totalTokens = visibleEstimate;
  }
  if (totalsOnly) return totalTokens;
  const totalSource: "actual" | "projected" | "estimated" =
    hasBranchUsage && !fellBackToVisible
      ? trailingAfterLastUsage === 0 && sysDeltaAfterLastUsage === 0
        ? "actual"
        : "projected"
      : "estimated";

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
    compactionSnapshot,
    hasBranchUsage,
    estimatedTotal,
    footprint,
    segScale,
    toolTokensScaled: Math.round(directToolTokens * segScale),
    assistantTokensScaled: Math.round(assistantTokens * segScale),
    userTokensScaled: Math.round(userTokens * segScale),
    safeLeaf,
    lastNonCustomRole,
    segments,
    currentTurnSteps,
    currentTurnFirstUsageInput: curTurnFirstUsageInput,
    currentTurnPreUsageTokensScaled: Math.round(curTurnPreUsageTokens * segScale),
    currentTurnNonUserTokensScaled: Math.round(curTurnNonUserTokens * segScale),
    effectiveSnapshots,
    visibleItems: items,
    lastVisibleEntryId: items.at(-1)?.id ?? null,
  };
}

export const FACTUAL_RECALL_REMINDER = "For factual recall, match the exact source, field and scope. Without direct evidence or an explicit shared rule, do not propose a value, even provisionally; state what to verify.";

/**
 * Builds an ephemeral `<acm_view>` snapshot for new user-turn boundaries once prior
 * tool activity exists on the active branch. Never persisted to `.jsonl`; stays
 * denominator-free below redline and flags fog (48%) / hard redline (84%).
 */
function formatArchiveHintsLines(archiveHints?: readonly ArchiveHint[]): string[] {
  if (!archiveHints || archiveHints.length === 0) return [];
  return [
    `archived branches:`,
    ...archiveHints.map((h) => {
      const forkPart = h.forkTip ? ` (fork ${h.forkTip})` : "";
      const dialogue = h.refs?.length ? ` (dialogue ${h.refs.join(", ")})` : "";
      return `  ${h.tip}${forkPart} "${previewText(h.label, 72)}"${dialogue}`;
    }),
    ...(archiveHints.some(h => h.factualRecall)
      ? [FACTUAL_RECALL_REMINDER]
      : []),
  ];
}

// createBranchIndexView shares the tree and coordinates. Only skip the pair of
// projections when every source (including nested grafts) sees the same edits.
function sameProjectionInputs(a: SessionIndex, b: SessionIndex): boolean {
  if (a.sessionId !== b.sessionId || a.byId !== b.byId || a.lineById !== b.lineById ||
      a.globalEdits !== b.globalEdits || a.extensionUserIds !== b.extensionUserIds ||
      a.hiddenIds.size !== b.hiddenIds.size || a.replacements.size !== b.replacements.size) return false;
  for (const id of a.hiddenIds) if (!b.hiddenIds.has(id)) return false;
  for (const [id, content] of a.replacements) {
    if (!b.replacements.has(id) || !Object.is(content, b.replacements.get(id))) return false;
  }
  return true;
}

function evaluateTargetAnchorProjection(
  m: BranchMetrics,
  targetEntryId: string,
  cumTokensByEndEntryId: ReadonlyMap<string, number>,
  activeUsers: ReadonlyMap<string, string>,
) {
  const targetRawPath = getPathToEntry(m.index.byId, targetEntryId);
  const targetIndex = createBranchIndexView(m.index, targetRawPath);
  const targetEffective = sliceEffectiveBranch(targetRawPath);
  const targetSnapshots = collectEffectiveViewSnapshots(targetEffective, targetIndex, { fullBranch: targetRawPath });
  // An uncalibrated compaction replays the snapshot, not later system additions.
  const snapshotTokens = m.compactionSnapshot && targetEffective[0]?.id === m.compactionSnapshot.id
    ? m.compactionSnapshot.tokens : 0;

  const targetVisibleEntries: SessionEntry[] = [];
  const retainedUserIds = new Set<string>();
  const retain = matchingUserIds(activeUsers, retainedUserIds);
  for (const e of targetEffective) {
    if (targetIndex.hiddenIds.has(e.id)) continue;
    if (e.type === "message" && e.message.role === "user") retain(e, targetIndex);
    else if (e.type === "branch_summary") collectCarriedUserIdsInGraft(targetIndex, e, retain);
    if (!isContentBearingEntry(e) || isExcludedBashExecution(e) || isUnreplayedAssistant(e)) continue;
    targetVisibleEntries.push(e);
  }

  let equivalentProjection: boolean | undefined;
  let prefixCached = m.visibleItems.length >= targetVisibleEntries.length;
  if (prefixCached) {
    for (let i = 0; i < targetVisibleEntries.length; i++) {
      const e = targetVisibleEntries[i]!;
      if (m.visibleItems[i]!.id !== e.id) {
        prefixCached = false;
        break;
      }
      if (targetIndex.replacements.get(e.id) !== m.index.replacements.get(e.id)) {
        prefixCached = false;
        break;
      }
      if (targetSnapshots.get(e.id)?.viewText !== m.effectiveSnapshots.get(e.id)?.viewText) {
        prefixCached = false;
        break;
      }
      if (e.type === "branch_summary") {
        const d = e.details as Partial<AcmGraftDetails> | undefined;
        if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
          equivalentProjection ??= sameProjectionInputs(m.index, targetIndex);
          if (equivalentProjection) continue;
          const targetProjected = JSON.stringify(buildProjectedContent(d as AcmGraftDetails, targetIndex));
          const currentProjected = JSON.stringify(buildProjectedContent(d as AcmGraftDetails, m.index));
          if (targetProjected !== currentProjected) {
            prefixCached = false;
            break;
          }
        }
      }
    }
  }

  if (prefixCached) {
    const prefix = m.visibleItems[targetVisibleEntries.length - 1]?.prefix ?? { images: 0, bytes: 0, tool: 0 };
    const retained = { ...prefix, tool: Math.round(prefix.tool * m.segScale) };
    // Compaction projects its summary before the kept entries, so the raw target may not end the prefix.
    const prefixEnd = targetVisibleEntries.at(-1);
    const segTok = prefixEnd && cumTokensByEndEntryId.get(prefixEnd.id);
    if (segTok !== undefined) {
      return { targetTokens: segTok + snapshotTokens, prefixCached: true, retainedUserIds, retained };
    }
    let rawSum = 0;
    for (let i = 0; i < targetVisibleEntries.length; i++) {
      rawSum += m.visibleItems[i]!.tok;
    }
    return {
      targetTokens: snapshotTokens + Math.max(m.overheadTokens, m.overheadTokens + Math.round(rawSum * m.liveScale)),
      prefixCached: true,
      retained,
      retainedUserIds,
    };
  }

  const retained = { images: 0, bytes: 0, tool: 0 };
  let targetRawTokens = 0;
  for (const e of targetVisibleEntries) {
    const tok = estimateEntryTokens(e, targetIndex, undefined, false, true) + (targetSnapshots.get(e.id)?.tokens ?? 0);
    targetRawTokens += tok;
    addFootprint(retained, e, targetIndex, tok);
  }
  return {
    targetTokens: snapshotTokens + Math.max(m.overheadTokens, m.overheadTokens + Math.round(targetRawTokens * m.liveScale)),
    prefixCached: false,
    retained: { ...retained, tool: Math.round(retained.tool * m.liveScale) },
    retainedUserIds,
  };
}

function computeDroppedOpenRefsFromRetained(
  retainedUserIds: ReadonlySet<string>,
  openItems: readonly OpenLedgerItem[],
  excludeEntryId?: string,
): string[] {
  if (openItems.length === 0) return [];
  const dropped: string[] = [];
  const seenRefs = new Set<string>();
  for (const item of openItems) {
    if (excludeEntryId && item.entryId === excludeEntryId) continue;
    if (!retainedUserIds.has(item.entryId) && !seenRefs.has(item.ref)) {
      seenRefs.add(item.ref);
      dropped.push(item.ref);
    }
  }
  return dropped;
}

function selectSafeAnchorsFromMetrics(
  m: BranchMetrics,
  branch: readonly SessionEntry[],
  contextWindow: number,
  ambient: ViewportAmbientContext | undefined,
  isMidTurn: boolean,
): {
  anchors: SafeAnchorRecommendation[];
  slot2EntryId: string | null;
  pinnedBaseIds: Set<string>;
} {
  const pinnedBaseIds = new Set<string>();
  const openItems = ambient?.openItems ?? [];
  for (const item of openItems) pinnedBaseIds.add(item.entryId);

  if (m.segments.length === 0 || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return { anchors: [], slot2EntryId: null, pinnedBaseIds };
  }

  const minShedTokens = Math.max(20_000, Math.floor(contextWindow * 0.025));
  const maxTargetTokens = Math.floor(contextWindow * 0.70);
  const cumTokens: number[] = [];
  const cumTokensByEndEntryId = new Map<string, number>();
  let running = m.overheadTokens;
  for (let i = 0; i < m.segments.length; i++) {
    const seg = m.segments[i]!;
    running += seg.scaledTokens;
    cumTokens.push(running);
    cumTokensByEndEntryId.set(seg.endEntryId, running);
  }

  const lastSeg = m.segments[m.segments.length - 1]!;
  const currentTurnBaseId = lastSeg.isUserTurn ? lastSeg.baseEntryId : undefined;
  const effectiveActive = sliceEffectiveBranch(branch);
  const currentUserEntryId =
    ambient?.currentPromptUserId !== undefined
      ? (ambient.currentPromptUserId ?? undefined)
      : findLatestVisibleUserEntry(m.index, effectiveActive)?.entry.id;
  const activeUsers = visibleUserText(m.index, effectiveActive, new Map(openItems.map(item => [item.entryId, item])));
  const anchors: SafeAnchorRecommendation[] = [];
  const usedEntryIds = new Set<string>();

  const computeShedBreakdown = (
    targetEntryId: string | null,
    retainedUserIds: ReadonlySet<string>,
    shedTokens: number,
  ) => {
    const retainedPathIds =
      targetEntryId === null
        ? new Set<string>()
        : new Set(getPathToEntry(m.index.byId, targetEntryId).map((e) => e.id));
    let rawTool = 0;
    const crossedMilestones: CrossedMilestoneInfo[] = [];
    for (const s of m.segments) {
      if (retainedPathIds.has(s.endEntryId) || retainedPathIds.has(s.baseEntryId)) continue;
      rawTool += s.scaledTool;
      if (s.isBoundary) {
        const ent = m.index.byId.get(s.endEntryId);
        if (ent && ent.type === "branch_summary") {
          crossedMilestones.push({
            ref: formatLine(s.endLine),
            headline: sanitizeMetricText(s.rawHeadline ?? s.preview, 40),
          });
        }
      }
    }
    let droppedUserTurns = 0;
    for (const [uid, text] of activeUsers) {
      if (retainedUserIds.has(uid) || uid === currentUserEntryId) continue;
      if (isSyntheticUserPrompt(text)) continue;
      droppedUserTurns++;
    }
    const shedToolTokens = Math.min(shedTokens, rawTool);
    const shedNonToolTokens = Math.max(0, shedTokens - shedToolTokens);
    return { shedToolTokens, shedNonToolTokens, droppedUserTurns, crossedMilestones };
  };

  // Slot 1: before_current_turn (keeps prior lineage, sheds trailing work)
  const bct = resolveBeforeCurrentTurnTarget(m.index, branch);
  if (bct.targetId && bct.targetDisplay !== "root" && isSafeGraftTarget(m.index.byId, bct.targetId).safe) {
    const proj = evaluateTargetAnchorProjection(m, bct.targetId, cumTokensByEndEntryId, activeUsers);
    const targetTokens = proj.targetTokens;
    const shedTokens = Math.max(0, m.totalTokens - targetTokens);
    const midTurnHeavy = isMidTurn && (lastSeg.scaledTokens >= 25_000 || m.currentTurnSteps.length >= 6);
    if (targetTokens <= maxTargetTokens && (shedTokens >= minShedTokens || (midTurnHeavy && targetTokens < m.totalTokens))) {
      const targetLine = m.index.lineById.get(bct.targetId) ?? 0;
      const targetEntry = m.index.byId.get(bct.targetId);
      const isSummary = targetEntry?.type === "branch_summary";
      const segForBct = m.segments.find((s) => s.endEntryId === bct.targetId || s.baseEntryId === bct.targetId);
      if (segForBct) pinnedBaseIds.add(segForBct.baseEntryId);
      const bctBreak = computeShedBreakdown(bct.targetId, proj.retainedUserIds, shedTokens);
      anchors.push({
        slot: "before_current_turn",
        ref: bct.targetDisplay,
        entryId: bct.targetId,
        line: targetLine,
        targetTokens,
        shedTokens,
        ...bctBreak,
        retained: proj.retained,
        prefixCached: proj.prefixCached,
        reason: isSummary ? "before_current_turn (keeps prior summary)" : "before_current_turn (keeps prior turns)",
        preview: segForBct?.preview ?? "",
        dropsOpenRefs: computeDroppedOpenRefsFromRetained(proj.retainedUserIds, openItems, currentTurnBaseId),
        score: 100,
      });
      usedEntryIds.add(bct.targetId);
    }
  }

  // Slot 2: best clean semantic phase boundary (drops 0 open obligations)
  const turnTags = ambient?.turnTags;
  const rank = (i: number, targetTokens: number, shedTokens: number) => {
    const seg = m.segments[i]!;
    const segTag = turnTags?.get(seg.baseEntryId);
    const nextSeg = m.segments[i + 1];
    const nextTag = nextSeg ? turnTags?.get(nextSeg.baseEntryId) : undefined;

    let score = Math.min(4, Math.floor(shedTokens / 50_000));
    if (nextTag?.pivotsFromPrev) score += 3;
    if (segTag?.outcome === "completed" || seg.commits > 0) score += 2;
    if (nextTag?.outcome === "dead_end") score += 2;
    if (targetTokens > contextWindow * 0.45) score -= 2;
    return { nextTag, segTag, score };
  };
  // On an unedited canonical chain each target is the exact visible prefix.
  // Cumulative tokens cannot decrease, so a later tied score cannot win the stable sort.
  const plain = m.segments.length >= 32 && Number.isFinite(m.totalTokens) && Number.isFinite(running) &&
    m.index.globalEdits?.size === 0 &&
    m.index.byId.size === m.index.entries.length &&
    branch.every((entry, i) => entry.id && m.index.byId.get(entry.id) === entry &&
      entry.parentId === (i === 0 ? null : branch[i - 1]!.id) &&
      entry.type !== "compaction" && entry.type !== "branch_summary");
  let bestScore = -Infinity;
  const phaseCandidates: SafeAnchorRecommendation[] = [];
  const maxSegIdx = m.segments.length - 2; // strictly prior to trailing segment
  for (let i = 0; i <= maxSegIdx; i++) {
    const seg = m.segments[i]!;
    const entryId = seg.endEntryId;
    if (usedEntryIds.has(entryId)) continue;
    if (plain && entryId !== ambient?.priorSlot2EntryId) {
      const target = cumTokens[i]!;
      const shed = Math.max(0, m.totalTokens - target);
      if (shed < minShedTokens || target > maxTargetTokens || rank(i, target, shed).score <= bestScore) continue;
    }
    if (!isSafeGraftTarget(m.index.byId, entryId).safe) continue;
    const proj = evaluateTargetAnchorProjection(m, entryId, cumTokensByEndEntryId, activeUsers);
    const targetTokens = proj.targetTokens;
    const shedTokens = Math.max(0, m.totalTokens - targetTokens);
    if (shedTokens < minShedTokens || targetTokens > maxTargetTokens) continue;
    const dropsOpenRefs = computeDroppedOpenRefsFromRetained(proj.retainedUserIds, openItems, currentTurnBaseId);
    if (dropsOpenRefs.length > 0) continue;

    const { nextTag, segTag, score } = rank(i, targetTokens, shedTokens);
    bestScore = Math.max(bestScore, score);

    let reason = `keeps through L${seg.endLine}`;
    if (nextTag?.pivotsFromPrev) reason = "before topic shift";
    else if (nextTag?.outcome === "dead_end") reason = "before dead-end";
    else if (segTag?.outcome === "completed") reason = "task completed";
    else if (seg.commits > 0) reason = "after commit";
    else if (seg.isBoundary) reason = "prior summary milestone";

    const phaseBreak = computeShedBreakdown(entryId, proj.retainedUserIds, shedTokens);
    phaseCandidates.push({
      slot: "clean_phase_boundary",
      ref: formatLine(seg.endLine),
      entryId,
      line: seg.endLine,
      targetTokens,
      shedTokens,
      ...phaseBreak,
      retained: proj.retained,
      prefixCached: proj.prefixCached,
      reason,
      preview: seg.preview,
      dropsOpenRefs,
      score,
    });
  }

  let slot2: SafeAnchorRecommendation | null = null;
  if (phaseCandidates.length > 0) {
    phaseCandidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.shedTokens - a.shedTokens));
    const best = phaseCandidates[0]!;
    const priorId = ambient?.priorSlot2EntryId;
    const priorCand = priorId ? phaseCandidates.find((c) => c.entryId === priorId) : undefined;
    slot2 = priorCand && best.score < priorCand.score + 2 ? priorCand : best;
    anchors.push(slot2);
    usedEntryIds.add(slot2.entryId);
    const segForSlot2 = m.segments.find((s) => s.endEntryId === slot2!.entryId);
    if (segForSlot2) pinnedBaseIds.add(segForSlot2.baseEntryId);
  }

  // Slot 3: latest distinct milestone branch_summary (never suppressed by a deeper Slot 2 anchor)
  for (let i = maxSegIdx; i >= 0; i--) {
    const seg = m.segments[i]!;
    if (!seg.isBoundary) continue;
    const entry = m.index.byId.get(seg.endEntryId);
    if (!entry || entry.type !== "branch_summary") continue;
    if (usedEntryIds.has(seg.endEntryId)) continue;
    if (!isSafeGraftTarget(m.index.byId, seg.endEntryId).safe) continue;
    const proj = evaluateTargetAnchorProjection(m, seg.endEntryId, cumTokensByEndEntryId, activeUsers);
    const targetTokens = proj.targetTokens;
    const shedTokens = Math.max(0, m.totalTokens - targetTokens);
    if (shedTokens < minShedTokens || targetTokens > maxTargetTokens) continue;
    const redundantWithLater = anchors.some(
      (a) => a.line >= seg.endLine && Math.abs(shedTokens - a.shedTokens) < 20_000,
    );
    if (redundantWithLater) continue;
    const dropsOpenRefs = computeDroppedOpenRefsFromRetained(proj.retainedUserIds, openItems, currentTurnBaseId);
    const msBreak = computeShedBreakdown(seg.endEntryId, proj.retainedUserIds, shedTokens);
    const msTitle = seg.preview ? ` ("${sanitizeMetricText(seg.rawHeadline ?? seg.preview, 44)}")` : "";
    anchors.push({
      slot: "milestone_summary",
      ref: formatLine(seg.endLine),
      entryId: seg.endEntryId,
      line: seg.endLine,
      targetTokens,
      shedTokens,
      ...msBreak,
      retained: proj.retained,
      prefixCached: proj.prefixCached,
      reason: `prior milestone${msTitle}`,
      preview: seg.preview,
      dropsOpenRefs,
      score: 0,
    });
    usedEntryIds.add(seg.endEntryId);
    pinnedBaseIds.add(seg.baseEntryId);
    break;
  }

  // Order shallowest to deepest while keeping before_current_turn first
  anchors.sort((a, b) => {
    if (a.slot === "before_current_turn" && b.slot !== "before_current_turn") return -1;
    if (b.slot === "before_current_turn" && a.slot !== "before_current_turn") return 1;
    return b.line - a.line;
  });

  return { anchors, slot2EntryId: slot2?.entryId ?? null, pinnedBaseIds };
}

/**
 * Pure synchronous helper computing eligible safe graft anchors for a branch, shared between
 * `<acm_view>` rendering and `acm_graft` preflight evaluation.
 */
export function computeEligibleSafeAnchors(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  ambient?: ViewportAmbientContext,
  systemProjection?: EffectiveSystemProjection,
  isMidTurn = true,
): {
  anchors: SafeAnchorRecommendation[];
  totalTokens: number;
  overheadTokens: number;
  pastRedline: boolean;
} {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || branch.length === 0) {
    return { anchors: [], totalTokens: 0, overheadTokens: 0, pastRedline: false };
  }
  const m = collectBranchMetrics(branch, allEntries, sessionId, systemProjection, ambient?.isBranchedSession);
  const redlineThreshold = Math.floor(contextWindow * DEFAULT_TELEMETRY_CONFIG.redlineRatio);
  const { anchors } = selectSafeAnchorsFromMetrics(m, branch, contextWindow, ambient, isMidTurn);
  return {
    anchors,
    totalTokens: m.totalTokens,
    overheadTokens: m.overheadTokens,
    pastRedline: m.totalTokens >= redlineThreshold,
  };
}

function formatOpenItemsLines(openItems?: readonly OpenLedgerItem[]): string[] {
  if (!openItems || openItems.length === 0) return [];
  return [
    `open/deferred:`,
    ...openItems.slice(-6).map((item) => `  ${item.ref} [${item.kind}] "${previewText(item.preview, 72)}"`),
  ];
}

function formatCrossedMilestonesClause(milestones: readonly CrossedMilestoneInfo[], includeHeadlines: boolean): string {
  if (milestones.length === 0) return "";
  const shown = milestones.slice(-2);
  const fmt = (x: CrossedMilestoneInfo) => (includeHeadlines && x.headline ? `${x.ref} "${x.headline}"` : x.ref);
  if (milestones.length <= 2) {
    return ` · crosses prior milestones: ${shown.map(fmt).join(", ")}`;
  }
  return ` · crosses ${milestones.length} prior milestones (latest: ${shown.map(fmt).join(", ")})`;
}

function formatSafeAnchorsLines(
  anchors: readonly SafeAnchorRecommendation[],
  overheadTokens: number,
  totalTokens: number,
  pastRedline: boolean,
  allMilestones: readonly CrossedMilestoneInfo[] = [],
): string[] {
  if (anchors.length === 0) return [];
  const header = anchors.every((a) => a.prefixCached) ? `safe anchors (prefix KV-cached):` : `safe anchors:`;
  const lines: string[] = [header];
  for (const a of anchors) {
    const cacheTag = a.prefixCached ? "cached" : "prefix changed";
    const comp = `sheds ~${fmtK(a.shedTokens)}: ${fmtK(a.shedToolTokens)} tool, ${fmtK(a.shedNonToolTokens)} non-tool`;
    const turns = a.droppedUserTurns > 0 ? ` · ${a.droppedUserTurns} prior user turns` : "";
    const msWarn = formatCrossedMilestonesClause(a.crossedMilestones, true);
    const warn = a.dropsOpenRefs.length > 0 ? ` · drops open ${a.dropsOpenRefs.join(", ")}` : "";
    lines.push(
      `  ${a.ref}  ${a.reason} -> ~${fmtK(a.targetTokens)} tok (${comp}${turns} · ${cacheTag} · keeps ${fmtK(a.retained.tool)} tool${formatImages(a.retained, true)}${msWarn}${warn})`,
    );
  }
  const rootShed = Math.max(0, totalTokens - overheadTokens);
  const rootMs = formatCrossedMilestonesClause(allMilestones, false);
  const rootNote = pastRedline
    ? `0% cached · redline bypass${rootMs}`
    : `0% cached${rootMs} · clean-slate reset (topic pivot, or confirm { forceRoot: true } if prompted)`;
  lines.push(`  root  resets ancestry -> ~${fmtK(overheadTokens)} tok (sheds ~${fmtK(rootShed)} · ${rootNote} · keeps 0 tool · 0 imgs)`);
  return lines;
}

export interface TurnViewportDiagnostics {
  decision: "injected_expanded" | "injected_compact" | "injected_hints_only" | "suppressed";
  triggerReason?: "redline" | "fog" | "tokens_bucket" | "hints_only";
  suppressReason?: "invalid_window" | "no_content" | "no_prior_tools_no_hints";
  boundaryId?: string;
  totalTokens?: number;
  totalSource?: "actual" | "projected" | "estimated";
  estimatedTotal?: number;
  liveScale?: number;
  overheadTokens?: number;
  hasBranchUsage?: boolean;
  utilizationRatio?: number;
  zone?: "normal" | "fog" | "redline";
  toolTokensScaled?: number;
  assistantTokensScaled?: number;
  userTokensScaled?: number;
  stepTokensThreshold?: number;
  crossedToolBucket?: boolean;
  priorSegmentCount?: number;
  compactedSegmentCount?: number;
  archiveHintsAttached: number;
  selectedAnchorRefs?: string[];
  slot2EntryId?: string | null;
  openItemCount?: number;
  viewChars?: number;
  viewTokens?: number;
  sourceEntryIds?: string[];
}

function collectViewportSourceEntryIds(
  index: SessionIndex,
  parts: {
    segments?: readonly ScaledSegment[] | undefined;
    steps?: readonly ScaledTurnStep[] | undefined;
    openItems?: readonly OpenLedgerItem[] | undefined;
    anchors?: readonly SafeAnchorRecommendation[] | undefined;
    milestoneIds?: readonly string[] | undefined;
    archiveHints?: readonly ArchiveHint[] | undefined;
  },
): string[] {
  const ids = new Set<string>();
  const addId = (id?: string) => {
    if (typeof id === "string" && id.length > 0) ids.add(id);
  };
  const addRef = (ref?: string) => {
    if (typeof ref !== "string") return;
    const line = parseLineRef(ref);
    if (line !== null) addId(index.idByLine.get(line));
  };
  for (const seg of parts.segments ?? []) {
    addId(seg.baseEntryId);
    addId(seg.endEntryId);
    addId(seg.replySourceEntryId);
    for (const extra of seg.extraSourceEntryIds ?? []) addId(extra);
  }
  for (const step of parts.steps ?? []) addId(step.sourceEntryId);
  for (const item of (parts.openItems ?? []).slice(-6)) addId(item.entryId);
  for (const a of parts.anchors ?? []) addId(a.entryId);
  for (const mid of parts.milestoneIds ?? []) addId(mid);
  for (const h of parts.archiveHints ?? []) {
    addRef(h.tip);
    addRef(h.forkTip);
    for (const r of h.refs ?? []) addRef(r);
  }
  return [...ids];
}

export function buildTurnViewportWithDiagnostics(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
  archiveHints?: readonly ArchiveHint[],
  systemProjection?: EffectiveSystemProjection,
  ambient?: ViewportAmbientContext,
): { text: string | null; diagnostics: TurnViewportDiagnostics } {
  const hintCount = archiveHints?.length ?? 0;
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || branch.length === 0) {
    return {
      text: null,
      diagnostics: {
        decision: "suppressed",
        suppressReason: "invalid_window",
        archiveHintsAttached: hintCount,
      },
    };
  }

  const m = collectBranchMetrics(branch, allEntries, sessionId, systemProjection, ambient?.isBranchedSession);
  const stepTokens = Math.min(cfg.maxStepTokens, Math.max(20_000, Math.floor(contextWindow * cfg.stepRatio)));
  const fogThreshold = Math.floor(contextWindow * cfg.fogRatio);
  const redlineThreshold = Math.floor(contextWindow * cfg.redlineRatio);
  const pastRedline = m.totalTokens >= redlineThreshold;
  const pastFog = !pastRedline && m.totalTokens >= fogThreshold;
  const zone: "normal" | "fog" | "redline" = pastRedline ? "redline" : pastFog ? "fog" : "normal";
  const utilizationRatio = Math.round((m.totalTokens / contextWindow) * 10_000) / 10_000;

  const baseDiag = {
    boundaryId: m.boundaryId,
    totalTokens: m.totalTokens,
    totalSource: m.totalSource,
    estimatedTotal: m.estimatedTotal,
    liveScale: Math.round(m.liveScale * 10_000) / 10_000,
    overheadTokens: m.overheadTokens,
    hasBranchUsage: m.hasBranchUsage,
    utilizationRatio,
    zone,
    toolTokensScaled: m.toolTokensScaled,
    assistantTokensScaled: m.assistantTokensScaled,
    userTokensScaled: m.userTokensScaled,
    stepTokensThreshold: stepTokens,
    archiveHintsAttached: hintCount,
  };

  if (m.lastNonCustomRole !== "user" || m.segments.length === 0) {
    return {
      text: null,
      diagnostics: { ...baseDiag, decision: "suppressed", suppressReason: "no_content" },
    };
  }

  const lastSeg = m.segments[m.segments.length - 1]!;
  if (!lastSeg.isUserTurn) {
    return {
      text: null,
      diagnostics: { ...baseDiag, decision: "suppressed", suppressReason: "no_content" },
    };
  }

  const hintLines = formatArchiveHintsLines(archiveHints);
  const leafRef = m.safeLeaf ?? `L${lastSeg.endLine}`;

  const priorSegments = m.segments.slice(0, -1);
  const hasPriorToolActivity = priorSegments.some((s) => s.toolCalls > 0 || s.toolResults > 0 || s.toolTokens > 0);
  if (priorSegments.length === 0 || !hasPriorToolActivity) {
    if (hintLines.length === 0) {
      return {
        text: null,
        diagnostics: {
          ...baseDiag,
          decision: "suppressed",
          suppressReason: "no_prior_tools_no_hints",
          priorSegmentCount: priorSegments.length,
        },
      };
    }
    const branchHead = pastRedline
      ? `branch: ~${fmtK(m.totalTokens)} / ${fmtK(contextWindow)} tokens (HARD REDLINE — window ceiling reached)`
      : `branch: ~${fmtK(m.totalTokens)} tokens`;
    const footer = pastRedline
      ? `HARD REDLINE: cross via acm.graft before any further tool calls or work — do not defer into host compaction.`
      : null;
    const text = [
      `<acm_view>`,
      `${branchHead} (tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)})${activeImages(m.footprint, ambient)} · leaf ${leafRef}`,
      ...hintLines,
      ...(footer ? [footer] : []),
      `</acm_view>`,
    ].join("\n");
    return {
      text,
      diagnostics: {
        ...baseDiag,
        decision: "injected_hints_only",
        triggerReason: "hints_only",
        priorSegmentCount: priorSegments.length,
        viewChars: text.length,
        viewTokens: estimateTextTokens(text),
        sourceEntryIds: collectViewportSourceEntryIds(m.index, { archiveHints }),
      },
    };
  }

  const priorToolTotal = priorSegments.reduce((sum, s) => sum + s.scaledTool, 0);
  const lastPriorTool = priorSegments[priorSegments.length - 1]!.scaledTool;
  const prevPriorToolTotal = Math.max(0, priorToolTotal - lastPriorTool);
  const crossedToolBucket =
    stepTokens <= 0 || Math.floor(priorToolTotal / stepTokens) > Math.floor(prevPriorToolTotal / stepTokens);

  if (!pastRedline && !pastFog && !crossedToolBucket) {
    const text = [
      `<acm_view>`,
      `branch: ~${fmtK(m.totalTokens)} tokens (tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)})${activeImages(m.footprint, ambient)} · leaf ${leafRef}`,
      ...hintLines,
      `</acm_view>`,
    ].join("\n");
    return {
      text,
      diagnostics: {
        ...baseDiag,
        decision: "injected_compact",
        crossedToolBucket: false,
        priorSegmentCount: priorSegments.length,
        viewChars: text.length,
        viewTokens: estimateTextTokens(text),
        sourceEntryIds: collectViewportSourceEntryIds(m.index, { archiveHints }),
      },
    };
  }

  const { anchors, slot2EntryId, pinnedBaseIds } = selectSafeAnchorsFromMetrics(
    m,
    branch,
    contextWindow,
    ambient,
    false,
  );
  const shownPrior = compactSegments(priorSegments, 5, 2, pinnedBaseIds);
  const priorTotalTokens = priorSegments.reduce((sum, s) => sum + s.scaledTokens, 0);
  const openLines = formatOpenItemsLines(ambient?.openItems);
  const allMilestones: CrossedMilestoneInfo[] = m.segments
    .filter((s) => s.isBoundary && m.index.byId.get(s.endEntryId)?.type === "branch_summary")
    .map((s) => ({ ref: formatLine(s.endLine), headline: sanitizeMetricText(s.rawHeadline ?? s.preview, 40) }));
  const anchorLines = formatSafeAnchorsLines(anchors, m.overheadTokens, m.totalTokens, pastRedline, allMilestones);

  const branchHead = pastRedline
    ? `branch: ~${fmtK(m.totalTokens)} / ${fmtK(contextWindow)} tokens (HARD REDLINE — window ceiling reached)`
    : pastFog
      ? `branch: ~${fmtK(m.totalTokens)} tokens (in fog zone)`
      : `branch: ~${fmtK(m.totalTokens)} tokens`;

  const footer = pastRedline
    ? `HARD REDLINE: cross via acm.graft before any further tool calls or work — do not defer into host compaction.`
    : pastFog
      ? `Fog carries no felt signal; judge by the trail — remain on ${leafRef}, or cross first via acm.graft.`
      : null;

  const lines = [
    `<acm_view>`,
    `${branchHead} (tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)})${activeImages(m.footprint, ambient)} · leaf ${leafRef}`,
    `prior context (~${fmtK(priorTotalTokens)} tokens):`,
    ...shownPrior.map((s) => formatSegmentLine(s)),
    `current ask: L${lastSeg.startLine} "${lastSeg.preview}"`,
    ...openLines,
    ...anchorLines,
    ...hintLines,
    ...(footer ? [footer] : []),
    `</acm_view>`,
  ];
  const text = lines.join("\n");
  const triggerReason: "redline" | "fog" | "tokens_bucket" = pastRedline
    ? "redline"
    : pastFog
      ? "fog"
      : "tokens_bucket";
  return {
    text,
    diagnostics: {
      ...baseDiag,
      decision: "injected_expanded",
      triggerReason,
      crossedToolBucket,
      priorSegmentCount: priorSegments.length,
      compactedSegmentCount: shownPrior.length,
      ...(anchors.length > 0 ? { selectedAnchorRefs: anchors.map((a) => a.ref) } : {}),
      slot2EntryId,
      openItemCount: ambient?.openItems?.length ?? 0,
      viewChars: text.length,
      viewTokens: estimateTextTokens(text),
      sourceEntryIds: collectViewportSourceEntryIds(m.index, {
        segments: [...shownPrior, lastSeg],
        openItems: ambient?.openItems,
        anchors,
        milestoneIds: m.segments
          .filter((s) => s.isBoundary && m.index.byId.get(s.endEntryId)?.type === "branch_summary")
          .map((s) => s.endEntryId),
        archiveHints,
      }),
    },
  };
}

export function buildTurnViewport(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
  archiveHints?: readonly ArchiveHint[],
  systemProjection?: EffectiveSystemProjection,
  ambient?: ViewportAmbientContext,
): string | null {
  return buildTurnViewportWithDiagnostics(
    branch,
    allEntries,
    sessionId,
    contextWindow,
    cfg,
    archiveHints,
    systemProjection,
    ambient,
  ).text;
}

/**
 * Evaluates whether an in-flight tool loop should receive an ephemeral mid-turn `<acm_view>`
 * with a step-level breakdown of the current turn.
 *
 * Cadence (in-memory per `(boundaryId, currentTurnBaseEntryId)` scope):
 * - Regular floor: at least `minMidTurnSteps` (default 4) tool-loop steps since turn start / previous view.
 * - Regular trigger (once floor met): token growth >= `min(maxStepTokens, max(20k, floor(window * stepRatio)))`,
 *   OR accumulated steps >= `maxMidTurnSteps` (default 10), OR first crossing of the 48% fog line.
 * - Hard redline enforcement: while totalTokens >= 84% redline, bypasses the step floor and
 *   surfaces on every step until context drops below redline.
 */
export interface MidTurnViewportDiagnostics {
  decision: "injected_expanded" | "suppressed";
  triggerReason?: "redline" | "fog" | "tokens_delta" | "steps";
  suppressReason?: "invalid_window" | "no_content" | "step_floor" | "no_trigger";
  boundaryId?: string;
  totalTokens?: number;
  totalSource?: "actual" | "projected" | "estimated";
  estimatedTotal?: number;
  liveScale?: number;
  overheadTokens?: number;
  hasBranchUsage?: boolean;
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
  priorSegmentCount?: number;
  compactedSegmentCount?: number;
  selectedAnchorRefs?: string[];
  slot2EntryId?: string | null;
  openItemCount?: number;
  viewChars?: number;
  viewTokens?: number;
}

export function evaluateMidTurnViewportWithDiagnostics(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  baseline: MidTurnBaseline | ReadonlyMap<string, MidTurnBaseline> | undefined,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
  systemProjection?: EffectiveSystemProjection,
  ambient?: ViewportAmbientContext,
): { result: MidTurnViewportResult | null; diagnostics: MidTurnViewportDiagnostics } {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0 || branch.length === 0) {
    return {
      result: null,
      diagnostics: { decision: "suppressed", suppressReason: "invalid_window" },
    };
  }

  const m = collectBranchMetrics(branch, allEntries, sessionId, systemProjection, ambient?.isBranchedSession);
  const stepTokens = Math.min(cfg.maxStepTokens, Math.max(20_000, Math.floor(contextWindow * cfg.stepRatio)));
  const fogThreshold = Math.floor(contextWindow * cfg.fogRatio);
  const redlineThreshold = Math.floor(contextWindow * cfg.redlineRatio);
  const pastRedline = m.totalTokens >= redlineThreshold;
  const pastFog = !pastRedline && m.totalTokens >= fogThreshold;
  const zone: "normal" | "fog" | "redline" = pastRedline ? "redline" : pastFog ? "fog" : "normal";
  const utilizationRatio = Math.round((m.totalTokens / contextWindow) * 10_000) / 10_000;

  const baseDiag = {
    boundaryId: m.boundaryId,
    totalTokens: m.totalTokens,
    totalSource: m.totalSource,
    estimatedTotal: m.estimatedTotal,
    liveScale: Math.round(m.liveScale * 10_000) / 10_000,
    overheadTokens: m.overheadTokens,
    hasBranchUsage: m.hasBranchUsage,
    utilizationRatio,
    zone,
    toolTokensScaled: m.toolTokensScaled,
    assistantTokensScaled: m.assistantTokensScaled,
    userTokensScaled: m.userTokensScaled,
    stepTokensThreshold: stepTokens,
  };

  if (m.lastNonCustomRole !== "toolResult" || m.segments.length === 0) {
    return {
      result: null,
      diagnostics: { ...baseDiag, decision: "suppressed", suppressReason: "no_content" },
    };
  }

  const lastSeg = m.segments[m.segments.length - 1]!;
  if (lastSeg.isBoundary || m.currentTurnSteps.length === 0) {
    return {
      result: null,
      diagnostics: { ...baseDiag, decision: "suppressed", suppressReason: "no_content" },
    };
  }

  const scopeKey = `${m.boundaryId}::${lastSeg.baseEntryId}`;
  const candidate = baseline instanceof Map ? baseline.get(scopeKey) : (baseline as MidTurnBaseline | undefined);
  const activeBaseline = candidate && candidate.scopeKey === scopeKey ? candidate : undefined;

  const stepCount = m.currentTurnSteps.length;
  const stepsSinceLastView = activeBaseline
    ? Math.max(0, stepCount - activeBaseline.lastViewStepCount)
    : stepCount;

  let deltaTokens: number;
  if (activeBaseline) {
    const cpId = activeBaseline.checkpointEntryId;
    const cpIdx = cpId === undefined ? -2 : cpId === null ? -1 : m.visibleItems.findIndex((it) => it.id === cpId);
    if (cpIdx >= -1) {
      let rawSinceCheckpoint = 0;
      for (let i = cpIdx + 1; i < m.visibleItems.length; i++) {
        rawSinceCheckpoint += m.visibleItems[i]!.tok;
      }
      deltaTokens = Math.round(rawSinceCheckpoint * m.liveScale);
    } else {
      deltaTokens = Math.max(0, m.totalTokens - activeBaseline.baselineTokens);
    }
  } else {
    deltaTokens =
      m.currentTurnFirstUsageInput !== null
        ? Math.max(0, m.totalTokens - m.currentTurnFirstUsageInput) + m.currentTurnPreUsageTokensScaled
        : m.currentTurnNonUserTokensScaled;
  }

  const { minSteps, maxSteps } = resolveMidTurnStepBounds(cfg);

  const priorSegments = m.segments.slice(0, -1);
  const stepDiag = {
    ...baseDiag,
    scopeKey,
    stepCount,
    stepsSinceLastView,
    deltaTokens,
    priorSegmentCount: priorSegments.length,
  };

  const hitRedline = pastRedline;
  if (!hitRedline && stepsSinceLastView < minSteps) {
    return {
      result: null,
      diagnostics: { ...stepDiag, decision: "suppressed", suppressReason: "step_floor" },
    };
  }

  const hitFog = pastFog && !(activeBaseline?.fogEmitted ?? false);
  const hitTokens = deltaTokens >= stepTokens;
  const hitSteps = stepsSinceLastView >= maxSteps;

  let reason: "redline" | "fog" | "tokens" | "steps" | null = null;
  if (hitRedline) reason = "redline";
  else if (hitFog) reason = "fog";
  else if (hitTokens) reason = "tokens";
  else if (hitSteps) reason = "steps";
  if (!reason) {
    return {
      result: null,
      diagnostics: { ...stepDiag, decision: "suppressed", suppressReason: "no_trigger" },
    };
  }

  const leafRef = m.safeLeaf ?? `L${lastSeg.endLine}`;

  const branchHead = pastRedline
    ? `branch: ~${fmtK(m.totalTokens)} / ${fmtK(contextWindow)} tokens (HARD REDLINE — window ceiling reached)`
    : pastFog
      ? `branch: ~${fmtK(m.totalTokens)} tokens (in fog zone)`
      : `branch: ~${fmtK(m.totalTokens)} tokens`;

  const { anchors, slot2EntryId, pinnedBaseIds } = selectSafeAnchorsFromMetrics(
    m,
    branch,
    contextWindow,
    ambient,
    true,
  );
  const shownPrior = priorSegments.length > 0 ? compactSegments(priorSegments, 4, 2, pinnedBaseIds) : [];
  const priorTotalTokens = priorSegments.reduce((sum, s) => sum + s.scaledTokens, 0);
  const openLines = formatOpenItemsLines(ambient?.openItems);
  const allMilestones: CrossedMilestoneInfo[] = m.segments
    .filter((s) => s.isBoundary && m.index.byId.get(s.endEntryId)?.type === "branch_summary")
    .map((s) => ({ ref: formatLine(s.endLine), headline: sanitizeMetricText(s.rawHeadline ?? s.preview, 40) }));
  const anchorLines = formatSafeAnchorsLines(anchors, m.overheadTokens, m.totalTokens, pastRedline, allMilestones);

  const curRange = lastSeg.startLine === lastSeg.endLine ? `L${lastSeg.startLine}` : `L${lastSeg.startLine}..L${lastSeg.endLine}`;
  const curBits: string[] = [`${stepCount} ${stepCount === 1 ? "step" : "steps"}`];
  if (lastSeg.writes > 0) curBits.push(lastSeg.writes === 1 ? "1 write" : `${lastSeg.writes} writes`);
  if (lastSeg.commits > 0) curBits.push(lastSeg.commits === 1 ? "1 commit" : `${lastSeg.commits} commits`);
  const curLabel = lastSeg.preview ? `  "${lastSeg.preview}"` : "";

  const lines = [
    `<acm_view>`,
    `${branchHead} (tool ${fmtK(m.toolTokensScaled)} · asst ${fmtK(m.assistantTokensScaled)} · user ${fmtK(m.userTokensScaled)})${activeImages(m.footprint, ambient)} · leaf ${leafRef}`,
  ];

  if (shownPrior.length > 0) {
    lines.push(`prior context (~${fmtK(priorTotalTokens)} tokens):`);
    lines.push(...shownPrior.map((s) => formatSegmentLine(s)));
  }

  const formattedSteps = formatMidTurnStepLines(m.currentTurnSteps, 3, 3);
  lines.push(`current turn: ${curRange}  ${fmtK(lastSeg.scaledTokens)} (${curBits.join(" · ")})${curLabel}`);
  lines.push(...formattedSteps.lines);
  lines.push(...openLines);
  lines.push(...anchorLines);
  if (pastRedline) {
    lines.push(
      `HARD REDLINE: cross via acm.graft before any further tool calls or work (VM bindings clear by default — pass { preserveVm: true } to keep them; clearing bindings does not delete @pN pages; work resumes immediately on the lighter branch) — do not defer into host compaction.`,
    );
  } else if (pastFog) {
    lines.push(`Fog carries no felt signal; judge by the trail — remain on ${leafRef}, or cross first via acm.graft.`);
  }
  lines.push(`</acm_view>`);
  const text = lines.join("\n");
  const viewTokens = estimateTextTokens(text);

  const sourceEntryIds = collectViewportSourceEntryIds(m.index, {
    segments: [...shownPrior, lastSeg],
    steps: formattedSteps.expandedSteps,
    openItems: ambient?.openItems,
    anchors,
    milestoneIds: m.segments
      .filter((s) => s.isBoundary && m.index.byId.get(s.endEntryId)?.type === "branch_summary")
      .map((s) => s.endEntryId),
  });
  return {
    result: {
      text,
      reason,
      sourceEntryIds,
      staged: {
        scopeKey,
        lastViewStepCount: stepCount,
        baselineTokens: m.totalTokens,
        baselineSource: m.totalSource,
        fogEmitted: (activeBaseline?.fogEmitted ?? false) || pastFog || pastRedline,
        checkpointEntryId: m.lastVisibleEntryId,
        viewTokens,
      },
    },
    diagnostics: {
      ...stepDiag,
      decision: "injected_expanded",
      triggerReason: reason === "tokens" ? "tokens_delta" : reason,
      compactedSegmentCount: shownPrior.length,
      ...(anchors.length > 0 ? { selectedAnchorRefs: anchors.map((a) => a.ref) } : {}),
      slot2EntryId,
      openItemCount: ambient?.openItems?.length ?? 0,
      viewChars: text.length,
      viewTokens,
    },
  };
}

export function evaluateMidTurnViewport(
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  contextWindow: number,
  baseline: MidTurnBaseline | ReadonlyMap<string, MidTurnBaseline> | undefined,
  cfg: TelemetryConfig = DEFAULT_TELEMETRY_CONFIG,
): MidTurnViewportResult | null {
  return evaluateMidTurnViewportWithDiagnostics(branch, allEntries, sessionId, contextWindow, baseline, cfg).result;
}
