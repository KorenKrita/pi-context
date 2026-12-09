import type { ClassifierAnswer, ClassifierQuestion, JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  createBranchIndexView,
  entryRole,
  extractNodeText,
  formatLine,
  getPathToEntry,
  isContentBearingEntry,
  previewText,
  resolveDurableRefLine,
  sliceEffectiveBranch,
  type DurableRef,
  type SessionIndex,
} from "./coords.js";
import {
  buildDepartedHeadlineMaps,
  extractGraftSummaryPreview,
  extractVisibleToolResultText,
  isGraftOnlyAssistantEntry,
  isGraftStagedToolResult,
  resolveBranchHeadline,
  type AcmGraftDetails,
} from "./graft.js";
import { isExcludedBashExecution, type ArchiveHint, type ArchiveHintTag } from "./telemetry.js";

export type { ArchiveHint, ArchiveHintTag };

export interface ArchiveHintsConfig {
  /** Enable L1 archive terrain reminders via Pi's classifier registry (default true). */
  enabled?: boolean;
  /** Classifier provider id under Pi's modelRegistry (default "typesafe"). */
  provider?: string;
  /** Classifier model id under Pi's modelRegistry (default "jev-latest"). */
  model?: string;
  /** Positive-facet probability threshold for standard models such as jev-* / gemini-* (default 0.65). */
  threshold?: number;
  /** Calibrated threshold when served by Azure Decision 1.0 (microsoft-decision-1, default 0.80). */
  azureThreshold?: number;
  /** Shared timeout budget in ms across failover (default 2500). */
  timeoutMs?: number;
  /** Max archive hints surfaced in <acm_view> (default 2). */
  maxHints?: number;
  /** Max archived branches sent to the classifier in a single pass (default 6). */
  maxCandidates?: number;
}

export const DEFAULT_ARCHIVE_HINTS_CONFIG: Required<ArchiveHintsConfig> = {
  enabled: true,
  provider: "typesafe",
  model: "jev-latest",
  threshold: 0.65,
  azureThreshold: 0.80,
  timeoutMs: 2500,
  maxHints: 2,
  maxCandidates: 6,
};

export interface ArchiveCandidate {
  tip: string;
  tipLine: number;
  headline?: string;
  displayLabel: string;
  synthesis: string[];
  recentExcerpts: string[];
}

interface ClassifierResponseMeta {
  status?: number;
  headers?: Record<string, string>;
}

interface ClassifierRegistryLike {
  findOfType?: (type: "classifier", provider: string, id: string) => unknown;
  classify?: (
    model: unknown,
    context: { state: JsonObject; questions: Record<string, ClassifierQuestion> },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onResponse?: (response: ClassifierResponseMeta, model: unknown) => void | Promise<void>;
    },
  ) => Promise<{
    stopReason?: string;
    model?: string;
    answers?: Record<string, ClassifierAnswer | undefined>;
  }>;
}

const MAX_STATE_CHARS = 18_000;
const USER_ASK_MAX_CHARS = 2_000;
const ACTIVE_SUMMARY_MAX_CHARS = 3_000;
const SYNTHESIS_ITEM_MAX_CHARS = 600;
const EXCERPT_ITEM_MAX_CHARS = 360;
const GENERIC_REJECT_THRESHOLD = 0.60;
const CARRIED_REJECT_THRESHOLD = 0.60;

export function normalizePromptKey(raw: string): string {
  return cleanText(raw).replace(/\s+/g, " ").trim();
}

