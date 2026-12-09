import type { ClassifierAnswer, ClassifierQuestion, JsonObject } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  buildSessionIndex,
  cleanText,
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
    answers?: Record<string, ClassifierAnswer | undefined>;
  }>;
}

const MAX_STATE_CHARS = 72_000;
const USER_ASK_MAX_CHARS = 2_000;
const ACTIVE_CARRIED_MAX_CHARS = 1_200;
const ACTIVE_CARRIED_REFS_MAX = 6;
const ACTIVE_RECENT_TURNS_MAX = 3;
const BRANCH_USER_ASK_MAX_CHARS = 240;
const BRANCH_CONCLUSION_MAX_CHARS = 240;
const BRANCH_EXCERPT_MAX_CHARS = 240;
const BRANCH_PATHS_MAX = 12;
const BRANCH_ERRORS_MAX = 3;
const DUAL_PEAK_SUM_MIN = 0.85;
const DUAL_PEAK_SECOND_MIN = 0.30;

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

export function normalizePromptKey(raw: string): string {
  return cleanText(raw).replace(/\s+/g, " ").trim();
}

function clipText(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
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
function extractTailConclusion(raw: string, maxChars: number): string {
  const cleaned = cleanText(raw).trim();
  if (!cleaned) return "";
  const paras = cleaned
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter((p) => p.length > 0 && !/^```/.test(p));
  if (paras.length === 0) return clipText(cleaned, maxChars);
  let acc = paras[paras.length - 1]!;
  if (acc.length < maxChars * 0.5 && paras.length >= 3) {
    acc = `${paras[paras.length - 2]} | ${acc}`;
  }
  if (acc.length <= maxChars) return acc;
  return `…${acc.slice(acc.length - Math.max(1, maxChars - 1))}`;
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

  const stripEnv = (seg: string) => seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)+/, "").trim();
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
          if (isBenignSearchCommand(cmdName)) continue;
          const msg = clipText(`${cmdName} (exit=${c.exitCode})${c.errTail ? `: ${c.errTail}` : ""}`, 120);
          if (errors.length < maxErrors && !errors.includes(msg)) {
            errors.push(msg);
          }
        }
      }
    }

    if (e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content)) {
      const isCommittedGraftBarrier = committedGraftAssistantIds?.has(e.id) === true;
      for (const block of e.message.content as Array<{ type?: unknown; name?: unknown; arguments?: unknown }>) {
        if (block?.type !== "toolCall") continue;
        const args = (block.arguments && typeof block.arguments === "object"
          ? block.arguments
          : {}) as Record<string, unknown>;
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

function extractSynthesisBlocks(entry: SessionEntry, replacements: ReadonlyMap<string, unknown>): string[] {
  if (entry.type !== "branch_summary") return [];
  if (replacements.has(entry.id)) {
    const replaced = clipText(extractNodeText(entry, replacements), 600);
    return replaced ? [replaced] : [];
  }
  const d = entry.details as Partial<AcmGraftDetails> | undefined;
  if (d?.kind !== "acm_graft" || !Array.isArray(d.blocks)) {
    const plain = clipText(extractNodeText(entry, replacements), 600);
    return plain ? [plain] : [];
  }
  const out: string[] = [];
  for (const block of d.blocks) {
    if (block && block.kind === "synthesis" && typeof block.text === "string") {
      const t = clipText(block.text, 600);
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
export function buildActiveBranchSummary(index: SessionIndex, activeBranch: readonly SessionEntry[]): JsonObject {
  const effective = sliceEffectiveBranch(activeBranch);
  const out: JsonObject = {};

  // 1. Scan visible branch_summary entries on effective window (newest first):
  //    keep synthesis ONLY from the newest visible summary, while collecting carried verbatim refs
  //    across all visible summaries in the effective window.
  const carriedRefItems: Record<string, string> = {};
  const seenCarried = new Set<string>();
  const appendCarriedRef = (ref: DurableRef) => {
    if (Object.keys(carriedRefItems).length >= ACTIVE_CARRIED_REFS_MAX) return;
    const resolvedLine = resolveDurableRefLine(ref, index);
    if (!resolvedLine || seenCarried.has(ref.entryId) || index.hiddenIds.has(ref.entryId)) return;
    seenCarried.add(ref.entryId);
    const src = index.byId.get(ref.entryId);
    if (!src) return;
    const text = clipText(extractNodeText(src, index.replacements), 320);
    if (text) carriedRefItems[resolvedLine] = text;
  };

  let seenNewestSummary = false;
  for (let i = effective.length - 1; i >= 0; i--) {
    const e = effective[i]!;
    if (index.hiddenIds.has(e.id) || e.type !== "branch_summary") continue;
    if (!seenNewestSummary) {
      seenNewestSummary = true;
      const synBlocks = extractSynthesisBlocks(e, index.replacements);
      if (synBlocks.length > 0) {
        out.carried_from_last_graft = clipText(synBlocks.join(" | "), ACTIVE_CARRIED_MAX_CHARS);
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
  if (Object.keys(carriedRefItems).length > 0) {
    out.carried_refs = carriedRefItems;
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
        user: clipText(extractNodeText(e, index.replacements), 320),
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
        if (prose) cur.asst = extractTailConclusion(prose, BRANCH_CONCLUSION_MAX_CHARS);
      }
    }
  }
  if (cur) turns.push(cur);

  const recentTurns: JsonObject = {};
  for (const t of turns.slice(-ACTIVE_RECENT_TURNS_MAX)) {
    const { touchedPaths } = extractTouchedPathsAndErrors(t.entries, index.hiddenIds, index.replacements, 8, 0);
    if (!t.user && !t.asst && touchedPaths.length === 0) continue;
    const turnObj: JsonObject = {
      ...(t.user ? { user_ask: t.user } : {}),
      ...(t.asst ? { conclusion: t.asst } : {}),
      ...(touchedPaths.length > 0 ? { touched_paths: touchedPaths } : {}),
    };
    recentTurns[`turn_L${t.line}`] = turnObj;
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

  if (archivedTips.length === 0 || maxCandidates <= 0) {
    return { index, candidates: [] };
  }

  // Evaluate newest-first and only count valid, non-redacted candidates toward maxCandidates,
  // then sort chronologically for timeline order.
  archivedTips.sort((a, b) => b.line - a.line);

  const headlineMaps = buildDepartedHeadlineMaps(index);
  const candidates: ArchiveCandidate[] = [];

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
    const { touchedPaths, errors } = extractTouchedPathsAndErrors(
      workExcl,
      branchIndex.hiddenIds,
      branchIndex.replacements,
      BRANCH_PATHS_MAX,
      BRANCH_ERRORS_MAX,
      committedGraftAsstIds,
    );

    // Filter out pure graft-noise entries when extracting userAsk / conclusion / fallback excerpt
    const contentExcl = workExcl.filter(
      (e) =>
        !isGraftStagedToolResult(e, branchIndex.replacements) &&
        !isGraftOnlyAssistantEntry(e, branchIndex.replacements),
    );

    const exclUsers = contentExcl
      .filter((e) => entryRole(e) === "user")
      .map((e) => clipText(extractNodeText(e, branchIndex.replacements), BRANCH_USER_ASK_MAX_CHARS))
      .filter(Boolean);
    const exclAsstProses = contentExcl
      .filter((e) => entryRole(e) === "assistant")
      .map((e) => extractAssistantVisibleProse(e, branchIndex.replacements))
      .filter(Boolean);

    const userAsk = exclUsers.length > 0 ? exclUsers[exclUsers.length - 1] : undefined;
    const conclusion =
      exclAsstProses.length > 0
        ? extractTailConclusion(exclAsstProses[exclAsstProses.length - 1]!, BRANCH_CONCLUSION_MAX_CHARS)
        : undefined;

    // Fallback visible toolResult excerpt (stripping mixed-barrier staging receipt) only when
    // a branch has neither userAsk nor assistant prose conclusion.
    let excerpt: string | undefined;
    if (!userAsk && !conclusion) {
      for (let i = contentExcl.length - 1; i >= 0; i--) {
        const cand = contentExcl[i]!;
        if (cand.type !== "message" || cand.message.role !== "toolResult") continue;
        const rawText = extractVisibleToolResultText(cand, branchIndex.replacements);
        const clipped = clipText(rawText, BRANCH_EXCERPT_MAX_CHARS);
        if (clipped) {
          excerpt = clipped;
          break;
        }
      }
    }

    // If the entire exclusive tail was redacted (no headline, userAsk, conclusion, paths, or excerpt), omit candidate.
    if (!headline && !userAsk && !conclusion && touchedPaths.length === 0 && !excerpt) continue;

    const tipStr = formatLine(tipLine);
    const labelSource = headline ?? userAsk ?? conclusion ?? excerpt ?? touchedPaths[0] ?? "";
    const displayLabel = previewText(labelSource, 72);
    if (!displayLabel) continue;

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
    const primary = c.headline ?? c.userAsk ?? c.conclusion ?? c.excerpt ?? c.touchedPaths[0] ?? "";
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

  return { index, candidates };
}

function buildChoiceCriterion(cand: ArchiveCandidate, isDuplicateTitle: boolean): string {
  const parts: string[] = [];
  if (cand.headline) parts.push(clipText(cand.headline, 140));
  if (cand.touchedPaths.length > 0) parts.push(`files: ${cand.touchedPaths.slice(0, 6).join(", ")}`);
  if ((!cand.headline || isDuplicateTitle) && cand.userAsk) {
    parts.push(clipText(cand.userAsk, 140));
  } else if ((!cand.headline || isDuplicateTitle) && cand.conclusion) {
    parts.push(clipText(cand.conclusion, 140));
  } else if (!cand.headline && !cand.userAsk && cand.excerpt) {
    parts.push(clipText(cand.excerpt, 140));
  }
  return parts.join(" | ") || cand.displayLabel;
}

function buildClassifierQuestions(candidates: readonly ArchiveCandidate[]): Record<string, ClassifierQuestion> {
  const questions: Record<string, ClassifierQuestion> = {
    resumes_archived: {
      type: "bool",
      instructions:
        "Does `current_user_ask` explicitly ask to resume a paused workstream in `archived_branches`?",
      criteria: {
        true: "User explicitly asks to resume, return to, or finish paused work that lives in `archived_branches` (not in `active_branch`)",
        false: "User is continuing `active_branch`, starting a new task, or only asking a question without resuming a paused archived branch",
      },
    },
    recalls_archived: {
      type: "bool",
      instructions:
        "Does `current_user_ask` ask to retrieve specific earlier findings stored in `archived_branches` that are absent from `active_branch`?",
      criteria: {
        true: "User asks about concrete earlier findings, discussions, or file analysis recorded in `archived_branches` that are NOT already stated in `active_branch`",
        false: "`active_branch` already states the answer, or user is asking a general/fresh question without needing details from `archived_branches`",
      },
    },
    repeats_dead_end: {
      type: "bool",
      instructions:
        "Does `current_user_ask` propose trying an approach that already failed in `archived_branches`?",
      criteria: {
        true: "User proposes trying a specific command, file change, or hypothesis that `archived_branches` records as failed, deadlocked, or disproven",
        false: "User does not propose repeating a failed or disproven approach recorded in `archived_branches`",
      },
    },
  };

  if (candidates.length >= 2) {
    const titleCounts = new Map<string, number>();
    for (const c of candidates) {
      const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
      titleCounts.set(norm, (titleCounts.get(norm) ?? 0) + 1);
    }
    const criteria: Record<string, string> = {};
    for (const c of candidates) {
      const norm = (c.headline ?? c.displayLabel).trim().toLowerCase();
      criteria[c.semanticKey] = buildChoiceCriterion(c, (titleCounts.get(norm) ?? 0) > 1);
    }
    questions.which_archived_branch = {
      type: "choice",
      instructions: "Which branch in `archived_branches` is most relevant to `current_user_ask`?",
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
export function selectArchiveHints(
  candidates: readonly ArchiveCandidate[],
  answers: Record<string, ClassifierAnswer | undefined>,
  threshold = DEFAULT_ARCHIVE_HINTS_CONFIG.threshold,
  maxHints = DEFAULT_ARCHIVE_HINTS_CONFIG.maxHints,
): ArchiveHint[] {
  if (candidates.length === 0 || maxHints <= 0) return [];

  const gateScore = Math.max(
    readBoolProb(answers, "resumes_archived"),
    readBoolProb(answers, "recalls_archived"),
    readBoolProb(answers, "repeats_dead_end"),
  );
  if (gateScore < threshold) return [];

  if (candidates.length === 1) {
    const only = candidates[0]!;
    return [
      {
        tip: only.tip,
        ...(only.forkTip ? { forkTip: only.forkTip } : {}),
        label: only.displayLabel,
        score: gateScore,
      },
    ];
  }

  const choiceAns = answers.which_archived_branch;
  if (!choiceAns || choiceAns.type !== "choice") return [];

  const byKey = new Map(candidates.map((c) => [c.semanticKey, c]));
  const ranked: Array<{ cand: ArchiveCandidate; prob: number }> = [];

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
  if (ranked.length === 0) return [];

  ranked.sort((a, b) => b.prob - a.prob || b.cand.tipLine - a.cand.tipLine);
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

  return picked.slice(0, maxHints);
}

function buildWireCard(cand: ArchiveCandidate, compact: boolean): JsonObject {
  if (compact) {
    return {
      ...(cand.headline ? { headline: cand.headline } : { label: cand.displayLabel }),
      ...(cand.touchedPaths.length > 0 ? { touched_paths: cand.touchedPaths.slice(0, 6) } : {}),
    };
  }
  return {
    ...(cand.headline ? { headline: cand.headline } : {}),
    ...(cand.userAsk ? { user_ask: cand.userAsk } : {}),
    ...(cand.conclusion ? { conclusion: cand.conclusion } : {}),
    ...(cand.touchedPaths.length > 0 ? { touched_paths: cand.touchedPaths } : {}),
    ...(cand.errors.length > 0 ? { errors: cand.errors } : {}),
    ...(cand.excerpt ? { excerpt: cand.excerpt } : {}),
  };
}

function fitCandidatesToBudget(
  userAsk: string,
  activeSummary: JsonObject,
  candidates: readonly ArchiveCandidate[],
): { state: JsonObject; kept: ArchiveCandidate[] } {
  const baseJsonLen = JSON.stringify({
    current_user_ask: userAsk,
    active_branch: activeSummary,
    archived_branches: {},
  }).length;
  let remaining = Math.max(0, MAX_STATE_CHARS - baseJsonLen);

  // Allocate budget newest-first using exact JSON-serialized lengths so overflow drops oldest
  // branches first and final JSON.stringify(state).length never exceeds MAX_STATE_CHARS.
  const newestFirst = candidates.slice().sort((a, b) => b.tipLine - a.tipLine);
  const keptPairs: Array<{ cand: ArchiveCandidate; wire: JsonObject }> = [];

  for (const cand of newestFirst) {
    const keyLen = JSON.stringify(cand.semanticKey).length;
    const commaLen = keptPairs.length > 0 ? 1 : 0;

    const fullWire = buildWireCard(cand, false);
    const fullEntryLen = commaLen + keyLen + 1 + JSON.stringify(fullWire).length;
    if (fullEntryLen <= remaining) {
      keptPairs.push({ cand, wire: fullWire });
      remaining -= fullEntryLen;
      continue;
    }

    const compactWire = buildWireCard(cand, true);
    const compactEntryLen = commaLen + keyLen + 1 + JSON.stringify(compactWire).length;
    if (compactEntryLen <= remaining) {
      keptPairs.push({ cand, wire: compactWire });
      remaining -= compactEntryLen;
      continue;
    }
    break;
  }

  keptPairs.sort((a, b) => a.cand.tipLine - b.cand.tipLine);
  const archivedMap: JsonObject = {};
  const kept: ArchiveCandidate[] = [];
  for (const { cand, wire } of keptPairs) {
    archivedMap[cand.semanticKey] = wire;
    kept.push(cand);
  }

  return {
    kept,
    state: {
      current_user_ask: userAsk,
      active_branch: activeSummary,
      archived_branches: archivedMap,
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
      },
    );
    if (!res || res.stopReason !== "stop" || !res.answers) return null;
    return selectArchiveHints(kept, res.answers, input.config.threshold, input.config.maxHints);
  })().catch(() => null);

  try {
    const hints = await Promise.race([call, deadline]);
    return hints ?? [];
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}