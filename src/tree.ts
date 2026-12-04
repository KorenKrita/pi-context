import type { SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import { ACM_CONTINUATION_MARKER } from "./guidance.js";
import { getAssistantToolCallIds } from "./protocol.js";

export type TargetMode = "root" | "turn" | "back" | "checkpoint" | "id" | "quote";
export type TargetResolution =
  | { ok: true; targetId: string; mode: TargetMode; fromOffPath: boolean; resolvedTicketName?: string }
  | { ok: false; error: "target_not_found" | "ambiguous_target" | "unsafe_target_boundary"; message: string };

export interface LabelMaps { entryToLabel: Map<string, string>; labelToEntryId: Map<string, string>; }
export interface TimelineParams { view?: "active" | "checkpoints" | "search" | "node" | "tree"; limit?: number; verbose?: boolean; filter?: string; query?: string; scope?: "active" | "archive"; type?: "user" | "summary" | "tool"; target?: string; }

const RESERVED = new Set(["root", "turn", "back"]);
export const isReservedName = (name: string): boolean => RESERVED.has(name.trim().toLowerCase());
export const cleanText = (s: string): string => s.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, "");
const normWs = (s: string): string => s.replace(/\s+/g, " ").trim();
const snippet = (s: string, max = 160): string => {
  const flat = normWs(cleanText(s));
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

function extractText(content: unknown, includeToolDescriptions = false): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const p of content) {
    if (!p || typeof p !== "object") continue;
    if (p.type === "text" && typeof p.text === "string" && p.text.trim()) parts.push(p.text);
    else if (includeToolDescriptions && p.type === "toolCall") {
      const desc = (p as { arguments?: { description?: unknown } }).arguments?.description;
      if (typeof desc === "string" && desc.trim()) parts.push(desc.trim());
    }
  }
  return parts.join(" ").trim();
}

export function buildLabelMaps(entries: readonly SessionEntry[]): LabelMaps {
  const entryToLabel = new Map<string, string>();
  const labelToEntryId = new Map<string, string>();
  for (const e of entries) {
    if (e.type !== "label") continue;
    const prev = entryToLabel.get(e.targetId);
    if (prev && labelToEntryId.get(prev) === e.targetId) labelToEntryId.delete(prev);
    const next = typeof e.label === "string" ? e.label.trim() : "";
    if (!next) { entryToLabel.delete(e.targetId); continue; }
    const oldOwner = labelToEntryId.get(next);
    if (oldOwner && oldOwner !== e.targetId) entryToLabel.delete(oldOwner);
    entryToLabel.set(e.targetId, next);
    labelToEntryId.set(next, e.targetId);
  }
  return { entryToLabel, labelToEntryId };
}

/**
 * Deterministic off-path preserved timeline stack reconstructed from persisted
 * branch_summary entries:
 * - Skips routine deferredFold (`acm_fold_after`) archives so they stay searchable
 *   without clobbering suspended mainlines for `target: "back"`.
 * - On `targetMode === "back"`, removes the specific restored timeline (by target
 *   name or ID) rather than blindly popping whatever sits on top.
 */
export function buildPreservedStack(entries: readonly SessionEntry[], labelMaps: LabelMaps, activeIds: ReadonlySet<string>) {
  const stack: Array<{ name: string; entryId: string }> = [];
  for (const e of entries) {
    if (e.type !== "branch_summary") continue;
    const d = e.details as Record<string, unknown> | undefined;
    if (d?.kind !== "acm_travel") continue;
    if (d.targetMode === "back") {
      const restoredName = typeof d.target === "string" ? d.target.trim() : "";
      const restoredId = typeof d.targetId === "string" ? d.targetId : "";
      const idx = stack.findIndex((x) => (restoredName && x.name === restoredName) || (restoredId && x.entryId === restoredId));
      if (idx >= 0) stack.splice(idx, 1);
      continue;
    }
    if (d.deferredFold === true) continue;
    const ticket = typeof d.backupCurrentHeadAs === "string" ? d.backupCurrentHeadAs.trim() : "";
    const ownerId = ticket ? labelMaps.labelToEntryId.get(ticket) : undefined;
    if (!ticket || !ownerId) continue;
    const dup = stack.findIndex((x) => x.name === ticket);
    if (dup >= 0) stack.splice(dup, 1);
    stack.push({ name: ticket, entryId: ownerId });
  }
  return stack.filter((x) => !activeIds.has(x.entryId));
}