function clipText(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractSynthesisBlocks(entry: SessionEntry, replacements: ReadonlyMap<string, unknown>): string[] {
  if (entry.type !== "branch_summary") return [];
  if (replacements.has(entry.id)) {
    const replaced = clipText(extractNodeText(entry, replacements), SYNTHESIS_ITEM_MAX_CHARS);
    return replaced ? [replaced] : [];
  }
  const d = entry.details as Partial<AcmGraftDetails> | undefined;
  if (d?.kind !== "acm_graft" || !Array.isArray(d.blocks)) {
    const plain = clipText(extractNodeText(entry, replacements), SYNTHESIS_ITEM_MAX_CHARS);
    return plain ? [plain] : [];
  }
  const out: string[] = [];
  for (const block of d.blocks) {
    if (block && block.kind === "synthesis" && typeof block.text === "string") {
      const t = clipText(block.text, SYNTHESIS_ITEM_MAX_CHARS);
      if (t) out.push(t);
    }
  }
  return out;
}

/**
 * Builds a concise, redaction-safe summary of what is already present on the active branch
 * so the classifier can detect when an archived branch's content is already carried.
 */
export function buildActiveBranchSummary(index: SessionIndex, activeBranch: readonly SessionEntry[]): string {
  const effective = sliceEffectiveBranch(activeBranch);
  const parts: string[] = [];
  let used = 0;

  const pushPart = (line: string) => {
    if (!line) return;
    if (used + line.length + 1 > ACTIVE_SUMMARY_MAX_CHARS) {
      const rem = ACTIVE_SUMMARY_MAX_CHARS - used - 1;
      if (rem >= 40) {
        parts.push(clipText(line, rem));
        used = ACTIVE_SUMMARY_MAX_CHARS;
      }
      return;
    }
    parts.push(line);
    used += line.length + 1;
  };

  const activeGraftBudget = Math.floor(ACTIVE_SUMMARY_MAX_CHARS * 0.65);
  const seenCarried = new Set<string>();
  const appendCarriedRef = (ref: DurableRef) => {
    if (used >= activeGraftBudget) return;
    const resolvedLine = resolveDurableRefLine(ref, index);
    if (!resolvedLine || seenCarried.has(ref.entryId) || index.hiddenIds.has(ref.entryId)) return;
    seenCarried.add(ref.entryId);
    const src = index.byId.get(ref.entryId);
    if (!src) return;
    const text = clipText(extractNodeText(src, index.replacements), EXCERPT_ITEM_MAX_CHARS);
    if (text) pushPart(`[active carried ${resolvedLine}] ${text}`);
  };

  // First include non-hidden graft headlines, synthesis blocks, and carried verbatim refs on the active branch (newest first).
  for (let i = effective.length - 1; i >= 0 && used < activeGraftBudget; i--) {
    const e = effective[i]!;
    if (index.hiddenIds.has(e.id) || e.type !== "branch_summary") continue;
    const h = extractGraftSummaryPreview(e, index.replacements);
    if (h) pushPart(`[active graft] ${clipText(h, 200)}`);
    for (const syn of extractSynthesisBlocks(e, index.replacements)) {
      pushPart(`[active synthesis] ${syn}`);
    }
    if (!index.replacements.has(e.id)) {
      const d = e.details as Partial<AcmGraftDetails> | undefined;
      if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
        for (const b of d.blocks) {
          if (used >= activeGraftBudget) break;
          if (b.kind === "verbatim") {
            appendCarriedRef(b.ref);
          } else if (b.kind === "verbatim_range") {
            for (const r of b.refs) appendCarriedRef(r);
          }
        }
      }
    }
  }

  // Then include the latest 3 non-hidden user/assistant messages on the active branch.
  const recent: string[] = [];
  for (let i = effective.length - 1; i >= 0 && recent.length < 3; i--) {
    const e = effective[i]!;
    if (index.hiddenIds.has(e.id) || !isContentBearingEntry(e)) continue;
    if (isExcludedBashExecution(e) || isGraftStagedToolResult(e, index.replacements) || isGraftOnlyAssistantEntry(e, index.replacements)) {
      continue;
    }
    const role = entryRole(e);
    if (role !== "user" && role !== "assistant") continue;
    const text = clipText(extractNodeText(e, index.replacements), EXCERPT_ITEM_MAX_CHARS);
    if (text) recent.unshift(`${role}: ${text}`);
  }
  for (const r of recent) pushPart(r);

  return parts.join("\n");
}

