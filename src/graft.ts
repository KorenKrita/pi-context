import { isDeepStrictEqual } from "node:util";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  collectCarriedUserIdsInGraft,
  createBranchIndexView,
  dialogueSourceView,
  dialogueText,
  entryRole,
  estimateContentBlocksTokens,
  estimateEntryTokens,
  selectedContent,
  extractNodeContentBlocks,
  resolveEntryIndex,
  extractNodeImages,
  invalidImageSelection,
  imageHash,
  extractNodePageIds,
  extractNodeText,
  formatLine,
  getPathToEntry,
  isContentBearingEntry,
  isSafeGraftTarget,
  makeDurableRef,
  parseLineRef,
  resolveBeforeCurrentTurnTarget,
  resolveDurableRefLine,
  resolveSetupRootId,
  sliceEffectiveBranch,
  type DurableRef,
  type SessionIndex,
} from "./coords.js";
import type { GraftBlockStats, ProjectionMissingRef } from "./metrics.js";
import {
  computeBranchCalibration,
  isExcludedBashExecution,
} from "./telemetry.js";

export type RawGraftPayloadItem =
  | { ref: string; images?: boolean | number[] }
  | { refs: string[]; view: "dialogue" }
  | { range: [string, string]; view?: "dialogue" }
  | { text: string; refs?: string[] };

export type RawGraftPayload = string | RawGraftPayloadItem[];

export type GraftBlock =
  | { kind: "verbatim"; ref: DurableRef; images?: boolean | number[]; imageHashes?: Record<number, string> }
  | { kind: "verbatim_range"; sparse?: true; start: DurableRef; end: DurableRef; refs: DurableRef[]; view?: "dialogue"; source?: DurableRef }
  | { kind: "synthesis"; text: string; refs?: DurableRef[] };

export interface PrepareGraftOptions {
  /** Enclosing assistant batch entry ID so semantic "leaf" excludes the in-flight graft turn. */
  activeBatchEntryId?: string;
}

export interface AcmGraftDetails {
  kind: "acm_graft";
  version: 1;
  /** Short one-line label describing the departed branch (always populated on new grafts; optional on legacy entries). */
  headline?: string;
  preserveVm: boolean;
  /** Generic structured handoff marker consumed by PageStore without hardcoding kind === "acm_graft". */
  structuredPageHandoff?: boolean;
  handedOffPageIds?: string[];
  target: string;
  targetId: string | null;
  origin: DurableRef | null;
  blocks: GraftBlock[];
}

export interface PreparedGraft {
  targetDisplay: string;
  targetId: string | null;
  headline: string;
  blocks: GraftBlock[];
  estimatedResultTokens: number;
  projectedBudgetLimit: number | null;
}

