import { createHash } from "node:crypto";
import type { ImageContent, TextContent, ToolCall } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export interface DurableRef {
  sessionId: string;
  entryId: string;
  line: number;
}

export interface NodeEffectSummary {
  writes?: Array<{ path: string; op?: string }>;
  commands?: Array<{ command?: string; cmd?: string; state?: string; exitCode?: number | null; jobId?: string; errTail?: string }>;
}

export interface SessionIndex {
  sessionId: string;
  entries: readonly SessionEntry[];
  byId: Map<string, SessionEntry>;
  lineById: Map<string, number>;
  idByLine: Map<number, string>;
  childrenByParent: Map<string | null, SessionEntry[]>;
  extensionUserIds?: ReadonlySet<string> | undefined;
  hiddenIds: Set<string>;
  replacements: Map<string, unknown>;
  /** Session-wide context_edit table shared across lightweight branch views. */
  globalEdits?: ReadonlyMap<string, unknown>;
  /** True when the host session header carries parentSession (forked via createBranchedSession). */
  isBranchedSession?: boolean | undefined;
}

export function formatLine(line: number): string {
  return `L${line}`;
}

export function parseLineRef(raw: string): number | null {
  const m = /^L(\d+)$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 2 ? n : null;
}

function stripControlChars(s: string): string {
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
}

export function cleanText(s: string): string {
  return stripControlChars(s.replace(/\r\n?/g, "\n"));
}

// Character budgets use UTF-16 units. Drop only a surrogate split at either edge.
export function sliceText(text: string, start: number, end?: number): string {
  return text.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
}

