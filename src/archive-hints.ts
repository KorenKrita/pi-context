import type { ClassifierAnswer, ClassifierQuestion, JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  collectCarriedUserIdsInGraft,
  createBranchIndexView,
  dialogueSourceView,
  dialogueText,
  entryRole,
  extractNodeEffects,
  extractNodeText,
  findContainingAssistantBatch,
  formatLine,
  getPathToEntry,
  isContentBearingEntry,
  isSyntheticUserPrompt,
  parseLineRef,
  previewText,
  resolveDurableRefLine,
  resolveEntryIndex,
  sliceEffectiveBranch,
  sliceText,
  type DurableRef,
  type SessionIndex,
} from "./coords.js";
import {
  buildDepartedHeadlineMaps,
  extractVisibleToolResultText,
  isGraftOnlyAssistantEntry,
  isGraftStagedToolResult,
  resolveBranchHeadline,
  type AcmGraftDetails,
} from "./graft.js";
import { isExcludedBashExecution, type ArchiveHint } from "./telemetry.js";

export type { ArchiveHint };

export interface ArchiveHintsShadowConfig {
  /** Explicit opt-in for out-of-band keyword-recall shadow evaluation (default false; never injects hints). */
  enabled?: boolean;
  /** Classifier provider id under Pi's modelRegistry (default "typesafe"). */
  provider?: string;
  /** Classifier model id (default "azure-decision-1"). */
  model?: string;
  /** Dual-bool threshold: both `link` and `extra` must reach this score (default 0.7). */
  threshold?: number;
  /** Timeout budget in ms for the background shadow call (default 4000). */
  timeoutMs?: number;
  /** Max archived keyword-matched snippets evaluated per turn (default 1, capped at 3). */
  maxSnippets?: number;
}

export const ARCHIVE_HINTS_SHADOW_PROMPT_VERSION = "kw-2q-v1";

export const DEFAULT_ARCHIVE_HINTS_SHADOW_CONFIG: Required<ArchiveHintsShadowConfig> = {
  enabled: false,
  provider: "typesafe",
  model: "azure-decision-1",
  threshold: 0.7,
  timeoutMs: 4000,
  maxSnippets: 1,
};

export interface ArchiveHintsConfig {
  /** Enable L1 archive terrain reminders via Pi's classifier registry (default true). */
  enabled?: boolean;
  /** Classifier provider id under Pi's modelRegistry (default "typesafe"). */
  provider?: string;
  /** Classifier model id under Pi's modelRegistry (default "jev-latest"). */
  model?: string;
  /** Uniform probability gate across all decision models for the 3 atomic need questions (default 0.65). */
  threshold?: number;
  /** Shared timeout budget in ms across failover (default 4000). */
  timeoutMs?: number;
  /** Max archive hints surfaced in <acm_view> (default 2; 2nd hint only emitted on clear dual-peak split). */
  maxHints?: number;
  /** Safety cap on archived branches included in a single classifier pass (default 60). */
  maxCandidates?: number;
  /** Optional opt-in out-of-band shadow evaluation config (default disabled). */
  shadow?: ArchiveHintsShadowConfig;
}

export const DEFAULT_ARCHIVE_HINTS_CONFIG: Required<Omit<ArchiveHintsConfig, "shadow">> = {
  enabled: true,
  provider: "typesafe",
  model: "jev-latest",
  threshold: 0.65,
  timeoutMs: 4000,
  maxHints: 2,
  maxCandidates: 60,
};

export function resolveArchiveHintsShadowConfig(
  explicit?: ArchiveHintsShadowConfig,
  env: Record<string, string | undefined> = process.env,
): Required<ArchiveHintsShadowConfig> {
  const envEnabled = env.PI_ACM_ARCHIVE_SHADOW === "1";
  const enabled = explicit?.enabled !== undefined ? Boolean(explicit.enabled) : envEnabled;
  const rawThreshold = env.PI_ACM_ARCHIVE_SHADOW_THRESHOLD ? Number(env.PI_ACM_ARCHIVE_SHADOW_THRESHOLD) : NaN;
  const envThreshold = Number.isFinite(rawThreshold) && rawThreshold > 0 && rawThreshold <= 1 ? rawThreshold : undefined;
  const rawTimeout = env.PI_ACM_ARCHIVE_SHADOW_TIMEOUT_MS ? Number(env.PI_ACM_ARCHIVE_SHADOW_TIMEOUT_MS) : NaN;
  const envTimeout = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.floor(rawTimeout) : undefined;
  const maxSnippetsRaw = explicit?.maxSnippets ?? DEFAULT_ARCHIVE_HINTS_SHADOW_CONFIG.maxSnippets;
  const maxSnippets = Math.max(1, Math.min(3, Math.floor(maxSnippetsRaw)));
  return {
    enabled,
    provider: explicit?.provider ?? (env.PI_ACM_ARCHIVE_SHADOW_PROVIDER || DEFAULT_ARCHIVE_HINTS_SHADOW_CONFIG.provider),
    model: explicit?.model ?? (env.PI_ACM_ARCHIVE_SHADOW_MODEL || DEFAULT_ARCHIVE_HINTS_SHADOW_CONFIG.model),
    threshold: explicit?.threshold ?? envThreshold ?? DEFAULT_ARCHIVE_HINTS_SHADOW_CONFIG.threshold,
    timeoutMs: explicit?.timeoutMs ?? envTimeout ?? DEFAULT_ARCHIVE_HINTS_SHADOW_CONFIG.timeoutMs,
    maxSnippets,
  };
}

export type ArchiveBranchStatus = "completed" | "paused_unfinished" | "dead_end_failed";

export interface DepartedBranchMeta {
  status?: ArchiveBranchStatus;
  hasOpenAsk?: boolean;
}

export interface ArchiveCandidate {
  tip: string;
  tipLine: number;
  forkTip?: string;
  semanticKey: string;
  headline?: string;
  displayLabel: string;
  userAsk?: string;
  conclusion?: string;
  touchedPaths: string[];
  errors: string[];
  /** Fallback visible tool-result excerpt used only when a branch has neither userAsk nor conclusion. */
  excerpt?: string;
  /** Optional background-indexed ending status of the departed branch. */
  status?: ArchiveBranchStatus;
  /** Optional background-indexed flag indicating an unfinished or uncarried user ask on this branch. */
  hasOpenAsk?: boolean;
}

interface ClassifierRegistryLike {
  findOfType?: (type: "classifier", provider: string, id: string) => unknown;
  getModelsOfType?: (type: "classifier", provider?: string) => readonly unknown[];
  getApiKeyAndHeaders?: (model: unknown) => Promise<{ ok?: boolean; headers?: Record<string, string> }>;
  classify?: (
    model: unknown,
    context: { state: JsonObject; questions: Record<string, ClassifierQuestion> },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      headers?: Record<string, string>;
    },
  ) => Promise<{
    stopReason?: string;
    model?: string;
    errorMessage?: string;
    answers?: Record<string, ClassifierAnswer | undefined>;
  }>;
}

export const MAX_STATE_CHARS = 72_000;
/**
 * Conservative upper bound on Jev's billed input tokens (base + state + all questions).
 * TypeSafe Jev enforces a 32,736-token per-question limit by default (HTTP 400 without
 * Danger-Zone long-context opt-in), and its billing tokenizer inflates CJK (~1.02 tok/char)
 * and CamelCase code (~0.35-0.42 tok/char). Capping estimated total tokens at 27,000 leaves
 * ~4.5k-6k real-token headroom under 32,736 across CJK and code-heavy sessions.
 */
export const MAX_ESTIMATED_JEV_TOKENS = 27_000;
const JEV_REQUEST_BASE_TOKENS = 259;
const CHOICE_CRITERION_PART_MAX_CHARS = 80;
const CHOICE_INSTRUCTIONS = "Which branch in `archived_branches` is most relevant to `current_user_ask`?";
const BRANCH_PATHS_MAX = 12;

interface L1DetailTier {
  userPromptMax: number;
  activeCarriedMax: number;
  activeCarriedRefsMax: number;
  activeCarriedRefChars: number;
  activeRecentTurnsMax: number;
  activeTurnUserMax: number;
  activeTurnAsstMax: number;
  branchUserAskMax: number;
  branchConclusionMax: number;
  branchExcerptMax: number;
  branchErrorsMax: number;
}

const L1_TIER_RICH: L1DetailTier = {
  userPromptMax: 6_000,
  activeCarriedMax: 4_000,
  activeCarriedRefsMax: 8,
  activeCarriedRefChars: 800,
  activeRecentTurnsMax: 5,
  activeTurnUserMax: 1_000,
  activeTurnAsstMax: 1_500,
  branchUserAskMax: 1_500,
  branchConclusionMax: 2_500,
  branchExcerptMax: 800,
  branchErrorsMax: 5,
};

const L1_TIER_MEDIUM: L1DetailTier = {
  userPromptMax: 4_000,
  activeCarriedMax: 2_400,
  activeCarriedRefsMax: 6,
  activeCarriedRefChars: 500,
  activeRecentTurnsMax: 4,
  activeTurnUserMax: 600,
  activeTurnAsstMax: 800,
  branchUserAskMax: 600,
  branchConclusionMax: 1_000,
  branchExcerptMax: 400,
  branchErrorsMax: 3,
};

const L1_TIER_STANDARD: L1DetailTier = {
  userPromptMax: 2_000,
  activeCarriedMax: 1_200,
  activeCarriedRefsMax: 6,
  activeCarriedRefChars: 320,
  activeRecentTurnsMax: 3,
  activeTurnUserMax: 320,
  activeTurnAsstMax: 240,
  branchUserAskMax: 240,
  branchConclusionMax: 240,
  branchExcerptMax: 240,
  branchErrorsMax: 3,
};
const DUAL_PEAK_SUM_MIN = 0.85;
const DUAL_PEAK_SECOND_MIN = 0.30;

const HOME_DIR_PREFIX_RE = /^\/(?:Users|home)\/[^/]+\//;

export function shortenHomePath(raw: string): string {
  return raw.replace(HOME_DIR_PREFIX_RE, "~/");
}

/**
 * Finds a shared directory prefix across all paths (after collapsing `/Users/<x>/` or `/home/<x>/`
 * to `~/`) only when every path shares at least 2 directory segments and >= 12 chars, and stripping
 * it leaves a non-empty relative path for every entry.
 */
export function extractCommonPathBase(rawPaths: readonly string[]): string {
  const shortened = rawPaths.map(shortenHomePath).filter(Boolean);
  if (shortened.length < 2) return "";
  const unique = [...new Set(shortened)];

  const dirPartsList: string[][] = [];
  for (const p of unique) {
    const slashIdx = p.lastIndexOf("/");
    if (slashIdx <= 0) return "";
    dirPartsList.push(p.slice(0, slashIdx).split("/"));
  }

  const first = dirPartsList[0]!;
  let commonLen = first.length;
  for (let i = 1; i < dirPartsList.length; i++) {
    const cur = dirPartsList[i]!;
    const maxCheck = Math.min(commonLen, cur.length);
    let j = 0;
    while (j < maxCheck && first[j] === cur[j]) j++;
    commonLen = j;
    if (commonLen === 0) return "";
  }

  const sharedSegs = first.slice(0, commonLen);
  const nonEmptySegs = sharedSegs.filter((s) => s.length > 0);
  if (nonEmptySegs.length < 2) return "";

  const base = `${sharedSegs.join("/")}/`;
  if (base.length < 12) return "";
  for (const p of unique) {
    if (!p.startsWith(base) || p.length <= base.length) return "";
  }
  return base;
}

/**
 * Estimates Jev's billing token count for a string (conservative upper bound calibrated against
 * live `jev-1.14.0`: ASCII/CamelCase ~0.40 tok/char, non-ASCII/CJK ~1.20 tok/char).
 */
export function estimateJevTextTokens(text: string): number {
  if (!text) return 0;
  let toks = 0;
  for (let i = 0; i < text.length; i++) {
    toks += text.charCodeAt(i) <= 0x7f ? 0.40 : 1.20;
  }
  return Math.ceil(toks);
}

/**
 * Estimates Jev's billed token count for a structured JSON `state` value, including Jev's
 * per-node JSON framing overhead (root +0, nested container +2, separator +1, key T(k)+3, str T(s)+2).
 */
export function estimateJevStateTokens(val: unknown, isRoot = true): number {
  if (val === null || val === undefined || typeof val === "boolean" || typeof val === "number") {
    return estimateJevTextTokens(String(val)) + 1;
  }
  if (typeof val === "string") {
    return estimateJevTextTokens(val) + 2;
  }
  if (Array.isArray(val)) {
    let toks = isRoot ? 0 : 2;
    if (val.length > 1) toks += val.length - 1;
    for (const item of val) toks += estimateJevStateTokens(item, false);
    return toks;
  }
  if (typeof val === "object") {
    let toks = isRoot ? 0 : 2;
    const entries = Object.entries(val as Record<string, unknown>);
    if (entries.length > 1) toks += entries.length - 1;
    for (const [k, v] of entries) {
      if (v === undefined) continue;
      toks += estimateJevTextTokens(k) + 3 + estimateJevStateTokens(v, false);
    }
    return toks;
  }
  return 0;
}

function estimateJevQuestionTokens(q: ClassifierQuestion): number {
  let toks = 7 + estimateJevTextTokens(q.instructions);
  if (q.type === "choice" && q.criteria) {
    const entries = Object.entries(q.criteria);
    toks += 4;
    let hasDesc = false;
    for (const [k, v] of entries) {
      toks += 5 + estimateJevTextTokens(k);
      if (v) hasDesc = true;
    }
    if (hasDesc) {
      toks += 6;
      for (const [, v] of entries) {
        toks += 5 + estimateJevTextTokens(v);
      }
    }
  } else if (q.type === "bool" && q.criteria) {
    toks += 6;
    if (q.criteria.true) toks += 5 + estimateJevTextTokens(q.criteria.true);
    if (q.criteria.false) toks += 5 + estimateJevTextTokens(q.criteria.false);
  }
  return toks;
}

export function estimateJevRequestTokens(
  state: JsonObject,
  questions: Record<string, ClassifierQuestion>,
): number {
  let toks = JEV_REQUEST_BASE_TOKENS + estimateJevStateTokens(state, true);
  for (const q of Object.values(questions)) {
    toks += estimateJevQuestionTokens(q);
  }
  return toks;
}

const SEMANTIC_KEY_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "before",
  "after",
  "all",
  "files",
  "read",
  "completed",
  "review",
  "audit",
  "shed",
  "prior",
  "dev",
  "server",
]);

export { isSyntheticUserPrompt };

export function normalizePromptKey(raw: string): string {
  return cleanText(raw).replace(/\s+/g, " ").trim();
}

// Split only the host's citation envelope; keep prompt identity and storage intact.
type ProsePart = { text: string; quoted?: boolean };
function citationParts(raw: string): ProsePart[] {
  const plain = [{ text: raw }];
  if (!raw.includes("<assistant_citations>")) return plain;
  const match = /\r?\n\r?\n<assistant_citations>\r?\nThe following (?:citations refer to|excerpts were selected from) earlier assistant responses\.[^\r\n]*\r?\n([\s\S]+)\r?\n<\/assistant_citations>([\s\S]*)$/.exec(raw);
  if (!match) return plain;
  // The SDK may append resize notes and the history renderer adds one placeholder per image.
  const suffix = match[2]!.trim().split(/\r?\n/).filter(Boolean);
  const imageIds = new Set<string>();
  if (suffix[0] === '<t3_context version="1">') {
    const end = suffix.indexOf("</t3_context>");
    if (end < 0) return plain;
    const envelope = suffix.splice(0, end + 1).slice(1, -1).join("\n");
    const image = /<context kind="image" id="([^"\n]+)">\nname: [^\n]+\nmimeType: image\/[^\n]+\nsizeBytes: \d+\nattachmentId: [^\n]+\n<\/context>/g;
    for (const m of envelope.matchAll(image)) imageIds.add(m[1]!);
    if (!imageIds.size || envelope.replace(image, "").trim()) return plain;
  }
  const omitted = "[Image omitted: could not be resized below the inline image size limit.]";
  if (suffix.some(line => line !== omitted && !/^\[image(?:(?: \d+\/\d+ · L\d+)? · [^\]]+ · omitted)?\]$|^\[Image converted from image\/[\w.+-]+ to image\/[\w.+-]+\.\]$|^\[Image: original \d+x\d+, displayed at \d+x\d+\. Multiply coordinates by [\d.]+ to map to original image\.\]$/.test(line))) return plain;
  let rows: unknown;
  try {
    rows = JSON.parse(match[1]!);
  } catch {
    return plain;
  }
  if (!Array.isArray(rows) || !rows.length) return plain;
  const prefix = raw.slice(0, match.index).replace(/\[Image: [^\]\r\n]+; ref=([^\]\r\n]+)\]/g, (marker, id) =>
    imageIds.has(id) ? "" : marker);
  const quotes = new Map<string, ProsePart[]>();
  for (const row of rows) {
    const c = row?.citation;
    const id = row?.id;
    if (typeof id !== "string" || !/^assistant-quote-[1-9]\d*$/.test(id) || quotes.has(id) ||
        !prefix.includes(`[${id}]`) || c?.version !== 1 || typeof c.text !== "string" ||
        (c.comment !== undefined && typeof c.comment !== "string")) return plain;
    quotes.set(id, [{ text: c.comment ?? "" }, { text: c.text, quoted: true }]);
  }
  const parts: ProsePart[] = [];
  let from = 0;
  for (const marker of prefix.matchAll(/\[(assistant-quote-\d+)\]/g)) {
    const value = quotes.get(marker[1]!);
    if (!value) continue;
    parts.push({ text: prefix.slice(from, marker.index) }, ...value);
    quotes.delete(marker[1]!);
    from = marker.index + marker[0].length;
  }
  parts.push({ text: prefix.slice(from) });
  return parts;
}