export function deriveReturnTicket(hint: string, isTaken: (name: string) => boolean): string {
  const slug = hint.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "") || "branch";
  const base = `archive-${slug}`;
  if (!isTaken(base) && !isReservedName(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const candidate = `${base}-${n}`;
    if (!isTaken(candidate) && !isReservedName(candidate)) return candidate;
  }
  return `archive-${Date.now()}`;
}

export function findInTree(nodes: readonly SessionTreeNode[], pred: (n: SessionTreeNode) => boolean): SessionTreeNode | undefined {
  const stack = [...nodes].reverse();
  while (stack.length > 0) {
    const n = stack.pop()!;
    if (pred(n)) return n;
    for (let i = n.children.length - 1; i >= 0; i--) stack.push(n.children[i]!);
  }
  return undefined;
}

/** Snap an assistant entry with toolCalls forward to the last matching toolResult (skipping non-message metadata entries). */
function snapPastToolBatch(branch: readonly SessionEntry[], idx: number, bound: number) {
  const callIds = getAssistantToolCallIds(branch[idx]!);
  if (callIds.length === 0) return { ok: true as const, entryId: branch[idx]!.id };
  const needed = new Set(callIds);
  for (let i = idx + 1; i < bound; i++) {
    const e = branch[i]!;
    if (e.type === "custom_message") break; // projected as a visible LLM message, splits the tool batch
    if (e.type !== "message") continue; // skip pure metadata (custom, label, session_info)
    if (e.message.role !== "toolResult") break;
    if (needed.delete(e.message.toolCallId) && needed.size === 0) return { ok: true as const, entryId: e.id };
  }
  return { ok: false as const, message: `Matched assistant entry ${branch[idx]!.id} has unclosed tool calls; use "turn", "root", or a settled message/cell.` };
}

/** Resolve safe snap for a target entry located anywhere in the tree (active branch or off-path branch). */
function snapResolvedNode(targetId: string, branch: readonly SessionEntry[], tree: readonly SessionTreeNode[], bound: number, fromOffPath: boolean) {
  if (!fromOffPath) {
    const idx = branch.findIndex((e) => e.id === targetId);
    if (idx >= 0) return snapPastToolBatch(branch, idx, bound);
  }
  const node = findInTree(tree, (n) => n.entry.id === targetId);
  if (!node || getAssistantToolCallIds(node.entry).length === 0) return { ok: true, entryId: targetId };
  // Off-path assistant with toolCalls: search through metadata/toolResult descendants across sibling branches
  const allCalls = getAssistantToolCallIds(node.entry);
  const endpoints = new Set<string>();
  const dfs = (cur: SessionTreeNode, rem: Set<string>): void => {
    for (const child of cur.children) {
      const e = child.entry;
      if (e.type === "custom_message") continue;
      if (e.type !== "message") { dfs(child, rem); continue; }
      if (e.message.role !== "toolResult") continue;
      if (!rem.has(e.message.toolCallId)) { dfs(child, rem); continue; }
      const nextRem = new Set(rem);
      nextRem.delete(e.message.toolCallId);
      if (nextRem.size === 0) endpoints.add(e.id);
      else dfs(child, nextRem);
    }
  };
  dfs(node, new Set(allCalls));
  if (endpoints.size === 1) return { ok: true, entryId: [...endpoints][0]! };
  return { ok: false, message: `Target assistant entry ${targetId} has ${endpoints.size === 0 ? "unclosed" : "ambiguous"} tool call closure.` };
}

function entryText(entry: SessionEntry, forQuote = false): string {
  if (entry.type === "branch_summary" || entry.type === "compaction") {
    const raw = entry.summary || "";
    return (raw.startsWith(ACM_CONTINUATION_MARKER) ? raw.slice(ACM_CONTINUATION_MARKER.length) : raw).trim();
  }
  if (entry.type === "custom_message") {
    if (forQuote && (entry as { display?: boolean }).display === false) return "";
    return extractText((entry as { content?: unknown }).content);
  }
  if (entry.type !== "message") return "";
  const msg = entry.message;
  if (forQuote && (msg.role === "toolResult" || msg.role === "bashExecution" || (msg.role as string) === "system")) return "";
  const raw = "content" in msg ? msg.content : "";
  return extractText(raw, msg.role === "assistant");
}