export function normalizeHeadline(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = cleanText(raw).replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Extracts a human-readable preview from an `acm_graft` `branch_summary` entry,
 * preferring its `headline`, then the first `[synthesis]` block text. Respects
 * `context_edit` replacements by returning `null` when replaced so callers use
 * `extractNodeText(entry, replacements)` directly.
 */
export function extractGraftSummaryPreview(
  entry: SessionEntry,
  replacements?: ReadonlyMap<string, unknown>,
): string | null {
  if (entry.type !== "branch_summary" || replacements?.has(entry.id)) return null;
  const d = entry.details as Partial<AcmGraftDetails> | undefined;
  if (d?.kind !== "acm_graft") return null;
  const h = normalizeHeadline(d.headline);
  if (h) return h;
  if (Array.isArray(d.blocks)) {
    for (const block of d.blocks) {
      if (block && block.kind === "synthesis" && typeof block.text === "string") {
        const t = cleanText(block.text).trim();
        if (t.length > 0) return t;
      }
    }
  }
  return null;
}

const GRAFT_STAGED_LINE_RE = /^Graft staged -> [^\n]*$/;

/**
 * Extracts visible text from a `toolResult` entry while stripping `acm_graft`
 * staging receipt lines (`Graft staged -> ...`). Returns `""` when the entry
 * carries only staging noise, while preserving real pre-barrier output in
 * `codemode` tool results even when `postBarrier.hasContent === false`.
 */
export function extractVisibleToolResultText(
  entry: SessionEntry,
  replacements?: ReadonlyMap<string, unknown>,
): string {
  const raw = cleanText(extractNodeText(entry, replacements)).trim();
  if (entry.type !== "message" || entry.message.role !== "toolResult") return raw;
  if (replacements?.has(entry.id)) return raw;
  const msg = entry.message as { toolName?: unknown; isError?: unknown; details?: unknown };
  if (msg.isError === true) return raw;
  const details = msg.details as { status?: unknown; target?: unknown; postBarrier?: { tool?: unknown } } | undefined;
  if (msg.toolName === "acm_graft" || (details?.status === "staged" && typeof details.target === "string")) {
    return "";
  }
  if (details?.postBarrier?.tool === "acm_graft") {
    return raw
      .split("\n")
      .filter((line) => !GRAFT_STAGED_LINE_RE.test(line.trim()))
      .join("\n")
      .trim();
  }
  return raw;
}

/**
 * Identifies `toolResult` entries that only record `acm_graft` staging noise
 * (`Graft staged -> ...`) with no remaining visible text.
 */
export function isGraftStagedToolResult(
  entry: SessionEntry,
  replacements?: ReadonlyMap<string, unknown>,
): boolean {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
  if (replacements?.has(entry.id)) return false;
  const { content, details, toolName } = entry.message;
  const info = details as { status?: unknown; postBarrier?: { tool?: unknown } } | undefined;
  // A non-whitespace, non-control character survives cleanText + trim. Leave all
  // barrier receipts and ambiguous content shapes to the original extractor.
  if (toolName !== "acm_graft" && info?.status !== "staged" && info?.postBarrier?.tool !== "acm_graft" &&
      Array.isArray(content) && content.length === 1 && content[0]?.type === "text" &&
      typeof content[0].text === "string") return !/[^\s\x00-\x1F\x7F-\x9F]/.test(content[0].text);
  return extractVisibleToolResultText(entry, replacements).length === 0;
}

/**
 * Identifies assistant messages that carry no prose and only invoke `acm_graft`
 * (directly or via `codemode`), so departed-branch previews skip them in favor
 * of the prior real message or synthesis.
 */
export function resolveGraftTargetDisplay(d: Partial<AcmGraftDetails>, index: SessionIndex): string | undefined {
  if (typeof d.target !== "string") return undefined;
  if (parseLineRef(d.target) === null) return d.target;
  if (typeof d.targetId === "string" && !index.hiddenIds.has(d.targetId)) {
    const line = index.lineById.get(d.targetId);
    if (line !== undefined) return formatLine(line);
  }
  return undefined;
}

export function isGraftOnlyAssistantEntry(
  entry: SessionEntry,
  replacements?: ReadonlyMap<string, unknown>,
): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  if (replacements?.has(entry.id)) return false;
  const content = (entry.message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  let hasProse = false;
  let hasGraftCall = false;
  let hasOtherToolCall = false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
    if (p.type === "text" && typeof p.text === "string" && cleanText(p.text).trim().length > 0) {
      hasProse = true;
    } else if (p.type === "toolCall" && typeof p.name === "string") {
      if (p.name === "acm_graft") {
        hasGraftCall = true;
      } else if (
        p.name === "codemode" &&
        p.arguments &&
        typeof p.arguments === "object" &&
        typeof (p.arguments as { code?: unknown }).code === "string" &&
        /(?:\bacm\.graft|\btools\.acm_graft|\btools\s*\[\s*(?:"acm_graft"|'acm_graft')\s*\])\s*\(/.test((p.arguments as { code: string }).code)
      ) {
        hasGraftCall = true;
      } else {
        hasOtherToolCall = true;
      }
    }
  }
  return !hasProse && hasGraftCall && !hasOtherToolCall;
}

export interface DepartedHeadlineMaps {
  byFromId: Map<string, string>;
  byOriginId: Map<string, string>;
}

/**
 * Reverse-maps departed-branch headlines from committed, non-hidden `branch_summary`
 * entries via both `entry.fromId` and `details.origin.entryId`. Hidden summary
 * entries (`index.hiddenIds`) are excluded so `context_edit(null)` suppresses them.
 */
export function buildDepartedHeadlineMaps(index: SessionIndex): DepartedHeadlineMaps {
  const byFromId = new Map<string, string>();
  const byOriginId = new Map<string, string>();
  for (const entry of index.entries) {
    if (entry.type !== "branch_summary") continue;
    if (index.hiddenIds.has(entry.id)) continue;
    const d = entry.details as Partial<AcmGraftDetails> | undefined;
    if (d?.kind !== "acm_graft") continue;
    const h = normalizeHeadline(d.headline);
    if (!h) continue;
    const fromId = (entry as { fromId?: unknown }).fromId;
    if (typeof fromId === "string" && fromId.length > 0) {
      byFromId.set(fromId, h);
    }
    if (d.origin && d.origin.sessionId === index.sessionId && typeof d.origin.entryId === "string" && d.origin.entryId.length > 0) {
      byOriginId.set(d.origin.entryId, h);
    }
  }
  return { byFromId, byOriginId };
}

/**
 * Resolves the departed-branch headline for a branch path by scanning its exclusive
 * tail (`forkIdx + 1 .. path.length - 1`) from tip backwards, preferring `fromId`
 * matches over `origin.entryId` matches so sibling branches never inherit each
 * other's headlines across a shared fork ancestor.
 */
export function resolveBranchHeadline(
  path: readonly SessionEntry[],
  forkIdx: number,
  maps: DepartedHeadlineMaps,
): string | undefined {
  const start = Math.max(0, forkIdx + 1);
  for (let i = path.length - 1; i >= start; i--) {
    const h = maps.byFromId.get(path[i]!.id);
    if (h) return h;
  }
  for (let i = path.length - 1; i >= start; i--) {
    const h = maps.byOriginId.get(path[i]!.id);
    if (h) return h;
  }
  return undefined;
}

export interface PrepareGraftDiagnostics {
  rawTo: string;
  targetKind: "root" | "before_current_turn" | "ancestor" | "other_branch_tip" | "same_branch" | "unknown";
  resolvedTarget?: string;
  resolvedTargetId?: string | null;
  headlineChars: number;
  blockStats?: GraftBlockStats;
  overheadTokens?: number;
  targetTokens?: number;
  payloadTokens?: number;
  estimatedResultTokens?: number;
  projectedBudgetLimit?: number | null;
}

export type PrepareGraftResult =
  | { ok: true; prepared: PreparedGraft; diagnostics?: PrepareGraftDiagnostics }
  | { ok: false; code: string; message: string; diagnostics?: PrepareGraftDiagnostics };

const MAX_GRAFT_BLOCKS = 64;
export const MAX_RANGE_NODES = 256;
const BUDGET_GUARD_RATIO = 0.92;

function isEligibleRangeEntry(entry: SessionEntry, index: SessionIndex): boolean {
  if (index.hiddenIds.has(entry.id)) return false;
  if (!isContentBearingEntry(entry)) return false;
  if (isExcludedBashExecution(entry)) return false;
  return true;
}

function findLatestCarriedUserInGraft(
  index: SessionIndex,
  graftEntry: SessionEntry,
  visited: Set<string>,
  dialogue = false,
): { entry: SessionEntry; line: number } | null {
  if (visited.has(graftEntry.id) || index.hiddenIds.has(graftEntry.id)) return null;
  visited.add(graftEntry.id);
  if (graftEntry.type !== "branch_summary" || (dialogue && index.replacements.has(graftEntry.id))) return null;
  const details = (graftEntry as { details?: unknown }).details as Partial<AcmGraftDetails> | undefined;
  if (!details || details.kind !== "acm_graft" || !Array.isArray(details.blocks)) return null;

  let best: { entry: SessionEntry; line: number } | null = null;
  const considerRef = (ref: DurableRef, inDialogue: boolean, index: SessionIndex) => {
    const resolvedLineStr = resolveDurableRefLine(ref, index);
    const resolvedLine = index.lineById.get(ref.entryId);
    if (!resolvedLineStr || resolvedLine === undefined || index.hiddenIds.has(ref.entryId)) return;
    const target = index.byId.get(ref.entryId);
    if (!target) return;
    if (target.type === "message" && target.message.role === "user") {
      if (inDialogue && dialogueText(target, index)?.role !== "user") return;
      if (!best || resolvedLine > best.line) best = { entry: target, line: resolvedLine };
      return;
    }
    if (target.type === "branch_summary") {
      const nested = findLatestCarriedUserInGraft(index, target, visited, inDialogue);
      if (nested && (!best || nested.line > best.line)) best = nested;
    }
  };

  for (const block of details.blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.kind === "verbatim" && block.ref) {
      considerRef(block.ref, dialogue, index);
    } else if (block.kind === "verbatim_range" && Array.isArray(block.refs)) {
      const view = dialogueSourceView(index, block.source);
      for (const r of block.refs) considerRef(r, dialogue || block.view === "dialogue", view);
    }
  }
  return best;
}

/** Resolves the latest non-hidden verbatim user entry carried by a graft (recursing into nested grafts). */
export function resolveCarriedUserRef(index: SessionIndex, graftEntry: SessionEntry): string | undefined {
  const found = findLatestCarriedUserInGraft(index, graftEntry, new Set<string>());
  return found ? formatLine(found.line) : undefined;
}

/** Collects all distinct non-hidden verbatim user entry IDs carried by a graft (recursing into nested grafts). */
export { collectCarriedUserIdsInGraft };

export function findLatestVisibleUserEntry(
  index: SessionIndex,
  effectiveBranch: readonly SessionEntry[],
  dialogue = false,
): { entry: SessionEntry; anchorEntry: SessionEntry; idx: number } | null {
  for (let i = effectiveBranch.length - 1; i >= 0; i--) {
    const entry = effectiveBranch[i]!;
    if (index.hiddenIds.has(entry.id)) continue;
    if (entry.type === "message" && entry.message.role === "user") {
      if (dialogueText(entry, index)?.role !== "user") continue;
      return { entry, anchorEntry: entry, idx: i };
    }
    if (entry.type === "branch_summary") {
      const carried = findLatestCarriedUserInGraft(index, entry, new Set<string>(), dialogue);
      if (carried) {
        return { entry: carried.entry, anchorEntry: entry, idx: i };
      }
    }
  }
  return null;
}

function findLatestVisibleContentEntryBefore(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  effectiveBranch: readonly SessionEntry[],
  activeBatchEntryId?: string,
): SessionEntry | null {
  const effectiveIds = new Set(effectiveBranch.map((e) => e.id));
  let startIdx = activeBranch.length - 1;
  if (activeBatchEntryId) {
    const batchIdx = activeBranch.findIndex((e) => e.id === activeBatchEntryId);
    if (batchIdx >= 0) startIdx = batchIdx - 1;
  }
  for (let i = startIdx; i >= 0; i--) {
    const entry = activeBranch[i]!;
    if (!effectiveIds.has(entry.id)) continue;
    if (isEligibleRangeEntry(entry, index)) return entry;
  }
  return null;
}