/**
 * Extracts redaction-safe archived branch candidates using `buildSessionIndex` and
 * per-branch `createBranchIndexView` so `context_edit(null)` entries and hidden
 * summary headlines are never sent to external classifier APIs.
 */
export function buildArchiveCandidates(
  allEntries: readonly SessionEntry[],
  activeBranch: readonly SessionEntry[],
  sessionId: string,
  activeLeafId: string | null,
  maxCandidates = DEFAULT_ARCHIVE_HINTS_CONFIG.maxCandidates,
): { index: SessionIndex; candidates: ArchiveCandidate[] } {
  const index = buildSessionIndex(allEntries, sessionId, activeBranch);
  const activeSet = new Set(activeBranch.map((e) => e.id));
  const archivedTips: Array<{ entry: SessionEntry; line: number }> = [];

  for (const entry of index.entries) {
    const kids = index.childrenByParent.get(entry.id);
    if (kids && kids.length > 0) continue;
    if (entry.id === activeLeafId || activeSet.has(entry.id)) continue;
    const line = index.lineById.get(entry.id);
    if (line !== undefined) archivedTips.push({ entry, line });
  }

  if (archivedTips.length === 0) {
    return { index, candidates: [] };
  }

  archivedTips.sort((a, b) => b.line - a.line);
  const headlineMaps = buildDepartedHeadlineMaps(index);
  const candidates: ArchiveCandidate[] = [];

  for (const { entry: tip, line: tipLine } of archivedTips) {
    if (candidates.length >= maxCandidates) break;
    const path = getPathToEntry(index.byId, tip.id);
    const branchIndex = createBranchIndexView(index, path);
    const effective = sliceEffectiveBranch(path);

    let forkIdx = -1;
    for (let i = path.length - 2; i >= 0; i--) {
      const kids = index.childrenByParent.get(path[i]!.id);
      if (kids && kids.length > 1) {
        forkIdx = i;
        break;
      }
    }

    const tipHidden = branchIndex.hiddenIds.has(tip.id);
    const headline = tipHidden ? undefined : resolveBranchHeadline(path, forkIdx, headlineMaps);

    const exclusiveIds = new Set(path.slice(Math.max(0, forkIdx + 1)).map((e) => e.id));

    // Collect non-hidden synthesis blocks from this branch's exclusive tail (newest first, max 2).
    const synthesis: string[] = [];
    for (let i = effective.length - 1; i >= 0 && synthesis.length < 2; i--) {
      const e = effective[i]!;
      if (!exclusiveIds.has(e.id)) continue;
      if (branchIndex.hiddenIds.has(e.id) || e.type !== "branch_summary") continue;
      for (const syn of extractSynthesisBlocks(e, branchIndex.replacements)) {
        if (synthesis.length < 2) synthesis.push(syn);
      }
    }

    // Collect recent excerpts strictly from this branch's exclusive tail (skipping hidden/graft-noise entries).
    const recentExcerpts: string[] = [];
    let fallbackPreview = "";

    for (let i = effective.length - 1; i >= 0; i--) {
      const cand = effective[i]!;
      if (!exclusiveIds.has(cand.id)) continue;
      if (branchIndex.hiddenIds.has(cand.id) || !isContentBearingEntry(cand)) continue;
      if (isExcludedBashExecution(cand)) continue;
      if (isGraftStagedToolResult(cand, branchIndex.replacements)) continue;
      if (isGraftOnlyAssistantEntry(cand, branchIndex.replacements)) continue;

      const graftPrev = extractGraftSummaryPreview(cand, branchIndex.replacements);
      const rawText =
        graftPrev ??
        (cand.type === "message" && cand.message.role === "toolResult"
          ? extractVisibleToolResultText(cand, branchIndex.replacements)
          : extractNodeText(cand, branchIndex.replacements));
      const clipped = clipText(rawText, EXCERPT_ITEM_MAX_CHARS);
      if (!clipped) continue;

      if (!fallbackPreview) fallbackPreview = clipped;
      if (recentExcerpts.length < 3) {
        recentExcerpts.unshift(`${entryRole(cand)}: ${clipped}`);
      }
      if (fallbackPreview && recentExcerpts.length >= 3) break;
    }

    // If the entire exclusive tail was redacted (no headline, synthesis, or exclusive excerpts), omit candidate.
    if (!headline && synthesis.length === 0 && recentExcerpts.length === 0) continue;

    const displayLabel = previewText(headline ?? fallbackPreview ?? synthesis[0] ?? "", 72);
    if (!displayLabel) continue;

    candidates.push({
      tip: formatLine(tipLine),
      tipLine,
      ...(headline ? { headline: previewText(headline, 120) } : {}),
      displayLabel,
      synthesis,
      recentExcerpts,
    });
  }

  return { index, candidates };
}

