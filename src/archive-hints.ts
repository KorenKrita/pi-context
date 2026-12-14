import type { ClassifierAnswer, ClassifierQuestion, JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
  collectCarriedUserIdsInGraft,
  createBranchIndexView,
  entryRole,
  extractNodeEffects,
  extractNodeText,
  findContainingAssistantBatch,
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
  extractVisibleToolResultText,
  isGraftOnlyAssistantEntry,
  isGraftStagedToolResult,
  resolveBranchHeadline,
  type AcmGraftDetails,
} from "./graft.js";
import { isExcludedBashExecution, type ArchiveHint } from "./telemetry.js";

export type { ArchiveHint };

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
}

export const DEFAULT_ARCHIVE_HINTS_CONFIG: Required<ArchiveHintsConfig> = {
  enabled: true,
  provider: "typesafe",
  model: "jev-latest",
  threshold: 0.65,
  timeoutMs: 4000,
  maxHints: 2,
  maxCandidates: 60,
};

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
  classify?: (
    model: unknown,
    context: { state: JsonObject; questions: Record<string, ClassifierQuestion> },
    options?: {
      signal?: AbortSignal;
      timeoutMs?: number;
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

const SYNTHETIC_USER_PROMPT_PATTERNS: readonly RegExp[] = [
  // T3 Code scheduled tasks, cross-thread agent messages, and MCP/CLI tool-sent envelopes explicitly tag themselves as non-user.
  /^\[T3 Code:[^\]]*\bnot (?:from )?the user\b[^\]]*\]/,
  // T3 Code orchestrator single and batched delegated-task completion callbacks.
  /^Delegated tasks?\s+node:delegated-task:/,
  // Host auto-resume prompts injected after interrupted turns.
  /^Continue where you left off\.\s+Your last turn was cut short\b/,
];

// T3 Code server-restart / provider-exit cancelled-background-work note (standalone, prepended to auto-resume,
// or prepended with "\n\nUser message:\n<body...>" before a real human turn).
const RESTART_CANCELLED_NOTE_RE =
  /^Note:\s+(?:the T3 server restarted|the agent runtime process exited),\s+and this background work was cancelled before it finished\.[^\r\n]*(?:\r?\n- [^\r\n]*)*(?:\r?\n\r?\n([\s\S]*))?$/;

/**
 * Identifies host-synthesized prompts delivered with role/messageType "user" so L1 archive hints
 * skip automated scheduled tasks, subagent callbacks, and auto-resume turns without affecting
 * human messages (including <skill ...> invocations, pasted job notices, or human turns preceded by
 * a T3 cancelled-background-work note and `User message:` body).
 */
export function isSyntheticUserPrompt(rawPrompt: string): boolean {
  const trimmed = rawPrompt.trimStart();
  if (!trimmed) return false;
  if (SYNTHETIC_USER_PROMPT_PATTERNS.some((re) => re.test(trimmed))) return true;
  const noteMatch = RESTART_CANCELLED_NOTE_RE.exec(trimmed);
  if (!noteMatch) return false;
  const trailing = noteMatch[1];
  if (!trailing) return true;
  const userSectionMatch = /^User message:\r?\n([\s\S]*)$/.exec(trailing);
  if (!userSectionMatch) return true;
  const userBody = userSectionMatch[1]!.trimStart();
  if (!userBody) return true;
  return SYNTHETIC_USER_PROMPT_PATTERNS.some((re) => re.test(userBody));
}

export function normalizePromptKey(raw: string): string {
  return cleanText(raw).replace(/\s+/g, " ").trim();
}

function clipText(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function clipHeadTail(raw: string, headChars: number, tailChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= headChars + tailChars + 5) return cleaned;
  return `${cleaned.slice(0, headChars)} … ${cleaned.slice(-tailChars)}`;
}

export function clipFlex(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 10) return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
  const inner = maxChars - 3;
  const head = Math.floor(inner / 2);
  const tail = inner - head;
  return `${cleaned.slice(0, head)} … ${cleaned.slice(-tail)}`;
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
  return `…${text.slice(start)}`;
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
    if (typeof rep === "string") return cleanText(rep).trim();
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
  return picked.join("_").slice(0, maxChars).replace(/_+$/, "");
}