function entryRole(e: SessionEntry): string {
  if (e.type === "branch_summary") return "SUMMARY";
  if (e.type === "compaction") return "COMPACTION";
  if (e.type === "custom_message") return `CUSTOM:${(e as { customType?: string }).customType ?? "msg"}`;
  if (e.type !== "message") return e.type.toUpperCase();
  return e.message.role === "assistant" ? "AI" : e.message.role === "user" ? "USER" : e.message.role === "toolResult" ? `TOOL:${e.message.toolName}` : e.message.role.toUpperCase();
}

function isAcmSelfEcho(entry: SessionEntry, labelMaps: LabelMaps): boolean {
  if (entry.type !== "message" || entry.message.role !== "toolResult" || labelMaps.entryToLabel.has(entry.id)) return false;
  const name = entry.message.toolName ?? "";
  if (name.startsWith("acm_")) return true;
  if (name === "codemode") {
    const nested = (entry.message as { nestedCalls?: { calls?: Array<{ name?: string }> } }).nestedCalls?.calls;
    if (Array.isArray(nested) && nested.length > 0) {
      return nested.every((c) => typeof c?.name === "string" && c.name.startsWith("acm_"));
    }
    if (entryText(entry).startsWith("[ACM Timeline · view=")) return true;
  }
  return false;
}

/** Resolve destination: root (latest compaction or tree[0]) -> turn -> back -> label -> node ID -> unique active-path quote. */
export function resolveTarget(opts: { entries: readonly SessionEntry[]; branch: readonly SessionEntry[]; tree: readonly SessionTreeNode[]; labelMaps: LabelMaps; targetRaw: string; containingBatchIndex?: number | undefined }): TargetResolution {
  const { entries, branch, tree, labelMaps, containingBatchIndex } = opts;
  const trimmed = opts.targetRaw.trim();
  const lower = trimmed.toLowerCase();
  const activeIds = new Set(branch.map((e) => e.id));
  const bound = containingBatchIndex !== undefined && containingBatchIndex >= 0 ? containingBatchIndex : branch.length;

  if (lower === "root") {
    // Anchor at latest compaction entry on active branch when coexisting with pi-curate, else tree root
    for (let i = Math.min(bound, branch.length) - 1; i >= 0; i--) {
      if (branch[i]!.type === "compaction") return { ok: true, targetId: branch[i]!.id, mode: "root", fromOffPath: false };
    }
    const id = tree[0]?.entry.id ?? "";
    return id ? { ok: true, targetId: id, mode: "root", fromOffPath: !activeIds.has(id) } : { ok: false, error: "target_not_found", message: "Error: session tree has no root." };
  }
  if (lower === "turn") {
    for (let i = Math.min(bound, branch.length) - 1; i >= 0; i--) {
      if (branch[i]!.type === "message" && (branch[i] as { message: { role: string } }).message.role === "user") {
        return { ok: true, targetId: branch[i]!.id, mode: "turn", fromOffPath: false };
      }
    }
    return { ok: false, error: "target_not_found", message: "Error: no current user message found for target 'turn'." };
  }
  const snapResult = (id: string, mode: TargetMode, off: boolean, ticket?: string): TargetResolution => {
    const s = snapResolvedNode(id, branch, tree, bound, off);
    return s.ok ? { ok: true, targetId: s.entryId!, mode, fromOffPath: off, ...(ticket ? { resolvedTicketName: ticket } : {}) } : { ok: false, error: "unsafe_target_boundary", message: `Error: ${s.message}` };
  };
  if (lower === "back") {
    const top = buildPreservedStack(entries, labelMaps, activeIds).at(-1);
    return top && findInTree(tree, (n) => n.entry.id === top.entryId)
      ? snapResult(top.entryId, "back", true, top.name)
      : { ok: false, error: "target_not_found", message: "Error: no preserved off-path timeline available for target 'back'." };
  }
  const labeledId = labelMaps.labelToEntryId.get(trimmed);
  if (labeledId && findInTree(tree, (n) => n.entry.id === labeledId)) return snapResult(labeledId, "checkpoint", !activeIds.has(labeledId), trimmed);
  if (findInTree(tree, (n) => n.entry.id === trimmed)) return snapResult(trimmed, "id", !activeIds.has(trimmed));

  const needle = normWs(trimmed);
  if (needle.length >= 8) {
    const end = containingBatchIndex !== undefined && containingBatchIndex >= 0 ? containingBatchIndex : Math.max(0, branch.length - 1);
    const exact: Array<{ i: number; id: string; role: string; text: string }> = [];
    const ci: Array<{ i: number; id: string; role: string; text: string }> = [];
    const lowerNeedle = needle.toLowerCase();
    for (let i = 0; i < end; i++) {
      const text = normWs(entryText(branch[i]!, true));
      if (!text) continue;
      if (text.includes(needle)) exact.push({ i, id: branch[i]!.id, role: entryRole(branch[i]!), text });
      else if (text.toLowerCase().includes(lowerNeedle)) ci.push({ i, id: branch[i]!.id, role: entryRole(branch[i]!), text });
    }
    const hits = exact.length > 0 ? exact : ci;
    if (hits.length === 1) {
      const snapped = snapPastToolBatch(branch, hits[0]!.i, end);
      return snapped.ok ? { ok: true, targetId: snapped.entryId, mode: "quote", fromOffPath: false } : { ok: false, error: "unsafe_target_boundary", message: `Error: ${snapped.message}` };
    }
    if (hits.length > 1) {
      const list = hits.slice(-5).map((m) => `- ${m.id} (${m.role}): "${snippet(m.text, 90)}"`).join("\n");
      return { ok: false, error: "ambiguous_target", message: `Error: quote matched ${hits.length} active entries. Pass a more specific quote, "turn", "back", "root", or a node ID:\n${list}` };
    }
  }
  return { ok: false, error: "target_not_found", message: `Error: target '${cleanText(trimmed)}' not found. Pass "turn", "back", a unique active-path quote, a timeline name, a node ID, or "root".` };
}