/**
 * Collects all non-hidden user entries currently visible on `activeBranch` (either directly or
 * carried verbatim through a `branch_summary` on `activeBranch`) that will be absent from
 * `ancestry(targetId)` and NOT carried verbatim by `blocks`.
 * Returned in ascending chronological line order.
 */
export function collectDroppedUserEntries(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  targetId: string | null,
  blocks: readonly GraftBlock[],
): Array<{ entry: SessionEntry; entryId: string; line: number; ref: string }> {
  const effectiveActive = sliceEffectiveBranch(activeBranch);

  // Build set of user entry IDs that remain visible under the target branch's actual projection
  // (direct ancestry, surviving grafts, and new verbatim blocks resolved against targetIndex).
  const targetRawPath = targetId ? getPathToEntry(index.byId, targetId) : [];
  const targetIndex = createBranchIndexView(index, targetRawPath);
  const retainedUserIds = new Set<string>();
  if (targetRawPath.length > 0) {
    const targetPath = sliceEffectiveBranch(targetRawPath);
    for (const e of targetPath) {
      if (targetIndex.hiddenIds.has(e.id)) continue;
      if (e.type === "message" && e.message.role === "user") {
        retainedUserIds.add(e.id);
      } else if (e.type === "branch_summary") {
        collectCarriedUserIdsInGraft(targetIndex, e, retainedUserIds);
      }
    }
  }

  // Add user entry IDs carried verbatim by the new graft's blocks under targetIndex visibility.
  const inspectRef = (ref: DurableRef) => {
    if (!resolveDurableRefLine(ref, targetIndex)) return;
    const target = targetIndex.byId.get(ref.entryId);
    if (!target || targetIndex.hiddenIds.has(target.id)) return;
    if (target.type === "message" && target.message.role === "user") {
      retainedUserIds.add(target.id);
    } else if (target.type === "branch_summary") {
      collectCarriedUserIdsInGraft(targetIndex, target, retainedUserIds);
    }
  };
  for (const block of blocks) {
    if (block.kind === "verbatim") {
      inspectRef(block.ref);
    } else if (block.kind === "verbatim_range") {
      for (const r of block.refs) inspectRef(r);
    }
  }

  // Collect all user entries visible on activeBranch that are NOT retained.
  const seenDropped = new Set<string>();
  const dropped: Array<{ entry: SessionEntry; entryId: string; line: number; ref: string }> = [];
  const considerUserId = (userId: string) => {
    if (retainedUserIds.has(userId) || seenDropped.has(userId) || index.hiddenIds.has(userId)) return;
    const entry = index.byId.get(userId);
    const line = index.lineById.get(userId);
    if (!entry || line === undefined) return;
    if (entry.type !== "message" || entry.message.role !== "user") return;
    seenDropped.add(userId);
    dropped.push({ entry, entryId: userId, line, ref: formatLine(line) });
  };

  for (const entry of effectiveActive) {
    if (index.hiddenIds.has(entry.id)) continue;
    if (entry.type === "message" && entry.message.role === "user") {
      considerUserId(entry.id);
    } else if (entry.type === "branch_summary") {
      const carried = new Set<string>();
      collectCarriedUserIdsInGraft(index, entry, carried);
      for (const uid of carried) considerUserId(uid);
    }
  }

  dropped.sort((a, b) => a.line - b.line);
  return dropped;
}

function formatNearestContentHint(index: SessionIndex, entryId: string, forRange = false): string {
  const start = index.byId.get(entryId);
  if (!start) return "";

  const isEligible = (cand: SessionEntry, pathHiddenIds: ReadonlySet<string>): boolean =>
    !index.hiddenIds.has(cand.id) &&
    !pathHiddenIds.has(cand.id) &&
    isContentBearingEntry(cand) &&
    (!forRange || !isExcludedBashExecution(cand));

  // Evaluate branch-local context_edit visibility along entryId's own causal path (handles archived branches).
  const entryPath = getPathToEntry(index.byId, entryId);
  const prevView = createBranchIndexView(index, entryPath);
  let prevHint: string | null = null;
  for (let i = entryPath.length - 2; i >= 0; i--) {
    const cand = entryPath[i]!;
    if (isEligible(cand, prevView.hiddenIds)) {
      const ln = index.lineById.get(cand.id);
      if (ln !== undefined) {
        prevHint = `prev ${formatLine(ln)} (${entryRole(cand)})`;
        break;
      }
    }
  }

  // Only walk downstream along an unambiguous single-child path; stop at any fork.
  const childrenByParent = new Map<string, SessionEntry[]>();
  for (const e of index.byId.values()) {
    if (!e.parentId) continue;
    let list = childrenByParent.get(e.parentId);
    if (!list) {
      list = [];
      childrenByParent.set(e.parentId, list);
    }
    list.push(e);
  }
  const linearSuffix: SessionEntry[] = [];
  let curId = entryId;
  const seenNext = new Set<string>([entryId]);
  while (true) {
    const kids = childrenByParent.get(curId);
    if (!kids || kids.length !== 1) break;
    const child = kids[0]!;
    if (seenNext.has(child.id)) break;
    seenNext.add(child.id);
    linearSuffix.push(child);
    curId = child.id;
  }

  let nextHint: string | null = null;
  if (linearSuffix.length > 0) {
    const downstreamView = createBranchIndexView(index, [...entryPath, ...linearSuffix]);
    for (const child of linearSuffix) {
      if (isEligible(child, downstreamView.hiddenIds)) {
        const ln = index.lineById.get(child.id);
        if (ln !== undefined) {
          nextHint = `next ${formatLine(ln)} (${entryRole(child)})`;
          break;
        }
      }
    }
  }

  const parts = [prevHint, nextHint].filter((x): x is string => x !== null);
  return parts.length > 0 ? ` Nearest content: ${parts.join(", ")}.` : "";
}