const QUOTE_PREFIX = "[quoted assistant: ";
function citationProse(raw: string, forTerms = false): string {
  return citationParts(raw).map(p => p.quoted && !forTerms ? `${QUOTE_PREFIX}${p.text}]` : p.text).join("\n");
}

// Determine which original part each cut intersects before adding speaker labels.
function clipProse(raw: string, width: number): string {
  const parts = citationParts(raw);
  if (parts.length === 1) return clipFlex(raw, width);
  const spans: Array<{ start: number; end: number }> = [];
  let text = "";
  for (const part of parts) {
    const body = normalizePromptKey(part.text);
    if (!body) continue;
    if (text) text += " ";
    const start = text.length;
    text += part.quoted ? `${QUOTE_PREFIX}${body}]` : body;
    if (part.quoted) spans.push({ start, end: text.length });
  }
  if (text.length <= width) return text;
  const head = Math.floor((width - 3) / 2);
  const tail = width - 3 - head;
  const first = spans.find(s => s.start < head && s.end > head);
  const last = spans.find(s => s.start < text.length - tail && s.end > text.length - tail);
  const left = first ? sliceText(text, 0, head - 1) + "]" : sliceText(text, 0, head);
  const right = !last ? sliceText(text, -tail) : last.end <= text.length - tail + QUOTE_PREFIX.length
    ? sliceText(text, last.end) : QUOTE_PREFIX + sliceText(text, text.length - tail + QUOTE_PREFIX.length);
  return `${left} … ${right}`;
}

function focusProse(parts: ProsePart[], terms: readonly string[], width: number, minTerms = 1) {
  if (parts.length > 1) {
    const full = parts.map(p => p.quoted ? `${QUOTE_PREFIX}${p.text}]` : p.text).join(" ");
    if (normalizePromptKey(full).length <= width) {
      const hit = focusedPassage(parts.map(p => p.text).join(" "), terms, width);
      return { ...hit, text: normalizePromptKey(full) };
    }
  }
  let best = { score: 0, termCount: 0, text: "" };
  for (const part of parts) {
    const hit = focusedPassage(part.text, terms, part.quoted ? width - QUOTE_PREFIX.length - 1 : width, minTerms);
    if (hit.score > best.score) best = part.quoted ? { ...hit, text: `${QUOTE_PREFIX}${hit.text}]` } : hit;
  }
  return best;
}

// Overlap windows so a cluster across a boundary can outrank a lone early mention.
function focusedPassage(raw: string, terms: readonly string[], width: number, minTerms = 1) {
  const text = cleanText(raw).replace(/\s+/g, " ").trim();
  const stride = Math.floor(width / 3);
  let best = { score: 0, termCount: 0, text: "" };
  for (let offset = 0; offset < text.length; offset += stride) {
    // Score the original window: dropping half a pair first shifts the center bonus.
    const lower = text.slice(offset, offset + width).toLowerCase();
    const middle = lower.slice(stride, 2 * stride);
    let score = 0;
    let termCount = 0;
    for (const term of terms) {
      // Even with 28 terms the center bonus only breaks ties.
      if (!lower.includes(term)) continue;
      termCount++;
      score += Math.min(8, term.length) + (middle.includes(term) ? 0.01 : 0);
    }
    if (termCount >= minTerms && score > best.score) best = { score, termCount, text: sliceText(text, offset, offset + width) };
    if (offset + width >= text.length) break;
  }
  return best;
}

function clipText(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${sliceText(cleaned, 0, Math.max(1, maxChars - 1))}…`;
}

export function clipHeadTail(raw: string, headChars: number, tailChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= headChars + tailChars + 5) return cleaned;
  return `${sliceText(cleaned, 0, headChars)} … ${sliceText(cleaned, -tailChars)}`;
}

export function clipFlex(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 10) return `${sliceText(cleaned, 0, Math.max(1, maxChars - 1))}…`;
  const inner = maxChars - 3;
  const head = Math.floor(inner / 2);
  const tail = inner - head;
  return `${sliceText(cleaned, 0, head)} … ${sliceText(cleaned, -tail)}`;
}

function sliceTailClean(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const rawStart = text.length - Math.max(1, maxChars - 1);
  let start = rawStart;
  const tokenCharRe = /[A-Za-z0-9_.\-`()[\]]/;
  if (start > 0 && tokenCharRe.test(text[start - 1]!) && tokenCharRe.test(text[start]!)) {
    const maxAdvance = Math.min(text.length - 1, start + 32);
    while (start < maxAdvance && tokenCharRe.test(text[start]!)) {
      start++;
    }
    if (start < maxAdvance) {
      while (start < maxAdvance && /\s/.test(text[start]!)) start++;
    } else {
      start = rawStart;
    }
  }
  return `…${sliceText(text, start)}`;
}

function clipTail(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  return sliceTailClean(cleaned, maxChars);
}

function extractTextOnlyContent(content: unknown): string {
  if (typeof content === "string") return cleanText(content).trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; text?: unknown };
    if (p.type === "text" && typeof p.text === "string") {
      const t = cleanText(p.text).trim();
      if (t) parts.push(t);
    }
  }
  return parts.join("\n").trim();
}

/**
 * Extracts visible assistant prose only (never synthetic `[toolCall: ...]` descriptions),
 * respecting `context_edit` replacements without falling back to original content.
 */
function extractAssistantVisibleProse(
  entry: SessionEntry,
  replacements: ReadonlyMap<string, unknown>,
): string {
  if (entry.type !== "message" || entry.message.role !== "assistant") return "";
  if (replacements.has(entry.id)) {
    const rep = replacements.get(entry.id);
    if (typeof rep === "string" || Array.isArray(rep)) return extractTextOnlyContent(rep);
    if (rep && typeof rep === "object") {
      const obj = rep as { content?: unknown; message?: { content?: unknown } };
      if (obj.content !== undefined) return extractTextOnlyContent(obj.content);
      if (obj.message && obj.message.content !== undefined) return extractTextOnlyContent(obj.message.content);
    }
    return "";
  }
  return extractTextOnlyContent((entry.message as { content?: unknown }).content);
}

/**
 * Extracts the terminal substantive conclusion from an assistant reply so opening preambles
 * ("Let me check...") do not crowd out final findings, while keeping concise final conclusions
 * (e.g. short Chinese summary lines).
 */
function extractTailConclusion(raw: string, maxChars: number, accumulateMultiPara = false): string {
  const cleaned = cleanText(raw).trim();
  if (!cleaned) return "";
  const paras = cleaned
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0 && !/^```/.test(p));
  if (paras.length === 0) return clipText(cleaned, maxChars);
  let acc = paras[paras.length - 1]!;
  if (accumulateMultiPara) {
    // Skip opening preamble paragraph when there are >= 2 paragraphs so "Let me inspect..." does not crowd out findings.
    const minIdx = paras.length >= 2 ? 1 : 0;
    for (let i = paras.length - 2; i >= minIdx; i--) {
      const cand = `${paras[i]} | ${acc}`;
      if (cand.length > maxChars) {
        if (i === paras.length - 2 && acc.length < maxChars * 0.5) {
          acc = cand;
        }
        break;
      }
      acc = cand;
    }
  } else if (acc.length < maxChars * 0.5 && paras.length >= 3) {
    acc = `${paras[paras.length - 2]} | ${acc}`;
  }
  return sliceTailClean(acc, maxChars);
}

/**
 * Extracts a clean topic-oriented label from the opening of an assistant reply when neither a
 * departed headline nor a user ask is available, avoiding tail-clipped fragments as display labels.
 */
function extractAssistantLabel(raw: string): string {
  const cleaned = cleanText(raw).trim();
  if (!cleaned) return "";
  const paras = cleaned
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0 && !/^```/.test(p) && !/^[-*_]{3,}$/.test(p));
  if (paras.length === 0) return cleaned.replace(/\s+/g, " ").trim();
  let chosen = paras[0]!;
  if (paras.length >= 2 && chosen.length < 40 && !/^#{1,6}\s/.test(chosen)) {
    chosen = paras[1]!;
  }
  return chosen.replace(/^#{1,6}\s+/, "").trim();
}