function makeSemanticKey(tip: string, primaryLabel: string, disambiguator?: string): string {
  const baseSlug = buildSlugFromLabel(primaryLabel, disambiguator ? 20 : 36);
  const extraSlug = disambiguator ? buildSlugFromLabel(disambiguator, 20) : "";
  const parts = [baseSlug, extraSlug].filter((s, idx, arr) => Boolean(s) && arr.indexOf(s) === idx);
  const slug = parts.join("_").slice(0, 40).replace(/_+$/, "");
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

function extractActiveBranchData(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  tier: L1DetailTier = L1_TIER_STANDARD,
  useRichExtraction = false,
): ActiveBranchData {
  const effective = sliceEffectiveBranch(activeBranch);
  const clip = useRichExtraction ? clipFlex : clipText;
  let carriedFromLastGraft: string | undefined;

  // 1. Scan visible branch_summary entries on effective window (newest first):
  //    keep synthesis ONLY from the newest visible summary, while collecting carried verbatim refs
  //    across all visible summaries in the effective window.
  const carriedRefs: Record<string, string> = {};
  const seenCarried = new Set<string>();
  const appendCarriedRef = (ref: DurableRef) => {
    if (Object.keys(carriedRefs).length >= tier.activeCarriedRefsMax) return;
    const resolvedLine = resolveDurableRefLine(ref, index);
    if (!resolvedLine || seenCarried.has(ref.entryId) || index.hiddenIds.has(ref.entryId)) return;
    seenCarried.add(ref.entryId);
    const src = index.byId.get(ref.entryId);
    if (!src) return;
    const text = clip(extractNodeText(src, index.replacements), tier.activeCarriedRefChars);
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
            for (const r of b.refs) appendCarriedRef(r);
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
      cur = {
        line: index.lineById.get(e.id) ?? 0,
        user: clip(extractNodeText(e, index.replacements), tier.activeTurnUserMax),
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
      refsObj[k] = clipFlex(v, tier.activeCarriedRefChars);
    }
    out.carried_refs = refsObj;
  }
  const recentTurns: JsonObject = {};
  for (const t of data.recentTurns.slice(-tier.activeRecentTurnsMax)) {
    const turnObj: JsonObject = {
      ...(t.user ? { user_ask: clipFlex(t.user, tier.activeTurnUserMax) } : {}),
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
interface InternalArchiveCandidate extends ArchiveCandidate {
  richUserAsk?: string;
  richConclusion?: string;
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
): { index: SessionIndex; candidates: InternalArchiveCandidate[]; totalArchivedTips: number; redactedOmitted: number } {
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
    return { index, candidates: [], totalArchivedTips: archivedTips.length, redactedOmitted: 0 };
  }

  // Evaluate newest-first and only count valid, non-redacted candidates toward maxCandidates,
  // then sort chronologically for timeline order.
  archivedTips.sort((a, b) => b.line - a.line);

  const headlineMaps = buildDepartedHeadlineMaps(index);
  const candidates: InternalArchiveCandidate[] = [];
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

    const exclUserRawTexts = contentExcl
      .filter((e) => entryRole(e) === "user")
      .map((e) => extractNodeText(e, branchIndex.replacements))
      .filter((t) => cleanText(t).replace(/\s+/g, " ").trim().length > 0);
    const exclAsstProses = contentExcl
      .filter((e) => entryRole(e) === "assistant")
      .map((e) => extractAssistantVisibleProse(e, branchIndex.replacements))
      .filter(Boolean);

    let lastUserRaw = exclUserRawTexts.length > 0 ? exclUserRawTexts[exclUserRawTexts.length - 1] : undefined;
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
    const lastAsstRaw = exclAsstProses.length > 0 ? exclAsstProses[exclAsstProses.length - 1] : undefined;

    // Public ArchiveCandidate fields always preserve standard 240-char / 3-error baseline defaults.
    // Rich fields are populated ONLY for internal L1 elastic tiering (rich/medium).
    const userAsk = lastUserRaw ? clipText(lastUserRaw, L1_TIER_STANDARD.branchUserAskMax) : undefined;
    const richUserAsk =
      includeRichFields && lastUserRaw ? clipFlex(lastUserRaw, L1_TIER_RICH.branchUserAskMax) : undefined;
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

    // If the entire exclusive tail was redacted (no headline, userAsk, conclusion, paths, or excerpt), omit candidate.
    if (!headline && !userAsk && !conclusion && touchedPaths.length === 0 && !excerpt) {
      redactedOmitted++;
      continue;
    }

    const tipStr = formatLine(tipLine);
    const asstLabel = !headline && !userAsk && lastAsstRaw ? (extractAssistantLabel(lastAsstRaw) || undefined) : undefined;
    const labelSource = headline ?? userAsk ?? asstLabel ?? conclusion ?? excerpt ?? touchedPaths[0] ?? "";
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

  return { index, candidates, totalArchivedTips: archivedTips.length, redactedOmitted };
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

function buildBoolQuestions(): Record<string, ClassifierQuestion> {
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
        true: "User asks about concrete earlier findings, discussions, or file analysis, or asks to review/summarize the session's earlier timeline or history recorded in `archived_branches` that is NOT already stated in `active_branch`",
        false: "`active_branch` already states the answer, or user is asking a general/fresh question without needing details from `archived_branches`",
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

function buildClassifierQuestions(candidates: readonly ArchiveCandidate[]): Record<string, ClassifierQuestion> {
  const questions = buildBoolQuestions();

  if (candidates.length >= 2) {
    const titleCounts = new Map<string, number>();
    for (const c of candidates) {
      const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
      titleCounts.set(norm, (titleCounts.get(norm) ?? 0) + 1);
    }
    const criteria: Record<string, string> = {};
    for (const c of candidates) {
      const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
      criteria[c.semanticKey] = buildChoiceCriterion(c, (titleCounts.get(norm) ?? 0) > 1, false);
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
      instructions: CHOICE_INSTRUCTIONS,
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
    return { hints: [], boolProbs, gateScore, ...(choiceTopK ? { choiceTopK } : {}) };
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
    return { hints: [], boolProbs, gateScore };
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
  const userAskSrc = isStandard ? cand.userAsk : (cand.richUserAsk ?? cand.userAsk);
  const conclusionSrc = isStandard ? cand.conclusion : (cand.richConclusion ?? cand.conclusion);
  const excerptSrc = isStandard ? cand.excerpt : (cand.richExcerpt ?? cand.excerpt);
  const errorSrc = isStandard ? cand.errors : (cand.richErrors ?? cand.errors);
  const clippedErrors = errorSrc.slice(0, tier.branchErrorsMax);
  return {
    ...(cand.headline ? { headline: cand.headline } : {}),
    ...(cand.status ? { status: cand.status } : {}),
    ...(cand.hasOpenAsk ? { has_open_ask: true } : {}),
    ...(userAskSrc
      ? { user_ask: isStandard ? userAskSrc : clipFlex(userAskSrc, tier.branchUserAskMax) }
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
    archivedMap[cand.semanticKey] = buildWireCard(cand, compact, formatPath, tier);
    kept.push(cand);
  }

  const state: JsonObject = {
    current_user_ask: clipFlex(rawUserAsk, tier.userPromptMax),
    ...(pathBase ? { path_base: pathBase } : {}),
    active_branch: activeSummary,
    archived_branches: archivedMap,
  };
  const questions = buildClassifierQuestions(kept);
  return { state, questions, kept };
}

function fitCandidatesToBudget(
  rawUserAsk: string,
  richActiveData: ActiveBranchData,
  standardActiveData: ActiveBranchData,
  candidates: readonly InternalArchiveCandidate[],
): {
  state: JsonObject;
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
      const trial = renderWirePayload(rawUserAsk, richActiveData, allFull, tier);
      const m = measure(trial);
      if (m.fits) {
        const keptTips = trial.kept.map((cand) => ({
          tip: cand.tip,
          ...(cand.forkTip ? { forkTip: cand.forkTip } : {}),
          mode: "full" as const,
        }));
        return {
          ...trial,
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

  // Fallback: allocate budget newest-first at standard detail by evaluating the exact outbound wire
  // state (with path_base derived from actually retained paths) and exact choice questions.
  const newestFirst = candidates.slice().sort((a, b) => b.tipLine - a.tipLine);
  let selected: Array<{ cand: InternalArchiveCandidate; compact: boolean }> = [];
  let best: { state: JsonObject; questions: Record<string, ClassifierQuestion>; kept: ArchiveCandidate[] } | null = null;
  let bestChars = 0;
  let bestTokens = 0;

  for (const cand of newestFirst) {
    const fullSelected = [...selected, { cand, compact: false }];
    const fullTrial = renderWirePayload(rawUserAsk, standardActiveData, fullSelected, L1_TIER_STANDARD);
    const fullM = measure(fullTrial);
    if (fullM.fits) {
      selected.push({ cand, compact: false });
      best = fullTrial;
      bestChars = fullM.chars;
      bestTokens = fullM.tokens;
      continue;
    }

    const compactSelected = [...selected, { cand, compact: true }];
    const compactTrial = renderWirePayload(rawUserAsk, standardActiveData, compactSelected, L1_TIER_STANDARD);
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

  const finalPayload = best ?? renderWirePayload(rawUserAsk, standardActiveData, [], L1_TIER_STANDARD);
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
    keptFull,
    keptCompact,
    droppedByBudget: Math.max(0, candidates.length - selected.length),
    wireStateChars: bestChars,
    estJevTokens: bestTokens,
    keptTips,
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
  departedBranchMeta?: ReadonlyMap<string, DepartedBranchMeta>;
}

export interface EvaluateArchiveHintsDiagnostics {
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

/**
 * Single-pass L1 archive terrain evaluator with full decision diagnostics for out-of-band metrics.
 */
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

  const { index, candidates, totalArchivedTips, redactedOmitted } = buildArchiveCandidatesInternal(
    input.allEntries,
    input.activeBranch,
    input.sessionId,
    input.activeLeafId,
    input.config.maxCandidates,
    input.departedBranchMeta,
    true,
  );
  if (candidates.length === 0) {
    return finish([], {
      outcome: "no_candidates",
      totalArchivedTips,
      validCandidates: 0,
      redactedOmitted,
    });
  }

  const rawUserAsk = cleanText(input.userPrompt).replace(/\s+/g, " ").trim();
  if (!rawUserAsk) {
    return finish([], {
      outcome: "skipped_empty_prompt",
      totalArchivedTips,
      validCandidates: candidates.length,
      redactedOmitted,
    });
  }

  const richActiveData = extractActiveBranchData(index, input.activeBranch, L1_TIER_RICH, true);
  const standardActiveData = extractActiveBranchData(index, input.activeBranch, L1_TIER_STANDARD, false);
  const { state, questions, kept, keptFull, keptCompact, droppedByBudget, wireStateChars, estJevTokens, keptTips } =
    fitCandidatesToBudget(rawUserAsk, richActiveData, standardActiveData, candidates);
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
    return {
      kind: "scored",
      stopReason: res.stopReason,
      selected: selectArchiveHintsDetailed(kept, res.answers, input.config.threshold, input.config.maxHints),
    };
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
    return finish(hints, {
      outcome: hints.length > 0 ? "hit" : "below_threshold",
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
 * Single-pass L1 archive terrain evaluator. Runs at most one classifier call per user turn
 * when archived branches exist; fails open silently on missing classifier, timeout, or error.
 */
export async function evaluateArchiveHints(input: EvaluateArchiveHintsInput): Promise<ArchiveHint[]> {
  return (await evaluateArchiveHintsWithDiagnostics(input)).hints;
}