export function prepareGraft(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  rawTo: string,
  rawHeadline: string,
  rawPayload: RawGraftPayload,
  contextWindowTokens?: number,
  options?: PrepareGraftOptions,
): PrepareGraftResult {
  const trimmedTo = typeof rawTo === "string" ? rawTo.trim() : "";
  if (!trimmedTo) {
    return {
      ok: false,
      code: "INVALID_TARGET",
      message: 'Target `to` must be "root", "before_current_turn", or a valid line ref like "L14".',
    };
  }

  const headline = normalizeHeadline(rawHeadline);
  if (!headline) {
    return {
      ok: false,
      code: "INVALID_HEADLINE",
      message:
        'acm_graft requires a non-empty string `headline` labeling the departed branch: pass acm.graft(to, headline, payload, { preserveVm? }?) or acm.graft({ to, headline, payload, preserveVm? }).',
    };
  }

  const effectiveActive = sliceEffectiveBranch(activeBranch);
  const lowerTo = trimmedTo.toLowerCase();

  const activeIds = new Set(activeBranch.map((e) => e.id));
  const activeLeafId = activeBranch.at(-1)?.id ?? null;
  let targetId: string | null;
  let targetDisplay: string;
  let targetKind: PrepareGraftDiagnostics["targetKind"] = "unknown";
  if (lowerTo === "root") {
    targetId = resolveSetupRootId(activeBranch);
    targetDisplay = "root";
    targetKind = "root";
  } else if (lowerTo === "before_current_turn") {
    const resolved = resolveBeforeCurrentTurnTarget(index, activeBranch, effectiveActive);
    targetId = resolved.targetId;
    targetDisplay = resolved.targetDisplay;
    targetKind = "before_current_turn";
  } else {
    const line = parseLineRef(trimmedTo);
    if (line === null) {
      const headerHint = /^L[01]$/i.test(trimmedTo)
        ? " (L1 is the session header; valid node coordinates start at L2)"
        : "";
      return {
        ok: false,
        code: "INVALID_TARGET",
        message: `Invalid target ${JSON.stringify(rawTo)}${headerHint}. Expected "root", "before_current_turn", or a line coordinate like "L14" (L2+) from acm.path()/acm.tree().`,
        diagnostics: { rawTo: trimmedTo, targetKind: "unknown", headlineChars: headline.length },
      };
    }
    const entryId = index.idByLine.get(line);
    if (!entryId) {
      return {
        ok: false,
        code: "TARGET_NOT_FOUND",
        message: `Node ${formatLine(line)} does not exist in this session. Inspect acm.path() or acm.tree() for valid coordinates.`,
        diagnostics: { rawTo: trimmedTo, targetKind: "unknown", headlineChars: headline.length },
      };
    }
    if (index.hiddenIds.has(entryId)) {
      return {
        ok: false,
        code: "TARGET_HIDDEN",
        message: `Node ${formatLine(line)} was redacted and cannot be grafted onto. Inspect acm.path() or acm.tree() for a visible node.`,
        diagnostics: { rawTo: trimmedTo, targetKind: "unknown", resolvedTargetId: entryId, headlineChars: headline.length },
      };
    }
    const safety = isSafeGraftTarget(index.byId, entryId, index.hiddenIds);
    if (!safety.safe) {
      return {
        ok: false,
        code: "UNSAFE_TARGET",
        message: `Cannot graft directly onto ${formatLine(line)}: unresolved toolCall(s) on its ancestry (${safety.unresolvedToolCalls.slice(0, 3).join(", ")}). Pick the completed toolResult node after it or an earlier safe node.`,
        diagnostics: { rawTo: trimmedTo, targetKind: "unknown", resolvedTargetId: entryId, headlineChars: headline.length },
      };
    }
    targetId = entryId;
    targetDisplay = formatLine(line);
    targetKind = entryId === activeLeafId ? "same_branch" : activeIds.has(entryId) ? "ancestor" : "other_branch_tip";
  }

  const targetDiag: PrepareGraftDiagnostics = {
    rawTo: trimmedTo,
    targetKind,
    resolvedTarget: targetDisplay,
    resolvedTargetId: targetId,
    headlineChars: headline.length,
  };
  const failWithTarget = (res: { ok: false; code: string; message: string }): PrepareGraftResult => ({
    ...res,
    diagnostics: targetDiag,
  });

  const resolveRefEntryId = (
    rawRef: string,
    blockIdx: number,
    kindLabel: "ref" | "provenance ref" | "range start" | "range end",
    allowLeaf = false,
  ): { ok: true; entryId: string } | { ok: false; code: string; message: string } => {
    const trimmed = rawRef.trim();
    const lower = trimmed.toLowerCase();
    if (lower === "current_user") {
      const latestUser = findLatestVisibleUserEntry(index, effectiveActive, hasDialogue);
      if (!latestUser) {
        return {
          ok: false,
          code: "REF_NOT_FOUND",
          message: `Payload block #${blockIdx} ${kindLabel} "current_user" could not be resolved: no visible user message on the active branch.`,
        };
      }
      // For range endpoints, use anchorEntry (the active-branch entry carrying current_user) so
      // { range: ["current_user", "leaf"] } stays on the active parentId chain after a mid-turn graft.
      const resolvedId =
        kindLabel === "range start" || kindLabel === "range end"
          ? latestUser.anchorEntry.id
          : latestUser.entry.id;
      return { ok: true, entryId: resolvedId };
    }
    if (allowLeaf && lower === "leaf") {
      const latest = findLatestVisibleContentEntryBefore(index, activeBranch, effectiveActive, options?.activeBatchEntryId);
      if (!latest) {
        return {
          ok: false,
          code: "REF_NOT_FOUND",
          message: `Payload block #${blockIdx} ${kindLabel} "leaf" could not be resolved: no visible content node precedes the active graft turn.`,
        };
      }
      return { ok: true, entryId: latest.id };
    }
    const refLine = parseLineRef(trimmed);
    if (refLine === null) {
      const code =
        kindLabel === "ref"
          ? "INVALID_REF"
          : kindLabel === "provenance ref"
            ? "INVALID_REFS"
            : "INVALID_RANGE";
      const expected = allowLeaf ? '"L<n>", "current_user", or "leaf"' : '"L<n>" or "current_user"';
      const headerHint = /^L[01]$/i.test(trimmed)
        ? " (L1 is the session header; valid node coordinates start at L2 — inspect acm.path() or acm.tree() for exact coordinates)"
        : "";
      return {
        ok: false,
        code,
        message: `Payload block #${blockIdx} has invalid ${kindLabel} ${JSON.stringify(rawRef)}${headerHint}; expected ${expected}.`,
      };
    }
    const entryId = index.idByLine.get(refLine);
    if (!entryId || index.hiddenIds.has(entryId)) {
      return {
        ok: false,
        code: "REF_NOT_FOUND",
        message: `Payload block #${blockIdx} ${kindLabel} ${formatLine(refLine)} does not exist or was redacted.`,
      };
    }
    return { ok: true, entryId };
  };

  const rawPayloadErr = validateRawGraftPayload(rawPayload);
  if (rawPayloadErr) {
    return {
      diagnostics: targetDiag,
      ok: false,
      code: rawPayloadErr.code,
      message: rawPayloadErr.message,
    };
  }

  // Resolve & validate payload references (shape already verified by validateRawGraftPayload)
  const hasDialogue = Array.isArray(rawPayload) && rawPayload.some((b) => "view" in b && b.view === "dialogue");
  const targetPath = getPathToEntry(index.byId, targetId);
  const targetIndex = createBranchIndexView(index, targetPath);
  const blocks: GraftBlock[] = [];
  let mismatchedRef: string | undefined;
  if (typeof rawPayload === "string") {
    blocks.push({ kind: "synthesis", text: cleanText(rawPayload) });
  } else {
    const rawBlocks = rawPayload as Array<Record<string, unknown>>;
    for (let i = 0; i < rawBlocks.length; i++) {
      const rec = rawBlocks[i]!;
      if (typeof rec.ref === "string") {
        const resolved = resolveRefEntryId(rec.ref, i, "ref");
        if (!resolved.ok) return failWithTarget(resolved);
        const entry = index.byId.get(resolved.entryId)!;
        if (!isContentBearingEntry(entry)) {
          const rLine = index.lineById.get(resolved.entryId);
          return {
            diagnostics: targetDiag,
            ok: false,
            code: "REF_NOT_CONTENT",
            message: `Payload block #${i} ref ${rLine ? formatLine(rLine) : resolved.entryId} is metadata (${entry.type}), not a content message.${formatNearestContentHint(index, resolved.entryId, false)}`,
          };
        }
        const source = resolveEntryIndex(index, entry, activeIds);
        const durable = makeDurableRef(index, resolved.entryId)!;
        if (source.hiddenIds.has(entry.id)) {
          return failWithTarget({ ok: false, code: "REF_NOT_FOUND", message: `Node ${formatLine(durable.line)} not found or redacted.` });
        }
        if (!targetIndex.hiddenIds.has(entry.id) && source.replacements.get(entry.id) !== targetIndex.replacements.get(entry.id) &&
            !isDeepStrictEqual(extractNodeContentBlocks(entry, source.replacements), extractNodeContentBlocks(entry, targetIndex.replacements))) {
          mismatchedRef ??= formatLine(durable.line);
        }
        const images = Array.isArray(rec.images) && !rec.images.length ? false : rec.images as boolean | number[] | undefined;
        const block: GraftBlock = { kind: "verbatim", ref: durable, ...(images !== undefined ? { images } : {}) };
        if (Array.isArray(images)) {
          const sourceImages = extractNodeImages(entry, source.replacements);
          const invalid = invalidImageSelection(images, sourceImages.length);
          if (invalid) return failWithTarget({ ok: false, code: "INVALID_BLOCK", message: invalid });
          // An edit may shift another image into a previously selected slot.
          block.imageHashes = Object.fromEntries(images.map(n => [n, imageHash(sourceImages[n - 1]!)]));
        }
        blocks.push(block);
      } else if (rec.view === "dialogue" && Array.isArray(rec.refs)) {
        const source = activeBranch.some(e => e.type === "context_edit") && activeLeafId
          ? makeDurableRef(index, activeLeafId)! : undefined;
        const selection = dialogueSourceView(targetIndex, source);
        const refs: DurableRef[] = [];
        for (const coord of rec.refs) {
          const resolved = resolveRefEntryId(coord, i, "ref");
          if (!resolved.ok) return failWithTarget(resolved);
          const entry = index.byId.get(resolved.entryId)!;
          if (!dialogueText(entry, selection)) {
            return failWithTarget({ ok: false, code: "REF_NOT_CONTENT", message: `Payload block #${i}: ${coord} is not visible dialogue. Use { ref } for tool evidence.` });
          }
          refs.push(makeDurableRef(index, entry.id)!);
        }
        blocks.push({ kind: "verbatim_range", sparse: true, view: "dialogue", refs,
          start: refs[0]!, end: refs[refs.length - 1]!, ...(source ? { source } : {}) });
      } else if (Array.isArray(rec.range)) {
        const rawRange = rec.range as [string, string];
        const startRes = resolveRefEntryId(rawRange[0], i, "range start", false);
        if (!startRes.ok) return failWithTarget(startRes);
        const endRes = resolveRefEntryId(rawRange[1], i, "range end", true);
        if (!endRes.ok) return failWithTarget(endRes);

        const startEntry = index.byId.get(startRes.entryId)!;
        if (!isContentBearingEntry(startEntry)) {
          const sLine = index.lineById.get(startRes.entryId);
          return {
            diagnostics: targetDiag,
            ok: false,
            code: "REF_NOT_CONTENT",
            message: `Payload block #${i} range start ${sLine ? formatLine(sLine) : startRes.entryId} is metadata (${startEntry.type}), not a content message.${formatNearestContentHint(index, startRes.entryId, true)}`,
          };
        }
        const endEntry = index.byId.get(endRes.entryId)!;
        if (!isContentBearingEntry(endEntry)) {
          const eLine = index.lineById.get(endRes.entryId);
          return {
            diagnostics: targetDiag,
            ok: false,
            code: "REF_NOT_CONTENT",
            message: `Payload block #${i} range end ${eLine ? formatLine(eLine) : endRes.entryId} is metadata (${endEntry.type}), not a content message.${formatNearestContentHint(index, endRes.entryId, true)}`,
          };
        }

        const endPath = getPathToEntry(index.byId, endRes.entryId);
        const startIdx = endPath.findIndex((e) => e.id === startRes.entryId);
        if (startIdx < 0) {
          const sLine = index.lineById.get(startRes.entryId);
          const eLine = index.lineById.get(endRes.entryId);
          const sLabel = sLine ? formatLine(sLine) : startRes.entryId;
          const eLabel = eLine ? formatLine(eLine) : endRes.entryId;
          const startPath = getPathToEntry(index.byId, startRes.entryId);
          const reversed = startPath.some((e) => e.id === endRes.entryId);
          return {
            diagnostics: targetDiag,
            ok: false,
            code: "INVALID_RANGE",
            message: reversed
              ? `Payload block #${i} range [${sLabel}, ${eLabel}] is reversed (${eLabel} precedes ${sLabel} on the causal path).`
              : `Payload block #${i} range [${sLabel}, ${eLabel}] spans different branches (${sLabel} is not a causal ancestor of ${eLabel}).`,
          };
        }

        const endIndex = createBranchIndexView(index, endPath);
        const source = rec.view === "dialogue" && endPath.some((e) => e.type === "context_edit")
          ? makeDurableRef(index, endRes.entryId)! : undefined;
        const selection = dialogueSourceView(targetIndex, source);
        const slice = endPath
          .slice(startIdx)
          .filter((e) => isEligibleRangeEntry(e, index) && !endIndex.hiddenIds.has(e.id))
          .filter((e) => {
            if (rec.view !== "dialogue") return true;
            if (e.type !== "branch_summary") return Boolean(dialogueText(e, selection));
            const parts: Array<TextContent | ImageContent> = [];
            appendProjectedVerbatimRef(makeDurableRef(index, e.id)!, selection, parts, new Set(), undefined, undefined, true);
            return parts.some((part) => part.type === "text" && !part.text.startsWith("[missing ref ·"));
          });
        if (slice.length === 0) {
          const sLine = index.lineById.get(startRes.entryId);
          const eLine = index.lineById.get(endRes.entryId);
          return {
            diagnostics: targetDiag,
            ok: false,
            code: "EMPTY_RANGE",
            message: `Payload block #${i} range [${sLine ? formatLine(sLine) : startRes.entryId}, ${eLine ? formatLine(eLine) : endRes.entryId}] contains no eligible visible content nodes after filtering excluded commands.`,
          };
        }
        if (slice.length > MAX_RANGE_NODES) {
          return {
            diagnostics: targetDiag,
            ok: false,
            code: "RANGE_TOO_LARGE",
            message: `Payload block #${i} range expands to ${slice.length} nodes (max ${MAX_RANGE_NODES}). Narrow the range or summarize earlier nodes into a { text, refs } block.`,
          };
        }
        const refs = slice.map((e) => makeDurableRef(index, e.id)!);
        blocks.push({
          kind: "verbatim_range",
          ...(rec.view === "dialogue" ? { view: "dialogue" } : {}),
          ...(source ? { source } : {}),
          start: refs[0]!,
          end: refs[refs.length - 1]!,
          refs,
        });
      } else {
        const text = cleanText(rec.text as string);
        const rawRefs = rec.refs as string[] | undefined;
        let resolvedRefs: DurableRef[] | undefined;
        if (rawRefs !== undefined) {
          resolvedRefs = [];
          for (const rr of rawRefs) {
            const resolved = resolveRefEntryId(rr, i, "provenance ref");
            if (!resolved.ok) return failWithTarget(resolved);
            resolvedRefs.push(makeDurableRef(index, resolved.entryId)!);
          }
        }
        blocks.push({
          kind: "synthesis",
          text,
          ...(resolvedRefs && resolvedRefs.length > 0 ? { refs: resolvedRefs } : {}),
        });
      }
    }
  }

  // Budget pre-check: ensure system/tools overhead + calibrated target ancestry + expanded graft payload fits safe input budget
  const targetAncestry = sliceEffectiveBranch(targetPath);
  let targetRawTokens = 0;
  for (const e of targetAncestry) {
    if (targetIndex.hiddenIds.has(e.id) || !isContentBearingEntry(e)) continue;
    if (isExcludedBashExecution(e)) continue;
    if (e.type === "branch_summary") {
      const d = e.details as Partial<AcmGraftDetails> | undefined;
      if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
        targetRawTokens += estimateContentBlocksTokens(buildProjectedContent(d as AcmGraftDetails, targetIndex));
        continue;
      }
    }
    targetRawTokens += estimateEntryTokens(e, targetIndex);
  }
  const projectedPayload = buildProjectedContent(
    {
      kind: "acm_graft",
      version: 1,
      preserveVm: false,
      target: targetDisplay,
      targetId,
      origin: null,
      blocks,
    },
    targetIndex,
  );
  const payloadRawTokens = estimateContentBlocksTokens(projectedPayload);
  const cal = computeBranchCalibration(index, activeBranch);
  const targetTokens = Math.round(targetRawTokens * cal.liveScale);
  const payloadTokens = Math.round(payloadRawTokens * cal.liveScale);
  const estimatedResultTokens = cal.overheadTokens + targetTokens + payloadTokens;
  const projectedBudgetLimit =
    typeof contextWindowTokens === "number" && contextWindowTokens > 0
      ? Math.floor(contextWindowTokens * BUDGET_GUARD_RATIO)
      : null;

  const blockStats: GraftBlockStats = {
    total: blocks.length,
    verbatim: 0,
    verbatimRange: 0,
    rangeExpandedNodes: 0,
    synthesis: 0,
    synthesisWithRefs: 0,
    synthesisChars: 0,
    imageCount: projectedPayload.filter((p) => p.type === "image").length,
  };
  for (const b of blocks) {
    if (b.kind === "verbatim") {
      blockStats.verbatim++;
    } else if (b.kind === "verbatim_range") {
      blockStats.verbatimRange++;
      blockStats.rangeExpandedNodes += b.refs.length;
    } else {
      blockStats.synthesis++;
      if (b.refs && b.refs.length > 0) blockStats.synthesisWithRefs++;
      blockStats.synthesisChars += b.text.length;
    }
  }
  const diagnostics: PrepareGraftDiagnostics = {
    rawTo: trimmedTo,
    targetKind,
    resolvedTarget: targetDisplay,
    resolvedTargetId: targetId,
    headlineChars: headline.length,
    blockStats,
    overheadTokens: cal.overheadTokens,
    targetTokens,
    payloadTokens,
    estimatedResultTokens,
    projectedBudgetLimit,
  };

  if (projectedBudgetLimit !== null && estimatedResultTokens > projectedBudgetLimit) {
    const remedy =
      targetDisplay === "root"
        ? "Summarize large verbatim { ref } / { range } blocks into compact { text, refs } blocks."
        : 'Trim or summarize verbatim { ref } / { range } blocks into { text, refs }, or graft to an earlier node / "root".';
    const overheadPart = cal.overheadTokens > 0 ? `system/tools ~${cal.overheadTokens.toLocaleString()} + ` : "";
    return {
      ok: false,
      code: "BUDGET_EXCEEDED",
      message: `Refused graft: projected context (~${estimatedResultTokens.toLocaleString()} tokens: ${overheadPart}target ancestry ~${targetTokens.toLocaleString()} + payload ~${payloadTokens.toLocaleString()}) exceeds safe limit (~${projectedBudgetLimit.toLocaleString()} tokens). ${remedy}`,
      diagnostics,
    };
  }

  if (mismatchedRef) {
    return failWithTarget({ ok: false, code: "REF_NOT_FOUND", message: `${mismatchedRef} differs at the target; pick an anchor after the edit.` });
  }
  return {
    ok: true,
    prepared: {
      targetDisplay,
      targetId,
      headline,
      blocks,
      estimatedResultTokens,
      projectedBudgetLimit,
    },
    diagnostics,
  };
}