function buildClassifierQuestions(candidates: readonly ArchiveCandidate[]): Record<string, ClassifierQuestion> {
  const questions: Record<string, ClassifierQuestion> = {};
  for (let i = 0; i < candidates.length; i++) {
    const tip = candidates[i]!.tip;
    const p = `b${i}`;
    questions[`${p}_has_binding_constraint`] = {
      type: "bool",
      instructions: `Does archived branch "${tip}" in archived_branches contain a user constraint, refusal, rule, or requirement that still binds or restricts current_user_ask?`,
      criteria: {
        true: "Contains a specific user constraint, prohibition, preference, or requirement that directly applies to current_user_ask",
        false: "No binding constraint relevant to current_user_ask",
      },
    };
    questions[`${p}_has_reusable_fact`] = {
      type: "bool",
      instructions: `Does archived branch "${tip}" in archived_branches contain a concrete verified fact, root cause, file path, measurement, or technical finding directly useful for current_user_ask?`,
      criteria: {
        true: "Contains concrete reusable facts, findings, or verified results needed by current_user_ask",
        false: "No specific reusable fact needed by current_user_ask",
      },
    };
    questions[`${p}_is_resumable_draft`] = {
      type: "bool",
      instructions: `Is archived branch "${tip}" in archived_branches an unfinished plan, draft, or paused workstream that current_user_ask is resuming or continuing?`,
      criteria: {
        true: "current_user_ask is resuming, continuing, or building directly on unfinished work in this archived branch",
        false: "Not a draft or workstream being resumed by current_user_ask",
      },
    };
    questions[`${p}_is_falsified_premise`] = {
      type: "bool",
      instructions: `Does archived branch "${tip}" in archived_branches record a failed approach, disproved hypothesis, or dead end that prevents repeating a mistake on current_user_ask?`,
      criteria: {
        true: "Documents a failed attempt or falsified premise directly relevant to avoiding a mistake on current_user_ask",
        false: "No relevant falsified premise or dead end for current_user_ask",
      },
    };
    questions[`${p}_already_carried_on_active_branch`] = {
      type: "bool",
      instructions: `Is the relevant information from archived branch "${tip}" already carried or represented in active_branch_summary?`,
      criteria: {
        true: "The key decisions, facts, or constraints from this archived branch are already present in active_branch_summary",
        false: "The archived branch contains relevant details missing from active_branch_summary",
      },
    };
    questions[`${p}_generic_keyword_overlap_only`] = {
      type: "bool",
      instructions: `Is any connection between archived branch "${tip}" and current_user_ask merely superficial or generic keyword/topic overlap without actionable value?`,
      criteria: {
        true: "Only shares generic words, repo names, or a broad topic without concrete actionable relevance",
        false: "Has concrete actionable relevance beyond superficial keyword overlap",
      },
    };
  }
  return questions;
}