export function previewText(s: string, max = 180): string {
  const flat = cleanText(s).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${sliceText(flat, 0, max - 1)}…` : flat;
}

export function collectBranchEdits(branch: readonly SessionEntry[]): {
  hiddenIds: Set<string>;
  replacements: Map<string, unknown>;
} {
  const edits = new Map<string, unknown>();
  for (const entry of branch) {
    const raw = entry as unknown as { type?: string; targetId?: string; replacement?: { content?: unknown } | null };
    if (raw.type === "context_edit" && typeof raw.targetId === "string") {
      edits.set(raw.targetId, raw.replacement === null ? null : raw.replacement?.content);
    }
  }
  const hiddenIds = new Set<string>();
  const replacements = new Map<string, unknown>();
  for (const [id, rep] of edits) {
    if (rep === null) hiddenIds.add(id);
    else if (rep !== undefined) replacements.set(id, rep);
  }
  return { hiddenIds, replacements };
}

export function buildSessionIndex(
  entries: readonly SessionEntry[],
  sessionId: string,
  activeBranch?: readonly SessionEntry[],
  opts?: { isBranchedSession?: boolean },
): SessionIndex {
  const byId = new Map<string, SessionEntry>();
  const lineById = new Map<string, number>();
  const idByLine = new Map<number, string>();
  const childrenByParent = new Map<string | null, SessionEntry[]>();
  const globalEdits = new Map<string, unknown>();

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    // Line 1 of Pi's append-only .jsonl session file is the session header; entry i sits at L(i + 2).
    const line = i + 2;
    byId.set(entry.id, entry);
    lineById.set(entry.id, line);
    idByLine.set(line, entry.id);

    const parentKey = entry.parentId ?? null;
    const kids = childrenByParent.get(parentKey);
    if (kids) kids.push(entry);
    else childrenByParent.set(parentKey, [entry]);

    const raw = entry as unknown as { type?: string; targetId?: string; replacement?: { content?: unknown } | null };
    if (raw.type === "context_edit" && typeof raw.targetId === "string") {
      globalEdits.set(raw.targetId, raw.replacement === null ? null : raw.replacement?.content);
    }
  }

  const hiddenIds = new Set<string>();
  const replacements = new Map<string, unknown>();
  if (activeBranch) {
    const activeIds = new Set(activeBranch.map((e) => e.id));
    // Off-branch archived entries retain session-level redactions; active-branch entries use strict branch-local edits.
    for (const [id, rep] of globalEdits) {
      if (activeIds.has(id)) continue;
      if (rep === null) hiddenIds.add(id);
      else if (rep !== undefined) replacements.set(id, rep);
    }
    const local = collectBranchEdits(activeBranch);
    for (const id of local.hiddenIds) hiddenIds.add(id);
    for (const [id, rep] of local.replacements) replacements.set(id, rep);
  } else {
    for (const [id, rep] of globalEdits) {
      if (rep === null) hiddenIds.add(id);
      else if (rep !== undefined) replacements.set(id, rep);
    }
  }

  return {
    sessionId,
    entries,
    byId,
    lineById,
    idByLine,
    childrenByParent,
    hiddenIds,
    replacements,
    globalEdits,
    ...(opts?.isBranchedSession ? { isBranchedSession: true } : {}),
  };
}

/**
 * Creates a branch-scoped SessionIndex view reusing the base index's O(N) lookup maps
 * (byId, lineById, idByLine, childrenByParent, globalEdits) and recomputing only
 * branch-local context_edit overrides in O(depth + globalEdits).
 */
export function createBranchIndexView(
  base: SessionIndex,
  branch: readonly SessionEntry[],
): SessionIndex {
  let globalEdits = base.globalEdits;
  if (!globalEdits) {
    const collected = new Map<string, unknown>();
    for (const entry of base.entries) {
      const raw = entry as unknown as { type?: string; targetId?: string; replacement?: { content?: unknown } | null };
      if (raw.type === "context_edit" && typeof raw.targetId === "string") {
        collected.set(raw.targetId, raw.replacement === null ? null : raw.replacement?.content);
      }
    }
    globalEdits = collected;
  }

  const hiddenIds = new Set<string>();
  const replacements = new Map<string, unknown>();
  const branchIds = new Set<string>();
  for (const e of branch) branchIds.add(e.id);

  for (const [id, rep] of globalEdits) {
    if (branchIds.has(id)) continue;
    if (rep === null) hiddenIds.add(id);
    else if (rep !== undefined) replacements.set(id, rep);
  }
  const local = collectBranchEdits(branch);
  for (const id of local.hiddenIds) hiddenIds.add(id);
  for (const [id, rep] of local.replacements) replacements.set(id, rep);

  return {
    extensionUserIds: base.extensionUserIds,
    sessionId: base.sessionId,
    entries: base.entries,
    byId: base.byId,
    lineById: base.lineById,
    idByLine: base.idByLine,
    childrenByParent: base.childrenByParent,
    hiddenIds,
    replacements,
    globalEdits,
    ...(base.isBranchedSession ? { isBranchedSession: true } : {}),
  };
}

/** A dialogue quote must respect edits on both its source path and its destination. */
export function dialogueSourceView(index: SessionIndex, source?: DurableRef): SessionIndex {
  if (!source || source.sessionId !== index.sessionId) return index;
  const edits = collectBranchEdits(getPathToEntry(index.byId, source.entryId));
  const hiddenIds = new Set([...index.hiddenIds, ...edits.hiddenIds]);
  const replacements = new Map([...edits.replacements, ...index.replacements]);
  return { ...index, hiddenIds, replacements };
}

export function extendUnbranchedTail(
  index: SessionIndex,
  path: readonly SessionEntry[],
): readonly SessionEntry[] {
  if (path.length === 0) return path;
  const seen = new Set(path.map((e) => e.id));
  let extended: SessionEntry[] | null = null;
  let cur = path[path.length - 1]!;
  while (true) {
    const kids = index.childrenByParent.get(cur.id);
    if (!kids || kids.length !== 1) break;
    const next = kids[0]!;
    if (seen.has(next.id)) break;
    seen.add(next.id);
    if (!extended) extended = [...path];
    extended.push(next);
    cur = next;
  }
  return extended ?? path;
}

export function resolveEntryIndex(
  index: SessionIndex,
  entry: SessionEntry,
  activeSet?: ReadonlySet<string>,
): SessionIndex {
  if (!activeSet || activeSet.has(entry.id)) return index;
  const rawPath = getPathToEntry(index.byId, entry.id);
  return createBranchIndexView(index, extendUnbranchedTail(index, rawPath));
}

export function getPathToEntry(byId: ReadonlyMap<string, SessionEntry>, leafId: string | null): SessionEntry[] {
  if (!leafId) return [];
  const path: SessionEntry[] = [];
  const seen = new Set<string>();
  let cur: string | null = leafId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const entry = byId.get(cur);
    if (!entry) break;
    path.push(entry);
    cur = entry.parentId ?? null;
  }
  path.reverse();
  return path;
}

export function isConversationalEntry(entry: SessionEntry): boolean {
  if (entry.type === "branch_summary" || entry.type === "compaction") return true;
  if (entry.type === "custom_message") return true;
  if (entry.type === "message") {
    const role = (entry.message as { role?: string }).role;
    return role === "user" || role === "assistant" || role === "toolResult" || role === "bashExecution";
  }
  return false;
}

/**
 * Resolves the `"root"` graft anchor to the last non-conversational setup entry
 * before the first conversational entry on the active branch (preserving system prompt,
 * model_change, thinking_level_change, and session_info), or `null` if none exists.
 */
export function resolveSetupRootId(branch: readonly SessionEntry[]): string | null {
  let lastSetupId: string | null = null;
  for (const entry of branch) {
    if (isConversationalEntry(entry)) break;
    lastSetupId = entry.id;
  }
  return lastSetupId;
}

export function getAssistantToolCallIds(
  entry: SessionEntry,
  replacements?: ReadonlyMap<string, unknown>,
): string[] {
  if (entry.type !== "message" || entry.message.role !== "assistant") {
    return [];
  }
  const raw = replacements?.has(entry.id) ? replacements.get(entry.id) : entry.message.content;
  if (!Array.isArray(raw)) {
    return [];
  }
  const ids: string[] = [];
  for (const part of raw) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall") {
      const id = (part as ToolCall).id;
      if (typeof id === "string" && id.length > 0) ids.push(id);
    }
  }
  return ids;
}

export function findContainingAssistantBatch(
  branch: readonly SessionEntry[],
  toolCallId: string,
): { entryId: string; entryIndex: number } | undefined {
  const outer = toolCallId.includes("/") ? toolCallId.slice(0, toolCallId.indexOf("/")) : toolCallId;
  for (let i = branch.length - 1; i >= 0; i--) {
    const ids = getAssistantToolCallIds(branch[i]!);
    if (ids.includes(toolCallId) || ids.includes(outer)) {
      return { entryId: branch[i]!.id, entryIndex: i };
    }
  }
  return undefined;
}

/**
 * A graft target is safe to resume from iff every assistant `toolCall` on `root -> targetId`
 * has a matching `toolResult` on that same path (no dangling unfinished tool batch).
 */
/**
 * Slices a branch to the active post-compaction window matching Pi's buildSessionContext:
 * if a compaction entry exists, entries strictly before firstKeptEntryId are excluded.
 */
export function sliceEffectiveBranch(branch: readonly SessionEntry[]): SessionEntry[] {
  let lastCompactionIdx = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    if (branch[i]!.type === "compaction") {
      lastCompactionIdx = i;
      break;
    }
  }
  if (lastCompactionIdx < 0) return [...branch];
  const comp = branch[lastCompactionIdx] as SessionEntry & { firstKeptEntryId?: string };
  const keptIdx = comp.firstKeptEntryId
    ? branch.findIndex((e) => e.id === comp.firstKeptEntryId)
    : -1;
  const out: SessionEntry[] = [comp];
  if (keptIdx >= 0 && keptIdx < lastCompactionIdx) {
    for (let i = keptIdx; i < lastCompactionIdx; i++) {
      // Superseded compaction summaries inside a later compaction's kept range are never projected by Pi.
      if (branch[i]!.type === "compaction") continue;
      out.push(branch[i]!);
    }
  }
  for (let i = lastCompactionIdx + 1; i < branch.length; i++) out.push(branch[i]!);
  return out;
}

export function isSafeGraftTarget(
  byId: ReadonlyMap<string, SessionEntry>,
  targetId: string | null,
  _unusedHiddenIds?: ReadonlySet<string>,
): { safe: true } | { safe: false; unresolvedToolCalls: string[] } {
  if (targetId === null) return { safe: true };
  const rawPath = getPathToEntry(byId, targetId);
  const { hiddenIds: localHidden, replacements: localReplacements } = collectBranchEdits(rawPath);
  const path = sliceEffectiveBranch(rawPath);
  const emitted = new Set<string>();
  const resolved = new Set<string>();
  for (const entry of path) {
    if (localHidden.has(entry.id)) continue;
    for (const id of getAssistantToolCallIds(entry, localReplacements)) emitted.add(id);
    if (entry.type === "message" && entry.message.role === "toolResult") {
      const callId = (entry.message as { toolCallId?: unknown }).toolCallId;
      if (typeof callId === "string" && callId.length > 0) resolved.add(callId);
    }
  }
  const unresolved: string[] = [];
  for (const id of emitted) {
    if (!resolved.has(id)) unresolved.push(id);
  }
  return unresolved.length === 0 ? { safe: true } : { safe: false, unresolvedToolCalls: unresolved };
}

export function findNearestSafeEntry(
  byId: ReadonlyMap<string, SessionEntry>,
  leafId: string | null,
  hiddenIds?: ReadonlySet<string>,
): SessionEntry | null {
  const path = getPathToEntry(byId, leafId);
  for (let i = path.length - 1; i >= 0; i--) {
    const entry = path[i]!;
    if (hiddenIds?.has(entry.id)) continue;
    if (isSafeGraftTarget(byId, entry.id, hiddenIds).safe) return entry;
  }
  return null;
}

/**
 * Resolves the `"before_current_turn"` graft target along the active branch:
 * - If a non-hidden `branch_summary` appears after the latest literal `user` turn (post-graft
 *   continuation with no new user message yet), anchors on that `branch_summary` when safe so
 *   repeated grafts form a linear `summary_1 -> summary_2` chain instead of collapsing to `"root"`.
 * - Otherwise, anchors on the nearest safe conversational entry strictly before the latest literal
 *   `user` turn, falling back to `resolveSetupRootId` (`"root"`) on the first turn.
 */
export function resolveBeforeCurrentTurnTarget(
  index: SessionIndex,
  activeBranch: readonly SessionEntry[],
  effectiveBranch: readonly SessionEntry[] = sliceEffectiveBranch(activeBranch),
): { targetId: string | null; targetDisplay: string } {
  const effectiveIds = new Set(effectiveBranch.map((e) => e.id));
  for (let i = effectiveBranch.length - 1; i >= 0; i--) {
    const entry = effectiveBranch[i]!;
    if (index.hiddenIds.has(entry.id)) continue;
    if (entry.type === "branch_summary") {
      if (isSafeGraftTarget(index.byId, entry.id).safe) {
        const line = index.lineById.get(entry.id);
        return {
          targetId: entry.id,
          targetDisplay: line !== undefined ? formatLine(line) : "root",
        };
      }
      // Unsafe branch_summary (e.g., dangling pre-summary toolCall): search strictly before it.
      const activeIdx = activeBranch.findIndex((e) => e.id === entry.id);
      for (let j = activeIdx - 1; j >= 0; j--) {
        const prev = activeBranch[j]!;
        if (!effectiveIds.has(prev.id) || index.hiddenIds.has(prev.id) || !isConversationalEntry(prev)) continue;
        if (isSafeGraftTarget(index.byId, prev.id).safe) {
          const line = index.lineById.get(prev.id);
          return {
            targetId: prev.id,
            targetDisplay: line !== undefined ? formatLine(line) : "root",
          };
        }
      }
      break;
    }
    if (entry.type === "message" && entry.message.role === "user") {
      const activeIdx = activeBranch.findIndex((e) => e.id === entry.id);
      for (let j = activeIdx - 1; j >= 0; j--) {
        const prev = activeBranch[j]!;
        if (!effectiveIds.has(prev.id) || index.hiddenIds.has(prev.id) || !isConversationalEntry(prev)) continue;
        if (isSafeGraftTarget(index.byId, prev.id).safe) {
          const line = index.lineById.get(prev.id);
          return {
            targetId: prev.id,
            targetDisplay: line !== undefined ? formatLine(line) : "root",
          };
        }
      }
      break;
    }
  }
  return {
    targetId: resolveSetupRootId(activeBranch),
    targetDisplay: "root",
  };
}

export function entryRole(entry: SessionEntry): string {
  if (entry.type === "branch_summary") return "summary";
  if (entry.type === "compaction") return "compaction";
  if (entry.type === "custom_message") return `custom:${entry.customType}`;
  if (entry.type === "message") return String((entry.message as { role?: string }).role ?? "message");
  return entry.type;
}

export function isContentBearingEntry(entry: SessionEntry): boolean {
  if (entry.type === "branch_summary" || entry.type === "compaction" || entry.type === "custom_message") return true;
  if (entry.type === "message") {
    const role = (entry.message as { role?: string }).role;
    return role === "user" || role === "assistant" || role === "toolResult" || role === "bashExecution";
  }
  return false;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatToolCallBlock(name: string, args: unknown, includeToolArgs: boolean): string {
  const rec = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : null;
  const rawDesc = rec && typeof rec.description === "string" ? rec.description : undefined;
  const isMultilineDesc = rawDesc !== undefined && (rawDesc.includes("\n") || rawDesc.includes("\r"));
  const headerDesc = rawDesc !== undefined && !isMultilineDesc && rawDesc.trim() ? ` (${rawDesc.trim()})` : "";
  const header = `[toolCall: ${name}${headerDesc}]`;
  if (!includeToolArgs || args === undefined || args === null) return header;

  if (typeof args === "string") {
    return args.trim() ? `${header}\n${args}` : header;
  }
  if (!rec) {
    return `${header}\n${safeJsonStringify(args)}`;
  }

  const otherEntries = Object.entries(rec).filter(
    ([k, v]) => (k !== "description" || isMultilineDesc) && v !== undefined,
  );
  if (otherEntries.length === 0) return header;

  const hasCode = typeof rec.code === "string";
  const entriesToSplit = hasCode ? otherEntries.filter(([k]) => k !== "code") : otherEntries;
  const multilineEntries: Array<[string, string]> = [];
  const inlineEntries: Array<[string, unknown]> = [];
  for (const [k, v] of entriesToSplit) {
    if (typeof v === "string" && (v.includes("\n") || v.includes("\r"))) {
      multilineEntries.push([k, v]);
    } else {
      inlineEntries.push([k, v]);
    }
  }

  if (hasCode || multilineEntries.length > 0) {
    const parts = [header];
    if (inlineEntries.length > 0) {
      parts.push(safeJsonStringify(Object.fromEntries(inlineEntries)));
    }
    for (const [k, v] of multilineEntries) {
      parts.push(`${k}:\n${v}`);
    }
    if (hasCode && (rec.code as string).length > 0) {
      parts.push(rec.code as string);
    }
    return parts.join("\n");
  }

  return `${header}\n${safeJsonStringify(Object.fromEntries(otherEntries))}`;
}

function contentToText(raw: unknown, includeToolArgs = false, preserveToolArgEol = false): string {
  if (typeof raw === "string") return preserveToolArgEol ? cleanText(raw) : raw;
  if (!Array.isArray(raw)) return "";
  const parts: string[] = [];
  for (const block of raw) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
    if (b.type === "text" && typeof b.text === "string") {
      parts.push(preserveToolArgEol ? cleanText(b.text) : b.text);
    } else if (b.type === "toolCall" && typeof b.name === "string") {
      const rendered = formatToolCallBlock(b.name, b.arguments, includeToolArgs);
      parts.push(preserveToolArgEol ? stripControlChars(rendered) : rendered);
    } else if (b.type === "image") {
      parts.push("[image]");
    }
  }
  return parts.join("\n");
}

export interface ExtractNodeTextOptions {
  /** Include serialized toolCall arguments/code (used by acm.read / acm.search; kept off for previews/summaries). */
  includeToolArgs?: boolean;
  /** Clean non-toolCall text normally (CRLF->LF) while preserving verbatim EOLs inside rendered toolCall arguments. */
  preserveToolArgEol?: boolean;
}

export function extractNodeText(
  entry: SessionEntry,
  replacements?: ReadonlyMap<string, unknown>,
  options?: ExtractNodeTextOptions,
): string {
  const includeToolArgs = options?.includeToolArgs === true;
  const preserveToolArgEol = options?.preserveToolArgEol === true;
  const norm = (s: string) => (preserveToolArgEol ? cleanText(s) : s);
  if (replacements?.has(entry.id)) {
    return contentToText(replacements.get(entry.id), includeToolArgs, preserveToolArgEol);
  }
  if (entry.type === "label") {
    const label = (entry as { label?: unknown }).label;
    return typeof label === "string" && label.trim() ? norm(`[label: ${label.trim()}]`) : "";
  }
  if (entry.type === "branch_summary" || entry.type === "compaction") {
    return norm(entry.summary ?? "");
  }
  if (entry.type === "custom_message") {
    return contentToText(entry.content, includeToolArgs, preserveToolArgEol);
  }
  if (entry.type === "message") {
    const msg = entry.message as { role?: string; content?: unknown; command?: string; output?: string };
    if (msg.role === "bashExecution") {
      return norm([msg.command ? `$ ${msg.command}` : "", msg.output ?? ""].filter(Boolean).join("\n"));
    }
    return contentToText(msg.content, includeToolArgs, preserveToolArgEol);
  }
  return "";
}

/**
 * Preserves the exact interleaved order of text and image blocks inside a single entry.
 */
export function extractNodeContentBlocks(
  entry: SessionEntry,
  replacements?: ReadonlyMap<string, unknown>,
  includeToolCalls = true,
): Array<TextContent | ImageContent> {
  const raw = replacements?.has(entry.id)
    ? replacements.get(entry.id)
    : entry.type === "custom_message"
      ? entry.content
      : entry.type === "message"
        ? (entry.message as { role?: string; content?: unknown; command?: string; output?: string }).role === "bashExecution"
          ? [
              (entry.message as { command?: string }).command ? `$ ${(entry.message as { command?: string }).command}` : "",
              (entry.message as { output?: string }).output ?? "",
            ]
              .filter(Boolean)
              .join("\n")
          : (entry.message as { content?: unknown }).content
        : entry.type === "branch_summary" || entry.type === "compaction"
          ? entry.summary ?? ""
          : undefined;

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? [{ type: "text", text: raw }] : [];
  }
  if (!Array.isArray(raw)) return [];

  const blocks: Array<TextContent | ImageContent> = [];

  for (const part of raw) {
    if (!part || typeof part !== "object") continue;
    const b = part as { type?: unknown; text?: unknown; name?: unknown; arguments?: unknown; data?: unknown; mimeType?: unknown };
    if (b.type === "text" && typeof b.text === "string") {
      if (b.text.trim()) blocks.push({ type: "text", text: b.text });
    } else if (includeToolCalls && b.type === "toolCall" && typeof b.name === "string") {
      const desc =
        b.arguments && typeof b.arguments === "object" && typeof (b.arguments as { description?: unknown }).description === "string"
          ? ` (${(b.arguments as { description: string }).description.trim()})`
          : "";
      blocks.push({ type: "text", text: `[toolCall: ${b.name}${desc}]` });
    } else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") {
      blocks.push({ type: "image", data: b.data, mimeType: b.mimeType });
    }
  }
  return blocks;
}

export function invalidImageSelection(images: unknown, count?: number): string | undefined {
  if (images === undefined || typeof images === "boolean") return;
  if (!Array.isArray(images) || images.some(i => !Number.isInteger(i) || i < 1 || (count !== undefined && i > count))) {
    return "Expected images: true, false or an array of 1-based image numbers" + (count === undefined ? "." : `; node has ${count} images.`);
  }
  return undefined;
}

export function imageHash(image: ImageContent): string {
  return createHash("sha256").update(image.mimeType).update("\0").update(image.data).digest("hex");
}

export function selectedContent(entry: SessionEntry, index: SessionIndex,
  images: boolean | number[], ref: string, imageHashes?: Record<number, string>): Array<TextContent | ImageContent> {
  const parts = extractNodeContentBlocks(entry, index.replacements);
  if (images === true) return parts;
  // Without fingerprints the original numbering is trustworthy only on an unedited source.
  const original = !imageHashes && index.globalEdits?.has(entry.id) === false;
  const count = parts.filter(p => p.type === "image").length;
  let ordinal = 0;
  return parts.map(part => {
    if (part.type !== "image") return part;
    ordinal++;
    if (images && images.includes(ordinal) && (original || imageHashes?.[ordinal] === imageHash(part))) return part;
    return { type: "text", text: `[image ${ordinal}/${count} · ${ref} · ${part.mimeType} · omitted]` };
  });
}

export function extractNodeImages(entry: SessionEntry, replacements?: ReadonlyMap<string, unknown>): ImageContent[] {
  const raw = replacements?.has(entry.id)
    ? replacements.get(entry.id)
    : entry.type === "custom_message"
      ? entry.content
      : entry.type === "message"
        ? (entry.message as { content?: unknown }).content
        : undefined;
  if (!Array.isArray(raw)) return [];
  const images: ImageContent[] = [];
  for (const part of raw) {
    if (
      part &&
      typeof part === "object" &&
      (part as { type?: unknown }).type === "image" &&
      typeof (part as { data?: unknown }).data === "string" &&
      typeof (part as { mimeType?: unknown }).mimeType === "string"
    ) {
      images.push({
        type: "image",
        data: (part as { data: string }).data,
        mimeType: (part as { mimeType: string }).mimeType,
      });
    }
  }
  return images;
}

export function extractNodeEffects(entry: SessionEntry): NodeEffectSummary | undefined {
  const details =
    entry.type === "message" && entry.message.role === "toolResult"
      ? (entry.message as { details?: { verifiedEffects?: unknown } }).details
      : entry.type === "custom_message"
        ? (entry.details as { verifiedEffects?: unknown } | undefined)
        : undefined;
  if (!details) return undefined;
  const ve = details?.verifiedEffects as
    | {
        writes?: Array<{ path?: string; op?: string }>;
        commands?: Array<{ command?: string; cmd?: string; state?: string; exitCode?: number | null; jobId?: string; errTail?: string }>;
      }
    | undefined;
  if (!ve || typeof ve !== "object") return undefined;
  const writes = Array.isArray(ve.writes)
    ? ve.writes
        .filter((w): w is { path: string; op?: string } => typeof w?.path === "string" && w.path.length > 0)
        .map((w) => (w.op ? { path: w.path, op: w.op } : { path: w.path }))
    : [];
  const commands = Array.isArray(ve.commands)
    ? ve.commands.map((c) => ({
        ...(typeof c.command === "string" ? { command: c.command } : {}),
        ...(typeof c.cmd === "string" ? { cmd: c.cmd } : {}),
        ...(typeof c.state === "string" && c.state ? { state: c.state } : {}),
        ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
        ...(typeof c.jobId === "string" && c.jobId ? { jobId: c.jobId } : {}),
        ...(typeof c.errTail === "string" && c.errTail ? { errTail: c.errTail } : {}),
      }))
    : [];
  if (writes.length === 0 && commands.length === 0) return undefined;
  return {
    ...(writes.length > 0 ? { writes } : {}),
    ...(commands.length > 0 ? { commands } : {}),
  };
}

function addValidPageId(set: Set<string>, raw: unknown): void {
  if (typeof raw === "string" && /^@?p\d+$/i.test(raw.trim())) {
    set.add(raw.trim().replace(/^@/, "").toLowerCase());
  }
}

/**
 * Extracts authoritative page IDs produced or handed off by this entry
 * (does not scrape incidental prose mentions of @pN).
 */
export function extractNodePageIds(
  entry: SessionEntry,
  opts?: { includeHandedOff?: boolean },
): string[] {
  const includeHandedOff = opts?.includeHandedOff !== false;
  const ids = new Set<string>();
  if (entry.type === "message" && entry.message.role === "toolResult") {
    const d = (entry.message as { details?: { pageId?: unknown; pageIds?: unknown } }).details;
    addValidPageId(ids, d?.pageId);
    if (Array.isArray(d?.pageIds)) {
      for (const raw of d.pageIds) addValidPageId(ids, raw);
    }
  }
  if (entry.type === "custom_message") {
    const d = entry.details as { pageId?: unknown; pageIds?: unknown; handedOffPageIds?: unknown } | undefined;
    addValidPageId(ids, d?.pageId);
    if (Array.isArray(d?.pageIds)) {
      for (const raw of d.pageIds) addValidPageId(ids, raw);
    }
    if (includeHandedOff && Array.isArray(d?.handedOffPageIds)) {
      for (const raw of d.handedOffPageIds) addValidPageId(ids, raw);
    }
  }
  if (includeHandedOff && (entry.type === "branch_summary" || entry.type === "compaction")) {
    const handedOff = (entry.details as { handedOffPageIds?: unknown } | undefined)?.handedOffPageIds;
    if (Array.isArray(handedOff)) {
      for (const raw of handedOff) addValidPageId(ids, raw);
    }
  }
  return [...ids];
}

const CJK_RUNS = /[\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]+/g;

/**
 * CJK-aware token heuristic (~0.7 tokens per CJK/full-width char, ~0.25 per ASCII/code char).
 * Pure ASCII remains identical to `Math.ceil(text.length / 4)`.
 */
export const ACM_VIEW_SNAPSHOT_ENTRY_TYPE = "acm:view_snapshot";

export interface AcmViewSnapshotData {
  targetEntryId: string;
  targetRole: "user" | "toolResult";
  viewText: string;
  sessionId?: string;
  sourceEntryIds?: string[];
}

export interface EffectiveViewSnapshot extends AcmViewSnapshotData {
  snapshotEntryId: string;
  tokens: number;
}

/**
 * Collects the first valid persisted `<acm_view>` snapshot per visible target message in `windowEntries`.
 * Enforces session coordinate isolation (SC2) and `context_edit` redaction boundaries (SC1).
 */
export function collectEffectiveViewSnapshots(
  windowEntries: readonly SessionEntry[],
  index: SessionIndex,
  opts?: { fullBranch?: readonly SessionEntry[]; isBranchedSession?: boolean },
): Map<string, EffectiveViewSnapshot> {
  const visibleTargets = new Map<string, "user" | "toolResult">();
  for (const e of windowEntries) {
    if (index.hiddenIds.has(e.id) || e.type !== "message") continue;
    const role = (e.message as { role?: unknown }).role;
    if (role === "user" || role === "toolResult") visibleTargets.set(e.id, role);
  }
  if (visibleTargets.size === 0) return new Map();

  const editBranch = opts?.fullBranch ?? windowEntries;
  const branchPosById = new Map<string, number>();
  const lastEditPosByTarget = new Map<string, number>();
  let lastAnyEditPos = -1;
  for (let i = 0; i < editBranch.length; i++) {
    const e = editBranch[i]!;
    branchPosById.set(e.id, i);
    const raw = e as unknown as { type?: string; targetId?: string };
    if (raw.type === "context_edit" && typeof raw.targetId === "string") {
      lastEditPosByTarget.set(raw.targetId, i);
      lastAnyEditPos = i;
    }
  }

  const seenTargets = new Set<string>();
  const snapshots = new Map<string, EffectiveViewSnapshot>();
  for (const entry of windowEntries) {
    if (entry.type !== "custom" || entry.customType !== ACM_VIEW_SNAPSHOT_ENTRY_TYPE) continue;
    const raw = entry.data as Partial<AcmViewSnapshotData> | undefined;
    if (
      !raw ||
      typeof raw.targetEntryId !== "string" ||
      !raw.targetEntryId ||
      (raw.targetRole !== "user" && raw.targetRole !== "toolResult") ||
      typeof raw.viewText !== "string" ||
      !raw.viewText
    ) {
      continue;
    }
    if (visibleTargets.get(raw.targetEntryId) !== raw.targetRole) continue;
    if (seenTargets.has(raw.targetEntryId)) continue;
    seenTargets.add(raw.targetEntryId);

    const snapSessionId = typeof raw.sessionId === "string" && raw.sessionId.length > 0 ? raw.sessionId : undefined;
    if (snapSessionId !== undefined) {
      if (snapSessionId !== index.sessionId) continue;
    } else if (opts?.isBranchedSession ?? index.isBranchedSession) {
      continue;
    }

    const snapPos = branchPosById.get(entry.id) ?? -1;
    if (Array.isArray(raw.sourceEntryIds)) {
      let tainted = false;
      for (const srcId of raw.sourceEntryIds) {
        if (typeof srcId !== "string" || !srcId) continue;
        if (index.hiddenIds.has(srcId) || (lastEditPosByTarget.get(srcId) ?? -1) > snapPos) {
          tainted = true;
          break;
        }
      }
      if (tainted) continue;
    } else if (index.hiddenIds.size > 0 || lastAnyEditPos > snapPos) {
      continue;
    }

    snapshots.set(raw.targetEntryId, {
      snapshotEntryId: entry.id,
      targetEntryId: raw.targetEntryId,
      targetRole: raw.targetRole,
      viewText: raw.viewText,
      ...(snapSessionId !== undefined ? { sessionId: snapSessionId } : {}),
      ...(Array.isArray(raw.sourceEntryIds) ? { sourceEntryIds: raw.sourceEntryIds } : {}),
      tokens: estimateTextTokens(raw.viewText),
    });
  }
  return snapshots;
}

export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  // Native matching skips long ASCII tails and avoids one match per CJK code unit.
  const cjk = text.length - text.replace(CJK_RUNS, "").length;
  if (cjk === 0) return Math.ceil(text.length / 4);
  const other = text.length - cjk;
  return Math.ceil(cjk * 0.7 + other * 0.25);
}

function estimateAssistantExtrasTokens(entry: SessionEntry, replacements?: ReadonlyMap<string, unknown>): number {
  if (entry.type !== "message" || entry.message.role !== "assistant") {
    return 0;
  }
  const raw = replacements?.has(entry.id) ? replacements.get(entry.id) : entry.message.content;
  if (!Array.isArray(raw)) {
    return 0;
  }
  let tokens = 0;
  for (const part of raw) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "toolCall") {
      const args = (part as { arguments?: unknown }).arguments;
      if (args !== undefined) {
        try {
          tokens += estimateTextTokens(JSON.stringify(args));
        } catch {}
      }
    }
  }
  return tokens;
}

export interface AssistantUsageTokens {
  inputTokens: number;
  totalTokens: number;
}

/** Extracts real provider-reported token usage from a completed assistant entry, if present. */
export function extractAssistantUsageTokens(entry: SessionEntry): AssistantUsageTokens | null {
  if (entry.type !== "message" || entry.message.role !== "assistant") return null;
  const msg = entry.message as {
    stopReason?: unknown;
    usage?: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; totalTokens?: unknown };
  };
  if (msg.stopReason === "error" || msg.stopReason === "aborted") return null;
  const u = msg.usage;
  if (!u || typeof u !== "object") return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const inputTokens = num(u.input) + num(u.cacheRead) + num(u.cacheWrite);
  const summed = inputTokens + num(u.output);
  const totalTokens = num(u.totalTokens) || summed;
  if (totalTokens <= 0) return null;
  return { inputTokens: inputTokens || totalTokens, totalTokens };
}

/** Project only visible speech. Never reconstruct an outgoing message from executable source. */
export function dialogueText(entry: SessionEntry, index: SessionIndex, numberImages = true): { role: string; text: string; callerId?: string } | undefined {
  if (index.hiddenIds.has(entry.id) || entry.type !== "message") return undefined;
  const msg = entry.message;
  if (msg.role === "toolResult") {
    if (!msg.nestedCalls || index.replacements.has(entry.id)) return undefined;
    const tools = process.env.PI_ACM_DIALOGUE_TOOLS?.split(",").map((name) => name.trim());
    const calls = msg.nestedCalls.calls.filter((call) => call.status === "ok" && tools?.includes(call.name));
    if (!calls.length) return undefined;
    // An edit to the invoking batch can hide the same text as an edit to its result.
    let parent = entry.parentId && index.byId.get(entry.parentId);
    while (parent && (parent.type !== "message" || parent.message.role === "toolResult")) {
      parent = parent.parentId && index.byId.get(parent.parentId);
    }
    if (!parent || index.hiddenIds.has(parent.id) || index.replacements.has(parent.id) ||
        !getAssistantToolCallIds(parent).includes(msg.toolCallId)) return undefined;
    const text = calls.map(({ name, arguments: args }) => {
      const to = typeof args?.threadId === "string" ? ` to ${args.threadId}` : "";
      const body = typeof args?.message === "string" ? args.message : "[message omitted by host]";
      return `[outgoing · ${name}${to} · tool ok]\n${body}`;
    }).join("\n\n");
    return { role: "outgoing", text, callerId: parent.id };
  }
  if (msg.role !== "user" && msg.role !== "assistant") return undefined;
  const parts = extractNodeContentBlocks(entry, index.replacements, false);
  const count = parts.filter(part => part.type === "image").length;
  let ordinal = 0;
  const text = parts.map(part => part.type === "text" ? part.text :
    !numberImages ? `[image · ${part.mimeType} · omitted]` :
    `[image ${++ordinal}/${count} · ${formatLine(index.lineById.get(entry.id)!)} · ${part.mimeType} · omitted]`).join("\n");
  if (msg.role === "user") {
    const original = index.replacements.has(entry.id) ? extractNodeText(entry) : text;
    if (isSyntheticUserPrompt(original)) {
      return /^\s*\[[^\]\n]+ sent this message, not the user\.\]/.test(original) && text
        ? { role: "incoming agent (not user)", text } : undefined;
    }
    if (index.extensionUserIds?.has(entry.id)) return undefined;
  }
  return text ? { role: msg.role, text } : undefined;
}

export function estimateEntryTokens(
  entry: SessionEntry,
  indexOrReplacements?: SessionIndex | ReadonlyMap<string, unknown>,
  visited?: Set<string>,
  dialogue = false,
  // Keep display-only image numbering out of anchor eligibility and preflight.
  anchorEstimate = false,
  selection: boolean | number[] = true,
  imageHashes?: Record<number, string>,
): number {
  const isIndex = (v: SessionIndex | ReadonlyMap<string, unknown> | undefined): v is SessionIndex =>
    Boolean(v && "byId" in v);
  const index = isIndex(indexOrReplacements) ? indexOrReplacements : undefined;
  const replacements: ReadonlyMap<string, unknown> | undefined = index ? index.replacements : (indexOrReplacements as ReadonlyMap<string, unknown> | undefined);

  if (index && entry.type === "branch_summary" && !(dialogue && index.replacements.has(entry.id))) {
    const d = entry.details as
      | {
          kind?: unknown;
          blocks?: Array<{ kind?: string; text?: string; ref?: DurableRef; refs?: DurableRef[]; view?: string; source?: DurableRef; images?: boolean | number[]; imageHashes?: Record<number, string> }>;
        }
      | undefined;
    if (d?.kind === "acm_graft" && Array.isArray(d.blocks)) {
      const seen = visited ?? new Set<string>();
      if (seen.has(entry.id)) return 0;
      seen.add(entry.id);
      let tokens = dialogue ? 0 : 80;
      for (const b of d.blocks) {
        if (b.kind === "synthesis" && typeof b.text === "string") {
          tokens += estimateTextTokens(b.text) + 16;
          continue;
        }
        const refs = b.kind === "verbatim" && b.ref ? [b.ref] : b.kind === "verbatim_range" ? b.refs : undefined;
        if (!Array.isArray(refs)) continue;
        const filtered = dialogue || b.view === "dialogue";
        const view = dialogueSourceView(index, b.source);
        for (const ref of refs) {
          const src = resolveDurableRefLine(ref, view) ? view.byId.get(ref.entryId) : undefined;
          if (src && filtered && src.type !== "branch_summary") {
            const item = dialogueText(src, view, !anchorEstimate);
            if (item) tokens += estimateTextTokens(item.text) + 24;
            continue;
          }
          if (src) tokens += estimateEntryTokens(src, view, seen, filtered, anchorEstimate, selection === false ? false : b.images, b.imageHashes);
          if (!filtered || src?.type !== "branch_summary") tokens += 24;
        }
      }
      seen.delete(entry.id);
      return tokens;
    }
  }

  if (dialogue) return 0;
  if (entry.type === "custom" && entry.customType === "acm:view_snapshot") {
    const viewText = (entry.data as { viewText?: unknown } | undefined)?.viewText;
    return typeof viewText === "string" && viewText.length > 0 ? estimateTextTokens(viewText) : 0;
  }
  if (selection !== true && index) return estimateContentBlocksTokens(selectedContent(entry, index, selection, formatLine(index.lineById.get(entry.id)!), imageHashes));
  const text = extractNodeText(entry, replacements);
  const extrasTokens = estimateAssistantExtrasTokens(entry, replacements);
  const images = extractNodeImages(entry, replacements);
  return estimateTextTokens(text) + extrasTokens + images.length * IMAGE_TOKEN_WEIGHT;
}

const IMAGE_TOKEN_WEIGHT = 1600;

export function estimateContentBlocksTokens(parts: readonly (TextContent | ImageContent)[]): number {
  let tokens = 0;
  for (const part of parts) {
    tokens += part.type === "text" ? estimateTextTokens(part.text) : IMAGE_TOKEN_WEIGHT;
  }
  return tokens;
}

export function makeDurableRef(index: SessionIndex, entryId: string): DurableRef | null {
  const line = index.lineById.get(entryId);
  if (line === undefined) return null;
  return { sessionId: index.sessionId, entryId, line };
}

export function resolveDurableRefLine(ref: DurableRef | null | undefined, index: SessionIndex): string | null {
  if (!ref || ref.sessionId !== index.sessionId) return null;
  if (!index.byId.has(ref.entryId) || index.hiddenIds.has(ref.entryId)) return null;
  const line = index.lineById.get(ref.entryId);
  return line !== undefined ? formatLine(line) : null;
}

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
 * Identifies host-synthesized prompts delivered with role/messageType "user" so preview/counting
 * and L1 archive hints skip automated scheduled tasks, subagent callbacks, and auto-resume turns
 * without affecting human messages (including <skill ...> invocations, pasted job notices, or
 * human turns preceded by a T3 cancelled-background-work note and `User message:` body).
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

type UserVisitor = (entry: SessionEntry, view: SessionIndex) => void;
type UserCollector = Set<string> | UserVisitor;

export function visitVisibleUsers(index: SessionIndex, effective: readonly SessionEntry[], visit: UserVisitor): void {
  for (const entry of effective) {
    if (index.hiddenIds.has(entry.id)) continue;
    if (entry.type === "message" && entry.message.role === "user") visit(entry, index);
    else if (entry.type === "branch_summary") collectCarriedUserIdsInGraft(index, entry, visit);
  }
}

// A user can be quoted through multiple source views. Prefer the branch's own version
// only when it really appears; never reconstruct a missing version from its ID.
export function visibleUserText(
  index: SessionIndex,
  effective: readonly SessionEntry[],
  tagged?: ReadonlyMap<string, { preview: string }>,
): Map<string, string> {
  const users = new Map<string, string>();
  visitVisibleUsers(index, effective, (entry, view) => {
    const text = extractNodeText(entry, view.replacements);
    // A turn tag can disambiguate two live quotes, but never supplies the text itself.
    const prior = users.get(entry.id);
    const tag = tagged?.get(entry.id);
    if (prior !== undefined && tag) {
      const preview = previewText(tag.preview, 72);
      const matches = previewText(text, 72) === preview;
      if (matches !== (previewText(prior, 72) === preview)) {
        if (matches) users.set(entry.id, text);
        return;
      }
    }
    if (prior === undefined || view.replacements.get(entry.id) === index.replacements.get(entry.id)) users.set(entry.id, text);
  });
  return users;
}

export function matchingUserIds(active: ReadonlyMap<string, string>, retained: Set<string>) {
  return (entry: SessionEntry, view: SessionIndex) => {
    if (!active.has(entry.id)) return;
    if (view.globalEdits?.has(entry.id) === false || cleanText(active.get(entry.id)!) === cleanText(extractNodeText(entry, view.replacements))) {
      retained.add(entry.id);
    }
  };
}

/**
 * Recursively collects all non-hidden user entry IDs carried verbatim by an `acm_graft`
 * `branch_summary` entry under `index`'s branch-local visibility.
 */
export function collectCarriedUserIdsInGraft(
  index: SessionIndex,
  graftEntry: SessionEntry,
  out: UserCollector | undefined,
  visited = new Set<string>(),
  dialogue = false,
  synthesis?: string[],
): void {
  if (visited.has(graftEntry.id) || index.hiddenIds.has(graftEntry.id)) return;
  if (graftEntry.type !== "branch_summary" || (dialogue && index.replacements.has(graftEntry.id))) return;
  const details = graftEntry.details as { kind?: unknown; blocks?: CarriedBlock[] } | undefined;
  if (details?.kind !== "acm_graft" || !Array.isArray(details.blocks)) return;

  // Guard cycles on this path only: a sibling can quote the same graft through a different source view.
  visited.add(graftEntry.id);
  collectCarriedUserIdsInBlocks(index, details.blocks, out, synthesis, visited, dialogue);
  visited.delete(graftEntry.id);
}

type CarriedBlock = { kind?: string; text?: string; ref?: DurableRef; refs?: DurableRef[]; view?: string; source?: DurableRef };

export function collectCarriedUserIdsInBlocks(
  index: SessionIndex,
  blocks: readonly CarriedBlock[],
  out: UserCollector | undefined,
  synthesis?: string[],
  visited = new Set<string>(),
  dialogue = false,
): void {
  const inspectRef = (ref: DurableRef, view: SessionIndex, inDialogue: boolean) => {
    if (!resolveDurableRefLine(ref, view)) return;
    const target = view.byId.get(ref.entryId);
    if (target?.type === "message" && target.message.role === "user") {
      if (!out || (inDialogue && dialogueText(target, view)?.role !== "user")) return;
      if (typeof out === "function") out(target, view);
      else out.add(target.id);
    } else if (target?.type === "branch_summary") {
      collectCarriedUserIdsInGraft(view, target, out, visited, inDialogue, synthesis);
    }
  };

  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    if (block.kind === "synthesis" && typeof block.text === "string") {
      synthesis?.push(block.text);
    } else if (block.kind === "verbatim" && block.ref) {
      inspectRef(block.ref, index, dialogue);
    } else if (block.kind === "verbatim_range" && Array.isArray(block.refs)) {
      const view = dialogueSourceView(index, block.source);
      for (const r of block.refs) inspectRef(r, view, dialogue || block.view === "dialogue");
    }
  }
}