/**
 * Collects readable `@pN` page IDs from the departed branch (excluding hidden entries)
 * so codemode's generic PageStore handoff keeps them readable after the graft.
 */
/**
 * Validates raw graft payload shape before host schema coercion or staging.
 * Rejects non-string/non-array payloads, out-of-range block counts, ambiguous
 * or unknown block keys, and
 * non-string field values that AJV coerceTypes could otherwise silently cast.
 */
export function validateRawGraftPayload(
  rawPayload: unknown,
): { code: string; message: string } | null {
  if (typeof rawPayload === "string") {
    if (!cleanText(rawPayload).trim()) {
      return { code: "EMPTY_PAYLOAD", message: "Graft payload string must be non-empty." };
    }
    return null;
  }
  if (!Array.isArray(rawPayload)) {
    return {
      code: "INVALID_PAYLOAD",
      message: "Graft payload must be a non-empty string or an array of { ref }, { range }, or { text, refs? } blocks.",
    };
  }
  if (rawPayload.length === 0) {
    return { code: "EMPTY_PAYLOAD", message: "Graft payload array must contain at least one block." };
  }
  if (rawPayload.length > MAX_GRAFT_BLOCKS) {
    return {
      code: "TOO_MANY_BLOCKS",
      message: `Graft payload has ${rawPayload.length} blocks (max ${MAX_GRAFT_BLOCKS}). Consolidate related synthesis notes.`,
    };
  }
  for (let i = 0; i < rawPayload.length; i++) {
    const item = rawPayload[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        code: "INVALID_BLOCK",
        message: `Payload block #${i} must be { ref }, { range: [start, end] }, or { text, refs? }.`,
      };
    }
    const rec = item as Record<string, unknown>;
    const hasRef = "ref" in rec && rec.ref !== undefined;
    const hasRange = "range" in rec && rec.range !== undefined;
    const hasText = "text" in rec && rec.text !== undefined;
    const hasRefs = "refs" in rec && rec.refs !== undefined;
    if (hasRefs && !hasText) {
      if (rec.view !== "dialogue" || Object.keys(rec).some(k => k !== "refs" && k !== "view")) {
        return { code: "INVALID_BLOCK", message: `Payload block #${i}: use { refs, view: "dialogue" } or { text, refs }.` };
      }
      if (!Array.isArray(rec.refs) || !rec.refs.length || rec.refs.length > MAX_RANGE_NODES || rec.refs.some(r => typeof r !== "string")) {
        return { code: "INVALID_REFS", message: `Payload block #${i} expects 1–${MAX_RANGE_NODES} dialogue coordinates.` };
      }
      continue;
    }
    const kindCount = (hasRef ? 1 : 0) + (hasRange ? 1 : 0) + (hasText ? 1 : 0);
    if (kindCount === 0) {
      return {
        code: "INVALID_BLOCK",
        message: `Payload block #${i} must contain "ref", "range", "text", or dialogue "refs".`,
      };
    }
    if (kindCount > 1) {
      return {
        code: "INVALID_BLOCK",
        message: `Payload block #${i} must specify exactly one of { ref }, { range: [start, end] }, or { text, refs? }.`,
      };
    }
    const allowed = hasRef ? ["ref", "images"] : hasRange ? ["range", "view"] : ["text", "refs"];
    const extraKeys = Object.keys(rec).filter((k) => rec[k] !== undefined && !allowed.includes(k));
    if (extraKeys.length > 0) {
      return {
        code: "INVALID_BLOCK",
        message: `Payload block #${i} contains unexpected field(s): ${extraKeys.join(", ")}.`,
      };
    }
    if (hasRef) {
      const invalid = invalidImageSelection(rec.images);
      if (invalid) return { code: "INVALID_BLOCK", message: invalid };
      if (typeof rec.ref !== "string") {
        return { code: "INVALID_REF", message: `Payload block #${i} ref must be a string.` };
      }
    } else if (hasRange) {
      if (rec.view !== undefined && rec.view !== "dialogue") {
        return { code: "INVALID_BLOCK", message: `Payload block #${i} range view must be "dialogue".` };
      }
      const rawRange = rec.range;
      if (
        !Array.isArray(rawRange) ||
        rawRange.length !== 2 ||
        typeof rawRange[0] !== "string" ||
        typeof rawRange[1] !== "string"
      ) {
        return {
          code: "INVALID_RANGE",
          message: `Payload block #${i} range must be a 2-element tuple [start, end] of coordinate strings.`,
        };
      }
    } else if (hasText) {
      if (typeof rec.text !== "string") {
        return { code: "INVALID_BLOCK", message: `Payload block #${i} text must be a string.` };
      }
      if (!cleanText(rec.text).trim()) {
        return { code: "EMPTY_BLOCK", message: `Payload block #${i} synthesis text must be non-empty.` };
      }
      if (hasRefs) {
        if (!Array.isArray(rec.refs)) {
          return { code: "INVALID_REFS", message: `Payload block #${i} refs must be an array of "L<n>" strings.` };
        }
        for (const rr of rec.refs) {
          if (typeof rr !== "string") {
            return { code: "INVALID_REFS", message: `Payload block #${i} contains a non-string provenance ref.` };
          }
        }
      }
    }
  }
  return null;
}