function readBoolProb(answers: Record<string, ClassifierAnswer | undefined>, key: string): number {
  const ans = answers[key];
  if (ans && ans.type === "bool" && typeof ans.probability === "number" && Number.isFinite(ans.probability)) {
    return ans.probability;
  }
  return 0;
}

export function resolveEffectiveThreshold(
  servedModel: string,
  cfg: Required<Pick<ArchiveHintsConfig, "threshold" | "azureThreshold">>,
): number {
  const normalized = servedModel.trim().toLowerCase();
  if (normalized === "microsoft-decision-1" || normalized === "azure-decision-1") {
    return Math.max(cfg.azureThreshold, cfg.threshold);
  }
  return cfg.threshold;
}

/**
 * Pure gating & ranking logic: applies per-provider calibrated threshold, filters out
 * already-carried and generic-overlap-only branches (with binding-constraint exception),
 * and returns top `maxHints` neutral terrain hints.
 */
export function selectArchiveHints(
  candidates: readonly ArchiveCandidate[],
  answers: Record<string, ClassifierAnswer | undefined>,
  effectiveThreshold: number,
  maxHints = DEFAULT_ARCHIVE_HINTS_CONFIG.maxHints,
): ArchiveHint[] {
  const scored: Array<ArchiveHint & { tipLine: number }> = [];

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i]!;
    const p = `b${i}`;
    const pConstraint = readBoolProb(answers, `${p}_has_binding_constraint`);
    const pFact = readBoolProb(answers, `${p}_has_reusable_fact`);
    const pDraft = readBoolProb(answers, `${p}_is_resumable_draft`);
    const pFalsified = readBoolProb(answers, `${p}_is_falsified_premise`);
    const pCarried = readBoolProb(answers, `${p}_already_carried_on_active_branch`);
    const pGeneric = readBoolProb(answers, `${p}_generic_keyword_overlap_only`);

    if (pCarried >= CARRIED_REJECT_THRESHOLD) continue;

    // Priority order breaks exact ties: constraint > draft > falsified > fact.
    const eligibleFacets: Array<{ tag: ArchiveHintTag; prob: number; priority: number }> =
      pGeneric >= GENERIC_REJECT_THRESHOLD
        ? [{ tag: "constraint", prob: pConstraint, priority: 4 }]
        : [
            { tag: "constraint", prob: pConstraint, priority: 4 },
            { tag: "draft", prob: pDraft, priority: 3 },
            { tag: "falsified", prob: pFalsified, priority: 2 },
            { tag: "fact", prob: pFact, priority: 1 },
          ];

    let best: { tag: ArchiveHintTag; prob: number; priority: number } | null = null;
    for (const facet of eligibleFacets) {
      if (facet.prob < effectiveThreshold) continue;
      if (!best || facet.prob > best.prob || (facet.prob === best.prob && facet.priority > best.priority)) {
        best = facet;
      }
    }
    if (!best) continue;

    scored.push({
      tip: cand.tip,
      tipLine: cand.tipLine,
      tag: best.tag,
      label: cand.displayLabel,
      score: best.prob,
    });
  }

  scored.sort((a, b) => b.score - a.score || b.tipLine - a.tipLine);
  return scored.slice(0, Math.max(0, maxHints)).map(({ tip, tag, label, score }) => ({ tip, tag, label, score }));
}