function buildSlugFromLabel(label: string, maxChars = 36): string {
  const tokens = cleanText(label).replace(/[`'"()[\]{},:;!?/\\|·—–]/g, " ").match(/[\p{L}\p{N}_.-]+/gu) ?? [];
  const picked: string[] = [];
  for (const tk of tokens) {
    const clean = tk.replace(/^\.+|\.+$/g, "").replace(/[^\p{L}\p{N}_]/gu, "_").toLowerCase();
    if (!clean) continue;
    const isAsciiOnly = /^[\x00-\x7f]+$/.test(clean);
    if (isAsciiOnly && (clean.length < 2 || SEMANTIC_KEY_STOPWORDS.has(clean))) continue;
    if (!picked.includes(clean)) picked.push(clean);
    if (picked.length >= 4) break;
  }
  return sliceText(picked.join("_"), 0, maxChars).replace(/_+$/, "");
}

function makeSemanticKey(tip: string, primaryLabel: string, disambiguator?: string): string {
  const baseSlug = buildSlugFromLabel(primaryLabel, disambiguator ? 20 : 36);
  const extraSlug = disambiguator ? buildSlugFromLabel(disambiguator, 20) : "";
  const parts = [baseSlug, extraSlug].filter((s, idx, arr) => Boolean(s) && arr.indexOf(s) === idx);
  const slug = sliceText(parts.join("_"), 0, 40).replace(/_+$/, "");
  return slug ? `${tip}_${slug}` : tip;
}

/**
 * Pure read-only search/diff probes commonly return non-zero exits (e.g. rg/grep exit 1 for no
 * matches or exit 2 for a regex typo) that do not represent a failed engineering approach.
 * Uses quote-aware scanning so unquoted compound operators (`&&`, `||`, `;`, newline), `cd`
 * prefixes, and truncated command strings are never misclassified as benign probes.
 */
function isBenignSearchCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.endsWith("...") || trimmed.endsWith("…")) return false;

  // Split by unquoted `|`, rejecting unquoted `&&`, `||`, `;`, or newline
  const pipes: string[] = [];
  let segStart = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "\\" && i + 1 < trimmed.length) {
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === ";" || ch === "\n") return false;
    if (ch === "&" && trimmed[i + 1] === "&") return false;
    if (ch === "|") {
      if (trimmed[i + 1] === "|") return false;
      pipes.push(trimmed.slice(segStart, i).trim());
      segStart = i + 1;
    }
  }
  if (inSingle || inDouble) return false;
  pipes.push(trimmed.slice(segStart).trim());
  if (pipes.some((p) => !p)) return false;

  const stripEnv = (seg: string) =>
    seg
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "")
      .replace(/^\/(?:[^\s/]+\/)+(?=\S)/, "")
      .trim();
  const isSearchCmd = (s: string) => /^(?:rg|grep|egrep|fgrep|ag|git\s+grep|fd|fdfind|diff|cmp)\b/.test(s);
  const isFilterCmd = (s: string) =>
    isSearchCmd(s) || /^(?:head|tail|wc|sort|uniq|cut|tr)\b/.test(s);

  const first = stripEnv(pipes[0]!);
  if (!isSearchCmd(first)) return false;
  for (let i = 1; i < pipes.length; i++) {
    if (!isFilterCmd(stripEnv(pipes[i]!))) return false;
  }
  return true;
}

function parsePureStringLiteralArray(body: string): string[] | null {
  const items: string[] = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,]/.test(body[i]!)) i++;
    if (i >= body.length) break;
    const q = body[i]!;
    if (q !== "'" && q !== '"' && q !== "`") return null;
    i++;
    let val = "";
    let closed = false;
    while (i < body.length) {
      const ch = body[i]!;
      if (ch === "\\" && i + 1 < body.length) {
        val += body[i + 1]!;
        i += 2;
        continue;
      }
      if (q === "`" && ch === "$" && body[i + 1] === "{") return null;
      if (ch === q) {
        closed = true;
        i++;
        break;
      }
      if (ch === "\n") return null;
      val += ch;
      i++;
    }
    if (!closed) return null;
    items.push(val);
    while (i < body.length && /\s/.test(body[i]!)) i++;
    if (i < body.length && body[i] !== ",") return null;
    if (i < body.length && body[i] === ",") i++;
  }
  return items.length > 0 ? items : null;
}

function matchesDirectFileOpCallback(tailAfterDot: string): boolean {
  const head =
    /^(?:map|forEach)\s*\(\s*(?:async\s*)?(?:\(\s*([A-Za-z_$][\w$]*)(?:\s*,[^)]*)?\)|([A-Za-z_$][\w$]*))\s*=>\s*(?:\{\s*return\s+)?(?:await\s+)?(?:read(?:\.lines|\.json|\.hex)?|edit|modify|write(?:\.json)?|trash)\s*\(\s*([A-Za-z_$][\w$]*)\b/.exec(
      tailAfterDot,
    );
  if (!head) return false;
  const param = head[1] || head[2];
  const arg = head[3];
  return Boolean(param && arg && param === arg);
}

function extractCodemodeLiteralPaths(code: string, addPath: (p: string) => void): void {
  const fileOpRe =
    /\b(?:read(?:\.lines|\.json|\.hex)?|edit|modify|write(?:\.json|\.bytes|\.base64)?|trash)\s*\(\s*['"`]([^'"`\n]+)['"`]/g;
  let m: RegExpExecArray | null;
  while ((m = fileOpRe.exec(code)) !== null) {
    if (m[1]) addPath(m[1]);
  }
  const pathOptRe = /\bpath\s*:\s*['"`]([^'"`\n]+)['"`]/g;
  while ((m = pathOptRe.exec(code)) !== null) {
    if (m[1] && !m[1].includes("*")) addPath(m[1]);
  }

  // 1. Named literal string arrays directly mapped into file ops (e.g. files.map((f) => read(f, ...)))
  const arrayDeclRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([^\]]*)\]/g;
  while ((m = arrayDeclRe.exec(code)) !== null) {
    const varName = m[1]!;
    const items = parsePureStringLiteralArray(m[2]!);
    if (!items) continue;
    const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const useRe = new RegExp(`\\b${escaped}\\s*\\.\\s*`, "g");
    let um: RegExpExecArray | null;
    while ((um = useRe.exec(code)) !== null) {
      if (matchesDirectFileOpCallback(code.slice(um.index + um[0].length))) {
        for (const item of items) addPath(item);
        break;
      }
    }
  }

  // 2. Inline literal string arrays directly mapped into file ops (e.g. ["a.ts","b.ts"].map(f => read(f)))
  const inlineArrRe = /\[([^\]]*)\]\s*\.\s*/g;
  while ((m = inlineArrRe.exec(code)) !== null) {
    if (!matchesDirectFileOpCallback(code.slice(m.index + m[0].length))) continue;
    const items = parsePureStringLiteralArray(m[1]!);
    if (!items) continue;
    for (const item of items) addPath(item);
  }
}

const GRAFT_CALL_RE = /\b(?:acm\.graft|tools\.acm_graft)\s*\(/;

function slicePreBarrierCodemode(code: string): string {
  const m = GRAFT_CALL_RE.exec(code);
  return m ? code.slice(0, m.index) : code;
}

function extractTouchedPathsAndErrors(
  entries: readonly SessionEntry[],
  hiddenIds: ReadonlySet<string>,
  replacements: ReadonlyMap<string, unknown>,
  maxPaths: number,
  maxErrors: number,
  committedGraftAssistantIds?: ReadonlySet<string>,
): { touchedPaths: string[]; errors: string[] } {
  const paths = new Set<string>();
  const errors: string[] = [];
  const bashCmdByCallId = new Map<string, string>();
  const pushCmdError = (cmdName: string, exitCode: number, errTail?: string) => {
    if (exitCode === 0 || maxErrors <= 0) return;
    if (isBenignSearchCommand(cmdName)) return;
    const displayCmd = cmdName.replace(/\s+/g, " ").trim();
    const tail = errTail ? errTail.trim() : "";
    const msg = clipText(`${displayCmd} (exit=${exitCode})${tail ? `: ${tail}` : ""}`, 120);
    if (errors.length < maxErrors && !errors.includes(msg)) {
      errors.push(msg);
    }
  };

  const addPath = (raw: string) => {
    const cleaned = raw.trim().replace(/^['"`]|['"`]$/g, "");
    if (!cleaned || cleaned.length > 160 || cleaned.includes("\n") || /^https?:\/\//i.test(cleaned)) return;
    paths.add(cleaned);
  };

  for (const e of entries) {
    if (hiddenIds.has(e.id) || replacements.has(e.id)) continue;
    if (isExcludedBashExecution(e)) continue;

    const fx = extractNodeEffects(e);
    if (fx?.writes) {
      for (const w of fx.writes) addPath(w.path);
    }
    if (fx?.commands && maxErrors > 0) {
      for (const c of fx.commands) {
        if (c.exitCode !== undefined && c.exitCode !== null && c.exitCode !== 0) {
          const cmdName = c.command || c.cmd || "cmd";
          pushCmdError(cmdName, c.exitCode, c.errTail);
        }
      }
    }

    if (maxErrors > 0 && e.type === "message" && e.message.role === "bashExecution") {
      const bm = e.message as { command?: unknown; exitCode?: unknown; output?: unknown };
      const exitCode = typeof bm.exitCode === "number" ? bm.exitCode : null;
      if (exitCode !== null && exitCode !== 0) {
        const cmdName = typeof bm.command === "string" && bm.command.trim() ? bm.command.trim() : "bash";
        const outLines =
          typeof bm.output === "string"
            ? cleanText(bm.output)
                .split("\n")
                .map((l) => l.trim())
                .filter(Boolean)
            : [];
        pushCmdError(cmdName, exitCode, outLines.at(-1));
      }
    }

    if (maxErrors > 0 && e.type === "message" && e.message.role === "toolResult") {
      const tr = e.message as {
        toolName?: unknown;
        toolCallId?: unknown;
        isError?: unknown;
        details?: { exitCode?: unknown };
      };
      if (tr.toolName === "bash") {
        // Respect host toolResult status: successful receipts (isError === false) are never
        // classified as failed attempts even if their stdout contains literal "Command exited with code N".
        if (tr.isError === false) continue;
        const detailsExit = typeof tr.details?.exitCode === "number" ? tr.details.exitCode : null;
        if (tr.isError !== true && (detailsExit === null || detailsExit === 0)) continue;
        const rawText = cleanText(extractNodeText(e, replacements));
        const trimmedEnd = rawText.trimEnd();
        const trailingExitMatch = /(?:^|\n)Command exited with code (-?\d+)$/i.exec(trimmedEnd);
        const exitCode =
          detailsExit !== null && detailsExit !== 0
            ? detailsExit
            : trailingExitMatch
              ? Number(trailingExitMatch[1])
              : 1;
        if (exitCode !== 0) {
          const cmdName =
            (typeof tr.toolCallId === "string" ? bashCmdByCallId.get(tr.toolCallId) : undefined) ?? "bash";
          const tailLines = rawText
            .split("\n")
            .map((l) => l.trim())
            .filter((l) => l.length > 0 && !/^Command exited with code -?\d+/i.test(l));
          pushCmdError(cmdName, exitCode, tailLines.at(-1));
        }
      }
    }

    if (e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content)) {
      const isCommittedGraftBarrier = committedGraftAssistantIds?.has(e.id) === true;
      for (const block of e.message.content as Array<{ type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }>) {
        if (block?.type !== "toolCall") continue;
        const args = (block.arguments && typeof block.arguments === "object"
          ? block.arguments
          : {}) as Record<string, unknown>;
        if (block.name === "bash" && typeof block.id === "string" && typeof args.command === "string") {
          const cmd = cleanText(args.command).trim();
          if (cmd) bashCmdByCallId.set(block.id, cmd);
        }
        if (typeof args.path === "string") addPath(args.path);
        if (typeof args.file_path === "string") addPath(args.file_path);
        if (block.name === "codemode" && typeof args.code === "string") {
          const scanCode = isCommittedGraftBarrier ? slicePreBarrierCodemode(args.code) : args.code;
          extractCodemodeLiteralPaths(scanCode, addPath);
        }
      }
    }
  }

  return {
    touchedPaths: [...paths].slice(0, maxPaths),
    errors,
  };
}

function assistantEntryCallsGraft(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  const content = (entry.message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; name?: unknown; arguments?: unknown };
    if (p.type !== "toolCall" || typeof p.name !== "string") continue;
    if (p.name === "acm_graft") return true;
    if (
      p.name === "codemode" &&
      p.arguments &&
      typeof p.arguments === "object" &&
      typeof (p.arguments as { code?: unknown }).code === "string" &&
      GRAFT_CALL_RE.test((p.arguments as { code: string }).code)
    ) {
      return true;
    }
  }
  return false;
}

function assistantEntryHasNonGraftToolCall(entry: SessionEntry): boolean {
  if (entry.type !== "message" || entry.message.role !== "assistant") return false;
  const content = (entry.message as { content?: unknown }).content;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: unknown; name?: unknown };
    if (p.type === "toolCall" && typeof p.name === "string" && p.name !== "acm_graft" && p.name !== "codemode") {
      return true;
    }
  }
  return false;
}

function toolResultCommittedGraft(entry: SessionEntry, replacements: ReadonlyMap<string, unknown>): boolean {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
  if (isGraftStagedToolResult(entry, replacements)) return true;
  const details = (entry.message as { details?: { postBarrier?: { tool?: unknown } } }).details;
  return details?.postBarrier?.tool === "acm_graft";
}

function extractSynthesisBlocks(
  entry: SessionEntry,
  replacements: ReadonlyMap<string, unknown>,
  maxBlockChars = 600,
  useFlexClip = false,
): string[] {
  const clip = useFlexClip ? clipFlex : clipText;
  if (entry.type !== "branch_summary") return [];
  if (replacements.has(entry.id)) {
    const replaced = clip(extractNodeText(entry, replacements), maxBlockChars);
    return replaced ? [replaced] : [];
  }
  const d = entry.details as Partial<AcmGraftDetails> | undefined;
  if (d?.kind !== "acm_graft" || !Array.isArray(d.blocks)) {
    const plain = clip(extractNodeText(entry, replacements), maxBlockChars);
    return plain ? [plain] : [];
  }
  const out: string[] = [];
  for (const block of d.blocks) {
    if (block && block.kind === "synthesis" && typeof block.text === "string") {
      const t = clip(block.text, maxBlockChars);
      if (t) out.push(t);
    }
  }
  return out;
}

/**
 * Builds a structured, redaction-safe summary of what is already present on the active branch
 * (carried synthesis from the newest visible graft, carried verbatim refs across the effective
 * window, and recent turns including ancestor turns and post-graft assistant completions).
 */
interface ActiveBranchData {
  carriedFromLastGraft?: string;
  carriedRefs: Record<string, string>;
  recentTurns: Array<{ key: string; user: string; asst: string; touchedPaths: string[] }>;
}

function withoutPulse(s: string): string {
  return s.replace(/(?:^|\n)<day_pulse(_tick)?>[\s\S]*?<\/day_pulse\1>\s*$/u, "").trimEnd();
}

// Screen only for the need to look back. Requiring topic overlap would lose
// follow-ups like "那上限是多少" that depend entirely on the preceding turn.
export function shouldCheckArchive(raw: string): boolean {
  const text = withoutPulse(raw).trim();
  if (/<assistant_citations>|\bL\d+\b/iu.test(text)) return true;
  if (!/\p{Script=Han}/u.test(text)) {
    // Unknown languages and ambiguous commands keep the original path.
    return !/^(?:hi|hello|thanks|thank you|good (?:morning|night)|haha|lol)\b/iu.test(text) ||
      /\b(?:remember|earlier|previous|before|last|again|still|same|resume|continue|return|try|retry|run|use|change|instead|what|when|where|who|which|why|how|check|review|verify|confirm|update)\b/iu.test(text.replace(/\bfor (?:the |your )?update\b/giu, ""));
  }
  const past = /之前|以前|先前|当时|刚才|上[次回轮周个版]|(?:沿用|照搬|复用)(?:旧版|老版|前版)|[昨前]天|历史|记得|记忆|回忆|[说做问跑试提讲]过|约定|原[先定来文]|前面|那时|那天|还剩|提到|最初|后来|曾经/u;
  const followUp = /继续|接着|回到|接上|恢复|重[来试跑启]|再[来试看做跑用]|试[试一下]|重新|再[弄搞]|重做|重放|后续|接下来|下一|照旧|按|待办|未完|推进|开始|执行|放行|汇报|跟进|补上|[做跑修]完|再启|[先都]做|开工|开干|跑吧|做[吧下个一\d]|改|换|取消|撤|别再|不要|不是|错了/u;
  const evidence = /总结|复盘|回[顾看]|查|记录|进度|结果|结论|还原|翻[翻下看一]|数据|方案|证据|那[个份套条版俩]|确定|[前上]一|上限|阈值|单位|那.{0,16}(?:多少|什么|怎么|呢|吗|谁|哪|何时)|上述|刚刚|数值|进展|还要|还有/u;
  // A short topic or elliptical follow-up can depend entirely on earlier turns.
  return past.test(text) || followUp.test(text) || evidence.test(text) ||
    /(?:核对|验证|确认)(?:一下|下)?[吧呢？?。！!\s]*$/u.test(text) ||
    /^(?:[\p{Script=Han}A-Za-z]{1,5}[?？]|(?:它|他们|这个|这些|那个|那些).{0,12}[?？]|(?:多少|几次|何时|怎么了|为什么|谁|哪[个里]|什么)[呢啊呀]?[?？。]?)$/u.test(text) ||
    /^(?:好[的啊]?|行|可以|嗯+|跑|做|试)[\s。！!]*$/u.test(text) ||
    /\b(?:recall|earlier|previous|last|again|history|resume|continue|retry|try|review|check|verify|revert|next|todo)\b/iu.test(text);
}
function extractActiveBranchData(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  tier: L1DetailTier = L1_TIER_STANDARD,
  useRichExtraction = false,
  contextualRecall = false,
): ActiveBranchData {
  const effective = sliceEffectiveBranch(activeBranch);
  const clip = useRichExtraction ? clipFlex : clipText;
  // Rich data is rendered at either of two widths. Keep raw citations until then.
  const userText = (raw: string, limit: number) => useRichExtraction ? raw : clipText(citationProse(raw), limit);
  let carriedFromLastGraft: string | undefined;

  // 1. Scan visible branch_summary entries on effective window (newest first):
  //    keep synthesis ONLY from the newest visible summary, while collecting carried verbatim refs
  //    across all visible summaries in the effective window.
  const carriedRefs: Record<string, string> = {};
  const fullRefs = new Set<string>();
  const appendCarriedRef = (ref: DurableRef, dialogue = false, view = index) => {
    const resolvedLine = resolveDurableRefLine(ref, view);
    if (!resolvedLine || fullRefs.has(ref.entryId)) return;
    if (!(resolvedLine in carriedRefs) && Object.keys(carriedRefs).length >= tier.activeCarriedRefsMax) return;
    const src = index.byId.get(ref.entryId);
    if (!src || (dialogue && entryRole(src) === "toolResult")) return;
    if (!dialogue) fullRefs.add(ref.entryId);
    const raw = dialogue ? dialogueText(src, view)?.text ?? "" : extractNodeText(src, index.replacements);
    const text = entryRole(src) === "user" ? userText(raw, tier.activeCarriedRefChars) : clip(raw, tier.activeCarriedRefChars);
    if (text) carriedRefs[resolvedLine] = text;
  };

  let seenNewestSummary = false;
  for (let i = effective.length - 1; i >= 0; i--) {
    const e = effective[i]!;
    if (index.hiddenIds.has(e.id) || e.type !== "branch_summary") continue;
    if (!seenNewestSummary) {
      seenNewestSummary = true;
      const blockMax = useRichExtraction ? tier.activeCarriedMax : 600;
      const synBlocks = extractSynthesisBlocks(e, index.replacements, blockMax, useRichExtraction);
      if (synBlocks.length > 0) {
        carriedFromLastGraft = clip(synBlocks.join(" | "), tier.activeCarriedMax);
      }
    }
    if (!index.replacements.has(e.id)) {
      const d = e.details as Partial<AcmGraftDetails> | undefined;
      if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
        for (const b of d.blocks) {
          if (b.kind === "verbatim") {
            appendCarriedRef(b.ref);
          } else if (b.kind === "verbatim_range") {
            // Dialogue may retain a nested send, never its enclosing tool output.
            const view = dialogueSourceView(index, b.source);
            for (const r of b.refs) appendCarriedRef(r, b.view === "dialogue", view);
          }
        }
      }
    }
  }

  // 2. Last N non-hidden turns across the full effective active window:
  //    split turn boundaries at visible branch_summary entries so both pre-graft ancestor turns
  //    (for non-root grafts) and post-graft assistant completions are preserved.
  const turns: Array<{ line: number; user: string; asst: string; entries: SessionEntry[] }> = [];
  let cur: { line: number; user: string; asst: string; entries: SessionEntry[] } | null = null;
  for (const e of effective) {
    if (index.hiddenIds.has(e.id) || !isContentBearingEntry(e)) continue;
    if (e.type === "branch_summary" || e.type === "compaction") {
      if (cur) {
        turns.push(cur);
        cur = null;
      }
      continue;
    }
    if (isExcludedBashExecution(e) || isGraftStagedToolResult(e, index.replacements) || isGraftOnlyAssistantEntry(e, index.replacements)) {
      continue;
    }
    const role = entryRole(e);
    if (role === "user") {
      if (cur) turns.push(cur);
      const raw = extractNodeText(e, index.replacements);
      cur = {
        line: index.lineById.get(e.id) ?? 0,
        user: userText(contextualRecall ? withoutPulse(raw) : raw, tier.activeTurnUserMax),
        asst: "",
        entries: [e],
      };
    } else {
      if (!cur) {
        cur = {
          line: index.lineById.get(e.id) ?? 0,
          user: "",
          asst: "",
          entries: [],
        };
      }
      cur.entries.push(e);
      if (role === "assistant") {
        const prose = extractAssistantVisibleProse(e, index.replacements);
        if (prose) cur.asst = extractTailConclusion(prose, tier.activeTurnAsstMax, useRichExtraction);
      }
    }
  }
  if (cur) turns.push(cur);

  const recentTurns: ActiveBranchData["recentTurns"] = [];
  for (const t of turns.slice(-tier.activeRecentTurnsMax)) {
    if (contextualRecall && (isSyntheticUserPrompt(t.user) || index.extensionUserIds?.has(t.entries[0]!.id))) continue;
    const { touchedPaths } = extractTouchedPathsAndErrors(t.entries, index.hiddenIds, index.replacements, 8, 0);
    if (!t.user && !t.asst && touchedPaths.length === 0) continue;
    recentTurns.push({
      key: `turn_L${t.line}`,
      user: t.user,
      asst: t.asst,
      touchedPaths,
    });
  }

  return {
    ...(carriedFromLastGraft ? { carriedFromLastGraft } : {}),
    carriedRefs,
    recentTurns,
  };
}

function renderActiveBranchWireSummary(
  data: ActiveBranchData,
  formatPath: (p: string) => string = shortenHomePath,
  tier: L1DetailTier = L1_TIER_STANDARD,
): JsonObject {
  const out: JsonObject = {};
  if (data.carriedFromLastGraft) {
    out.carried_from_last_graft = clipFlex(data.carriedFromLastGraft, tier.activeCarriedMax);
  }
  const carriedEntries = Object.entries(data.carriedRefs).slice(0, tier.activeCarriedRefsMax);
  if (carriedEntries.length > 0) {
    const refsObj: JsonObject = {};
    for (const [k, v] of carriedEntries) {
      refsObj[k] = clipProse(v, tier.activeCarriedRefChars);
    }
    out.carried_refs = refsObj;
  }
  const recentTurns: JsonObject = {};
  for (const t of data.recentTurns.slice(-tier.activeRecentTurnsMax)) {
    const turnObj: JsonObject = {
      ...(t.user ? { user_ask: clipProse(t.user, tier.activeTurnUserMax) } : {}),
      ...(t.asst ? { conclusion: clipTail(t.asst, tier.activeTurnAsstMax) } : {}),
      ...(t.touchedPaths.length > 0 ? { touched_paths: t.touchedPaths.map(formatPath).join(", ") } : {}),
    };
    recentTurns[t.key] = turnObj;
  }
  if (Object.keys(recentTurns).length > 0) {
    out.recent_turns = recentTurns;
  }
  if (Object.keys(out).length === 0) {
    out.status = "empty active branch";
  }
  return out;
}

export function buildActiveBranchSummary(index: SessionIndex, activeBranch: readonly SessionEntry[]): JsonObject {
  const data = extractActiveBranchData(index, activeBranch);
  const out: JsonObject = {};
  if (data.carriedFromLastGraft) {
    out.carried_from_last_graft = data.carriedFromLastGraft;
  }
  if (Object.keys(data.carriedRefs).length > 0) {
    out.carried_refs = data.carriedRefs;
  }
  const recentTurns: JsonObject = {};
  for (const t of data.recentTurns) {
    const turnObj: JsonObject = {
      ...(t.user ? { user_ask: t.user } : {}),
      ...(t.asst ? { conclusion: t.asst } : {}),
      ...(t.touchedPaths.length > 0 ? { touched_paths: t.touchedPaths } : {}),
    };
    recentTurns[t.key] = turnObj;
  }
  if (Object.keys(recentTurns).length > 0) {
    out.recent_turns = recentTurns;
  }
  if (Object.keys(out).length === 0) {
    out.status = "empty active branch";
  }
  return out;
}

/**
 * Extracts redaction-safe archived branch exclusive work cards using `buildSessionIndex` and
 * per-branch `createBranchIndexView` so `context_edit(null)` entries and hidden summary headlines
 * are never sent to external classifier APIs. Intentionally omits carried `branch_summary`
 * synthesis to avoid repeating standing constraints across archived branches.
 */
function cancelled(entry: SessionEntry): boolean {
  return entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "aborted";
}

interface InternalArchiveCandidate extends ArchiveCandidate {
  richUserAsk?: string;
  mediumUserAsk?: string;
  mediumExcerpt?: string;
  lastRefs?: string[];
  mediumRefs?: string[];
  richRefs?: string[];
  richConclusion?: string;
  matchScore?: number;
  richSharedRef?: string;
  mediumSharedRef?: string;
  richExcerpt?: string;
  richErrors?: string[];
}

export function buildArchiveCandidates(
  allEntries: readonly SessionEntry[],
  activeBranch: readonly SessionEntry[],
  sessionId: string,
  activeLeafId: string | null,
  maxCandidates = DEFAULT_ARCHIVE_HINTS_CONFIG.maxCandidates,
  departedBranchMeta?: ReadonlyMap<string, DepartedBranchMeta>,
): { index: SessionIndex; candidates: ArchiveCandidate[]; totalArchivedTips: number; redactedOmitted: number } {
  return buildArchiveCandidatesInternal(allEntries, activeBranch, sessionId, activeLeafId, maxCandidates, departedBranchMeta, false);
}

function buildArchiveCandidatesInternal(
  allEntries: readonly SessionEntry[],
  activeBranch: readonly SessionEntry[],
  sessionId: string,
  activeLeafId: string | null,
  maxCandidates = DEFAULT_ARCHIVE_HINTS_CONFIG.maxCandidates,
  departedBranchMeta?: ReadonlyMap<string, DepartedBranchMeta>,
  includeRichFields = false,
  queryTerms: readonly string[] = [],
  contextualRecall = false,
  extensionUserIds?: ReadonlySet<string>,
): { index: SessionIndex; candidates: InternalArchiveCandidate[]; totalArchivedTips: number; redactedOmitted: number; priorData?: ActiveBranchData; queryTerms: readonly string[] } {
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

  if (archivedTips.length === 0 || maxCandidates <= 0) {
    return { index, candidates: [], totalArchivedTips: archivedTips.length, redactedOmitted: 0, queryTerms };
  }

  // Evaluate newest-first and only count valid, non-redacted candidates toward maxCandidates,
  // then sort chronologically for timeline order.
  archivedTips.sort((a, b) => b.line - a.line);

  if (contextualRecall) index.extensionUserIds = extensionUserIds;
  const minTerms = contextualRecall ? 1 : 3;
  const priorData = contextualRecall ? extractActiveBranchData(index, activeBranch, L1_TIER_RICH, true, true) : undefined;
  let prior: string | undefined;
  if (contextualRecall) {
    const effective = sliceEffectiveBranch(activeBranch);
    for (let i = effective.length - 1; i >= 0; i--) {
      const e = effective[i]!;
      if (entryRole(e) !== "user" || index.hiddenIds.has(e.id) || extensionUserIds?.has(e.id)) continue;
      const text = withoutPulse(extractNodeText(e, index.replacements));
      if (!text || isSyntheticUserPrompt(text)) continue;
      prior = text;
      break;
    }
  }
  if (prior) {
    // Prior context can fill extra slots but must not evict the current topic.
    const priorTerms = queryTermsForRecall(prior, true, 24);
    queryTerms = [...new Set([...queryTerms, ...priorTerms])].slice(0, 28);
  }
  const headlineMaps = buildDepartedHeadlineMaps(index);
  const candidates: InternalArchiveCandidate[] = [];
  const seenShared = new Set<string>();
  let redactedOmitted = 0;

  for (const { entry: tip, line: tipLine } of archivedTips) {
    if (candidates.length >= maxCandidates) break;

    const path = getPathToEntry(index.byId, tip.id);
    const branchIndex = createBranchIndexView(index, path);
    const effective = sliceEffectiveBranch(path);

    // Fork boundary excludes both multi-child branch points and any shared prefix on activeBranch
    // (handles /tree rewind onto an ancestor before a new child is appended).
    let forkIdx = -1;
    for (let i = path.length - 2; i >= 0; i--) {
      const id = path[i]!.id;
      const kids = index.childrenByParent.get(id);
      if (activeSet.has(id) || (kids && kids.length > 1)) {
        forkIdx = i;
        break;
      }
    }
    const forkLine = forkIdx >= 0 ? index.lineById.get(path[forkIdx]!.id) : undefined;
    const forkTip = forkLine !== undefined ? formatLine(forkLine) : undefined;

    const tipHidden = branchIndex.hiddenIds.has(tip.id);
    const headline = tipHidden ? undefined : resolveBranchHeadline(path, forkIdx, headlineMaps);
    const departedViaCommittedFromId = !tipHidden && headlineMaps.byFromId.has(tip.id);
    const exclusiveIds = new Set(
      path
        .slice(Math.max(0, forkIdx + 1))
        .map((e) => e.id)
        .filter((id) => !activeSet.has(id)),
    );

    // Visible exclusive entries (keep mixed-barrier graft entries here so we can accurately detect
    // pure handoff trailing turns and pre-barrier file reads).
    const rawExcl = effective.filter((e) => {
      if (!exclusiveIds.has(e.id)) return false;
      if (branchIndex.hiddenIds.has(e.id)) return false;
      if (e.type === "branch_summary") return false;
      if (isExcludedBashExecution(e)) return false;
      return true;
    });

    // Bind the committed graft-barrier assistant entry directly from `fromId === tip.id` via the
    // tip toolResult's `toolCallId` so path extraction scans ONLY pre-barrier code on that exact
    // committed call and never misattributes an earlier unrelated graft attempt.
    const committedGraftAsstIds = new Set<string>();
    let committedGraftAsstId: string | undefined;
    if (departedViaCommittedFromId && tip.type === "message" && tip.message.role === "toolResult") {
      const tipCallId = (tip.message as { toolCallId?: unknown }).toolCallId;
      if (typeof tipCallId === "string" && tipCallId) {
        const batch = findContainingAssistantBatch(rawExcl, tipCallId);
        if (batch) {
          const asst = rawExcl[batch.entryIndex]!;
          if (assistantEntryCallsGraft(asst)) {
            committedGraftAsstId = batch.entryId;
            committedGraftAsstIds.add(batch.entryId);
          }
        }
      }
    }

    // If this branch departed via a committed graft (`fromId === tip.id`) and its trailing user
    // turn only contains that exact committed graft call/receipt with NO old-side work (no
    // non-graft tools, no pre-barrier file paths or errors), strip that pure handoff user turn
    // when earlier exclusive work exists.
    let workExcl = rawExcl;
    if (departedViaCommittedFromId && committedGraftAsstId && rawExcl.length > 0) {
      let lastUserIdx = -1;
      for (let i = rawExcl.length - 1; i >= 0; i--) {
        if (entryRole(rawExcl[i]!) === "user") {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx > 0) {
        const after = rawExcl.slice(lastUserIdx + 1);
        const asstsAfter = after.filter((e) => entryRole(e) === "assistant");
        const lastAfter = after[after.length - 1];
        const endedInCommittedGraft =
          asstsAfter.length === 1 &&
          asstsAfter[0]!.id === committedGraftAsstId &&
          !assistantEntryHasNonGraftToolCall(asstsAfter[0]!) &&
          lastAfter?.id === tip.id &&
          toolResultCommittedGraft(lastAfter, branchIndex.replacements);
        if (endedInCommittedGraft) {
          const tailWork = extractTouchedPathsAndErrors(
            after,
            branchIndex.hiddenIds,
            branchIndex.replacements,
            1,
            1,
            committedGraftAsstIds,
          );
          if (tailWork.touchedPaths.length === 0 && tailWork.errors.length === 0) {
            workExcl = rawExcl.slice(0, lastUserIdx);
          }
        }
      }
    }

    // Extract paths/errors from workExcl (scanning ONLY pre-barrier code on committed graft barrier cells!)
    const maxErrors = includeRichFields ? L1_TIER_RICH.branchErrorsMax : L1_TIER_STANDARD.branchErrorsMax;
    const { touchedPaths, errors: extractedErrors } = extractTouchedPathsAndErrors(
      workExcl,
      branchIndex.hiddenIds,
      branchIndex.replacements,
      BRANCH_PATHS_MAX,
      maxErrors,
      committedGraftAsstIds,
    );
    const errors = extractedErrors.slice(0, L1_TIER_STANDARD.branchErrorsMax);
    const richErrors = includeRichFields ? extractedErrors : undefined;

    // Filter out pure graft-noise entries when extracting userAsk / conclusion / fallback excerpt
    const contentExcl = workExcl.filter(
      (e) =>
        !isGraftStagedToolResult(e, branchIndex.replacements) &&
        !isGraftOnlyAssistantEntry(e, branchIndex.replacements),
    );

    const asks: Array<{ entry: SessionEntry; text: string }> = [];
    const replies: typeof asks = [];
    let lastDialogue: SessionEntry | undefined;
    for (const entry of contentExcl) {
      if (entryRole(entry) === "user") {
        if (contextualRecall && (extensionUserIds?.has(entry.id) || isSyntheticUserPrompt(extractNodeText(entry)))) continue;
        const raw = extractNodeText(entry, branchIndex.replacements);
        const text = contextualRecall ? withoutPulse(raw) : raw;
        if (cleanText(text).trim()) {
          asks.push({ entry, text });
          lastDialogue = entry;
        }
      } else if (entryRole(entry) === "assistant") {
        if (contextualRecall && cancelled(entry)) continue;
        const text = extractAssistantVisibleProse(entry, branchIndex.replacements);
        if (text) {
          replies.push({ entry, text });
          if (!cancelled(entry)) lastDialogue = entry;
        }
      }
    }

    let lastUserRaw = asks.at(-1)?.text;
    if (!lastUserRaw && (contentExcl.length > 0 || touchedPaths.length > 0 || extractedErrors.length > 0)) {
      const inheritedIds = new Set(path.slice(0, Math.max(0, forkIdx + 1)).map((e) => e.id));
      for (let i = effective.length - 1; i >= 0; i--) {
        const e = effective[i]!;
        if (
          e.type !== "branch_summary" ||
          !exclusiveIds.has(e.id) ||
          branchIndex.hiddenIds.has(e.id) ||
          branchIndex.replacements.has(e.id)
        ) {
          continue;
        }
        const carriedUserIds = new Set<string>();
        collectCarriedUserIdsInGraft(branchIndex, e, carriedUserIds);
        let bestLine = -1;
        let bestText: string | undefined;
        for (const uid of carriedUserIds) {
          if (inheritedIds.has(uid) || branchIndex.hiddenIds.has(uid)) continue;
          const target = branchIndex.byId.get(uid);
          if (!target) continue;
          if (contextualRecall && (extensionUserIds?.has(uid) || isSyntheticUserPrompt(extractNodeText(target)))) continue;
          const rawText = extractNodeText(target, branchIndex.replacements);
          if (cleanText(rawText).replace(/\s+/g, " ").trim().length === 0) continue;
          const line = branchIndex.lineById.get(uid) ?? -1;
          if (line > bestLine) {
            bestLine = line;
            bestText = rawText;
          }
        }
        if (bestText) {
          lastUserRaw = bestText;
          break;
        }
      }
    }
    const lastAsstRaw = replies.at(-1)?.text;

    // Public ArchiveCandidate fields always preserve standard 240-char / 3-error baseline defaults.
    // Rich fields are populated ONLY for internal L1 elastic tiering (rich/medium).
    const userProse = lastUserRaw ? citationProse(lastUserRaw) : undefined;
    const userAsk = userProse ? clipText(userProse, L1_TIER_STANDARD.branchUserAskMax) : undefined;
    const richUserAsk = includeRichFields && lastUserRaw ? clipProse(lastUserRaw, L1_TIER_RICH.branchUserAskMax) : undefined;
    const mediumUserAsk = includeRichFields && lastUserRaw ? clipProse(lastUserRaw, L1_TIER_MEDIUM.branchUserAskMax) : undefined;
    // Display labels leave the classifier and reach the primary model.
    const labelAsk = lastUserRaw && lastUserRaw !== userProse
      ? lastUserRaw.slice(0, lastUserRaw.indexOf("<assistant_citations>")).replace(/\[assistant-quote-\d+\]/g, "").trim() || formatLine(tipLine)
      : userAsk;
    const conclusion = lastAsstRaw
      ? extractTailConclusion(lastAsstRaw, L1_TIER_STANDARD.branchConclusionMax, false)
      : undefined;
    const richConclusion =
      includeRichFields && lastAsstRaw
        ? extractTailConclusion(lastAsstRaw, L1_TIER_RICH.branchConclusionMax, true)
        : undefined;

    // Fallback visible toolResult excerpt (stripping mixed-barrier staging receipt) only when
    // a branch has neither userAsk nor assistant prose conclusion.
    let excerpt: string | undefined;
    let richExcerpt: string | undefined;
    if (!userAsk && !conclusion) {
      for (let i = contentExcl.length - 1; i >= 0; i--) {
        const cand = contentExcl[i]!;
        if (cand.type !== "message" || cand.message.role !== "toolResult") continue;
        const rawText = extractVisibleToolResultText(cand, branchIndex.replacements);
        const clipped = clipText(rawText, L1_TIER_STANDARD.branchExcerptMax);
        if (clipped) {
          excerpt = clipped;
          if (includeRichFields) richExcerpt = clipFlex(rawText, L1_TIER_RICH.branchExcerptMax);
          break;
        }
      }
    }

    // The last exchange may be unrelated to the current question. Only use visible
    // dialogue from this branch; never promote a keyword hit in a tool log to L1.
    let matchScore = 0;
    let mediumExcerpt = richExcerpt;
    let richRefs: string[] | undefined, mediumRefs: string[] | undefined;
    let richSharedRef: string | undefined, mediumSharedRef: string | undefined;
    // Pair only a direct exchange, never adjacent JSONL lines from unrelated branches.
    const parentSkippingCustom = (e: SessionEntry): string | null => {
      let pid: string | null = e.parentId ?? null;
      while (pid) {
        const p = index.byId.get(pid);
        if (!p || p.type !== "custom") return pid;
        pid = p.parentId ?? null;
      }
      return null;
    };
    const dialogueRefs = (entry?: SessionEntry) => {
      if (!contextualRecall || !entry || index.hiddenIds.has(entry.id) || cancelled(entry)) return undefined;
      const user = entryRole(entry) === "user" ? entry : asks.find(a => a.entry.id === parentSkippingCustom(entry))?.entry;
      const reply = entryRole(entry) === "assistant" ? entry : replies.find(a => parentSkippingCustom(a.entry) === entry.id && !cancelled(a.entry))?.entry;
      const refs: string[] = [];
      for (const e of [user, reply]) {
        if (!e || index.hiddenIds.has(e.id)) continue;
        // A bare coordinate cannot select an edit made below a fork.
        if (index.globalEdits?.has(e.id)) {
          const view = resolveEntryIndex(index, e, activeSet);
          if (view.hiddenIds.has(e.id) || view.replacements.get(e.id) !== branchIndex.replacements.get(e.id)) return undefined;
        }
        refs.push(formatLine(index.lineById.get(e.id)!));
      }
      return refs;
    };
    const lastRefs = dialogueRefs(lastDialogue);
    if (queryTerms.length && (userAsk || conclusion)) {
      const hits: Array<{ score: number; role: string; text: string; entry: SessionEntry }> = [];
      for (const [role, texts] of [["user", asks], ["assistant", replies]] as const) {
        for (const { entry, text } of texts) {
          const hit = focusProse(role === "user" ? citationParts(text) : [{ text }], queryTerms, L1_TIER_MEDIUM.branchExcerptMax - 12, minTerms);
          if (hit.termCount >= minTerms) hits.push({ ...hit, role, entry });
        }
      }
      // A fork shared only by departed paths is absent from every exclusive tail.
      // Search that dialogue once, without changing any branch's last ask or status.
      if (contextualRecall && !tipHidden) {
        for (const entry of effective) {
          if (activeSet.has(entry.id) || exclusiveIds.has(entry.id) || seenShared.has(entry.id)) continue;
          if (entry.type !== "message" || entry.message.role === "toolResult" || cancelled(entry)) continue;
          if (index.hiddenIds.has(entry.id) || branchIndex.hiddenIds.has(entry.id) ||
              index.replacements.get(entry.id) !== branchIndex.replacements.get(entry.id)) continue;
          seenShared.add(entry.id);
          const item = dialogueText(entry, branchIndex, false);
          if (!item) continue;
          const parts = item.role === "user" ? citationParts(withoutPulse(item.text)) : [{ text: item.text }];
          const hit = focusProse(parts, queryTerms, L1_TIER_MEDIUM.branchExcerptMax - 12);
          if (hit.termCount) hits.push({ ...hit, role: item.role, entry });
        }
      }
      hits.sort((a, b) => b.score - a.score);
      const supplemental = (ask?: string, answer?: string) => {
        const hit = hits.find(h => !ask?.includes(h.text) && !answer?.includes(h.text));
        if (!hit) return {};
        const sharedRef = exclusiveIds.has(hit.entry.id) ? undefined : formatLine(index.lineById.get(hit.entry.id)!);
        return { excerpt: `[${hit.role}] ${hit.text}`, refs: dialogueRefs(hit.entry), score: hit.score, sharedRef };
      };
      ({ excerpt: richExcerpt, refs: richRefs, sharedRef: richSharedRef } = supplemental(richUserAsk, richConclusion));
      // The smaller tier can omit text still present in a medium-length answer.
      ({ excerpt: mediumExcerpt, refs: mediumRefs, sharedRef: mediumSharedRef, score: matchScore = 0 } = contextualRecall
        ? supplemental(userAsk, conclusion)
        : supplemental(mediumUserAsk, richConclusion && clipTail(richConclusion, L1_TIER_MEDIUM.branchConclusionMax)));
      if (contextualRecall) {
        for (const text of [userAsk, conclusion]) {
          if (text) matchScore = Math.max(matchScore, focusedPassage(text, queryTerms, L1_TIER_STANDARD.branchExcerptMax).score);
        }
      }
    }

    // If the entire exclusive tail was redacted (no headline, userAsk, conclusion, paths, or excerpt), omit candidate.
    if (!headline && !userAsk && !conclusion && touchedPaths.length === 0 && !excerpt) {
      redactedOmitted++;
      continue;
    }

    const tipStr = formatLine(tipLine);
    const asstLabel = !headline && !userAsk && lastAsstRaw ? (extractAssistantLabel(lastAsstRaw) || undefined) : undefined;
    const labelSource = headline ?? labelAsk ?? asstLabel ?? conclusion ?? excerpt ?? touchedPaths[0] ?? "";
    const displayLabel = previewText(labelSource, 72);
    if (!displayLabel) {
      redactedOmitted++;
      continue;
    }

    const meta = !tipHidden ? departedBranchMeta?.get(tip.id) : undefined;
    candidates.push({
      tip: tipStr,
      tipLine,
      ...(forkTip ? { forkTip } : {}),
      semanticKey: tipStr, // finalized below after duplicate/generic disambiguation
      ...(headline ? { headline: previewText(headline, 160) } : {}),
      displayLabel,
      ...(userAsk ? { userAsk } : {}),
      ...(conclusion ? { conclusion } : {}),
      touchedPaths,
      errors,
      ...(excerpt ? { excerpt } : {}),
      ...(meta?.status ? { status: meta.status } : {}),
      ...(meta?.hasOpenAsk ? { hasOpenAsk: true } : {}),
      ...(richUserAsk ? { richUserAsk } : {}),
      ...(mediumUserAsk ? { mediumUserAsk } : {}),
      ...(matchScore ? { matchScore } : {}),
      ...(richSharedRef ? { richSharedRef } : {}),
      ...(mediumSharedRef ? { mediumSharedRef } : {}),
      ...(mediumExcerpt ? { mediumExcerpt } : {}),
      ...(lastRefs ? { lastRefs } : {}),
      ...(mediumRefs ? { mediumRefs } : {}),
      ...(richRefs ? { richRefs } : {}),
      ...(richConclusion ? { richConclusion } : {}),
      ...(richExcerpt ? { richExcerpt } : {}),
      ...(richErrors ? { richErrors } : {}),
    });
  }

  // Restore chronological order and assign Unicode-aware, disambiguated semantic keys
  candidates.sort((a, b) => a.tipLine - b.tipLine);
  const labelCounts = new Map<string, number>();
  for (const c of candidates) {
    const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
    labelCounts.set(norm, (labelCounts.get(norm) ?? 0) + 1);
  }

  const usedKeys = new Set<string>();
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!;
    const primary = c.headline ?? c.userAsk ?? c.displayLabel ?? c.conclusion ?? c.excerpt ?? c.touchedPaths[0] ?? "";
    const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
    const isDuplicate = (labelCounts.get(norm) ?? 0) > 1;
    const disambig = isDuplicate ? (c.userAsk ?? c.touchedPaths[0] ?? c.conclusion ?? c.excerpt) : undefined;
    let key = makeSemanticKey(c.tip, primary, disambig);
    if (usedKeys.has(key)) {
      key = `${c.tip}_${i}`;
    }
    usedKeys.add(key);
    c.semanticKey = key;
  }

  return { index, candidates, totalArchivedTips: archivedTips.length, redactedOmitted, queryTerms, ...(priorData ? { priorData } : {}) };
}

function buildChoiceCriterion(cand: ArchiveCandidate, isDuplicateTitle: boolean, preferConclusion = false): string {
  const parts: string[] = [];
  if (cand.headline) parts.push(clipText(cand.headline, CHOICE_CRITERION_PART_MAX_CHARS));
  if (!cand.headline || isDuplicateTitle) {
    if (preferConclusion && cand.conclusion) {
      parts.push(clipText(cand.conclusion, CHOICE_CRITERION_PART_MAX_CHARS));
    } else if (cand.userAsk) {
      parts.push(clipText(cand.userAsk, CHOICE_CRITERION_PART_MAX_CHARS));
    } else if (!cand.headline && cand.displayLabel && cand.conclusion?.startsWith("…")) {
      parts.push(clipText(cand.displayLabel, CHOICE_CRITERION_PART_MAX_CHARS));
    } else if (cand.conclusion) {
      parts.push(clipText(cand.conclusion, CHOICE_CRITERION_PART_MAX_CHARS));
    } else if (!cand.headline && cand.excerpt) {
      parts.push(clipText(cand.excerpt, CHOICE_CRITERION_PART_MAX_CHARS));
    }
  }
  return parts.join(" | ") || clipText(cand.displayLabel, CHOICE_CRITERION_PART_MAX_CHARS);
}

function buildBoolQuestions(contextual: boolean): Record<string, ClassifierQuestion> {
  return {
    resumes_archived: {
      type: "bool",
      instructions:
        "Does `current_user_ask` ask to resume a paused workstream or follow up on an unfinished/deferred topic in `archived_branches`?",
      criteria: {
        true: "User asks to resume, return to, or finish paused work or unfinished/deferred topics (e.g. status='paused_unfinished' or has_open_ask=true) in `archived_branches` that are absent from `active_branch`",
        false: "User is continuing `active_branch`, starting a fresh unrelated task, or asking a general question without resuming paused/open archived work",
      },
    },
    recalls_archived: {
      type: "bool",
      instructions:
        "Does `current_user_ask` ask to retrieve earlier findings or review/summarize earlier session history stored in `archived_branches` that is absent from `active_branch`?",
      criteria: {
        true: contextual
          ? "User asks about concrete earlier findings, discussions, or file analysis, or asks to review/summarize the session's earlier timeline or history recorded in `archived_branches` that is NOT already stated in `active_branch`; an explicit change from the old value in `active_branch` to a new answer for the requested detail counts as missing information."
          : "User asks about concrete earlier findings, discussions, or file analysis, or asks to review/summarize the session's earlier timeline or history recorded in `archived_branches` that is NOT already stated in `active_branch`",
        false: contextual
          ? "`active_branch` already gives the applicable answer, the archive changes only a different detail, or the question is general or fresh."
          : "`active_branch` already states the answer, or user is asking a general/fresh question without needing details from `archived_branches`",
      },
    },
    repeats_dead_end: {
      type: "bool",
      instructions:
        "Does `current_user_ask` propose trying an approach that already failed or was abandoned in `archived_branches`?",
      criteria: {
        true: "User proposes trying a specific command, file change, or hypothesis that `archived_branches` records as failed, deadlocked, disproven, or abandoned (including errors or status='dead_end_failed')",
        false: "User does not propose repeating a failed, disproven, or abandoned approach recorded in `archived_branches`",
      },
    },
  };
}

function buildClassifierQuestions(candidates: readonly ArchiveCandidate[], cards?: JsonObject): Record<string, ClassifierQuestion> {
  const questions = buildBoolQuestions(!!cards);

  if (candidates.length >= 2 || (cards && candidates.length === 1)) {
    const titleCounts = new Map<string, number>();
    for (const c of candidates) {
      const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
      titleCounts.set(norm, (titleCounts.get(norm) ?? 0) + 1);
    }
    const criteria: Record<string, string> = {};
    if (cards) criteria.current_only = "Use only the active conversation: a different project, person, event or task, an already answered question, or no specific past evidence.";
    for (const c of candidates) {
      const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
      const card = cards?.[c.semanticKey] as JsonObject | undefined;
      const detail = card?.excerpt || card?.conclusion;
      criteria[c.semanticKey] = detail && !c.excerpt && !c.hasOpenAsk && (!c.status || c.status === "completed")
        ? clipText(String(detail), CHOICE_CRITERION_PART_MAX_CHARS)
        : buildChoiceCriterion(c, (titleCounts.get(norm) ?? 0) > 1, false);
    }
    // Resolve any post-clip criteria collisions (e.g. long headlines sharing an 80-char prefix,
    // identical follow-up prompts, or a fallback conclusion colliding with a third branch's prompt)
    // by switching colliding entries to their visible conclusion (at most 2 passes).
    const usedConclusion = new Set<string>();
    for (let pass = 0; pass < 2; pass++) {
      const descCounts = new Map<string, number>();
      for (const desc of Object.values(criteria)) {
        descCounts.set(desc, (descCounts.get(desc) ?? 0) + 1);
      }
      let changed = false;
      for (const c of candidates) {
        if (usedConclusion.has(c.semanticKey) || !c.conclusion) continue;
        const cur = criteria[c.semanticKey]!;
        if ((descCounts.get(cur) ?? 0) <= 1) continue;
        const alt = buildChoiceCriterion(c, true, true);
        usedConclusion.add(c.semanticKey);
        if (alt !== cur) {
          criteria[c.semanticKey] = alt;
          changed = true;
        }
      }
      if (!changed) break;
    }
    questions.which_archived_branch = {
      type: "choice",
      instructions: cards
        ? "Read `active_branch` first. Which ONE archived branch supplies the missing answer to `current_user_ask` in this particular context? Pick current_only if no branch answers that exact question, even when wording matches. Include requests to resume work or avoid a previous failure."
        : CHOICE_INSTRUCTIONS,
      criteria,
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

/**
 * Pure truth-table gating & ranking logic: gates on the max of the 3 atomic need questions
 * against the uniform threshold, then selects the winning branch from `which_archived_branch`
 * (emitting a 2nd branch only on a clear dual-peak split).
 */
interface SelectArchiveHintsResult {
  belowReason?: EvaluateArchiveHintsDiagnostics["belowReason"];
  hints: ArchiveHint[];
  boolProbs: {
    resumes_archived: number;
    recalls_archived: number;
    repeats_dead_end: number;
  };
  gateScore: number;
  choiceTopK?: Array<{ tip: string; prob: number }>;
}

function selectArchiveHintsDetailed(
  candidates: readonly ArchiveCandidate[],
  answers: Record<string, ClassifierAnswer | undefined>,
  threshold = DEFAULT_ARCHIVE_HINTS_CONFIG.threshold,
  maxHints = DEFAULT_ARCHIVE_HINTS_CONFIG.maxHints,
): SelectArchiveHintsResult {
  const boolProbs = {
    resumes_archived: readBoolProb(answers, "resumes_archived"),
    recalls_archived: readBoolProb(answers, "recalls_archived"),
    repeats_dead_end: readBoolProb(answers, "repeats_dead_end"),
  };
  const gateScore = Math.max(boolProbs.resumes_archived, boolProbs.recalls_archived, boolProbs.repeats_dead_end);

  const byKey = new Map(candidates.map((c) => [c.semanticKey, c]));
  const ranked: Array<{ cand: ArchiveCandidate; prob: number }> = [];
  const choiceAns = answers.which_archived_branch;
  if (choiceAns && choiceAns.type === "choice") {
    if (choiceAns.probabilities && typeof choiceAns.probabilities === "object") {
      for (const [k, p] of Object.entries(choiceAns.probabilities)) {
        const cand = byKey.get(k);
        if (cand && typeof p === "number" && Number.isFinite(p)) {
          ranked.push({ cand, prob: p });
        }
      }
    }
    if (ranked.length === 0 && typeof choiceAns.choice === "string") {
      const fallbackCand = byKey.get(choiceAns.choice);
      if (fallbackCand) {
        ranked.push({ cand: fallbackCand, prob: 1 });
      }
    }
    ranked.sort((a, b) => b.prob - a.prob || b.cand.tipLine - a.cand.tipLine);
  }
  const choiceTopK =
    ranked.length > 0
      ? ranked.slice(0, 5).map(({ cand, prob }) => ({ tip: cand.tip, prob: Math.round(prob * 10_000) / 10_000 }))
      : undefined;

  if (candidates.length === 0 || maxHints <= 0 || gateScore < threshold) {
    return { hints: [], boolProbs, gateScore, belowReason: "intent", ...(choiceTopK ? { choiceTopK } : {}) };
  }

  if (candidates.length === 1) {
    const only = candidates[0]!;
    return {
      hints: [
        {
          tip: only.tip,
          ...(only.forkTip ? { forkTip: only.forkTip } : {}),
          label: only.displayLabel,
          score: gateScore,
        },
      ],
      boolProbs,
      gateScore,
      ...(choiceTopK ? { choiceTopK } : {}),
    };
  }

  if (ranked.length === 0) {
    const belowReason = choiceAns?.type === "choice" && choiceAns.choice === "current_only" ? "current_only" : "no_ranked_branch";
    return { hints: [], boolProbs, gateScore, belowReason };
  }

  const picked: ArchiveHint[] = [];
  const top1 = ranked[0]!;
  picked.push({
    tip: top1.cand.tip,
    ...(top1.cand.forkTip ? { forkTip: top1.cand.forkTip } : {}),
    label: top1.cand.displayLabel,
    score: gateScore,
  });

  if (maxHints >= 2 && ranked.length >= 2) {
    const top2 = ranked[1]!;
    if (top1.prob + top2.prob >= DUAL_PEAK_SUM_MIN && top2.prob >= DUAL_PEAK_SECOND_MIN) {
      picked.push({
        tip: top2.cand.tip,
        ...(top2.cand.forkTip ? { forkTip: top2.cand.forkTip } : {}),
        label: top2.cand.displayLabel,
        score: gateScore,
      });
    }
  }

  return {
    hints: picked.slice(0, maxHints),
    boolProbs,
    gateScore,
    ...(choiceTopK ? { choiceTopK } : {}),
  };
}

export function selectArchiveHints(
  candidates: readonly ArchiveCandidate[],
  answers: Record<string, ClassifierAnswer | undefined>,
  threshold = DEFAULT_ARCHIVE_HINTS_CONFIG.threshold,
  maxHints = DEFAULT_ARCHIVE_HINTS_CONFIG.maxHints,
): ArchiveHint[] {
  return selectArchiveHintsDetailed(candidates, answers, threshold, maxHints).hints;
}

function formatCompactStatusPrefix(cand: ArchiveCandidate): string {
  const tags: string[] = [];
  if (cand.status === "dead_end_failed") tags.push("dead_end");
  else if (cand.status === "paused_unfinished") tags.push("paused");
  if (cand.hasOpenAsk) tags.push("open");
  return tags.length > 0 ? `[${tags.join(",")}] ` : "";
}

function buildWireCard(
  cand: InternalArchiveCandidate,
  compact: boolean,
  formatPath: (p: string) => string = shortenHomePath,
  tier: L1DetailTier = L1_TIER_STANDARD,
): JsonObject {
  if (compact) {
    const prefix = formatCompactStatusPrefix(cand);
    return {
      ...(cand.headline
        ? { headline: `${prefix}${cand.headline}` }
        : { label: `${prefix}${cand.displayLabel}` }),
      ...(cand.touchedPaths.length > 0
        ? { touched_paths: cand.touchedPaths.slice(0, 6).map(formatPath).join(", ") }
        : {}),
    };
  }
  const isStandard = tier === L1_TIER_STANDARD;
  const userAskSrc = isStandard ? cand.userAsk : tier === L1_TIER_MEDIUM ? cand.mediumUserAsk : cand.richUserAsk;
  const conclusionSrc = isStandard ? cand.conclusion : (cand.richConclusion ?? cand.conclusion);
  const excerptSrc = isStandard ? cand.excerpt : tier === L1_TIER_MEDIUM ? cand.mediumExcerpt : cand.richExcerpt;
  const errorSrc = isStandard ? cand.errors : (cand.richErrors ?? cand.errors);
  const clippedErrors = errorSrc.slice(0, tier.branchErrorsMax);
  return {
    ...(cand.headline ? { headline: cand.headline } : {}),
    ...(cand.status ? { status: cand.status } : {}),
    ...(cand.hasOpenAsk ? { has_open_ask: true } : {}),
    ...(userAskSrc
      ? { user_ask: userAskSrc }
      : {}),
    ...(conclusionSrc
      ? { conclusion: isStandard ? conclusionSrc : clipTail(conclusionSrc, tier.branchConclusionMax) }
      : {}),
    ...(cand.touchedPaths.length > 0 ? { touched_paths: cand.touchedPaths.map(formatPath).join(", ") } : {}),
    ...(clippedErrors.length > 0 ? { errors: clippedErrors.join("; ") } : {}),
    ...(excerptSrc
      ? { excerpt: isStandard ? excerptSrc : clipFlex(excerptSrc, tier.branchExcerptMax) }
      : {}),
  };
}

function renderWirePayload(
  rawUserAsk: string,
  activeData: ActiveBranchData,
  selected: ReadonlyArray<{ cand: InternalArchiveCandidate; compact: boolean }>,
  tier: L1DetailTier = L1_TIER_STANDARD,
  contextualRecall = false,
): { state: JsonObject; questions: Record<string, ClassifierQuestion>; kept: ArchiveCandidate[] } {
  const ordered = selected.slice().sort((a, b) => a.cand.tipLine - b.cand.tipLine);
  const outboundPaths: string[] = [];
  for (const t of activeData.recentTurns.slice(-tier.activeRecentTurnsMax)) {
    for (const p of t.touchedPaths) outboundPaths.push(p);
  }
  for (const { cand, compact } of ordered) {
    const paths = compact ? cand.touchedPaths.slice(0, 6) : cand.touchedPaths;
    for (const p of paths) outboundPaths.push(p);
  }
  const pathBase = extractCommonPathBase(outboundPaths);
  const formatPath = (rawPath: string): string => {
    const shortened = shortenHomePath(rawPath);
    return pathBase && shortened.startsWith(pathBase) ? shortened.slice(pathBase.length) : shortened;
  };

  const activeSummary = renderActiveBranchWireSummary(activeData, formatPath, tier);
  const archivedMap: JsonObject = {};
  const kept: ArchiveCandidate[] = [];
  for (const { cand, compact } of ordered) {
    const card = buildWireCard(cand, compact, formatPath, tier);
    // Compare only with the portion actually visible at this tier, not the full graft.
    const shared = tier === L1_TIER_RICH ? cand.richSharedRef : cand.mediumSharedRef;
    if (shared && typeof card.excerpt === "string") {
      const carried = (activeSummary.carried_refs as JsonObject | undefined)?.[shared];
      const passage = card.excerpt.slice(card.excerpt.indexOf("] ") + 2);
      if (typeof carried === "string" && carried.includes(passage)) delete card.excerpt;
    }
    archivedMap[cand.semanticKey] = card;
    kept.push(cand);
  }

  const state: JsonObject = {
    current_user_ask: clipProse(rawUserAsk, tier.userPromptMax),
    ...(pathBase ? { path_base: pathBase } : {}),
    active_branch: activeSummary,
    archived_branches: archivedMap,
  };
  const questions = buildClassifierQuestions(kept, contextualRecall ? archivedMap : undefined);
  return { state, questions, kept };
}

function fitCandidatesToBudget(
  rawUserAsk: string,
  richActiveData: ActiveBranchData,
  standardActiveData: ActiveBranchData,
  candidates: readonly InternalArchiveCandidate[],
  contextualRecall: boolean,
  terms: readonly string[],
): {
  state: JsonObject;
  tier: L1DetailTier;
  questions: Record<string, ClassifierQuestion>;
  kept: ArchiveCandidate[];
  keptFull: number;
  keptCompact: number;
  droppedByBudget: number;
  wireStateChars: number;
  estJevTokens: number;
  keptTips: Array<{ tip: string; forkTip?: string; mode: "full" | "compact" }>;
} {
  const measure = (trial: { state: JsonObject; questions: Record<string, ClassifierQuestion> }) => {
    const chars = JSON.stringify(trial.state).length;
    const tokens = estimateJevRequestTokens(trial.state, trial.questions);
    return { chars, tokens, fits: chars <= MAX_STATE_CHARS && tokens <= MAX_ESTIMATED_JEV_TOKENS };
  };

  // Elastic detail ladder: when all candidates fit under the 27k-token / 72k-char budget at rich or
  // medium detail, send richer branch/active context instead of aggressively clipping to 240 chars.
  // When a session has many branches, fall back to standard newest-first full->compact packing so
  // broad branch coverage is preserved without starving older branches.
  if (candidates.length > 0) {
    const allFull = candidates.map((cand) => ({ cand, compact: false }));
    for (const tier of [L1_TIER_RICH, L1_TIER_MEDIUM]) {
      let trial = renderWirePayload(rawUserAsk, richActiveData, allFull, tier, contextualRecall);
      let m = measure(trial);
      // Trim supporting material only after choosing a tier. Keep matching passages,
      // current prompt and active turns identical, even for a long request.
      if (contextualRecall && m.fits && m.tokens > 16_000) {
        const relevant = (text: string) => {
          const lower = text.toLowerCase();
          return terms.some(term => lower.includes(term));
        };
        const lean = allFull.map(({ cand }) => ({ compact: false, cand: {
          ...cand, touchedPaths: cand.touchedPaths.filter((p, i) => i < 3 || relevant(p)),
          ...(cand.richErrors ? { richErrors: cand.richErrors.filter((e, i) => !i || relevant(e)) } : {}),
          ...(cand.richConclusion && !relevant(cand.richConclusion) && !relevant(cand.richUserAsk ?? "") ? { richConclusion: clipTail(cand.richConclusion, L1_TIER_STANDARD.branchConclusionMax) } : {}),
        } }));
        const reduced = renderWirePayload(rawUserAsk, richActiveData, lean, tier, true);
        const cost = measure(reduced);
        if (cost.fits && cost.tokens < m.tokens) {
          trial = reduced;
          m = cost;
        }
      }
      if (m.fits) {
        const keptTips = trial.kept.map((cand) => ({
          tip: cand.tip,
          ...(cand.forkTip ? { forkTip: cand.forkTip } : {}),
          mode: "full" as const,
        }));
        return {
          ...trial,
          tier,
          keptFull: trial.kept.length,
          keptCompact: 0,
          droppedByBudget: 0,
          wireStateChars: m.chars,
          estJevTokens: m.tokens,
          keptTips,
        };
      }
    }
  }

  // Preserve matching passages before spending the remaining budget on paths and logs.
  const ordered = candidates.map(c => contextualRecall && c.matchScore ? {
    ...c, ...(c.mediumExcerpt ? { excerpt: c.mediumExcerpt } : {}), touchedPaths: [], errors: [],
  } : c).sort((a, b) =>
    (contextualRecall ? (b.matchScore ?? 0) - (a.matchScore ?? 0) : 0) || b.tipLine - a.tipLine);
  let selected: Array<{ cand: InternalArchiveCandidate; compact: boolean }> = [];
  let best: { state: JsonObject; questions: Record<string, ClassifierQuestion>; kept: ArchiveCandidate[] } | null = null;
  let bestChars = 0;
  let bestTokens = 0;

  for (const cand of ordered) {
    const fullSelected = [...selected, { cand, compact: false }];
    const fullTrial = renderWirePayload(rawUserAsk, standardActiveData, fullSelected, L1_TIER_STANDARD, contextualRecall);
    const fullM = measure(fullTrial);
    if (fullM.fits) {
      selected.push({ cand, compact: false });
      best = fullTrial;
      bestChars = fullM.chars;
      bestTokens = fullM.tokens;
      continue;
    }

    const compactSelected = [...selected, { cand, compact: true }];
    const compactTrial = renderWirePayload(rawUserAsk, standardActiveData, compactSelected, L1_TIER_STANDARD, contextualRecall);
    const compactM = measure(compactTrial);
    if (compactM.fits) {
      selected.push({ cand, compact: true });
      best = compactTrial;
      bestChars = compactM.chars;
      bestTokens = compactM.tokens;
      continue;
    }
    break;
  }

  const finalPayload = best ?? renderWirePayload(rawUserAsk, standardActiveData, [], L1_TIER_STANDARD, contextualRecall);
  if (!best) {
    const m = measure(finalPayload);
    bestChars = m.chars;
    bestTokens = m.tokens;
  }
  const keptFull = selected.filter((s) => !s.compact).length;
  const keptCompact = selected.filter((s) => s.compact).length;
  const keptTips = selected
    .slice()
    .sort((a, b) => a.cand.tipLine - b.cand.tipLine)
    .map(({ cand, compact }) => ({
      tip: cand.tip,
      ...(cand.forkTip ? { forkTip: cand.forkTip } : {}),
      mode: compact ? ("compact" as const) : ("full" as const),
    }));

  return {
    ...finalPayload,
    tier: L1_TIER_STANDARD,
    keptFull,
    keptCompact,
    droppedByBudget: Math.max(0, candidates.length - selected.length),
    wireStateChars: bestChars,
    estJevTokens: bestTokens,
    keptTips,
  };
}

export interface EvaluateArchiveHintsInput {
  contextualRecall?: boolean;
  extensionUserIds?: ReadonlySet<string> | undefined;
  allEntries: readonly SessionEntry[];
  activeBranch: readonly SessionEntry[];
  sessionId: string;
  activeLeafId: string | null;
  userPrompt: string;
  ctx: ExtensionContext;
  config: Required<Omit<ArchiveHintsConfig, "shadow">>;
  departedBranchMeta?: ReadonlyMap<string, DepartedBranchMeta>;
}

export interface EvaluateArchiveHintsDiagnostics {
  belowReason?: "intent" | "no_ranked_branch" | "missing_choice" | "current_only" | "branch_score" | "evidence";
  outcome:
    | "hit"
    | "below_threshold"
    | "no_candidates"
    | "budget_empty"
    | "skipped_disabled"
    | "skipped_empty_prompt"
    | "no_classifier"
    | "timeout"
    | "error"
    | "bad_response";
  elapsedMs: number;
  totalArchivedTips?: number;
  validCandidates?: number;
  redactedOmitted?: number;
  keptFull?: number;
  keptCompact?: number;
  droppedByBudget?: number;
  wireStateChars?: number;
  estJevTokens?: number;
  keptTips?: Array<{ tip: string; forkTip?: string; mode: "full" | "compact" }>;
  classifierProvider: string;
  classifierModel: string;
  stopReason?: string;
  classifierAuthMissing?: true;
  threshold: number;
  boolProbs?: {
    resumes_archived: number;
    recalls_archived: number;
    repeats_dead_end: number;
  };
  gateScore?: number;
  choiceTopK?: Array<{ tip: string; prob: number }>;
  errorMessage?: string;
}

const RECALL_CHECK: Record<string, ClassifierQuestion> = {
  same: {
    type: "bool",
    instructions: "Is the archived evidence about exactly the same subject AND the requested detail in this conversation?",
    criteria: {
      true: "Same entity, activity, version and requested attribute, or clearly the relevant earlier step in the same exchange.",
      false: "Different subject, attribute, time frame or usage. Changing a related item does not change the requested item. Shared names alone are insufficient.",
    },
  },
  needed: {
    type: "bool",
    instructions: "Does `evidence` add information needed to answer `question` beyond what `active` already says?",
    criteria: {
      true: "A missing fact, decision or shared reference. An explicit change from the old answer in `active` to a new value for the requested detail is needed.",
      false: "`active` already gives the applicable answer or supersedes the evidence, the change concerns a different detail, or the question is unrelated.",
    },
  },
};

export async function evaluateArchiveHintsWithDiagnostics(
  input: EvaluateArchiveHintsInput,
): Promise<{ hints: ArchiveHint[]; diagnostics: EvaluateArchiveHintsDiagnostics }> {
  const startedAt = performance.now();
  const baseDiag = {
    classifierProvider: input.config.provider,
    classifierModel: input.config.model,
    threshold: input.config.threshold,
  };
  const finish = (
    hints: ArchiveHint[],
    extra: Omit<EvaluateArchiveHintsDiagnostics, "elapsedMs" | "classifierProvider" | "classifierModel" | "threshold">,
  ) => ({
    hints,
    diagnostics: {
      ...baseDiag,
      ...extra,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
    },
  });

  if (!input.config.enabled || input.config.maxHints <= 0 || input.config.timeoutMs <= 0) {
    return finish([], { outcome: "skipped_disabled" });
  }

  const registry = (input.ctx as { modelRegistry?: unknown }).modelRegistry as ClassifierRegistryLike | undefined;
  if (!registry || typeof registry.findOfType !== "function" || typeof registry.classify !== "function") {
    return finish([], { outcome: "no_classifier" });
  }

  let model: unknown;
  try {
    model = registry.findOfType("classifier", input.config.provider, input.config.model);
  } catch (err) {
    return finish([], {
      outcome: "no_classifier",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
  }
  if (!model) return finish([], { outcome: "no_classifier" });

  const prompt = input.contextualRecall ? withoutPulse(input.userPrompt) : input.userPrompt;
  const { index, candidates, totalArchivedTips, redactedOmitted, priorData, queryTerms } = buildArchiveCandidatesInternal(
    input.allEntries,
    input.activeBranch,
    input.sessionId,
    input.activeLeafId,
    input.config.maxCandidates,
    input.departedBranchMeta,
    true,
    queryTermsForRecall(prompt, input.contextualRecall ?? false),
    input.contextualRecall,
    input.extensionUserIds,
  );
  if (candidates.length === 0) {
    return finish([], {
      outcome: "no_candidates",
      totalArchivedTips,
      validCandidates: 0,
      redactedOmitted,
    });
  }

  const rawUserAsk = cleanText(citationProse(prompt)).replace(/\s+/g, " ").trim();
  if (!rawUserAsk) {
    return finish([], {
      outcome: "skipped_empty_prompt",
      totalArchivedTips,
      validCandidates: candidates.length,
      redactedOmitted,
    });
  }

  const richActiveData = priorData ?? extractActiveBranchData(index, input.activeBranch, L1_TIER_RICH, true);
  const standardActiveData = extractActiveBranchData(index, input.activeBranch, L1_TIER_STANDARD, false, input.contextualRecall);
  const { state, questions, tier, kept, keptFull, keptCompact, droppedByBudget, wireStateChars, estJevTokens, keptTips } =
    fitCandidatesToBudget(prompt, richActiveData, standardActiveData, candidates, !!input.contextualRecall, queryTerms);
  const packDiag = {
    totalArchivedTips,
    validCandidates: candidates.length,
    redactedOmitted,
    keptFull,
    keptCompact,
    droppedByBudget,
    wireStateChars,
    estJevTokens,
    keptTips,
  };
  if (kept.length === 0) {
    return finish([], { outcome: "budget_empty", ...packDiag });
  }

  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  type RaceResult =
    | { kind: "timeout" }
    | { kind: "error"; errorMessage: string }
    | { kind: "bad_response"; stopReason?: string; classifierAuthMissing?: true }
    | { kind: "scored"; stopReason: string; selected: SelectArchiveHintsResult };

  const expires = performance.now() + input.config.timeoutMs;
  const deadline = new Promise<RaceResult>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve({ kind: "timeout" });
    }, input.config.timeoutMs);
  });

  const call = (async (): Promise<RaceResult> => {
    const res = await registry.classify!(
      model,
      { state, questions },
      {
        signal: ac.signal,
        timeoutMs: input.config.timeoutMs,
      },
    );
    if (!res || res.stopReason !== "stop" || !res.answers) {
      return {
        kind: "bad_response",
        ...(typeof res?.stopReason === "string" ? { stopReason: res.stopReason } : {}),
        ...(res?.stopReason === "error" && res.errorMessage === `Provider is not configured: ${input.config.provider}`
          ? { classifierAuthMissing: true }
          : {}),
      };
    }
    const selected = selectArchiveHintsDetailed(kept, res.answers, input.config.threshold, input.config.maxHints);
    const scored = (): RaceResult => ({ kind: "scored", stopReason: "stop", selected });
    const choice = res.answers.which_archived_branch;
    const options = questions.which_archived_branch;
    if (options?.type !== "choice" || !options.criteria.current_only || !selected.hints.length) return scored();
    if (choice?.type !== "choice" || choice.choice === "current_only") {
      selected.belowReason = choice?.type === "choice" ? "current_only" : "missing_choice";
      selected.hints = [];
      return scored();
    }
    // Only a request to resume or revisit a dead end bypasses factual verification.
    const b = selected.boolProbs;
    if (b.resumes_archived >= b.recalls_archived || b.repeats_dead_end >= b.recalls_archived) return scored();
    const candidate = candidates.find(c => c.tip === selected.hints[0]!.tip)!;
    const card = (state.archived_branches as JsonObject)[candidate.semanticKey] as JsonObject;
    const passage = card.excerpt || card.conclusion || card.user_ask;
    if (!passage || candidate.excerpt) return scored();
    const lastExchange = card.conclusion || card.user_ask;
    const evidence = { passage, ...(card.excerpt && lastExchange ? { last_exchange: lastExchange } : {}) };
    selected.hints = selected.hints.slice(0, 1);
    const p = choice.probabilities?.[candidate.semanticKey] ?? 0;
    if (p < 0.70) {
      selected.belowReason = "branch_score";
      selected.hints = [];
      return scored();
    }
    if (p >= 0.98 && selected.gateScore >= 0.90) return scored();
    const remaining = Math.floor(expires - performance.now());
    if (remaining <= 0 || ac.signal.aborted) return { kind: "timeout" };
    const active = state.active_branch as JsonObject;
    const check = await registry.classify!(model, {
      state: {
        active: active.recent_turns ?? {},
        ...(active.carried_from_last_graft ? { carried_from_last_graft: active.carried_from_last_graft } : {}),
        question: state.current_user_ask!, evidence,
      },
      questions: RECALL_CHECK,
    }, { signal: ac.signal, timeoutMs: remaining });
    if (check.stopReason !== "stop" || !check.answers) return { kind: "bad_response" };
    if (Math.min(readBoolProb(check.answers, "same"), readBoolProb(check.answers, "needed")) < 0.70) {
      selected.belowReason = "evidence";
      selected.hints = [];
    }
    return scored();
  })().catch((err): RaceResult => ({
    kind: "error",
    errorMessage: err instanceof Error ? err.message : String(err),
  }));

  try {
    const raced = await Promise.race([call, deadline]);
    if (raced.kind === "timeout") {
      return finish([], { outcome: "timeout", ...packDiag });
    }
    if (raced.kind === "error") {
      return finish([], { outcome: "error", ...packDiag, errorMessage: raced.errorMessage });
    }
    if (raced.kind === "bad_response") {
      return finish([], {
        outcome: "bad_response",
        ...packDiag,
        ...(raced.stopReason !== undefined ? { stopReason: raced.stopReason } : {}),
        ...(raced.classifierAuthMissing ? { classifierAuthMissing: true } : {}),
      });
    }
    const { hints, boolProbs, gateScore, choiceTopK } = raced.selected;
    if (boolProbs.recalls_archived > Math.max(boolProbs.resumes_archived, boolProbs.repeats_dead_end)) {
      for (const hint of hints) {
        hint.factualRecall = true;
        if (!input.contextualRecall) continue;
        const candidate = candidates.find(c => c.tip === hint.tip)!;
        const card = (state.archived_branches as JsonObject)[candidate.semanticKey] as JsonObject;
        const refs = card.excerpt
          ? (tier === L1_TIER_RICH ? candidate.richRefs : candidate.mediumRefs)
          : card.conclusion || card.user_ask ? candidate.lastRefs : undefined;
        if (refs) hint.refs = refs;
      }
    }
    return finish(hints, {
      outcome: hints.length > 0 ? "hit" : "below_threshold",
      ...(raced.selected.belowReason ? { belowReason: raced.selected.belowReason } : {}),
      ...packDiag,
      stopReason: raced.stopReason,
      boolProbs,
      gateScore: Math.round(gateScore * 10_000) / 10_000,
      ...(choiceTopK ? { choiceTopK } : {}),
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * A missing classifier, timeout or error leaves the turn without reminders.
 */
export async function evaluateArchiveHints(input: EvaluateArchiveHintsInput): Promise<ArchiveHint[]> {
  return (await evaluateArchiveHintsWithDiagnostics(input)).hints;
}

const SHADOW_EN_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "what", "how", "why", "when", "where",
  "are", "was", "were", "can", "could", "would", "should", "not", "just", "into", "about",
  "have", "has", "had", "will", "does", "did", "done", "please", "help", "check", "look",
  "continue", "next", "then", "also", "still", "more", "some", "any", "all", "here", "there",
]);

const SHADOW_CJK_STOPWORDS = new Set([
  "什么", "怎么", "怎样", "为什么", "可以", "这个", "那个", "这些", "那些", "继续", "一下",
  "现在", "刚才", "之前", "以后", "然后", "已经", "没有", "不是", "就是", "还是", "或者",
  "我们", "你们", "他们", "她们", "自己", "当时", "觉得", "知道", "看看", "帮我", "好的",
  "好吧", "谢谢", "早安", "晚安", "你好", "一下", "出来", "进去", "回来", "过去", "这里",
  "那里", "哪里", "多少", "几个", "一样", "不同", "问题", "情况", "时候", "东西", "事情",
]);

const CJK_SPLIT_RE = /[的了是在有和与就都也很把被对从给到吗呢吧啊呀哦嘛着过跟并而但又还再说看问]/g;
const SHADOW_PAST_MAX_CHARS = 1400;
const SHADOW_SEPARATOR = "\n---\n";
const SHADOW_RECENT_MAX_CHARS = 2400;
const SHADOW_NOW_MAX_CHARS = 500;

/**
 * Extracts distinctive CJK and Latin query terms for local archive keyword recall.
 */
export function extractArchiveQueryTerms(rawPrompt: string): string[] {
  return queryTermsForRecall(rawPrompt, false);
}

function queryTermsForRecall(rawPrompt: string, contextual: boolean, limit = 16): string[] {
  const cleaned = cleanText(citationProse(rawPrompt, true)).replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const terms: string[] = [];
  const bigrams = new Set<string>();
  const trigrams = new Set<string>();
  const seen = new Set<string>();
  const add = (t: string) => {
    const k = t.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    terms.push(t);
  };

  // Latin / identifier tokens (length >= 3)
  for (const m of cleaned.matchAll(/[A-Za-z0-9][A-Za-z0-9._/-]{2,}/g)) {
    const tok = m[0]!.replace(/^[._/-]+|[._/-]+$/g, "");
    if (tok.length < 3) continue;
    const low = tok.toLowerCase();
    if (SHADOW_EN_STOPWORDS.has(low) || /^\d+$/.test(low)) continue;
    add(low);
  }

  const isCoveredByCjkStopwords = (piece: string): boolean => {
    const n = piece.length;
    const dp = new Array<boolean>(n + 1).fill(false);
    dp[0] = true;
    for (let i = 0; i < n; i++) {
      if (!dp[i]) continue;
      if (CJK_SPLIT_RE.test(piece[i]!)) {
        CJK_SPLIT_RE.lastIndex = 0;
        dp[i + 1] = true;
      }
      CJK_SPLIT_RE.lastIndex = 0;
      for (let len = 2; len <= 4 && i + len <= n; len++) {
        if (SHADOW_CJK_STOPWORDS.has(piece.slice(i, i + len))) dp[i + len] = true;
      }
    }
    return dp[n] === true;
  };

  // CJK runs split on common structural/question particles so phrases like "吕芳呢？" -> "吕芳"
  for (const m of cleaned.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    if (isCoveredByCjkStopwords(m[0]!)) continue;
    const pieces = m[0]!.split(CJK_SPLIT_RE).filter((p) => p.length >= 2);
    for (const p of pieces) {
      if (isCoveredByCjkStopwords(p)) continue;
      if (p.length <= 8 && !SHADOW_CJK_STOPWORDS.has(p)) {
        add(p);
      }
      if (p.length > 4) {
        // Add 2-char and 3-char sliding sub-terms for longer unpunctuated CJK phrases
        for (let i = 0; i <= p.length - 3; i++) {
          const tri = p.slice(i, i + 3);
          if (!SHADOW_CJK_STOPWORDS.has(tri)) {
            if (contextual) trigrams.add(tri);
            else add(tri);
          }
        }
        for (let i = 0; i <= p.length - 2; i++) {
          const bi = p.slice(i, i + 2);
          if (!SHADOW_CJK_STOPWORDS.has(bi)) {
            if (contextual) bigrams.add(bi);
            else add(bi);
          }
        }
      }
    }
  }

  terms.sort((a, b) => b.length - a.length);
  if (!contextual) return terms.slice(0, limit);
  // Two-character topic names otherwise lose to overlapping fragments of longer phrases.
  const isShort = (t: string) => t.length <= 4 || /^[a-z0-9._/-]+$/i.test(t);
  const ranked = [...terms.filter(isShort), ...bigrams, ...terms.filter(t => !isShort(t)), ...trigrams];
  return [...new Set(ranked)].slice(0, limit);
}

export interface ArchiveKeywordMatch {
  ref: string;
  tip: string;
  tipLine: number;
  line: number;
  matchedTerms: number;
  snippet: string;
}

/**
 * Redaction-safe local keyword search over archived-only content entries (never touches active
 * branch entries or branch-local hidden/redacted entries).
 */
export function findArchiveKeywordMatches(
  allEntries: readonly SessionEntry[],
  activeBranch: readonly SessionEntry[],
  sessionId: string,
  activeLeafId: string | null,
  rawPrompt: string,
  maxSnippets = 1,
  maxCandidates = DEFAULT_ARCHIVE_HINTS_CONFIG.maxCandidates,
  remaining = Infinity,
): { queryTermCount: number; totalArchivedTips: number; matches: ArchiveKeywordMatch[] } {
  const terms = extractArchiveQueryTerms(rawPrompt);
  const { index, candidates, totalArchivedTips } = buildArchiveCandidatesInternal(
    allEntries,
    activeBranch,
    sessionId,
    activeLeafId,
    maxCandidates,
    undefined,
    false,
  );
  if (terms.length === 0 || candidates.length === 0) {
    return { queryTermCount: terms.length, totalArchivedTips, matches: [] };
  }

  const activeSet = new Set(activeBranch.map((e) => e.id));
  const bestByEntry = new Map<
    string,
    {
      entry: SessionEntry;
      line: number;
      tip: string;
      tipLine: number;
      headline?: string;
      matchedTerms: number;
      weight: number;
      text: string;
      role: string;
      branchIdx: SessionIndex;
      tipEffective: readonly SessionEntry[];
      posInEffective: number;
    }
  >();

  for (const cand of candidates) {
    const tipId = index.idByLine.get(cand.tipLine);
    const tipEntry = tipId ? index.byId.get(tipId) : undefined;
    if (!tipEntry) continue;
    const rawPath = getPathToEntry(index.byId, tipEntry.id);
    const branchIdx = createBranchIndexView(index, rawPath);
    const readFreshness = buildAcmReadFreshnessIndex(rawPath, index);
    const effective = sliceEffectiveBranch(rawPath);

    for (let i = 0; i < effective.length; i++) {
      const entry = effective[i]!;
      if (activeSet.has(entry.id)) continue;
      if (branchIdx.hiddenIds.has(entry.id)) continue;
      if (entry.type === "branch_summary") continue;
      if (!isContentBearingEntry(entry) || isExcludedBashExecution(entry)) continue;
      const role = entryRole(entry);
      if (role === "assistant" && isGraftOnlyAssistantEntry(entry, branchIdx.replacements)) continue;
      if (role === "toolResult" && isGraftStagedToolResult(entry, branchIdx.replacements)) continue;
      if (role === "toolResult" && isStaleAcmReadToolResult(entry, branchIdx, readFreshness)) continue;

      const raw = extractNodeText(entry, branchIdx.replacements);
      const text = role === "user" ? citationProse(raw, true) : raw;
      if (!text) continue;
      const lower = text.toLowerCase();

      let matchedTerms = 0;
      let weight = 0;
      for (const term of terms) {
        const pos = lower.indexOf(term.toLowerCase());
        if (pos >= 0) {
          matchedTerms++;
          weight += Math.min(8, term.length) * 2;
        }
      }
      if (matchedTerms === 0) continue;

      // Slight preference for human/assistant dialogue over raw tool dumps on equal term hits
      if (role === "user" || role === "assistant") weight += 3;
      const line = index.lineById.get(entry.id) ?? 0;
      const prev = bestByEntry.get(entry.id);
      if (!prev || cand.tipLine > prev.tipLine) {
        bestByEntry.set(entry.id, {
          entry,
          line,
          tip: cand.tip,
          tipLine: cand.tipLine,
          ...(cand.headline ? { headline: cand.headline } : {}),
          matchedTerms,
          weight,
          text: raw,
          role,
          branchIdx,
          tipEffective: effective,
          posInEffective: i,
        });
      }
    }
  }

  const ranked = [...bestByEntry.values()].sort(
    (a, b) =>
      b.matchedTerms - a.matchedTerms ||
      b.weight - a.weight ||
      b.line - a.line,
  );

  const picked: ArchiveKeywordMatch[] = [];
  const neighbors = new Map<ArchiveKeywordMatch, string>();
  const usedTips = new Set<string>();
  const cap = Math.max(1, Math.min(3, Math.floor(maxSnippets)));
  for (const item of ranked) {
    if (picked.length >= cap) break;
    if (usedTips.has(item.tip)) continue;
    usedTips.add(item.tip);

    const label = `[${formatLine(item.line)} ${item.role}] `;
    const width = Math.min(900, remaining - label.length);
    if (width < 32) break;
    const prose = item.role === "user" ? citationParts(item.text) : [{ text: item.text }];
    const core = focusProse(prose, terms, width);
    if (!core.termCount) continue;
    const match = { ref: formatLine(item.line), tip: item.tip, tipLine: item.tipLine, line: item.line,
      matchedTerms: core.termCount, snippet: label + core.text };
    picked.push(match);
    remaining -= match.snippet.length + SHADOW_SEPARATOR.length;

    // Reserve space for all matched passages before spending any on neighbors.
    const neighbor = item.tipEffective[item.posInEffective + 1] ?? item.tipEffective[item.posInEffective - 1];
    if (
      neighbor &&
      !activeSet.has(neighbor.id) &&
      !item.branchIdx.hiddenIds.has(neighbor.id) &&
      neighbor.type !== "branch_summary" &&
      isContentBearingEntry(neighbor)
    ) {
      const nRole = entryRole(neighbor);
      if (nRole === "user" || nRole === "assistant") {
        const raw = extractNodeText(neighbor, item.branchIdx.replacements);
        const text = nRole === "user" ? clipProse(raw, 360) : clipFlex(raw, 360);
        if (text) neighbors.set(match, `\n[${formatLine(index.lineById.get(neighbor.id) ?? 0)} ${nRole}] ${text}`);
      }
    }

  }
  remaining += SHADOW_SEPARATOR.length;
  for (const [match, extra] of neighbors) {
    if (extra.length > remaining) continue;
    match.snippet += extra;
    remaining -= extra.length;
  }

  return { queryTermCount: terms.length, totalArchivedTips, matches: picked };
}

function buildShadowQuestions(): Record<string, ClassifierQuestion> {
  return {
    link: {
      type: "bool",
      instructions: "`now` 更可能是在接 `past` 里的具体人、梗、发现或未说完的话吗？",
      criteria: {
        true: "在延续或追问这段具体经历，简短接梗也算",
        false: "只是同词、泛泛寒暄、新话题或指向 recent 中的不同对象",
      },
    },
    extra: {
      type: "bool",
      instructions: "`past` 提供了 `recent` 缺少的、会改变对 `now` 的理解的具体信息吗？",
      criteria: {
        true: "过去片段能补上这句话所指的具体背景",
        false: "只靠最近几句就已能理解，或过去片段与当前问题无关",
      },
    },
  };
}

interface AcmReadFreshnessIndex {
  posById: Map<string, number>;
  latestEditPosByTarget: Map<string, number>;
  latestGlobalEditLineByTarget: Map<string, number>;
}

function buildAcmReadFreshnessIndex(rawPath: readonly SessionEntry[], fullIndex?: SessionIndex): AcmReadFreshnessIndex {
  const posById = new Map<string, number>();
  const latestEditPosByTarget = new Map<string, number>();
  for (let i = 0; i < rawPath.length; i++) {
    const e = rawPath[i]!;
    posById.set(e.id, i);
    const raw = e as unknown as { type?: unknown; targetId?: unknown };
    if (raw.type === "context_edit" && typeof raw.targetId === "string") {
      latestEditPosByTarget.set(raw.targetId, i);
    }
  }
  const latestGlobalEditLineByTarget = new Map<string, number>();
  if (fullIndex) {
    for (const e of fullIndex.entries) {
      const raw = e as unknown as { type?: unknown; targetId?: unknown };
      if (raw.type === "context_edit" && typeof raw.targetId === "string") {
        const line = fullIndex.lineById.get(e.id);
        if (line !== undefined) latestGlobalEditLineByTarget.set(raw.targetId, line);
      }
    }
  }
  return { posById, latestEditPosByTarget, latestGlobalEditLineByTarget };
}

function extractAcmReadSourceRefs(entry: SessionEntry, index: SessionIndex): string[] | undefined {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
  const msg = entry.message as { toolName?: unknown; details?: { ref?: unknown; dialogueSourceIds?: string[] }; content?: unknown };
  if (msg.toolName !== "acm_read" && msg.toolName !== "acm_path") return [];
  const refs = new Set<string>();
  if (typeof msg.details?.ref === "string") refs.add(msg.details.ref);
  if (Array.isArray(msg.details?.dialogueSourceIds)) {
    for (const id of msg.details.dialogueSourceIds) {
      const line = index.lineById.get(id);
      if (!line) return undefined;
      refs.add(formatLine(line));
    }
  }
  if (Array.isArray(msg.content)) {
    const textPart = msg.content.find((p): p is { type: "text"; text: string } =>
      Boolean(
        p &&
          typeof p === "object" &&
          (p as { type?: unknown }).type === "text" &&
          typeof (p as { text?: unknown }).text === "string",
      ),
    );
    if (textPart) {
      try {
        const parsed = JSON.parse(textPart.text) as {
          ref?: unknown;
          callRef?: unknown;
          view?: string;
          adjacent?: { prev?: { ref?: unknown }; next?: { ref?: unknown } };
        };
        if (parsed?.view === "dialogue" && !msg.details?.dialogueSourceIds) {
          // A line-only receipt cannot establish source identity after a fork.
          return undefined;
        }
        if (typeof parsed?.ref === "string") refs.add(parsed.ref);
        if (typeof parsed?.callRef === "string") refs.add(parsed.callRef);
        if (typeof parsed?.adjacent?.prev?.ref === "string") refs.add(parsed.adjacent.prev.ref);
        if (typeof parsed?.adjacent?.next?.ref === "string") refs.add(parsed.adjacent.next.ref);
      } catch {
        // ignore non-JSON content
      }
    }
  }
  return [...refs];
}

function isStaleAcmReadToolResult(
  entry: SessionEntry,
  branchIdx: SessionIndex,
  freshness: AcmReadFreshnessIndex,
  effectiveReadPos?: number,
  visited = new Set<string>(),
): boolean {
  if (entry.type !== "message" || entry.message.role !== "toolResult") return false;
  if (branchIdx.replacements.has(entry.id)) return false;
  const msg = entry.message as { toolName?: unknown; details?: { dialogueSourceIds?: unknown } };
  if (msg.toolName !== "acm_read" && msg.toolName !== "acm_path") return false;
  if (visited.has(entry.id)) return false;
  visited.add(entry.id);

  const ownPos = freshness.posById.get(entry.id);
  const readPos =
    effectiveReadPos !== undefined && ownPos !== undefined
      ? Math.min(effectiveReadPos, ownPos)
      : (effectiveReadPos ?? ownPos);
  const hasDialogueSourceIds = msg.toolName === "acm_path" && Array.isArray(msg.details?.dialogueSourceIds);
  const readLine = branchIdx.lineById.get(entry.id);

  const rawRefs = extractAcmReadSourceRefs(entry, branchIdx);
  if (!rawRefs) return true;
  for (const rawRef of rawRefs) {
    const line = parseLineRef(rawRef);
    if (line === null) continue;
    const srcId = branchIdx.idByLine.get(line);
    if (!srcId) continue;
    if (branchIdx.hiddenIds.has(srcId)) return true;
    const editPos = freshness.latestEditPosByTarget.get(srcId);
    if (editPos !== undefined) {
      if (readPos === undefined || editPos > readPos) return true;
    } else if (branchIdx.replacements.has(srcId)) {
      if (hasDialogueSourceIds && readLine !== undefined) {
        const globalEditLine = freshness.latestGlobalEditLineByTarget.get(srcId);
        if (globalEditLine === undefined || globalEditLine > readLine) return true;
      } else {
        return true;
      }
    }
    const srcEntry = branchIdx.byId.get(srcId);
    if (srcEntry && isStaleAcmReadToolResult(srcEntry, branchIdx, freshness, readPos, visited)) {
      return true;
    }
  }
  return false;
}

function isCloneableSystemOneBase(m: unknown, provider: string): m is { provider: string; api: string; id: string; name?: string } {
  if (!m || typeof m !== "object") return false;
  const cand = m as { provider?: unknown; api?: unknown; id?: unknown };
  return (
    cand.provider === provider &&
    (cand.api === "typesafe-system-one" || cand.api === "cloudflare-workers-ai-system-one") &&
    typeof cand.id === "string"
  );
}

function resolveShadowClassifierModel(
  registry: ClassifierRegistryLike,
  provider: string,
  modelId: string,
): { model: unknown; fallbackBase?: unknown } | undefined {
  if (typeof registry.findOfType === "function") {
    try {
      const exact = registry.findOfType("classifier", provider, modelId);
      if (exact) return { model: exact };
    } catch {
      // fall through to same-provider System One catalog lookup
    }
  }
  if (typeof registry.getModelsOfType === "function") {
    try {
      const list = registry.getModelsOfType("classifier", provider);
      const base = list.find((m) => isCloneableSystemOneBase(m, provider));
      if (base) return { model: { ...base, id: modelId }, fallbackBase: base };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface EvaluateArchiveHintsShadowInput {
  allEntries: readonly SessionEntry[];
  activeBranch: readonly SessionEntry[];
  sessionId: string;
  activeLeafId: string | null;
  userPrompt: string;
  ctx: ExtensionContext;
  config: Required<ArchiveHintsShadowConfig>;
  maxCandidates?: number;
  signal?: AbortSignal;
}

export interface EvaluateArchiveHintsShadowResult {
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

/**
 * Out-of-band opt-in shadow evaluator: combines redaction-safe local keyword recall over archived
 * branches with a 2-question decision model check. Never mutates context or injects hints.
 */
export async function evaluateArchiveHintsShadow(
  input: EvaluateArchiveHintsShadowInput,
): Promise<EvaluateArchiveHintsShadowResult> {
  const startedAt = performance.now();
  const base = {
    promptVersion: ARCHIVE_HINTS_SHADOW_PROMPT_VERSION,
    classifierProvider: input.config.provider,
    classifierModel: input.config.model,
    threshold: input.config.threshold,
  };
  const finish = (
    extra: Omit<
      EvaluateArchiveHintsShadowResult,
      "promptVersion" | "elapsedMs" | "classifierProvider" | "classifierModel" | "threshold"
    >,
  ): EvaluateArchiveHintsShadowResult => ({
    ...base,
    ...extra,
    elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
  });

  if (!input.config.enabled) {
    return finish({ outcome: "skipped_disabled", queryTermCount: 0, matchedRefs: [], wouldSelectRefs: [] });
  }
  if (input.signal?.aborted) {
    return finish({ outcome: "aborted", queryTermCount: 0, matchedRefs: [], wouldSelectRefs: [] });
  }

  const { queryTermCount, totalArchivedTips, matches } = findArchiveKeywordMatches(
    input.allEntries,
    input.activeBranch,
    input.sessionId,
    input.activeLeafId,
    input.userPrompt,
    input.config.maxSnippets,
    input.maxCandidates ?? DEFAULT_ARCHIVE_HINTS_CONFIG.maxCandidates,
    SHADOW_PAST_MAX_CHARS,
  );
  if (totalArchivedTips === 0) {
    return finish({ outcome: "no_candidates", queryTermCount, matchedRefs: [], wouldSelectRefs: [] });
  }
  if (matches.length === 0) {
    return finish({ outcome: "no_keyword_match", queryTermCount, matchedRefs: [], wouldSelectRefs: [] });
  }

  const matchedRefs = matches.map((m) => ({ ref: m.ref, tip: m.tip, matchedTerms: m.matchedTerms }));
  const registry = (input.ctx as { modelRegistry?: unknown }).modelRegistry as ClassifierRegistryLike | undefined;
  if (!registry || typeof registry.classify !== "function") {
    return finish({ outcome: "no_classifier", queryTermCount, matchedRefs, wouldSelectRefs: [] });
  }
  const resolvedModel = resolveShadowClassifierModel(
    registry,
    input.config.provider,
    input.config.model,
  );
  if (!resolvedModel) {
    return finish({ outcome: "no_classifier", queryTermCount, matchedRefs, wouldSelectRefs: [] });
  }
  const model = resolvedModel.model;
  let fallbackHeaders: Record<string, string> | undefined;
  if (resolvedModel.fallbackBase && typeof registry.getApiKeyAndHeaders === "function") {
    try {
      const auth = await registry.getApiKeyAndHeaders(resolvedModel.fallbackBase);
      if (auth?.ok && auth.headers && Object.keys(auth.headers).length > 0) {
        fallbackHeaders = auth.headers;
      }
    } catch {
      // ignore; classify() handles auth resolution directly
    }
  }

  const index = buildSessionIndex(input.allEntries, input.sessionId, input.activeBranch);
  const activeData = extractActiveBranchData(index, input.activeBranch, L1_TIER_STANDARD, false);
  const recentLines: string[] = [];
  for (const t of activeData.recentTurns.slice(-3)) {
    if (t.user) recentLines.push(`user: ${t.user}`);
    if (t.asst) recentLines.push(`assistant: ${t.asst}`);
  }
  const recent = clipFlex(recentLines.join("\n") || "(empty)", SHADOW_RECENT_MAX_CHARS);
  const now = clipProse(input.userPrompt, SHADOW_NOW_MAX_CHARS);
  const past = matches.map(m => m.snippet).join(SHADOW_SEPARATOR);
  const state: JsonObject = { now, recent, past };
  const questions = buildShadowQuestions();

  const ac = new AbortController();
  const onParentAbort = () => ac.abort();
  if (input.signal) {
    if (input.signal.aborted) ac.abort();
    else input.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  type ShadowRace =
    | { kind: "aborted" }
    | { kind: "timeout" }
    | { kind: "error"; errorMessage: string }
    | { kind: "bad_response"; stopReason?: string; classifierAuthMissing?: true }
    | { kind: "scored"; stopReason: string; link: number; extra: number };

  const deadline = new Promise<ShadowRace>((resolve) => {
    timer = setTimeout(() => {
      ac.abort();
      resolve(input.signal?.aborted ? { kind: "aborted" } : { kind: "timeout" });
    }, input.config.timeoutMs);
  });

  const call = (async (): Promise<ShadowRace> => {
    const res = await registry.classify!(
      model,
      { state, questions },
      {
        signal: ac.signal,
        timeoutMs: input.config.timeoutMs,
        ...(fallbackHeaders ? { headers: fallbackHeaders } : {}),
      },
    );
    if (input.signal?.aborted) return { kind: "aborted" };
    if (!res || res.stopReason !== "stop" || !res.answers) {
      return {
        kind: "bad_response",
        ...(typeof res?.stopReason === "string" ? { stopReason: res.stopReason } : {}),
        ...(res?.stopReason === "error" && res.errorMessage === `Provider is not configured: ${input.config.provider}`
          ? { classifierAuthMissing: true }
          : {}),
      };
    }
    const readStrictBool = (key: string): number | null => {
      const ans = res.answers?.[key];
      if (ans && ans.type === "bool" && typeof ans.probability === "number" && Number.isFinite(ans.probability) && ans.probability >= 0 && ans.probability <= 1) {
        return ans.probability;
      }
      return null;
    };
    const link = readStrictBool("link");
    const extra = readStrictBool("extra");
    if (link === null || extra === null) {
      return { kind: "bad_response", stopReason: res.stopReason };
    }
    return { kind: "scored", stopReason: res.stopReason, link, extra };
  })().catch((err): ShadowRace => {
    if (input.signal?.aborted) return { kind: "aborted" };
    return { kind: "error", errorMessage: err instanceof Error ? err.message : String(err) };
  });

  try {
    const raced = await Promise.race([call, deadline]);
    if (raced.kind === "aborted") {
      return finish({ outcome: "aborted", queryTermCount, matchedRefs, wouldSelectRefs: [] });
    }
    if (raced.kind === "timeout") {
      return finish({ outcome: "timeout", queryTermCount, matchedRefs, wouldSelectRefs: [] });
    }
    if (raced.kind === "error") {
      return finish({ outcome: "error", queryTermCount, matchedRefs, wouldSelectRefs: [], errorMessage: raced.errorMessage });
    }
    if (raced.kind === "bad_response") {
      return finish({
        outcome: "bad_response",
        queryTermCount,
        matchedRefs,
        wouldSelectRefs: [],
        ...(raced.stopReason !== undefined ? { stopReason: raced.stopReason } : {}),
        ...(raced.classifierAuthMissing ? { classifierAuthMissing: true } : {}),
      });
    }
    const rawGate = Math.min(raced.link, raced.extra);
    const wouldHit = raced.link >= input.config.threshold && raced.extra >= input.config.threshold;
    const link = Math.round(raced.link * 10_000) / 10_000;
    const extra = Math.round(raced.extra * 10_000) / 10_000;
    const gateScore = Math.round(rawGate * 10_000) / 10_000;
    const wouldSelectRefs = wouldHit
      ? matches.map((m) => ({ ref: m.ref, tip: m.tip, score: gateScore }))
      : [];
    return finish({
      outcome: wouldHit ? "would_hit" : "below_threshold",
      queryTermCount,
      matchedRefs,
      scores: { link, extra },
      gateScore,
      wouldSelectRefs,
      stopReason: raced.stopReason,
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (input.signal) input.signal.removeEventListener("abort", onParentAbort);
  }
}