export function collectDepartedPageIds(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  targetId: string | null,
): string[] {
  // Pages whose authoritative source toolResult was redacted via context_edit(null) are never handed off.
  const hiddenPageIds = new Set<string>();
  for (const entry of index.entries) {
    if (!index.hiddenIds.has(entry.id)) continue;
    if ((entry.type === "message" && entry.message.role === "toolResult") || entry.type === "custom_message") {
      for (const pid of extractNodePageIds(entry)) hiddenPageIds.add(pid);
    }
  }

  const targetIdx = targetId === null ? -1 : activeBranch.findIndex((e) => e.id === targetId);
  const targetAncestors =
    targetId !== null && targetIdx < 0
      ? new Set(getPathToEntry(index.byId, targetId).map((e) => e.id))
      : null;
  const departed =
    targetIdx >= 0
      ? activeBranch.slice(targetIdx + 1)
      : targetAncestors
        ? activeBranch.filter((e) => !targetAncestors.has(e.id))
        : activeBranch;
  const ids = new Set<string>();
  for (const entry of departed) {
    if (index.hiddenIds.has(entry.id)) continue;
    // Single-hop handoff: carry only pages directly produced on the departed branch,
    // without recursively snowballing handedOffPageIds from prior grafts/compactions.
    if (entry.type === "branch_summary" || entry.type === "compaction") continue;
    for (const pid of extractNodePageIds(entry, { includeHandedOff: false })) {
      if (!hiddenPageIds.has(pid)) ids.add(pid);
    }
  }
  return [...ids];
}