export function renderTimelineView(branch: readonly SessionEntry[], entries: readonly SessionEntry[], tree: readonly SessionTreeNode[], labelMaps: LabelMaps, leafId: string | null, params: TimelineParams): { text: string; error?: string } {
  const view = params.view ?? "active";
  const limit = Math.max(1, Math.min(params.limit ?? 40, 200));
  const activeIds = new Set(branch.map((e) => e.id));
  // Count nodes in current compaction window for cleaner display alongside pi-curate
  let winStart = 0;
  for (let i = branch.length - 1; i >= 0; i--) {
    const e = branch[i]!;
    if (e.type === "compaction") {
      const fk = (e as { firstKeptEntryId?: string }).firstKeptEntryId;
      const fkIdx = fk ? branch.findIndex((x) => x.id === fk) : -1;
      winStart = fkIdx >= 0 && fkIdx < i ? fkIdx : i;
      break;
    }
  }
  const windowBranch = branch.slice(winStart);
  const head = `[ACM Timeline · view=${view} · ${windowBranch.length} active nodes]\n---------------------------------------------------`;

  if (view === "active") {
    const rows = windowBranch
      .filter((e) => params.verbose || e.id === leafId || labelMaps.entryToLabel.has(e.id) || e.type === "branch_summary" || e.type === "compaction" || e.type === "custom_message" || (e.type === "message" && (e.message.role === "user" || e.message.role === "assistant")))
      .slice(-limit)
      .map((e) => `${e.id}${labelMaps.entryToLabel.has(e.id) ? ` [${cleanText(labelMaps.entryToLabel.get(e.id)!)}]` : ""}${e.id === leafId ? " (HEAD)" : ""} ${entryRole(e)}: ${snippet(entryText(e))}`);
    return { text: `${head}\n${rows.join("\n") || "(empty)"}` };
  }

  if (view === "checkpoints") {
    const flt = (params.filter ?? "").trim().toLowerCase();
    const stackTop = buildPreservedStack(entries, labelMaps, activeIds).at(-1)?.name;
    const rows = [...labelMaps.entryToLabel]
      .filter(([id, lbl]) => !flt || lbl.toLowerCase().includes(flt) || id.toLowerCase().includes(flt))
      .slice(0, limit)
      .map(([id, lbl]) => `- ${cleanText(lbl)} → ${id} (${activeIds.has(id) ? "active" : "archived"})${lbl === stackTop ? " [next for target='back']" : ""}`);
    return { text: `${head}\n${rows.join("\n") || "(no preserved timelines yet)"}` };
  }

  if (view === "search") {
    const q = (params.query ?? "").trim();
    if (!q) return { text: "Error: 'query' is required when view=search.", error: "missing_query" };
    const needle = q.toLowerCase();
    const hits: string[] = [];
    let scanned = 0;
    for (let i = entries.length - 1; i >= 0 && scanned < 5_000 && hits.length < limit; i--) {
      const e = entries[i]!;
      scanned++;
      if (isAcmSelfEcho(e, labelMaps)) continue;
      const onActive = activeIds.has(e.id);
      if ((params.scope === "active" && !onActive) || (params.scope === "archive" && onActive)) continue;
      if (params.type) {
        const kind = e.type === "branch_summary" || e.type === "compaction" ? "summary" : e.type === "message" && e.message.role === "user" ? "user" : e.type === "message" && e.message.role === "toolResult" ? "tool" : null;
        if (kind !== params.type) continue;
      }
      const text = entryText(e);
      const lbl = labelMaps.entryToLabel.get(e.id) ?? "";
      if (!`${e.id} ${lbl} ${text}`.toLowerCase().includes(needle)) continue;
      const pos = text.toLowerCase().indexOf(needle);
      const excerpt = pos >= 0 ? snippet(text.slice(Math.max(0, pos - 60), pos + q.length + 140), 220) : snippet(text, 180);
      hits.push(`${e.id}${lbl ? ` [${cleanText(lbl)}]` : ""} (${onActive ? "active" : "archive"} ${entryRole(e)}): ${excerpt}`);
    }
    return { text: `${head}\nMatches (${hits.length}, scanned ${scanned} nodes):\n${hits.join("\n") || "(no matches)"}` };
  }

  if (view === "node") {
    const raw = (params.target ?? "").trim();
    if (!raw) return { text: "Error: 'target' is required when view=node.", error: "missing_target" };
    const id = labelMaps.labelToEntryId.get(raw) ?? raw;
    const node = findInTree(tree, (n) => n.entry.id === id);
    if (!node) return { text: `Error: node '${cleanText(raw)}' not found.`, error: "not_found" };
    const text = cleanText(entryText(node.entry));
    const body = text.length > 16_000 ? `${text.slice(0, 16_000)}\n… [truncated ${text.length - 16_000} chars]` : text;
    return { text: `${head}\nNode ${id} (${activeIds.has(id) ? "active" : "archive"} ${entryRole(node.entry)}):\n${body || "(no text content)"}` };
  }

  const rows: string[] = [];
  const walk = (nodes: readonly SessionTreeNode[], prefix: string): void => {
    for (let i = 0; i < nodes.length && rows.length < limit; i++) {
      const n = nodes[i]!;
      const e = n.entry;
      const show = params.verbose || e.id === leafId || labelMaps.entryToLabel.has(e.id) || e.type === "branch_summary" || n.children.length > 1 || (e.type === "message" && e.message.role === "user");
      if (show) {
        const lbl = labelMaps.entryToLabel.get(e.id);
        rows.push(`${prefix}${i === nodes.length - 1 ? "└─" : "├─"}${activeIds.has(e.id) ? "*" : " "} ${e.id}${lbl ? ` [${cleanText(lbl)}]` : ""}${e.id === leafId ? " (HEAD)" : ""} ${entryRole(e)}: ${snippet(entryText(e), 90)}`);
      }
      walk(n.children, show ? `${prefix}${i === nodes.length - 1 ? "  " : "│ "}` : prefix);
    }
  };
  walk(tree, "");
  return { text: `${head}\n${rows.join("\n") || "(empty tree)"}` };
}