function fitCandidatesToBudget(
  userAsk: string,
  activeSummary: string,
  candidates: readonly ArchiveCandidate[],
): { state: JsonObject; kept: ArchiveCandidate[] } {
  const baseOverhead = userAsk.length + activeSummary.length + 256;
  let remaining = Math.max(0, MAX_STATE_CHARS - baseOverhead);
  const kept: ArchiveCandidate[] = [];
  const wireBranches: JsonObject[] = [];

  for (const cand of candidates) {
    const wireObj: JsonObject = {
      tip: cand.tip,
      ...(cand.headline ? { headline: cand.headline } : { preview: cand.displayLabel }),
      ...(cand.synthesis.length > 0 ? { synthesis: cand.synthesis } : {}),
      ...(cand.recentExcerpts.length > 0 ? { recent_excerpts: cand.recentExcerpts } : {}),
    };
    let serialized = JSON.stringify(wireObj);
    if (serialized.length > remaining) {
      // Compact fallback: keep only tip + headline/preview + first synthesis item if budget is tight.
      const compactObj: JsonObject = {
        tip: cand.tip,
        ...(cand.headline ? { headline: cand.headline } : { preview: cand.displayLabel }),
        ...(cand.synthesis.length > 0 ? { synthesis: [clipText(cand.synthesis[0]!, 300)] } : {}),
      };
      serialized = JSON.stringify(compactObj);
      if (serialized.length > remaining) break;
      wireBranches.push(compactObj);
    } else {
      wireBranches.push(wireObj);
    }
    kept.push(cand);
    remaining -= serialized.length;
  }

  return {
    kept,
    state: {
      current_user_ask: userAsk,
      active_branch_summary: activeSummary || "(empty active branch)",
      archived_branches: wireBranches,
    },
  };
}

export interface EvaluateArchiveHintsInput {
  allEntries: readonly SessionEntry[];
  activeBranch: readonly SessionEntry[];
  sessionId: string;
  activeLeafId: string | null;
  userPrompt: string;
  ctx: ExtensionContext;
  config: Required<ArchiveHintsConfig>;
}

/**
 * Single-pass L1 archive terrain evaluator. Runs at most one classifier call per user turn
 * when archived branches exist; fails open silently on missing classifier, timeout, or error.
 */
export async function evaluateArchiveHints(input: EvaluateArchiveHintsInput): Promise<ArchiveHint[]> {
  if (!input.config.enabled || input.config.maxHints <= 0 || input.config.timeoutMs <= 0) return [];

  const registry = (input.ctx as { modelRegistry?: unknown }).modelRegistry as ClassifierRegistryLike | undefined;
  if (!registry || typeof registry.findOfType !== "function" || typeof registry.classify !== "function") {
    return [];
  }

  let model: unknown;
  try {
    model = registry.findOfType("classifier", input.config.provider, input.config.model);
  } catch {
    return [];
  }
  if (!model) return [];

  const { index, candidates } = buildArchiveCandidates(
    input.allEntries,
    input.activeBranch,
    input.sessionId,
    input.activeLeafId,
    input.config.maxCandidates,
  );
  if (candidates.length === 0) return [];

  const userAsk = clipText(input.userPrompt, USER_ASK_MAX_CHARS);
  if (!userAsk) return [];

  const activeSummary = buildActiveBranchSummary(index, input.activeBranch);
  const { state, kept } = fitCandidatesToBudget(userAsk, activeSummary, candidates);
  if (kept.length === 0) return [];

  const questions = buildClassifierQuestions(kept);
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let observedUpstreamModel = "";

  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve(null);
    }, input.config.timeoutMs);
  });

  const call = (async () => {
    const res = await registry.classify!(
      model,
      { state, questions },
      {
        signal: ac.signal,
        timeoutMs: input.config.timeoutMs,
        onResponse: (resp) => {
          const headers = resp?.headers;
          if (!headers) return;
          for (const [k, v] of Object.entries(headers)) {
            if (k.toLowerCase() === "x-systemone-upstream-model" && typeof v === "string" && v.trim()) {
              observedUpstreamModel = v.trim();
              break;
            }
          }
        },
      },
    );
    if (!res || res.stopReason !== "stop" || !res.answers) return null;
    const servedModel =
      observedUpstreamModel ||
      (typeof res.model === "string" && res.model.trim() ? res.model.trim() : "") ||
      input.config.model;
    const effectiveThreshold = resolveEffectiveThreshold(servedModel, input.config);
    return selectArchiveHints(kept, res.answers, effectiveThreshold, input.config.maxHints);
  })().catch(() => null);

  try {
    const hints = await Promise.race([call, deadline]);
    return hints ?? [];
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}