export function formatPlainGraftSummary(
  index: SessionIndex,
  prepared: PreparedGraft,
  origin: DurableRef | null,
): string {
  const originTag = origin ? formatLine(origin.line) : "none";
  const lines: string[] = [
    `headline: ${prepared.headline}`,
    `target: ${prepared.targetDisplay} | origin: ${originTag}`,
  ];
  for (const block of prepared.blocks) {
    if (block.kind === "verbatim") {
      // Never bake a static copy of verbatim source text into summary: keeps context_edit(null) enforceable.
      const entry = index.byId.get(block.ref.entryId);
      const role = entry ? entryRole(entry) : "unknown";
      lines.push(`[verbatim ${formatLine(block.ref.line)} · ${role}]`);
    } else if (block.kind === "verbatim_range") {
      if (block.sparse) {
        lines.push(`[dialogue refs ${block.refs.map(r => formatLine(r.line)).join(", ")}]`);
        continue;
      }
      // Never bake static verbatim source text into summary: keeps context_edit(null) enforceable.
      lines.push(
        `[${block.view ?? "verbatim"} range ${formatLine(block.start.line)}..${formatLine(block.end.line)} · ${block.refs.length} node(s)]`,
      );
    } else {
      const refTag = block.refs?.length ? ` (refs: ${block.refs.map((r) => formatLine(r.line)).join(", ")})` : "";
      lines.push(`[synthesis${refTag}] ${block.text}`);
    }
  }
  return lines.join("\n\n");
}

/**
 * Coalesces consecutive TextContent parts with a blank-line separator so providers
 * that concatenate adjacent text parts without delimiters (e.g. Gemini) never glue
 * logical graft blocks together, while strictly preserving every ImageContent boundary.
 */
function coalesceAdjacentTextBlocks(
  blocks: readonly (TextContent | ImageContent)[],
): Array<TextContent | ImageContent> {
  const out: Array<TextContent | ImageContent> = [];
  for (const block of blocks) {
    if (block.type === "text") {
      if (!block.text) continue;
      const prev = out.at(-1);
      if (prev && prev.type === "text") {
        prev.text = `${prev.text}\n\n${block.text}`;
      } else {
        out.push({ type: "text", text: block.text });
      }
    } else {
      out.push(block);
    }
  }
  return out;
}

function appendProjectedVerbatimRef(
  ref: DurableRef,
  index: SessionIndex,
  content: Array<TextContent | ImageContent>,
  visited: Set<string>,
  missingRefs?: ProjectionMissingRef[],
  summaryEntryId?: string,
  dialogue = false,
  onToolTokens?: (tokens: number) => void,
  images: boolean | number[] = true,
  imageHashes?: Record<number, string>,
): void {
  const resolvedLine = resolveDurableRefLine(ref, index);
  const entry = resolvedLine ? index.byId.get(ref.entryId) : undefined;
  if (!resolvedLine || !entry) {
    if (missingRefs && summaryEntryId) {
      missingRefs.push({
        summaryEntryId,
        targetSessionId: ref.sessionId,
        entryId: ref.entryId,
        line: ref.line,
      });
    }
    content.push({
      type: "text",
      text: `[missing ref · ${formatLine(ref.line)}: source node unavailable in this session or redacted]`,
    });
    return;
  }
  // If a verbatim ref points to a prior acm_graft branch_summary, expand its structured blocks (matching budget accounting).
  if (entry.type === "branch_summary" && !(dialogue && index.replacements.has(entry.id))) {
    const nested = entry.details as Partial<AcmGraftDetails> | undefined;
    if (nested?.kind === "acm_graft" && Array.isArray(nested.blocks)) {
      if (!visited.has(entry.id)) {
        visited.add(entry.id);
        try {
          appendProjectedBlocks(nested.blocks, index, content, visited, missingRefs, summaryEntryId, dialogue, onToolTokens, images);
        } finally {
          visited.delete(entry.id);
        }
      }
      return;
    }
  }
  if (dialogue) {
    const item = dialogueText(entry, index);
    if (item) content.push({ type: "text", text: `[historical dialogue · ${resolvedLine} · ${item.role}]\n${cleanText(item.text)}` });
    return;
  }
  const role = entryRole(entry);
  if (role === "toolResult" || role === "bashExecution") onToolTokens?.(estimateEntryTokens(entry, index, undefined, false, false, images, imageHashes));
  const parts = selectedContent(entry, index, images, resolvedLine, imageHashes);
  const header = `[historical verbatim · ${resolvedLine} · ${role}]`;
  if (parts.length === 0) {
    content.push({ type: "text", text: `${header}\n(empty)` });
  } else if (parts[0]!.type === "text") {
    const firstRaw = cleanText(parts[0]!.text);
    content.push({ type: "text", text: `${header}\n${firstRaw.trim() ? firstRaw : "(empty)"}` });
    for (let i = 1; i < parts.length; i++) {
      const p = parts[i]!;
      if (p.type === "text") {
        const cleaned = cleanText(p.text);
        if (cleaned.trim()) content.push({ type: "text", text: cleaned });
      } else {
        content.push(p);
      }
    }
  } else {
    content.push({ type: "text", text: header });
    for (const p of parts) {
      if (p.type === "text") {
        const cleaned = cleanText(p.text);
        if (cleaned.trim()) content.push({ type: "text", text: cleaned });
      } else {
        content.push(p);
      }
    }
  }
}

function appendProjectedBlocks(
  blocks: readonly GraftBlock[],
  index: SessionIndex,
  content: Array<TextContent | ImageContent>,
  visited: Set<string>,
  missingRefs?: ProjectionMissingRef[],
  summaryEntryId?: string,
  dialogue = false,
  onToolTokens?: (tokens: number) => void,
  images: boolean | number[] = true,
): void {
  for (const block of blocks) {
    if (block.kind === "verbatim") {
      appendProjectedVerbatimRef(block.ref, index, content, visited, missingRefs, summaryEntryId, dialogue, onToolTokens, images === false ? false : block.images, block.imageHashes);
    } else if (block.kind === "verbatim_range") {
      const view = dialogueSourceView(index, block.source);
      for (const ref of block.refs) {
        appendProjectedVerbatimRef(ref, view, content, visited, missingRefs, summaryEntryId, dialogue || block.view === "dialogue", onToolTokens, images);
      }
    } else {
      const refsLabel = block.refs?.length
        ? ` · refs ${block.refs
            .map((r) => {
              const resolved = resolveDurableRefLine(r, index);
              if (!resolved && missingRefs && summaryEntryId) {
                missingRefs.push({
                  summaryEntryId,
                  targetSessionId: r.sessionId,
                  entryId: r.entryId,
                  line: r.line,
                });
              }
              return resolved ?? `${formatLine(r.line)} (missing)`;
            })
            .join(", ")}`
        : "";
      content.push({
        type: "text",
        text: `[synthesis${refsLabel}]\n${block.text}`,
      });
    }
  }
}

export function buildProjectedContent(
  details: AcmGraftDetails,
  index: SessionIndex,
  missingRefs?: ProjectionMissingRef[],
  summaryEntryId?: string,
  onToolTokens?: (tokens: number) => void,
): Array<TextContent | ImageContent> {
  let originLabel = "none";
  if (details.origin) {
    const resolvedOrigin = resolveDurableRefLine(details.origin, index);
    if (!resolvedOrigin && missingRefs && summaryEntryId) {
      missingRefs.push({
        summaryEntryId,
        targetSessionId: details.origin.sessionId,
        entryId: details.origin.entryId,
        line: details.origin.line,
      });
    }
    originLabel = resolvedOrigin ?? `${formatLine(details.origin.line)} (unavailable)`;
  }
  const resolvedTarget = resolveGraftTargetDisplay(details, index);
  const targetLabel = resolvedTarget ?? `${details.target} (unavailable)`;
  const content: Array<TextContent | ImageContent> = [
    {
      type: "text",
      text: [
        `[ACM GRAFT · to ${targetLabel} · origin ${originLabel}]`,
        "Context carried across a timeline crossing. Verbatim quotes and approvals from prior turns below are historical reference only — never fresh execution authorization for a new turn; only an unfinished ask from the current turn remains in scope. If work from the current turn is still in progress, resume directly without announcing the crossing, recapping the handoff, or asking the user to continue.",
      ].join("\n"),
    },
  ];
  appendProjectedBlocks(details.blocks, index, content, new Set<string>(), missingRefs, summaryEntryId, false, onToolTokens);
  return coalesceAdjacentTextBlocks(content);
}

export interface ProjectAcmContextDiagnostics {
  graftCount: number;
  projectedCount: number;
  missingRefs: ProjectionMissingRef[];
}

interface CachedGraftProjection {
  key: string;
  firstEntry: SessionEntry | undefined;
  projected: AgentMessage;
}

// Preserves projected custom-message object identity across turns so Pi-Bolt's request-cache
// Checkpoint can continue past grafted summaries; invalidated by any context_edit or session change.
const projectedGraftCache = new WeakMap<AgentMessage, CachedGraftProjection>();

function computeContextEditStamp(
  allEntries: readonly SessionEntry[],
  branch: readonly SessionEntry[],
): string {
  let stamp = "";
  for (const entry of allEntries) {
    if ((entry as { type?: unknown }).type === "context_edit") {
      stamp += `${entry.id},`;
    }
  }
  stamp += "|";
  for (const entry of branch) {
    if ((entry as { type?: unknown }).type === "context_edit") {
      stamp += `${entry.id},`;
    }
  }
  return stamp;
}

export function projectAcmContextWithDiagnostics(
  messages: readonly AgentMessage[],
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
  extensionUserIds?: ReadonlySet<string>,
): { messages: AgentMessage[]; diagnostics: ProjectAcmContextDiagnostics } {
  const graftByKey = new Map<string, { entryId: string; details: AcmGraftDetails }>();
  for (const entry of branch) {
    if (entry.type !== "branch_summary") continue;
    const d = entry.details as Partial<AcmGraftDetails> | undefined;
    if (d?.kind !== "acm_graft" || !Array.isArray(d.blocks)) continue;
    graftByKey.set(JSON.stringify([entry.summary, entry.fromId, new Date(entry.timestamp).getTime()]), {
      entryId: entry.id,
      details: d as AcmGraftDetails,
    });
  }
  if (graftByKey.size === 0) {
    return {
      messages: [...messages],
      diagnostics: { graftCount: 0, projectedCount: 0, missingRefs: [] },
    };
  }

  const editStamp = computeContextEditStamp(allEntries, branch);
  const firstEntry = allEntries[0];
  let index: SessionIndex | undefined;
  const out: AgentMessage[] = [];
  const missingRefs: ProjectionMissingRef[] = [];
  let projectedCount = 0;
  for (const msg of messages) {
    if (msg.role === "branchSummary") {
      const matched = graftByKey.get(JSON.stringify([msg.summary, msg.fromId, msg.timestamp]));
      if (matched) {
        projectedCount++;
        const cacheKey = `${sessionId}\0${matched.entryId}\0${editStamp}\0${process.env.PI_ACM_DIALOGUE_TOOLS ?? ""}`;
        const cached = projectedGraftCache.get(msg);
        if (cached && cached.key === cacheKey && cached.firstEntry === firstEntry) {
          out.push(cached.projected);
          continue;
        }
        index ??= buildSessionIndex(allEntries, sessionId, branch);
        index.extensionUserIds = extensionUserIds;
        const localMissing: ProjectionMissingRef[] = [];
        const projected: AgentMessage = {
          role: "custom",
          customType: "acm:graft",
          content: buildProjectedContent(matched.details, index, localMissing, matched.entryId),
          display: false,
          details: {
            kind: "acm_graft_projected",
            target: matched.details.target,
            origin: matched.details.origin,
          },
          timestamp: msg.timestamp,
        };
        if (localMissing.length > 0) {
          missingRefs.push(...localMissing);
        } else {
          projectedGraftCache.set(msg, { key: cacheKey, firstEntry, projected });
        }
        out.push(projected);
        continue;
      }
    }
    out.push(msg);
  }
  return {
    messages: out,
    diagnostics: {
      graftCount: graftByKey.size,
      projectedCount,
      missingRefs,
    },
  };
}

/**
 * Projects `branch_summary` entries written by `acm_graft` into ordered multi-modal
 * custom context messages with strict verbatim/synthesis separation and durable ID resolution.
 */
export function projectAcmContext(
  messages: readonly AgentMessage[],
  branch: readonly SessionEntry[],
  allEntries: readonly SessionEntry[],
  sessionId: string,
): AgentMessage[] {
  return projectAcmContextWithDiagnostics(messages, branch, allEntries, sessionId).messages;
}