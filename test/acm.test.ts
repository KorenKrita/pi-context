import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSessionContext, SessionManager, type ExtensionAPI, type SessionEntry, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ACM_CODEMODE_TOOL_ADAPTERS,
  ACM_CORE_MARKER,
  ACM_DAO_GUIDANCE,
  buildSessionIndex,
  buildActiveBranchSummary,
  buildArchiveCandidates,
  buildTurnViewport,
  buildTurnViewportWithDiagnostics,
  evaluateArchiveHints,
  selectArchiveHints,
  createBranchIndexView,
  computeBranchCalibration,
  createAcmExtension,
  DEFAULT_TELEMETRY_CONFIG,
  evaluateMidTurnViewport,
  evaluateMidTurnViewportWithDiagnostics,
  isSafeGraftTarget,
  prepareGraft,
  projectAcmContext,
  resolveSetupRootId,
  type AcmGraftDetails,
  type MidTurnBaseline,
} from "../src/index.js";
import { collectDepartedPageIds, extractVisibleToolResultText, isGraftStagedToolResult, projectAcmContextWithDiagnostics } from "../src/graft.js";
import { estimateTextTokens } from "../src/coords.js";
import { buildPathPayload, buildSearchPayload, buildTreePayload } from "../src/queries.js";
import { estimateJevRequestTokens, extractCommonPathBase, shortenHomePath } from "../src/archive-hints.js";
import { resolveCurrentBoundaryId } from "../src/telemetry.js";

type HostSessionManagerSurface = Pick<
  SessionManager,
  "getSessionId" | "getEntries" | "getBranch" | "getLeafId" | "branchWithSummary"
>;

interface FakeSession extends HostSessionManagerSurface {
  sessionId: string;
  entries: SessionEntry[];
  leafId: string | null;
  append(entry: Omit<SessionEntry, "id" | "parentId" | "timestamp"> & { id?: string }): SessionEntry;
  appendCustomMessageEntry(customType: string, content: unknown, display?: boolean, details?: unknown): string;
  appendContextEdit(targetId: string, replacement: unknown): string;
}

type FakeExtensionApiSurface = Pick<ExtensionAPI, "registerTool" | "on" | "sendMessage">;

interface RegisteredToolEntry {
  name: string;
  label?: string;
  description?: string;
  promptSnippet?: string;
  parameters?: unknown;
  outputSchema?: unknown;
  prepareArguments?: (args: unknown) => unknown;
  execute: (...args: any[]) => Promise<any>;
}

interface SiblingPiCodemodeModule {
  createPiCodemodeExtension: (opts?: Record<string, unknown>) => (pi: ExtensionAPI) => { controller: { shutdown(): Promise<void> } };
}

async function loadSiblingPiCodemode(): Promise<SiblingPiCodemodeModule> {
  const relPath = ["..", "..", "pi-codemode", "src", "index.js"].join("/");
  return (await import(relPath)) as SiblingPiCodemodeModule;
}

function createFakeSession(sessionId = "sess-1"): FakeSession {
  let seq = 0;
  const entries: SessionEntry[] = [];
  const byId = new Map<string, SessionEntry>();
  let leafId: string | null = null;

  const pushEntry = (raw: Record<string, unknown>, explicitParent?: string | null): SessionEntry => {
    const id = typeof raw.id === "string" ? raw.id : `e${++seq}`;
    const parentId = explicitParent !== undefined ? explicitParent : leafId;
    const entry = {
      ...raw,
      id,
      parentId,
      timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    } as SessionEntry;
    entries.push(entry);
    byId.set(id, entry);
    leafId = id;
    return entry;
  };

  return {
    sessionId,
    entries,
    get leafId() { return leafId; },
    set leafId(v: string | null) { leafId = v; },
    append(raw) {
      return pushEntry(raw as Record<string, unknown>);
    },
    getSessionId() { return sessionId; },
    getEntries() { return entries; },
    getBranch(fromId?: string) {
      const start = fromId !== undefined ? fromId : leafId;
      if (!start) return [];
      const path: SessionEntry[] = [];
      let cur: string | null = start;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        const e = byId.get(cur);
        if (!e) break;
        path.push(e);
        cur = e.parentId ?? null;
      }
      path.reverse();
      return path;
    },
    getLeafId() { return leafId; },
    branchWithSummary(branchFromId, summary, details, fromHook) {
      const fromId = leafId ?? "root";
      const created = pushEntry(
        {
          type: "branch_summary",
          fromId,
          summary,
          details,
          fromHook: Boolean(fromHook),
        },
        branchFromId,
      );
      return created.id;
    },
    appendCustomMessageEntry(customType, content, display = false, details) {
      const created = pushEntry({
        type: "custom_message",
        customType,
        content,
        display: Boolean(display),
        ...(details !== undefined ? { details } : {}),
      });
      return created.id;
    },
    appendContextEdit(targetId, replacement) {
      const created = pushEntry({
        type: "context_edit",
        targetId,
        replacement,
      } as unknown as Omit<SessionEntry, "id" | "parentId" | "timestamp">);
      return created.id;
    },
  };
}

function createHarness(opts?: Parameters<typeof createAcmExtension>[0]) {
  const tools = new Map<string, RegisteredToolEntry>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const sentMessages: Array<{ msg: unknown; opts: unknown }> = [];
  const pi: FakeExtensionApiSurface = {
    registerTool: ((def: ToolDefinition) => {
      tools.set(def.name, def as unknown as RegisteredToolEntry);
    }) as ExtensionAPI["registerTool"],
    on: ((ev: string, fn: (...args: unknown[]) => unknown) => {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
      return () => {};
    }) as ExtensionAPI["on"],
    sendMessage: ((msg: unknown, sendOpts?: unknown) => {
      sentMessages.push({ msg, opts: sendOpts });
    }) as ExtensionAPI["sendMessage"],
  };
  createAcmExtension(opts)(pi as ExtensionAPI);
  return {
    tools,
    handlers,
    sentMessages,
    async emit(ev: string, event: any, ctx: any) {
      let last: any;
      for (const fn of handlers.get(ev) ?? []) {
        last = await fn(event, ctx);
      }
      return last;
    },
  };
}

describe("pi-context (ACM time-tree primitives)", () => {
  test("UTF-16 token estimates preserve CJK range endpoints, surrogate pairs and mixed text", () => {
    for (const text of ["", "\u2fff\u3000\u9fff\ua000", "\uf8ff\uf900\ufaff\ufb00", "\ufeff\uff00\uffef\ufff0", "😀\ud800中\udc00", "中文 a".repeat(300)]) {
      const cjk = text.match(/[\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/g)?.length ?? 0;
      expect(estimateTextTokens(text)).toBe(Math.ceil(cjk * 0.7 + (text.length - cjk) * 0.25));
    }
  });
  test("1. L<n> coordinates map 1-indexed JSONL lines, root preserves setup entries, and unsafe toolCall targets are rejected", () => {
    const sm = createFakeSession("sess-coords");
    const setupModel = sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    const setupThink = sm.append({ type: "thinking_level_change", thinkingLevel: "medium" } as any);
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Investigate bug A" } } as any);
    const a1 = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-1", name: "codemode", arguments: { description: "read logs" } }],
      },
    } as any);
    const r1 = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "codemode",
        content: [{ type: "text", text: "found error [full output paged as @p1]" }],
        details: { pageId: "p1", verifiedEffects: { writes: [{ path: "a.ts", op: "edit" }], commands: [{ command: "bun test", exitCode: 0 }] } },
      },
    } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId());
    expect(idx.lineById.get(setupModel.id)).toBe(2);
    expect(idx.lineById.get(setupThink.id)).toBe(3);
    expect(idx.lineById.get(u1.id)).toBe(4);
    expect(idx.lineById.get(a1.id)).toBe(5);
    expect(idx.lineById.get(r1.id)).toBe(6);

    // "root" resolves to last setup entry (L3) so model/thinking survive
    expect(resolveSetupRootId(sm.getBranch())).toBe(setupThink.id);

    // Assistant with dangling toolCall (L5) is UNSAFE; completed toolResult (L6) is SAFE
    expect(isSafeGraftTarget(idx.byId, a1.id)).toEqual({ safe: false, unresolvedToolCalls: ["tc-1"] });
    expect(isSafeGraftTarget(idx.byId, r1.id)).toEqual({ safe: true });
    expect(isSafeGraftTarget(idx.byId, u1.id)).toEqual({ safe: true });

    const unsafePrep = prepareGraft(idx, sm.getBranch(), "L5", "test branch", "try grafting mid-tool");
    expect(unsafePrep.ok).toBe(false);
    if (!unsafePrep.ok) expect(unsafePrep.code).toBe("UNSAFE_TARGET");
  });

  test("2. Ordered mixed payload preserves causal order + verbatim images, disclaims fresh authorization, honors context_edit(null), and flags /fork missing refs", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-main");
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any); // L2
    const u1 = sm.append({
      type: "message",
      message: {
        role: "user",
        content: [
          { type: "text", text: "Original spec with screenshot" },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      },
    } as any); // L3
    const u2 = sm.append({ type: "message", message: { role: "user", content: "可以" } } as any); // L4
    const hiddenTool = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-secret", toolName: "read", content: [{ type: "text", text: "TOP_SECRET" }] },
    } as any); // L5
    sm.append({ type: "context_edit", targetId: hiddenTool.id, replacement: null } as any); // L6
    const a2 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-graft", name: "acm_graft", arguments: {} }] },
    } as any); // L7

    const ctx = { sessionManager: sm, model: { contextWindow: 1_000_000 } };

    // Refusing redacted ref
    const badHidden = await h.tools.get("acm_graft")!.execute(
      "tc-graft",
      { to: "root", headline: "test branch", payload: [{ ref: "L5" }] },
      undefined,
      undefined,
      ctx,
    );
    expect(badHidden.isError).toBe(true);
    expect(badHidden.details.code).toBe("REF_NOT_FOUND");

    // Staging valid ordered mixed payload: verbatim L3 (with image) -> synthesis citing L4
    const staged = await h.tools.get("acm_graft")!.execute(
      "tc-graft",
      {
        to: "root",
        headline: "test branch", payload: [
          { ref: "L3" },
          { text: "User approved drafting the blueprint; implementation not yet authorized.", refs: ["L4"] },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    expect(staged.isError).toBeUndefined();
    expect(staged.details.status).toBe("staged");

    // Append toolResult and fire completed turn_end -> commits atomically
    const r2 = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-graft", toolName: "acm_graft", content: [{ type: "text", text: "staged" }] },
    } as any); // L8
    await h.emit(
      "turn_end",
      { type: "turn_end", messageEntryId: a2.id, toolResults: [{ isError: false }], outcome: "completed" },
      ctx,
    );

    const newBranch = sm.getBranch();
    // Root setup (L2) preserved + new branch_summary (L9)
    expect(newBranch.map((e) => e.type)).toEqual(["model_change", "branch_summary"]);
    const bs = newBranch[1]! as any;
    const details = bs.details as AcmGraftDetails;
    expect(details.kind).toBe("acm_graft");
    expect(details.preserveVm).toBe(false);
    expect(details.origin).toEqual({ sessionId: "sess-main", entryId: r2.id, line: 8 });
    expect(details.blocks[0]).toEqual({ kind: "verbatim", ref: { sessionId: "sess-main", entryId: u1.id, line: 3 } });

    // Project context in the same session -> ordered text + image + disclaimer
    const projected = projectAcmContext(
      [{ role: "branchSummary", summary: bs.summary, fromId: bs.fromId, timestamp: new Date(bs.timestamp).getTime() } as any],
      newBranch,
      sm.getEntries(),
      "sess-main",
    );
    expect(projected).toHaveLength(1);
    const customMsg = projected[0] as any;
    expect(customMsg.role).toBe("custom");
    expect(customMsg.customType).toBe("acm:graft");
    // Adjacent text parts (header + verbatim text) are coalesced with "\n\n" separation while preserving image boundary
    expect(customMsg.content).toHaveLength(3);
    expect(customMsg.content[0].text).toContain("from prior turns");
    expect(customMsg.content[0].text).toContain("never fresh execution authorization");
    expect(customMsg.content[0].text).toContain("unfinished ask from the current turn");
    expect(customMsg.content[0].text).toContain("\n\n[historical verbatim · L3 · user]\nOriginal spec with screenshot");
    expect(customMsg.content[1]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(customMsg.content[2].text).toContain("[synthesis · refs L4]");
    expect(customMsg.content[2].text).toContain("implementation not yet authorized");

    // Simulate /fork into a different sessionId where L3 does not exist -> explicit [missing ref], never wrong-line guess!
    const forkedProjected = projectAcmContext(
      [{ role: "branchSummary", summary: bs.summary, fromId: bs.fromId, timestamp: new Date(bs.timestamp).getTime() } as any],
      newBranch,
      sm.getEntries(),
      "sess-forked-other",
    );
    const forkedCustom = forkedProjected[0] as any;
    expect(forkedCustom.content).toHaveLength(1);
    expect(forkedCustom.content[0].text).toContain("\n\n[missing ref · L3");
    expect(forkedCustom.content[0].text).toContain("\n\n[synthesis · refs L4 (missing)]");
    expect(forkedCustom.content.some((c: any) => c.type === "image")).toBe(false);

    // Silence unused var
    expect(u2.id).toBeTruthy();
  });

  test("3. Abort/error discards staged graft; budget guard refuses oversized graft; returning to origin jumps forward to suspended main line", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-travel");
    sm.append({ type: "message", message: { role: "user", content: "Main line step 1" } } as any); // L2
    const mainAsst = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Main line plan" }] } } as any); // L3
    const aErr = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-a", name: "acm_graft", arguments: {} }] },
    } as any); // L4

    const ctx = { sessionManager: sm, model: { contextWindow: 1000 } };

    // Budget guard refuses oversized payload (>92% of 1000 tokens)
    const bigRes = await h.tools.get("acm_graft")!.execute(
      "tc-a",
      { to: "root", headline: "test branch", payload: "x".repeat(4000) },
      undefined,
      undefined,
      ctx,
    );
    expect(bigRes.isError).toBe(true);
    expect(bigRes.details.code).toBe("BUDGET_EXCEEDED");

    // Stage valid graft, then abort turn_end -> must NOT commit
    await h.tools.get("acm_graft")!.execute("tc-a", { to: "root", headline: "test branch", payload: "side quest" }, undefined, undefined, ctx);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-a", toolName: "acm_graft", content: [{ type: "text", text: "staged" }] } } as any); // L5
    await h.emit(
      "turn_end",
      { type: "turn_end", messageEntryId: aErr.id, toolResults: [{ isError: false }], outcome: "aborted" },
      ctx,
    );
    expect(sm.getLeafId()).not.toBeNull();
    expect(sm.getBranch().some((e) => e.type === "branch_summary")).toBe(false);

    // Now actually depart to clean root side branch
    const aGo = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-go", name: "acm_graft", arguments: {} }] },
    } as any); // L6
    await h.tools.get("acm_graft")!.execute("tc-go", { to: "root", headline: "test branch", payload: "Side branch to check X" }, undefined, undefined, {
      sessionManager: sm,
      model: { contextWindow: 100_000 },
    });
    const rGo = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-go", toolName: "acm_graft", content: [{ type: "text", text: "staged" }] },
    } as any); // L7
    await h.emit(
      "turn_end",
      { type: "turn_end", messageEntryId: aGo.id, toolResults: [{ isError: false }], outcome: "completed" },
      { sessionManager: sm, model: { contextWindow: 100_000 } },
    );

    // Inspect tree: sees both side branch (active) and suspended main line tip L7
    const treeRes = await h.tools.get("acm_tree")!.execute("tc-tree", {}, undefined, undefined, { sessionManager: sm });
    expect(treeRes.structuredContent.branchCount).toBe(2);
    expect(treeRes.structuredContent.branches.some((b: any) => b.tip === "L7" && !b.active)).toBe(true);

    // Leap FORWARD to suspended main line L3 (before the departure) with side finding!
    const aBack = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-back", name: "acm_graft", arguments: {} }] },
    } as any);
    await h.tools.get("acm_graft")!.execute("tc-back", { to: "L3", headline: "test branch", payload: "Side branch proved X=true" }, undefined, undefined, {
      sessionManager: sm,
      model: { contextWindow: 100_000 },
    });
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-back", toolName: "acm_graft", content: [{ type: "text", text: "staged" }] },
    } as any);
    await h.emit(
      "turn_end",
      { type: "turn_end", messageEntryId: aBack.id, toolResults: [{ isError: false }], outcome: "completed" },
      { sessionManager: sm, model: { contextWindow: 100_000 } },
    );

    // Restored main line L2 -> L3 -> branch_summary
    const restoredBranch = sm.getBranch();
    expect(restoredBranch.slice(0, 2).map((e) => e.id)).toEqual([sm.getEntries()[0]!.id, mainAsst.id]);
    expect(restoredBranch.at(-1)!.type).toBe("branch_summary");
    expect((restoredBranch.at(-1) as any).summary).toContain("Side branch proved X=true");
    expect(rGo.id).toBeTruthy();
  });

  test("4. acm_path exposes effects, @pN pages, and prior graft blocks; acm_search & acm_read span archive and honor context_edit(null)", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-inspect");
    sm.append({ type: "message", message: { role: "user", content: "Check billing" } } as any); // L2
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "codemode",
        content: [{ type: "text", text: "ARCHIVED_NEEDLE_99\n[full output paged as @p3]" }],
        details: { pageId: "p3", verifiedEffects: { writes: [{ path: "bill.ts", op: "write" }] } },
      },
    } as any); // L3
    const secret = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "REDACTED_TOKEN" }] },
    } as any); // L4
    sm.append({ type: "context_edit", targetId: secret.id, replacement: null } as any); // L5

    // Path sees effects & @p3, hides L4
    const pRes = await h.tools.get("acm_path")!.execute("tp", {}, undefined, undefined, { sessionManager: sm });
    expect(pRes.structuredContent.nodes.map((i: any) => i.ref)).toEqual(["L2", "L3"]);
    expect(pRes.structuredContent.nodes[1].pages).toEqual(["@p3"]);
    expect(pRes.structuredContent.nodes[1].effects.writes).toEqual([{ path: "bill.ts", op: "write" }]);

    // Graft to root so L3 becomes archived
    const a1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tg", name: "acm_graft", arguments: {} }] },
    } as any);
    await h.tools.get("acm_graft")!.execute("tg", { to: "root", headline: "test branch", payload: [{ text: "Billing checked", refs: ["L3"] }] }, undefined, undefined, {
      sessionManager: sm,
      model: { contextWindow: 100_000 },
    });
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tg", toolName: "acm_graft", content: [{ type: "text", text: "ok" }] } } as any);
    await h.emit("turn_end", { type: "turn_end", messageEntryId: a1.id, toolResults: [{ isError: false }], outcome: "completed" }, { sessionManager: sm });

    // New branch's acm_path exposes structured prior graft blocks & handedOffPageIds
    const pAfter = await h.tools.get("acm_path")!.execute("tp2", {}, undefined, undefined, { sessionManager: sm });
    expect(pAfter.structuredContent.nodes[0].graft.blocks).toEqual([{ text: "Billing checked", refs: ["L3"] }]);
    expect(pAfter.structuredContent.nodes[0].pages).toEqual(["@p3"]);

    // acm_search finds archived L3, never finds redacted L4
    const sArch = await h.tools.get("acm_search")!.execute("ts1", { pattern: "ARCHIVED_NEEDLE_\\d+", regex: true, scope: "archive" }, undefined, undefined, { sessionManager: sm });
    expect(sArch.structuredContent.count).toBe(1);
    expect(sArch.structuredContent.matches[0].ref).toBe("L3");
    expect(sArch.structuredContent.matches[0].onActivePath).toBe(false);

    const sRed = await h.tools.get("acm_search")!.execute("ts2", { pattern: "REDACTED_TOKEN", scope: "all" }, undefined, undefined, { sessionManager: sm });
    expect(sRed.structuredContent.count).toBe(0);

    // acm_read reads L3 verbatim & refuses redacted L4
    const rOk = await h.tools.get("acm_read")!.execute("tr1", { ref: "L3", offset: 1, limit: 1 }, undefined, undefined, { sessionManager: sm });
    expect(rOk.structuredContent.text).toBe("ARCHIVED_NEEDLE_99");
    expect(rOk.structuredContent.truncated).toBe(true);
    const rBad = await h.tools.get("acm_read")!.execute("tr2", { ref: "L4" }, undefined, undefined, { sessionManager: sm });
    expect(rBad.isError).toBe(true);
  });

  test("5. Mid-turn <acm_view> uses min(60k, max(20k, 12%)) step, omits window denominator below 84%, appends safe leaf L<n>, and injects <acm_core> once", async () => {
    const appendToolStep = (sm: FakeSession, id: string, chars: number) => {
      sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id, name: "codemode", arguments: { description: id } }] },
      } as any);
      sm.append({
        type: "message",
        message: { role: "toolResult", toolCallId: id, toolName: "codemode", content: [{ type: "text", text: "t".repeat(chars) }] },
      } as any);
    };

    // 100k window -> step = min(60k, max(20k, 12k)) = 20k, fog = 48k, redline = 84k
    const sm = createFakeSession("sess-tel");
    sm.append({ type: "message", message: { role: "user", content: "u".repeat(4000) } } as any); // ~1k
    for (let i = 1; i <= 4; i++) appendToolStep(sm, `s${i}`, 10_000); // ~10k total < 20k
    expect(evaluateMidTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000, undefined)).toBeNull();

    // Push past 20k -> triggers denominator-free <acm_view> with safe leaf coordinate
    appendToolStep(sm, "s5", 48_000); // +12k -> ~23k >= 20k
    const v1 = evaluateMidTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000, undefined);
    expect(v1).not.toBeNull();
    expect(v1!.reason).toBe("tokens");
    expect(v1!.text).not.toContain("/ 100k");
    expect(v1!.text).toContain("tool 22k");
    expect(v1!.text).toContain("· leaf L12");

    // 1M window -> step caps at 60k (silent at ~50k after 4 steps, fires at ~62k on step 5)
    const sm1m = createFakeSession("sess-tel-1m");
    sm1m.append({ type: "message", message: { role: "user", content: "big window" } } as any);
    for (let i = 1; i <= 4; i++) appendToolStep(sm1m, `b${i}`, 50_000); // ~50k < 60k
    expect(evaluateMidTurnViewport(sm1m.getBranch(), sm1m.getEntries(), sm1m.getSessionId(), 1_000_000, undefined)).toBeNull();
    appendToolStep(sm1m, "b5", 48_000); // +12k -> ~62k >= 60k
    const v1m = evaluateMidTurnViewport(sm1m.getBranch(), sm1m.getEntries(), sm1m.getSessionId(), 1_000_000, undefined);
    expect(v1m).not.toBeNull();
    expect(v1m!.reason).toBe("tokens");
    expect(v1m!.text).not.toContain("/ 1000k");
    expect(v1m!.text).toContain("· leaf L12");

    // Verify before_agent_start injects full Dao once across plain & forced routes even when prose quotes the heading
    const h = createHarness();
    const evQuoted = {
      systemPrompt: `Project AGENTS.md: refer to ${ACM_CORE_MARKER} when discussing ACM.`,
      systemPromptOptions: { sections: {} as Record<string, string> },
    };
    await h.emit("before_agent_start", evQuoted, { sessionManager: sm });
    expect(evQuoted.systemPromptOptions.sections.acm_core).toBe(ACM_DAO_GUIDANCE);

    const evAlready = {
      systemPrompt: `base\n\n${ACM_DAO_GUIDANCE}`,
      systemPromptOptions: { sections: {} as Record<string, string> },
    };
    await h.emit("before_agent_start", evAlready, { sessionManager: sm });
    expect(evAlready.systemPromptOptions.sections.acm_core).toBeUndefined();

    const evForcedQuoted = {
      systemPrompt: `base\n\n${ACM_DAO_GUIDANCE}`,
      systemPromptOptions: { forceSystemPrompt: `Forced prompt citing ${ACM_CORE_MARKER}`, sections: {} as Record<string, string> },
    };
    const forcedRes = await h.emit("before_agent_start", evForcedQuoted, { sessionManager: sm });
    expect(forcedRes?.systemPrompt).toContain(ACM_DAO_GUIDANCE);

    const evForcedAlready = {
      systemPrompt: "base",
      systemPromptOptions: { forceSystemPrompt: `Forced\n\n${ACM_DAO_GUIDANCE}`, sections: {} as Record<string, string> },
    };
    expect(await h.emit("before_agent_start", evForcedAlready, { sessionManager: sm })).toBeUndefined();
  });

  test("6. End-to-end integration with pi-codemode thin toolAdapters: same-cell acm.path()+acm.graft(), VM heap stays alive, @pN stays readable, /tree still resets VM", async () => {
    const { createPiCodemodeExtension } = await loadSiblingPiCodemode();
    const dir = mkdtempSync(join(tmpdir(), "acm-cm-e2e-"));
    const sm = createFakeSession("sess-e2e");
    const tools = new Map<string, any>();
    const handlers = new Map<string, Array<(...args: any[]) => any>>();

    const pi: any = {
      registerTool: (def: any) => tools.set(def.name, def),
      on: (ev: string, fn: any) => {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      appendEntry: (customType: string, data: unknown) => sm.append({ type: "custom", customType, data } as any),
      sendMessage: () => {},
      getActiveTools: () => [...tools.keys()],
      setActiveTools: () => {},
    };

    // Load BOTH independent extensions wired ONLY by the thin declarative ACM_CODEMODE_TOOL_ADAPTERS config
    const { controller } = createPiCodemodeExtension({
      settings: {
        codemode: {
          baseDir: join(dir, "cm"),
          jobRunDir: join(dir, "run"),
          toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS],
        },
      },
    })(pi);
    createAcmExtension({ disableTelemetry: true })(pi);

    const makeCtx = (): any => ({
      cwd: dir,
      model: { contextWindow: 1_000_000 },
      tools: [...tools.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      sessionManager: sm,
      executeTool: async (name: string, args: unknown) => {
        const t = tools.get(name);
        if (!t) throw new Error(`Missing tool ${name}`);
        const res = await t.execute(currentToolCallId, args, undefined, undefined, makeCtx());
        return { result: res, isError: Boolean(res.isError) };
      },
    });

    let currentToolCallId = "";
    const runCodemodeTurn = async (callId: string, code: string) => {
      currentToolCallId = callId;
      const asst = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "codemode", arguments: { code } }] },
      } as any);
      const res = await tools.get("codemode").execute(callId, { code }, undefined, undefined, makeCtx());
      const tr = sm.append({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: callId,
          toolName: "codemode",
          content: res.content,
          details: res.details,
          isError: Boolean(res.isError),
        },
      } as any);
      for (const fn of handlers.get("turn_end") ?? []) {
        await fn(
          { type: "turn_end", messageEntryId: asst.id, toolResultEntryIds: [tr.id], toolResults: tr.type === "message" ? [tr.message] : [], outcome: "completed" },
          makeCtx(),
        );
      }
      return res;
    };

    try {
      sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any); // L2
      sm.append({ type: "message", message: { role: "user", content: "Anchor user requirement REQ-42" } } as any); // L3

      // Turn 1: create VM variable + auto-paged @p1
      const t1 = await runCodemodeTurn(
        "c1",
        `const myData = { answer: 42 };
         const p = await page.put({ big: "HELLO_PAGE_42" }, "probe");
         return p.ref;`,
      );
      expect(t1.isError).toBe(false);
      expect(t1.content[0].text).toContain("@p1");

      // Turn 2: in a SINGLE cell, locate L3 via acm.path() and graft onto root with { preserveVm: true }!
      const t2 = await runCodemodeTurn(
        "c2",
        `const p = await acm.path({ role: "user" });
         const req = p.nodes.find((i) => i.preview.includes("REQ-42"));
         if (!req) throw new Error("missing req");
         await acm.graft("root", "test branch", [{ ref: req.ref }, { text: "Loaded myData and @p1", refs: [req.ref] }], { preserveVm: true });`,
      );
      expect(t2.isError).toBe(false);
      expect(t2.content[0].text).toContain("Graft staged -> root");
      expect(t2.content[0].text).toContain("preserving VM");

      // Branch is now [model_change(L2), branch_summary] (no empty post-barrier message appended)
      expect(sm.getBranch().map((e) => e.type)).toEqual(["model_change", "branch_summary"]);

      // Turn 3: VM variable `myData` is STILL ALIVE and `@p1` is STILL READABLE across preserveVm: true graft!
      const t3 = await runCodemodeTurn(
        "c3",
        `const paged = await page("p1", { json: true });
         return { ans: myData.answer, big: paged.json.big };`,
      );
      expect(t3.isError).toBe(false);
      expect(JSON.parse(t3.content[0].text)).toEqual({ ans: 42, big: "HELLO_PAGE_42" });

      // Turn 4: default acm.graft("root", [{ ref: "current_user" }]) clears VM bindings by default (preserveVm: false)!
      sm.append({ type: "message", message: { role: "user", content: "Fresh unrelated task TASK-99" } } as any);
      const tClear = await runCodemodeTurn(
        "c3b",
        `await acm.graft("root", "test branch", [{ ref: "current_user" }]);`,
      );
      expect(tClear.isError).toBe(false);
      expect(tClear.content[0].text).toContain("clearing VM");
      const clearedBs = sm.getBranch().find((e) => e.type === "branch_summary") as any;
      expect(clearedBs.details.preserveVm).toBe(false);
      const clearedProjected = projectAcmContext(
        [{ role: "branchSummary", summary: clearedBs.summary, fromId: clearedBs.fromId, timestamp: new Date(clearedBs.timestamp).getTime() } as any],
        sm.getBranch(),
        sm.getEntries(),
        sm.getSessionId(),
      );
      expect((clearedProjected[0] as any).content[0].text).toContain("Fresh unrelated task TASK-99");

      const tAfterClear = await runCodemodeTurn("c3c", `const freshVar = 7; return { old: typeof myData, fresh: freshVar };`);
      expect(tAfterClear.isError).toBe(false);
      expect(JSON.parse(tAfterClear.content[0].text)).toEqual({ old: "undefined", fresh: 7 });

      // Manual /tree (`session_tree`) STILL disposes VM as expected
      for (const fn of handlers.get("session_tree") ?? []) {
        await fn({}, makeCtx());
      }
      const t4 = await runCodemodeTurn("c4", `return typeof freshVar;`);
      expect(t4.isError).toBe(false);
      expect(t4.content[0].text).toBe("undefined");

      const photo = { type: "image", mimeType: "image/png", data: "Yg==" };
      sm.append({ type: "message", message: { role: "user", content: "keep me" } } as any);
      sm.append({ type: "message", message: { role: "user", content: "skip me" } } as any);
      sm.append({ type: "message", message: { role: "user", content: [{ ...photo, data: "YQ==" }, photo] } } as any);
      const preview = await runCodemodeTurn("c5", `const album = (await acm.path({ view: "dialogue", offset: -3 })).nodes;
        return (await acm.read(album[2].ref, { maxChars: 48 })).imageInfo.length;`);
      expect(preview.content.map((p: any) => p.text)).toEqual(["2"]);
      const one = await runCodemodeTurn("c6", `await acm.read(album[2].ref, { images: [2] });`);
      expect(one.content.filter((p: any) => p.type === "image")).toEqual([photo]);
      const carry = await runCodemodeTurn("c7", `await acm.graft("root", "album", [
        { refs: ["L3", album[0].ref], view: "dialogue" }, { ref: album[2].ref, images: [2] }]);`);
      expect(carry.isError).toBe(false);
      const albumSummary = sm.getBranch().find(e => e.type === "branch_summary") as any;
      const { buildProjectedContent } = await import("../src/graft.js");
      const projected = buildProjectedContent(albumSummary.details, buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch()));
      expect(projected.filter(p => p.type === "image")).toEqual([photo]);
      expect(JSON.stringify(projected)).toMatch(/REQ-42.*keep me/);
      expect(JSON.stringify(projected)).not.toContain("skip me");
    } finally {
      await controller.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("7. Review regressions: interleaved multimodal order, no hidden summary leak, chained budget, compaction/toolCall telemetry, VM-only page.put handoff", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const pi = createHarness();

    // Interleaved [textA, imgA, textB, imgB]
    const multiId = sm.appendMessage({
      role: "user",
      content: [
        { type: "text", text: "SECRET_CAPTION_A" },
        { type: "image", data: "IMG_A", mimeType: "image/png" },
        { type: "text", text: "CAPTION_B" },
        { type: "image", data: "IMG_B", mimeType: "image/png" },
      ],
      timestamp: 100,
    });
    const asstId = sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-g", name: "acm_graft", arguments: { code: "x".repeat(400_000) } }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 101,
    });

    // Redline catches huge toolCall.arguments (400k chars ~ 100k tokens on 100k window)
    const smBigArg = SessionManager.inMemory("/tmp");
    smBigArg.appendMessage({ role: "user", content: "big arg check", timestamp: 1 });
    smBigArg.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-big", name: "codemode", arguments: { code: "x".repeat(400_000) } }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 2,
    });
    smBigArg.appendMessage({
      role: "toolResult",
      toolCallId: "tc-big",
      toolName: "codemode",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 3,
    });
    const redlineView = evaluateMidTurnViewport(smBigArg.getBranch(), smBigArg.getEntries(), smBigArg.getSessionId(), 100_000, undefined);
    expect(redlineView?.reason).toBe("redline");

    // Graft verbatim multiId onto root (large window so budget passes)
    const ctx = { sessionManager: sm, model: { contextWindow: 1_000_000 } };
    const staged = await pi.tools.get("acm_graft")!.execute("tc-g", { to: "root", headline: "test branch", payload: [{ ref: "L2" }] }, undefined, undefined, ctx);
    expect(staged.isError).toBeFalsy();
    // Second graft in same batch is rejected rather than silently overwriting
    const dup = await pi.tools.get("acm_graft")!.execute("tc-g", { to: "root", headline: "test branch", payload: "dup" }, undefined, undefined, ctx);
    expect(dup.isError).toBe(true);
    expect((dup.details as { code?: string })?.code).toBe("GRAFT_ALREADY_STAGED");

    sm.appendMessage({
      role: "toolResult",
      toolCallId: "tc-g",
      toolName: "acm_graft",
      content: [{ type: "text", text: "staged" }],
      isError: false,
      timestamp: 102,
    });
    await pi.emit("turn_end", { type: "turn_end", outcome: "completed", messageEntryId: asstId, toolResults: [{ isError: false }] }, ctx);

    // Verify interleaved order preserved: header+CAPTION_A -> IMG_A -> CAPTION_B -> IMG_B
    const sumEntry = sm.getBranch().find((e) => e.type === "branch_summary")!;
    const sumMsg = {
      role: "branchSummary" as const,
      summary: (sumEntry as { summary: string }).summary,
      fromId: (sumEntry as { fromId: string }).fromId,
      timestamp: new Date(sumEntry.timestamp).getTime(),
    };
    const projected = projectAcmContext([sumMsg], sm.getBranch(), sm.getEntries(), sm.getSessionId());
    const blocks = (projected[0] as { content: Array<{ type: string; text?: string; data?: string }> }).content;
    expect(blocks.map((b) => (b.type === "image" ? `IMG:${b.data}` : b.text!.includes("CAPTION_B") ? "TXT:B" : "TXT:A"))).toEqual([
      "TXT:A",
      "IMG:IMG_A",
      "TXT:B",
      "IMG:IMG_B",
    ]);
    expect(blocks[0]!.text).toContain("\n\n[historical verbatim · L2 · user]\nSECRET_CAPTION_A");

    // Structured branch_summary with details.kind === "acm_graft" + valid blocks projects via context hook
    // even when optional fromHook/version are omitted, while marker-only summaries remain plain branchSummary.
    const smKind = SessionManager.inMemory("/tmp");
    const rootU = smKind.appendMessage({ role: "user", content: "ORIG_PAYLOAD_A25", timestamp: 10 });
    const leafU = smKind.appendMessage({ role: "user", content: "departed", timestamp: 11 });
    const kindBlocks = [{ kind: "verbatim", ref: { sessionId: smKind.getSessionId(), entryId: rootU, line: 2 } }];
    smKind.branchWithSummary(null, "target: root | origin: L3", { kind: "acm_graft", target: "root", targetId: null, origin: null, blocks: kindBlocks });
    const ctxNoHook = buildSessionContext(smKind.getEntries(), smKind.getLeafId()).messages;
    const projNoHook = await pi.emit("context_with_system", { messages: ctxNoHook }, { sessionManager: smKind });
    expect((projNoHook?.messages?.[0] as { role?: string; customType?: string })?.customType).toBe("acm:graft");
    expect(JSON.stringify(projNoHook?.messages?.[0])).toContain("ORIG_PAYLOAD_A25");

    smKind.branch(leafU);
    smKind.branchWithSummary(null, "<!-- ACM-GRAFT:v1 -->\nlegacy text only", undefined, true);
    const ctxMarkerOnly = buildSessionContext(smKind.getEntries(), smKind.getLeafId()).messages;
    const projMarkerOnly = await pi.emit("context_with_system", { messages: ctxMarkerOnly }, { sessionManager: smKind });
    expect(projMarkerOnly).toBeUndefined();
    expect((ctxMarkerOnly[0] as { role?: string })?.role).toBe("branchSummary");

    // Hide source multiId on its branch via context_edit(null): summary must NOT leak SECRET_CAPTION_A via acm_search
    sm.branch(multiId);
    sm.appendContextEdit(multiId, null);
    const searchRes = await pi.tools.get("acm_search")!.execute("tc-s", { pattern: "SECRET_CAPTION_A" }, undefined, undefined, ctx);
    expect((searchRes.details as { count: number }).count).toBe(0);

    // Compaction boundary: entries before firstKeptEntryId do not trigger false redline
    const sm2 = SessionManager.inMemory("/tmp");
    sm2.appendMessage({ role: "user", content: "A".repeat(400_000), timestamp: 1 });
    const keptId = sm2.appendMessage({ role: "user", content: "fresh", timestamp: 2 });
    sm2.appendCompaction("short summary", keptId, 100_000);
    sm2.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-c1", name: "read", arguments: {} }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 3,
    });
    sm2.appendMessage({
      role: "toolResult",
      toolCallId: "tc-c1",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 4,
    });
    const afterCompView = evaluateMidTurnViewport(sm2.getBranch(), sm2.getEntries(), sm2.getSessionId(), 100_000, undefined);
    expect(afterCompView).toBeNull();
  });

  test('8. acm_path({ view: "turns" }) groups semantic user turns with ranges, tokens, tool counts, effects/pages, and preserves graft separation & guidance hints', async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-turns");

    // Turn 1: user prompt -> assistant toolCall x2 -> toolResults with writes/commands/@pN -> final reply
    sm.append({ type: "message", message: { role: "user", content: "Inspect catalog help.ts and check loadout.ts." } } as any); // L2
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Reading both files." },
          { type: "toolCall", id: "tc-1", name: "codemode", arguments: { code: "read()" } },
          { type: "toolCall", id: "tc-2", name: "codemode", arguments: { code: "grep()" } },
        ],
      },
    } as any); // L3
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "codemode",
        content: [{ type: "text", text: "file contents" }],
        details: {
          pageId: "p1",
          verifiedEffects: {
            writes: [{ path: "src/catalog/help.ts", op: "edit" }],
            commands: [{ command: "bun run verify", exitCode: 0 }],
          },
        },
      },
    } as any); // L4
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-2",
        toolName: "codemode",
        content: [{ type: "text", text: "grep hits" }],
        details: {
          pageIds: ["p1", "p2"],
          verifiedEffects: { writes: [{ path: "src/catalog/help.ts", op: "edit" }] },
        },
      },
    } as any); // L5
    const redacted = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-red", toolName: "read", content: [{ type: "text", text: "SECRET" }] },
    } as any); // L6
    sm.append({ type: "context_edit", targetId: redacted.id, replacement: null } as any); // L7
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Found 3 stacked issues in help.ts." }] },
    } as any); // L8

    // Turn 2: second user turn with graft
    sm.append({ type: "message", message: { role: "user", content: "Now inspect pi-frame scroll anchors." } } as any); // L9
    const aGraft = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g", name: "acm_graft", arguments: {} }] },
    } as any); // L10

    // Before graft: compact turns view shows 2 turns
    const beforeTurns = await h.tools.get("acm_path")!.execute(
      "tp-turns-1",
      { view: "turns" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(beforeTurns.isError).toBeUndefined();
    expect(beforeTurns.structuredContent.view).toBe("turns");
    expect(beforeTurns.structuredContent.total).toBe(2);
    const [t1, t2] = beforeTurns.structuredContent.turns;
    expect(t1).toMatchObject({
      turn: 1,
      kind: "turn",
      startRef: "L2",
      endRef: "L8",
      entries: 5,
      toolCalls: 2,
      preview: "Inspect catalog help.ts and check loadout.ts.",
      replyPreview: "Found 3 stacked issues in help.ts.",
      pages: ["@p1", "@p2"],
    });
    expect(t1.tokens).toBeGreaterThan(0);
    expect(t1.effects.writes).toEqual([{ path: "src/catalog/help.ts", op: "edit" }]);
    expect(t1.effects.commands).toEqual([{ command: "bun run verify", exitCode: 0 }]);
    expect(t2).toMatchObject({
      turn: 2,
      kind: "turn",
      startRef: "L9",
      endRef: "L10",
      entries: 2,
      toolCalls: 1,
      preview: "Now inspect pi-frame scroll anchors.",
    });

    // Offset on turns view (1-based offset returns all remaining turns without artificial limit)
    const paged1 = await h.tools.get("acm_path")!.execute(
      "tp-turns-page-1",
      { view: "turns", offset: 1 },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(paged1.structuredContent.view).toBe("turns");
    expect(paged1.structuredContent.offset).toBe(1);
    expect(paged1.structuredContent.turns).toHaveLength(2);
    expect(paged1.structuredContent.turns[0].turn).toBe(1);
    expect(paged1.structuredContent.truncated).toBe(false);
    expect(paged1.structuredContent.nextOffset).toBeUndefined();

    const paged = await h.tools.get("acm_path")!.execute(
      "tp-turns-page-2",
      { view: "turns", offset: 2 },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(paged.structuredContent.turns).toHaveLength(1);
    expect(paged.structuredContent.turns[0].turn).toBe(2);
    expect(paged.structuredContent.truncated).toBe(false);
    expect(paged.structuredContent.nextOffset).toBeUndefined();

    // Graft two consecutive synthesis blocks to root -> verify clear "\n\n" separation and post-graft summary group
    await h.tools.get("acm_graft")!.execute(
      "tc-g",
      {
        to: "root",
        headline: "test branch", payload: [
          { text: "Topic 1 settled", refs: ["L2", "L8"] },
          { text: "Topic 2 archived", refs: ["L9"] },
        ],
      },
      undefined,
      undefined,
      { sessionManager: sm, model: { contextWindow: 100_000 } },
    );
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-g", toolName: "acm_graft", content: [{ type: "text", text: "ok" }] },
    } as any); // L11
    await h.emit(
      "turn_end",
      { type: "turn_end", messageEntryId: aGraft.id, toolResults: [{ isError: false }], outcome: "completed" },
      { sessionManager: sm },
    );

    const bs = sm.getBranch().find((e) => e.type === "branch_summary")! as any;
    const projected = projectAcmContext(
      [{ role: "branchSummary", summary: bs.summary, fromId: bs.fromId, timestamp: new Date(bs.timestamp).getTime() } as any],
      sm.getBranch(),
      sm.getEntries(),
      "sess-turns",
    );
    const graftText = (projected[0] as any).content[0].text as string;
    expect((projected[0] as any).content).toHaveLength(1);
    expect(graftText).toContain("asking the user to continue.\n\n[synthesis · refs L2, L8]\nTopic 1 settled\n\n[synthesis · refs L9]\nTopic 2 archived");

    // Post-graft assistant continuation + new user turn
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Resumed after graft." }] },
    } as any);
    sm.append({ type: "message", message: { role: "user", content: "Start topic 3." } } as any);

    const afterTurns = await h.tools.get("acm_path")!.execute(
      "tp-turns-after",
      { view: "turns" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(afterTurns.structuredContent.total).toBe(2);
    expect(afterTurns.structuredContent.turns[0].kind).toBe("summary");
    expect(afterTurns.structuredContent.turns[0].replyPreview).toBe("Resumed after graft.");
    expect(afterTurns.structuredContent.turns[0].graft).toMatchObject({ target: "root", blockCount: 2 });
    expect(afterTurns.structuredContent.turns[1]).toMatchObject({ turn: 1, kind: "turn", preview: "Start topic 3." });

    // Default nodes view stays unchanged
    const defaultNodes = await h.tools.get("acm_path")!.execute("tp-nodes", {}, undefined, undefined, { sessionManager: sm });
    expect(Array.isArray(defaultNodes.structuredContent.nodes)).toBe(true);

    // Guidance documents four-way navigation, hinge delta, turns view, semantic aliases, barrier crossing, and preserveVm default false
    const ev = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } };
    await h.emit("before_agent_start", ev, { sessionManager: sm });
    const g = ev.systemPromptOptions.sections.acm_core ?? "";
    expect(g.length).toBeLessThan(4200);
    expect(g).toMatch(/leap forward/i);
    expect(g).toContain("ancestry(to) + payload");
    expect(g).toContain('view?: "nodes" | "turns"');
    expect(g).toContain("before_current_turn");
    expect(g).toContain("current_user");
    expect(g).toContain("preserveVm: false");
    expect(g).toContain("preserveVm: true");
    expect(g).toContain("mid-cell barrier");
    expect(g).toContain("Never attribute tool output, assistant quotes, or cross-session/system callbacks to the user as requests or approvals.");
  });

  test('9. Semantic aliases "before_current_turn" and "current_user" resolve safely across metadata, unsafe toolCalls, first-turn fallback, and missing user errors', () => {
    // A. Multi-turn branch with metadata entry between turns -> lands on Turn 1's toolResult, skips metadata
    const sm = createFakeSession("sess-alias");
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any); // L2
    sm.append({ type: "message", message: { role: "user", content: "Turn 1 ask" } } as any); // L3
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }] },
    } as any); // L4
    const tr1 = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "ok" }] },
    } as any); // L5
    sm.append({ type: "thinking_level_change", thinkingLevel: "high" } as any); // L6
    const u2 = sm.append({ type: "message", message: { role: "user", content: "Turn 2 ask" } } as any); // L7
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g", name: "acm_graft", arguments: {} }] },
    } as any); // L8

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId());
    const prep = prepareGraft(
      idx,
      sm.getBranch(),
      "before_current_turn",
      "test branch",
      [{ ref: "current_user" }, { text: "Carry current turn", refs: ["current_user"] }],
      100_000,
    );
    expect(prep.ok).toBe(true);
    if (!prep.ok) throw new Error(prep.message);
    expect(prep.prepared.targetId).toBe(tr1.id);
    expect(prep.prepared.targetDisplay).toBe("L5");
    expect(prep.prepared.blocks[0]).toEqual({
      kind: "verbatim",
      ref: { sessionId: "sess-alias", entryId: u2.id, line: 7 },
    });
    expect(prep.prepared.blocks[1]).toEqual({
      kind: "synthesis",
      text: "Carry current turn",
      refs: [{ sessionId: "sess-alias", entryId: u2.id, line: 7 }],
    });

    // B. Unresolved toolCall right before Turn 2 user -> skips unsafe assistant and lands on earlier safe node
    const smUnsafe = createFakeSession("sess-unsafe-prev");
    const uPrev = smUnsafe.append({ type: "message", message: { role: "user", content: "Earlier safe user" } } as any); // L2
    smUnsafe.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "dangling", name: "bash", arguments: {} }] },
    } as any); // L3 (unsafe)
    smUnsafe.append({ type: "message", message: { role: "user", content: "New user ask" } } as any); // L4
    const prepUnsafe = prepareGraft(
      buildSessionIndex(smUnsafe.getEntries(), smUnsafe.getSessionId()),
      smUnsafe.getBranch(),
      "before_current_turn",
      "test branch",
      "carry",
      100_000,
    );
    expect(prepUnsafe.ok).toBe(true);
    if (!prepUnsafe.ok) throw new Error(prepUnsafe.message);
    expect(prepUnsafe.prepared.targetId).toBe(uPrev.id);
    expect(prepUnsafe.prepared.targetDisplay).toBe("L2");

    // C. First user turn with only setup entries before it -> falls back to resolveSetupRootId ("root")
    const smFirst = createFakeSession("sess-first");
    const setup = smFirst.append({ type: "model_change", provider: "test", modelId: "m1" } as any); // L2
    smFirst.append({ type: "message", message: { role: "user", content: "Only turn" } } as any); // L3
    const prepFirst = prepareGraft(
      buildSessionIndex(smFirst.getEntries(), smFirst.getSessionId()),
      smFirst.getBranch(),
      "before_current_turn",
      "test branch",
      [{ ref: "current_user" }],
      100_000,
    );
    expect(prepFirst.ok).toBe(true);
    if (!prepFirst.ok) throw new Error(prepFirst.message);
    expect(prepFirst.prepared.targetId).toBe(setup.id);
    expect(prepFirst.prepared.targetDisplay).toBe("root");

    // D. No visible user message on active branch -> { ref: "current_user" } fails with REF_NOT_FOUND
    const smNoUser = createFakeSession("sess-no-user");
    smNoUser.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    const hiddenUser = smNoUser.append({ type: "message", message: { role: "user", content: "Redacted" } } as any);
    smNoUser.append({ type: "context_edit", targetId: hiddenUser.id, replacement: null } as any);
    const prepMissing = prepareGraft(
      buildSessionIndex(smNoUser.getEntries(), smNoUser.getSessionId()),
      smNoUser.getBranch(),
      "root",
      "test branch",
      [{ ref: "current_user" }],
      100_000,
    );
    expect(prepMissing.ok).toBe(false);
    if (prepMissing.ok) throw new Error("expected REF_NOT_FOUND");
    expect(prepMissing.code).toBe("REF_NOT_FOUND");
  });

  test("acm_tree matches the viewport and turns total at each tip, using the live prompt only on the active branch", async () => {
    const sm = createFakeSession();
    const root = sm.append({ type: "message", message: { role: "user", content: "hello" } } as any);
    sm.append({ type: "message", message: {
      role: "assistant", content: [{ type: "text", text: "ok" }],
      usage: { input: 500, cacheRead: 170_000, output: 48, totalTokens: 170_548 },
    } } as any);
    sm.append({ type: "message", message: { role: "user", content: "next" } } as any);
    const view = (systemPrompt?: string) => buildTurnViewportWithDiagnostics(
      sm.getBranch(), sm.entries, sm.sessionId, 1_000_000, undefined, undefined,
      systemPrompt ? { systemPrompt } : undefined,
    ).diagnostics.totalTokens;
    const previous = view();
    expect(previous).toBeGreaterThan(170_548);
    sm.leafId = root.id;
    sm.append({ type: "message", message: { role: "user", content: "new branch" } } as any);
    const prompt = "S".repeat(40_000);
    const { tools } = createHarness();
    const ctx = { sessionManager: sm, getSystemPrompt: () => prompt };
    const result = await tools.get("acm_tree")!.execute("tc-tree", {}, undefined, undefined, ctx);
    const tree = result.structuredContent as { branches: Array<{ tip: string; tokens: number }> };
    expect(tree.branches.map(b => b.tokens)).toEqual([previous, view(prompt)]);
    const turns = async (from?: string, offset?: number) => (await tools.get("acm_path")!.execute(
      "tc-path", { view: "turns", from, offset }, undefined, undefined, ctx,
    )).structuredContent;
    expect((await turns()).totalTokens).toBe(view(prompt));
    for (const { tip, tokens } of tree.branches) {
      const full = await turns(tip);
      const tail = await turns(tip, -1);
      expect(full.totalTokens).toBe(tokens);
      expect(tail.totalTokens).toBe(tokens);
      expect(tail.turns).toEqual(full.turns.slice(-1));
    }
  });

  test("turns measures historical context before later edits but displays the edited items", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const add = (content: string) => sm.appendMessage({ role: "user", content, timestamp: 1 });
    const root = add("x".repeat(400)); // L2
    const fork = (size: number) => {
      add("abcdefgh"); // L3 or L8
      sm.appendContextEdit(root, { content: "中".repeat(size) });
      add("a");
      add("b");
      return add("c");
    };
    const first = fork(300);
    sm.branch(root);
    fork(700);
    const tool = createHarness().tools.get("acm_path")!;
    const query = async (from: string) => {
      const { structuredContent: result } = await tool.execute("tc", { view: "turns", from }, undefined, undefined, { sessionManager: sm });
      return [result.totalTokens, result.turns[0].tokens];
    };
    const before = [await query("L3"), await query("L8"), await query("L2")];
    sm.branch(first);
    expect([...before, await query("L2")]).toEqual([[102, 210], [102, 490], [100, 490], [100, 210]]);
  });

  test("acm_tree shared ancestors respect edits on a sibling and later calls", () => {
    const sm = SessionManager.inMemory("/tmp");
    const root = sm.appendMessage({ role: "user", content: "中".repeat(500), timestamp: 1 });
    const addTip = () => sm.appendMessage({ role: "user", content: "leaf", timestamp: 2 });
    addTip();
    sm.branch(root);
    addTip();
    const counts = () => buildTreePayload(buildSessionIndex(sm.getEntries(), sm.getSessionId()), sm.getBranch(), sm.getLeafId())
      .branches.map(b => b.tokens).sort((a, b) => a - b);
    expect(counts()).toEqual([351, 351]);
    sm.appendContextEdit(root, null);
    expect(counts()).toEqual([1, 351]);
  });

  test("acm_tree estimates an edited ancestor separately on replaced, hidden and original branches", () => {
    const sm = SessionManager.inMemory("/tmp");
    sm.appendMessage({ role: "user", content: "shared", timestamp: 1 });
    const source = sm.appendMessage({ role: "user", content: "abcd", timestamp: 2 });
    sm.appendContextEdit(source, { content: "中".repeat(100) });
    sm.branch(source);
    sm.appendContextEdit(source, { content: "x".repeat(80) });
    sm.branch(source);
    sm.appendContextEdit(source, null);
    sm.branch(source);
    sm.appendMessage({ role: "user", content: "tail", timestamp: 3 });
    const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const tree = () => buildTreePayload(index, sm.getBranch(), sm.getLeafId());
    const result = tree();
    expect(result.branches.map(b => b.tokens)).toEqual([72, 22, 2, 4]);
    delete index.globalEdits;
    expect(tree()).toEqual(result);
  });

  test("10. Review regressions: branch-local context_edit scoping and preserved verbatim indentation after images", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const pi = createHarness();

    const u1 = sm.appendMessage({ role: "user", content: "Original task", timestamp: 1 });
    const u2 = sm.appendMessage({
      role: "user",
      content: [
        { type: "image", data: "IMG1", mimeType: "image/png" },
        { type: "text", text: "    return value" },
      ],
      timestamp: 2,
    });
    const branchATip = sm.appendContextEdit(u2, null);

    // Sibling branch B replaces u2 with non-null text — must NOT unhide u2 on branch A
    sm.branch(u2);
    sm.appendContextEdit(u2, { content: "Short follow-up" });

    // Return to branch A: current_user resolves to u1 (not u2) and turns view excludes u2
    sm.branch(branchATip);
    const indexA = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const prep = prepareGraft(indexA, sm.getBranch(), "root", "test branch", [{ ref: "current_user" }]);
    expect(prep.ok).toBe(true);
    if (prep.ok && prep.prepared.blocks[0]!.kind === "verbatim") {
      expect(prep.prepared.blocks[0]!.ref.entryId).toBe(u1);
    }
    const ctx = { sessionManager: sm };
    const pathRes = await pi.tools.get("acm_path")!.execute("tc-p", { view: "turns" }, undefined, undefined, ctx);
    expect((pathRes.details as { total: number }).total).toBe(1);

    // Verbatim projection preserves meaningful leading indentation in text parts after images
    const smInd = SessionManager.inMemory("/tmp");
    const indUser = smInd.appendMessage({
      role: "user",
      content: [
        { type: "image", data: "IMG1", mimeType: "image/png" },
        { type: "text", text: "    return value" },
      ],
      timestamp: 10,
    });
    const sumDetails = {
      kind: "acm_graft" as const,
      version: 1 as const,
      preserveVm: true,
      target: "root",
      targetId: null,
      origin: null,
      blocks: [{ kind: "verbatim" as const, ref: { sessionId: smInd.getSessionId(), entryId: indUser, line: 2 } }],
    };
    const sumId = smInd.branchWithSummary(null, "<!-- ACM-GRAFT -->\n...", sumDetails as unknown as Record<string, unknown>, true);
    const sumEntry = smInd.getEntry(sumId)!;
    const projected = projectAcmContext(
      [{ role: "branchSummary", summary: (sumEntry as { summary: string }).summary, fromId: (sumEntry as { fromId: string }).fromId, timestamp: new Date(sumEntry.timestamp).getTime() }],
      smInd.getBranch(),
      smInd.getEntries(),
      smInd.getSessionId(),
    );
    const parts = (projected[0] as { content: Array<{ type: string; text?: string }> }).content;
    const textAfterImg = parts.find((p) => p.type === "text" && p.text?.includes("return value"))?.text;
    expect(textAfterImg).toBe("    return value");
  });

  test("11. acm_read maxChars/charOffset/unlimited, acm_tree non-content/label tip fallback & branch-local edits, and acm_path compaction slicing", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const pi = createHarness();
    const ctx = { sessionManager: sm };

    const multiLine = Array.from({ length: 2_500 }, (_, i) => `line-${i + 1}`).join("\n");
    sm.appendMessage({ role: "user", content: multiLine, timestamp: 0 });
    // Default returns all lines (>2000) without line-limit truncation
    const rAllLines = await pi.tools.get("acm_read")!.execute("tc-r0", { ref: "L2" }, undefined, undefined, ctx);
    const dAllLines = rAllLines.structuredContent as { totalLines: number; returnedLines: number; truncated: boolean };
    expect(dAllLines.totalLines).toBe(2_500);
    expect(dAllLines.returnedLines).toBe(2_500);
    expect(dAllLines.truncated).toBe(false);

    // Explicit limit > 2000 and limit: 0 both work
    const rBigLimit = await pi.tools.get("acm_read")!.execute("tc-r0b", { ref: "L2", limit: 2_100 }, undefined, undefined, ctx);
    expect((rBigLimit.structuredContent as { returnedLines: number; truncated: boolean }).returnedLines).toBe(2_100);
    expect((rBigLimit.structuredContent as { truncated: boolean }).truncated).toBe(true);
    const rZeroLimit = await pi.tools.get("acm_read")!.execute("tc-r0c", { ref: "L2", offset: 2_401, limit: 0 }, undefined, undefined, ctx);
    expect((rZeroLimit.structuredContent as { returnedLines: number; truncated: boolean }).returnedLines).toBe(100);
    expect((rZeroLimit.structuredContent as { truncated: boolean }).truncated).toBe(false);

    const hugeLine = "X".repeat(530_000);
    sm.appendMessage({ role: "user", content: hugeLine, timestamp: 1 });
    // Default maxChars (512000) caps an oversized line and flags truncated: true
    const r1 = await pi.tools.get("acm_read")!.execute("tc-r1", { ref: "L3" }, undefined, undefined, ctx);
    const d1 = r1.structuredContent as { totalChars: number; returnedChars: number; charOffset: number; truncated: boolean; text: string; next?: { offset: number; charOffset?: number } };
    expect(d1.totalChars).toBe(530_000);
    expect(d1.returnedChars).toBe(512_000);
    expect(d1.charOffset).toBe(0);
    expect(d1.truncated).toBe(true);
    expect(d1.next).toEqual({ offset: 1, charOffset: 512_000 });
    // charOffset reads remainder
    const r2 = await pi.tools.get("acm_read")!.execute("tc-r2", { ref: "L3", charOffset: 512_000 }, undefined, undefined, ctx);
    const d2 = r2.structuredContent as { returnedChars: number; truncated: boolean };
    expect(d2.returnedChars).toBe(18_000);
    expect(d2.truncated).toBe(false);
    // maxChars: 0 reads full text past the 512k default guardrail
    const rFull = await pi.tools.get("acm_read")!.execute("tc-r3", { ref: "L3", maxChars: 0 }, undefined, undefined, ctx);
    const dFull = rFull.structuredContent as { returnedChars: number; truncated: boolean };
    expect(dFull.returnedChars).toBe(530_000);
    expect(dFull.truncated).toBe(false);

    // Non-content tips (custom token-stats & label) get meaningful preview fallback
    const smTree = SessionManager.inMemory("/tmp");
    const u1 = smTree.appendMessage({ role: "user", content: "Inspect ioctl handlers", timestamp: 10 });
    smTree.appendCustomEntry("token-stats", { total: 123 });
    smTree.branch(u1);
    smTree.appendLabelChange(u1, "checkpoint-A");
    const tRes = await pi.tools.get("acm_tree")!.execute("tc-t", {}, undefined, undefined, { sessionManager: smTree });
    const tData = tRes.structuredContent as { branches: Array<{ role: string; preview: string; lastContentRef?: string }> };
    const customBranch = tData.branches.find((b) => b.role === "custom")!;
    const labelBranch = tData.branches.find((b) => b.role === "label")!;
    expect(customBranch.preview).toContain("Inspect ioctl handlers");
    expect(customBranch.lastContentRef).toBe("L2");
    expect(labelBranch.preview).toContain("[label: checkpoint-A]");
    expect(labelBranch.preview).toContain("Inspect ioctl handlers");

    // acm_read on a label entry returns [label: ...] instead of empty string
    const lblRead = await pi.tools.get("acm_read")!.execute("tc-rl", { ref: "L4" }, undefined, undefined, { sessionManager: smTree });
    expect((lblRead.structuredContent as { text: string }).text).toBe("[label: checkpoint-A]");

    // acm_path slices through compaction boundary so compacted-away entries are excluded
    const smComp = SessionManager.inMemory("/tmp");
    smComp.appendMessage({ role: "user", content: "OLD_COMPACTED_OUT", timestamp: 1 });
    const keptId = smComp.appendMessage({ role: "user", content: "FRESH_KEPT", timestamp: 2 });
    smComp.appendCompaction("Compacted summary", keptId, 100);
    const pTurns = await pi.tools.get("acm_path")!.execute("tc-pt", { view: "turns" }, undefined, undefined, { sessionManager: smComp });
    const pText = JSON.stringify(pTurns.structuredContent);
    expect(pText).not.toContain("OLD_COMPACTED_OUT");
    expect(pText).toContain("FRESH_KEPT");
    expect(pText).toContain("Compacted summary");
  });
  test("12. R1 regressions: acm_tree off-branch redactions + aligned counts + stale origin reset, acm_path redacted from & compaction leaf & turns+role error, nested graft verbatim expansion", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const pi = createHarness();
    const ctx = { sessionManager: sm };

    const u1 = sm.appendMessage({ role: "user", content: "SECRET_ORIGIN_TEXT ".repeat(25), timestamp: 1 });
    const a1 = sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Reply 1" }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2,
    });

    // Graft 1: root with verbatim L2 (u1) and origin L3 (a1)
    const g1Details: AcmGraftDetails = {
      kind: "acm_graft",
      version: 1,
      preserveVm: true,
      target: "root",
      targetId: null,
      origin: { sessionId: sm.getSessionId(), entryId: a1, line: 3 },
      blocks: [{ kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: u1, line: 2 } }],
    };
    const g1Id = sm.branchWithSummary(null, "<!-- ACM-GRAFT -->\n[verbatim L2 · user]", g1Details as unknown as Record<string, unknown>, true);

    // Graft 2 referencing Graft 1 verbatim should expand underlying u1 text (not stub)
    const g2Details: AcmGraftDetails = {
      kind: "acm_graft",
      version: 1,
      preserveVm: true,
      target: "root",
      targetId: null,
      origin: null,
      blocks: [{ kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: g1Id, line: 4 } }],
    };
    const g2Id = sm.branchWithSummary(null, "<!-- ACM-GRAFT -->\n[verbatim L4 · summary]", g2Details as unknown as Record<string, unknown>, true);
    const g2Entry = sm.getEntry(g2Id)!;
    const nestedProj = projectAcmContext(
      [{ role: "branchSummary", summary: (g2Entry as { summary: string }).summary, fromId: (g2Entry as { fromId: string }).fromId, timestamp: new Date(g2Entry.timestamp).getTime() }],
      sm.getBranch(),
      sm.getEntries(),
      sm.getSessionId(),
    );
    expect(JSON.stringify(nestedProj)).toContain("SECRET_ORIGIN_TEXT");

    // Redact u1 & a1 on departed branch, then return to g1 branch: acm_tree must match acm_path (no stale origin, no redacted tokens)
    sm.branch(a1);
    sm.appendContextEdit(u1, null);
    sm.appendContextEdit(a1, null);
    sm.branch(g1Id);

    const treeRes = await pi.tools.get("acm_tree")!.execute("tc-tr", {}, undefined, undefined, ctx);
    const pathRes = await pi.tools.get("acm_path")!.execute("tc-pt", { view: "turns" }, undefined, undefined, ctx);
    const g1Branch = (treeRes.structuredContent as { branches: Array<{ active: boolean; entries: number; tokens: number; lastGraftOrigin?: string }> }).branches.find((b) => b.active)!;
    const pData = pathRes.structuredContent as { totalEntries: number; totalTokens: number };
    expect(g1Branch.lastGraftOrigin).toBeUndefined();
    expect(g1Branch.entries).toBe(pData.totalEntries);
    expect(g1Branch.tokens).toBe(pData.totalTokens);

    // acm_path({ from }) refuses redacted node; turns + non-all role errors clearly
    const badFrom = await pi.tools.get("acm_path")!.execute("tc-bf", { from: "L2", includeText: true }, undefined, undefined, ctx);
    expect(badFrom.isError).toBe(true);

    // A27 regression: acm_path({ from }) pointing to a visible archived ancestor before a later context_edit(null)
    // must still hide redacted nodes (both nodes and turns views).
    const smHist = SessionManager.inMemory("/tmp");
    const secretU = smHist.appendMessage({ role: "user", content: "SECRET_HISTORICAL_A27", timestamp: 1 });
    const midA = smHist.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "mid reply" }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2,
    });
    const histTipLine = `L${buildSessionIndex(smHist.getEntries(), smHist.getSessionId(), smHist.getBranch()).lineById.get(midA)}`;
    smHist.appendContextEdit(secretU, null);
    const pHistNodes = await pi.tools.get("acm_path")!.execute("tc-a27n", { from: histTipLine, includeText: true }, undefined, undefined, { sessionManager: smHist });
    expect(JSON.stringify(pHistNodes.structuredContent)).not.toContain("SECRET_HISTORICAL_A27");
    const pHistTurns = await pi.tools.get("acm_path")!.execute("tc-a27t", { from: histTipLine, view: "turns", includeText: true }, undefined, undefined, { sessionManager: smHist });
    expect(JSON.stringify(pHistTurns.structuredContent)).not.toContain("SECRET_HISTORICAL_A27");

    // A31 regression: prepareGraft targeting an anchor prior to a branch-local context_edit(null)
    // must account for the restored ancestor tokens under the target branch's effective visibility.
    const smBud = SessionManager.inMemory("/tmp");
    const hugeU = smBud.appendMessage({ role: "user", content: "H".repeat(160_000), timestamp: 1 }); // ~40k tokens
    const beforeEditLeaf = smBud.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "ack" }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 45_000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 45_050, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2,
    });
    smBud.appendContextEdit(hugeU, null); // hides hugeU only after beforeEditLeaf
    smBud.appendMessage({ role: "user", content: "P".repeat(40_000), timestamp: 3 }); // ~10k payload
    const budIdx = buildSessionIndex(smBud.getEntries(), smBud.getSessionId(), smBud.getBranch());
    const anchorRef = `L${budIdx.lineById.get(beforeEditLeaf)}`;
    const budPrep = prepareGraft(budIdx, smBud.getBranch(), anchorRef, "test branch", [{ ref: "current_user" }], 50_000);
    expect(budPrep.ok).toBe(false);
    if (!budPrep.ok) expect(budPrep.code).toBe("BUDGET_EXCEEDED");
    const badRole = await pi.tools.get("acm_path")!.execute("tc-br", { view: "turns", role: "user" }, undefined, undefined, ctx);
    expect(badRole.isError).toBe(true);

    // Compaction as branch tip: acm_path.leaf must report the compaction line (not the earlier kept entry)
    const smC = SessionManager.inMemory("/tmp");
    smC.appendMessage({ role: "user", content: "old", timestamp: 1 });
    const kept = smC.appendMessage({ role: "user", content: "kept", timestamp: 2 });
    smC.appendCompaction("summary", kept, 100);
    const pC = await pi.tools.get("acm_path")!.execute("tc-pc", {}, undefined, undefined, { sessionManager: smC });
    expect((pC.structuredContent as { leaf: string }).leaf).toBe("L4");

    // Label entries do not inflate <acm_view> totalTokens beyond acm_tree/acm_path
    const smLbl = SessionManager.inMemory("/tmp");
    const lu = smLbl.appendMessage({ role: "user", content: "X".repeat(360_000), timestamp: 1 });
    smLbl.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "tc-lbl", name: "read", arguments: {} }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 2,
    });
    smLbl.appendMessage({
      role: "toolResult",
      toolCallId: "tc-lbl",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 3,
    });
    smLbl.appendLabelChange(lu, "checkpoint-alpha-beta-gamma-label");
    const lblView = evaluateMidTurnViewport(smLbl.getBranch(), smLbl.getEntries(), smLbl.getSessionId(), 100_000, undefined);
    const lblTree = await pi.tools.get("acm_tree")!.execute("tc-lt", {}, undefined, undefined, { sessionManager: smLbl });
    const treeTok = (lblTree.structuredContent as { branches: Array<{ tokens: number }> }).branches[0]!.tokens;
    expect(lblView?.staged.baselineTokens).toBe(treeTok);
  });
  test("13. Branch calibration uses real provider usage + liveScale, isolates compaction/edit boundaries, and fires accurate 84% redline in <acm_view>", async () => {
    // Turn 1 with 60k static system prompt overhead must not false-fire a 60k growth view
    const sm = createFakeSession("sess-real-cal");
    sm.append({ type: "message", message: { role: "user", content: "你好，帮我查一下这个问题" } } as any);
    for (let i = 1; i <= 4; i++) {
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: `c0-${i}`, name: "codemode", arguments: {} }],
          usage: { input: 60_500 + i * 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 60_600 + i * 200 },
        },
      } as any);
      sm.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `c0-${i}`, toolName: "codemode", content: [{ type: "text", text: "ok" }] },
      } as any);
    }
    const cal0 = computeBranchCalibration(buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch()), sm.getBranch());
    expect(cal0.hasUsage).toBe(true);
    expect(cal0.overheadTokens).toBeGreaterThanOrEqual(60_000);
    expect(evaluateMidTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 1_048_576, undefined)).toBeNull();

    // Real provider usage reaching 84% (881.5k >= 880,803) fires redline even when raw char estimate is much lower
    const bigToolEntry = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", content: [{ type: "text", text: "中文日志结果".repeat(4000) }] },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "c2", name: "codemode", arguments: {} }],
        usage: { input: 1_000, output: 500, cacheRead: 880_000, cacheWrite: 0, totalTokens: 881_500 },
      },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "c2", toolName: "codemode", content: [{ type: "text", text: "ok" }] },
    } as any);
    const vRed = evaluateMidTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 1_048_576, undefined);
    expect(vRed).not.toBeNull();
    expect(vRed!.reason).toBe("redline");
    expect(vRed!.staged.baselineTokens).toBeGreaterThanOrEqual(881_500);
    expect(vRed!.text).toContain("882k / 1049k tokens");
    expect(vRed!.text).toContain("HARD REDLINE — window ceiling reached");

    // Compaction keeping pre-compaction entries must not leak stale 985k usage; context_edit(null) resets boundary & excludes target
    sm.append({ type: "compaction", summary: "compacted summary", firstKeptEntryId: bigToolEntry.id, tokensBefore: 985_500 } as any);
    const calPostComp = computeBranchCalibration(buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch()), sm.getBranch());
    expect(calPostComp.hasUsage).toBe(false);
    expect(calPostComp.overheadTokens).toBe(0);

    sm.append({ type: "context_edit", targetId: bigToolEntry.id, replacement: null } as any);
    sm.append({ type: "message", message: { role: "user", content: "post-edit turn" } } as any);
    for (let i = 1; i <= 4; i++) {
      sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: `pe-${i}`, name: "codemode", arguments: {} }] },
      } as any);
      sm.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `pe-${i}`, toolName: "codemode", content: [{ type: "text", text: "x".repeat(62_500) }] },
      } as any);
    }
    const vPostEdit = evaluateMidTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 1_048_576, undefined);
    expect(vPostEdit).not.toBeNull();
    expect(vPostEdit!.reason).toBe("tokens");
    expect(vPostEdit!.staged.baselineSource).toBe("estimated");
    expect(vPostEdit!.staged.baselineTokens).toBeLessThan(70_000);

    // Live marginal scale (1.5x) scales trailing toolResult cleanly, while turn_end never persists messages
    const h = createHarness();
    const smLive = createFakeSession("sess-live-scale");
    smLive.append({ type: "message", message: { role: "user", content: "start" } } as any);
    smLive.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "a".repeat(20_000) }],
        usage: { input: 60_000, output: 7_500, cacheRead: 0, cacheWrite: 0, totalTokens: 67_500 },
      },
    } as any);
    smLive.append({ type: "message", message: { role: "toolResult", toolCallId: "t1", toolName: "codemode", content: [{ type: "text", text: "b".repeat(40_000) }] } } as any);
    smLive.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "c".repeat(20_000) }],
        usage: { input: 82_500, output: 7_500, cacheRead: 0, cacheWrite: 0, totalTokens: 90_000 },
      },
    } as any);
    smLive.append({ type: "message", message: { role: "toolResult", toolCallId: "t2", toolName: "codemode", content: [{ type: "text", text: "d".repeat(160_000) }] } } as any);
    const liveCal = computeBranchCalibration(buildSessionIndex(smLive.getEntries(), smLive.getSessionId(), smLive.getBranch()), smLive.getBranch());
    expect(liveCal.liveScale).toBe(1.5);
    expect(liveCal.overheadTokens).toBe(59_997);
    const projectedMid = evaluateMidTurnViewport(smLive.getBranch(), smLive.getEntries(), smLive.getSessionId(), 1_048_576, undefined, {
      ...DEFAULT_TELEMETRY_CONFIG,
      minMidTurnSteps: 1,
    });
    expect(projectedMid).not.toBeNull();
    expect(projectedMid!.staged.baselineSource).toBe("projected");
    expect(projectedMid!.staged.baselineTokens).toBe(150_000);

    await h.emit("turn_end", { outcome: "completed", toolResults: [] }, { sessionManager: smLive, model: { contextWindow: 1_048_576 } });
    expect(h.sentMessages.length).toBe(0);
  });

  test("14. No-op same-model model_change preserves mid-turn scope & liveScale; graft budget applies calibration/overhead; acm_path preserves running job state/jobId", async () => {
    const sm = createFakeSession("sess-noop-mc");
    sm.append({ type: "model_change", provider: "local-openai", modelId: "gemini-4-neon" } as any);
    sm.append({ type: "message", message: { role: "user", content: "start" } } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        provider: "local-openai",
        model: "gemini-4-neon",
        content: [{ type: "text", text: "a".repeat(20_000) }],
        usage: { input: 40_000, output: 7_500, cacheRead: 0, cacheWrite: 0, totalTokens: 47_500 },
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "codemode",
        content: [{ type: "text", text: "b".repeat(40_000) }],
        details: {
          verifiedEffects: {
            writes: [],
            commands: [{ cmd: "long-server", state: "running", exitCode: null, jobId: "job-77" }],
          },
        },
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        provider: "local-openai",
        model: "gemini-4-neon",
        content: [{ type: "text", text: "c".repeat(20_000) }],
        usage: { input: 62_500, output: 7_500, cacheRead: 0, cacheWrite: 0, totalTokens: 70_000 },
      },
    } as any);
    // Repeated no-op same-model model_change (as emitted by host wakeup) must NOT reset liveScale or overhead
    sm.append({ type: "model_change", provider: "local-openai", modelId: "gemini-4-neon" } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "t2", toolName: "codemode", content: [{ type: "text", text: "e".repeat(92_000) }] } } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        provider: "local-openai",
        model: "gemini-4-neon",
        content: [{ type: "text", text: "step1" }],
        usage: { input: 104_500, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 105_000 },
      },
    } as any);
    sm.append({ type: "model_change", provider: "local-openai", modelId: "gemini-4-neon" } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "t3", toolName: "codemode", content: [{ type: "text", text: "f".repeat(72_000) }] } } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        provider: "local-openai",
        model: "gemini-4-neon",
        content: [{ type: "text", text: "step2" }],
        usage: { input: 132_000, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 132_500 },
      },
    } as any);
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const cal = computeBranchCalibration(idx, sm.getBranch());
    expect(cal.hasUsage).toBe(true);
    expect(Number(cal.liveScale.toFixed(2))).toBe(1.52);
    expect(cal.overheadTokens).toBeGreaterThanOrEqual(39_000);

    // Calibrated prepareGraft accounts for ~40k system/tools overhead + 1.5x liveScale
    const refused = prepareGraft(idx, sm.getBranch(), "root", "test branch", "x".repeat(200_000), 120_000);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.code).toBe("BUDGET_EXCEEDED");
      expect(refused.message).toContain("system/tools");
    }

    // Genuine switch to a different model still isolates boundary
    sm.append({ type: "model_change", provider: "local-claude", modelId: "claude-opus-5.5" } as any);
    const calAfterSwitch = computeBranchCalibration(buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch()), sm.getBranch());
    expect(calAfterSwitch.hasUsage).toBe(false);
    expect(calAfterSwitch.liveScale).toBe(1);

    // acm_path preserves state & jobId on verifiedEffects.commands
    const h = createHarness();
    const pathRes = await h.tools.get("acm_path")!.execute("tc-eff", {}, undefined, undefined, { sessionManager: sm });
    const items = (pathRes.structuredContent as { nodes: Array<{ effects?: { commands?: Array<{ cmd?: string; state?: string; jobId?: string }> } }> }).nodes;
    const bgItem = items.find((it) => it.effects?.commands?.some((c) => c.jobId === "job-77"));
    expect(bgItem).toBeDefined();
    expect(bgItem!.effects!.commands![0]).toMatchObject({ cmd: "long-server", state: "running", exitCode: null, jobId: "job-77" });

    // A4 regression: after grafting back to root whose setup model_change was A while live assistant runs on B,
    // no-op model_change(B) preserves mid-turn baseline scope (including persistent redline scopeKey), whereas genuine switch back to A starts a fresh segment.
    const smCross = createFakeSession("sess-cross-mc");
    smCross.append({ type: "model_change", provider: "local-claude", modelId: "model-a" } as any);
    smCross.append({ type: "branch_summary", fromId: "prev", summary: "grafted", details: { kind: "acm_graft", version: 1, preserveVm: true, target: "root", targetId: null, origin: null, blocks: [] }, fromHook: true } as any);
    smCross.append({ type: "message", message: { role: "user", content: "continue" } } as any);
    smCross.append({
      type: "message",
      message: { role: "assistant", provider: "local-openai", model: "model-b", content: [{ type: "toolCall", id: "b1", name: "read", arguments: {} }], usage: { input: 880_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 880_100 } },
    } as any);
    smCross.append({ type: "message", message: { role: "toolResult", toolCallId: "b1", toolName: "read", content: [{ type: "text", text: "ok" }] } } as any);
    const baselines = new Map<string, MidTurnBaseline>();
    const bRed = evaluateMidTurnViewport(smCross.getBranch(), smCross.getEntries(), smCross.getSessionId(), 1_000_000, baselines);
    expect(bRed?.reason).toBe("redline");
    baselines.set(bRed!.staged.scopeKey, bRed!.staged);
    smCross.append({ type: "model_change", provider: "local-openai", modelId: "model-b" } as any);
    smCross.append({
      type: "message",
      message: { role: "assistant", provider: "local-openai", model: "model-b", content: [{ type: "toolCall", id: "b2", name: "read", arguments: {} }], usage: { input: 880_200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 880_300 } },
    } as any);
    smCross.append({ type: "message", message: { role: "toolResult", toolCallId: "b2", toolName: "read", content: [{ type: "text", text: "ok" }] } } as any);
    const bRed2 = evaluateMidTurnViewport(smCross.getBranch(), smCross.getEntries(), smCross.getSessionId(), 1_000_000, baselines);
    expect(bRed2?.reason).toBe("redline");
    expect(bRed2!.staged.scopeKey).toBe(bRed!.staged.scopeKey);
    smCross.append({ type: "model_change", provider: "local-claude", modelId: "model-a" } as any);
    smCross.append({
      type: "message",
      message: { role: "assistant", provider: "local-claude", model: "model-a", content: [{ type: "toolCall", id: "a1", name: "read", arguments: {} }], usage: { input: 880_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 880_100 } },
    } as any);
    smCross.append({ type: "message", message: { role: "toolResult", toolCallId: "a1", toolName: "read", content: [{ type: "text", text: "ok" }] } } as any);
    const aRed = evaluateMidTurnViewport(smCross.getBranch(), smCross.getEntries(), smCross.getSessionId(), 1_000_000, baselines);
    expect(aRed?.reason).toBe("redline");
    expect(aRed!.staged.scopeKey).not.toBe(bRed!.staged.scopeKey);

    // A7 regression: excludeFromContext bashExecution (!!) before first usage must not reduce inferred overheadTokens in acm_graft
    const smBash = createFakeSession("sess-excl-bash");
    smBash.append({ type: "message", message: { role: "user", content: "check" } } as any);
    smBash.append({ type: "message", message: { role: "bashExecution", command: "cat log", output: "L".repeat(8_000), excludeFromContext: true } } as any);
    smBash.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "done" }], usage: { input: 3_000, cacheRead: 35_000, cacheWrite: 2_000, output: 100, totalTokens: 40_100 } },
    } as any);
    const bashIdx = buildSessionIndex(smBash.getEntries(), smBash.getSessionId(), smBash.getBranch());
    const bashPrep = prepareGraft(bashIdx, smBash.getBranch(), "root", "test branch", "x".repeat(400), 200_000);
    expect(bashPrep.ok).toBe(true);
    if (bashPrep.ok) {
      expect(bashPrep.prepared.estimatedResultTokens).toBeGreaterThanOrEqual(40_000);
    }
  });

  test("15. Ephemeral <acm_view> projects into trailing user messages at user-turn boundaries, enforces 48% fog / 84% redline, honors redaction, and stays silent on chitchat/tool-loops", async () => {
    expect(DEFAULT_TELEMETRY_CONFIG.fogRatio).toBe(0.48);
    expect(DEFAULT_TELEMETRY_CONFIG.redlineRatio).toBe(0.84);

    // 1. Fresh Turn 1 and pure chitchat (no prior tool activity) -> no <acm_view>
    const smChat = createFakeSession("sess-chat-only");
    smChat.append({ type: "message", message: { role: "user", content: "hi" } } as any);
    expect(buildTurnViewport(smChat.getBranch(), smChat.getEntries(), smChat.getSessionId(), 1_000_000)).toBeNull();
    smChat.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "hello" }] } } as any);
    smChat.append({ type: "message", message: { role: "user", content: "how are you" } } as any);
    expect(buildTurnViewport(smChat.getBranch(), smChat.getEntries(), smChat.getSessionId(), 1_000_000)).toBeNull();

    // 2. Branch with prior tool activity + trailing day-pulse custom message -> emits denominator-free <acm_view> below 48%
    const sm = createFakeSession("sess-view");
    sm.append({ type: "message", message: { role: "user", content: "audit repo A" } } as any); // L2
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "checking" }], usage: { input: 35_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 35_100 } } } as any); // L3
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "codemode",
        content: [{ type: "text", text: "x".repeat(260_000) }],
        details: { verifiedEffects: { writes: [{ path: "src/a.ts", op: "edit" }], commands: [{ cmd: "git commit -m fix", exitCode: 0 }] } },
      },
    } as any); // L4
    const secret = sm.append({ type: "message", message: { role: "user", content: "SECRET_SHOULD_NOT_APPEAR" } } as any); // L5
    sm.append({ type: "context_edit", targetId: secret.id, replacement: null } as any); // L6
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done repo A" }], usage: { input: 200_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 200_200 } } } as any); // L7

    // Mid-turn (last entry is assistant/toolResult) -> buildTurnViewport returns null
    expect(buildTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 1_000_000)).toBeNull();

    // New user turn + trailing day-pulse custom_message
    sm.append({ type: "message", message: { role: "user", content: "now work on repo B" } } as any); // L8
    sm.append({ type: "custom_message", customType: "day-pulse", content: "<day_pulse_tick>ok</day_pulse_tick>", display: false } as any); // L9

    const view200k = buildTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 1_000_000);
    expect(view200k).not.toBeNull();
    expect(view200k!).toContain("<acm_view>");
    expect(view200k!).not.toContain("/ 1000k");
    expect(view200k!).not.toContain("fog line");
    expect(view200k!).not.toContain("SECRET_SHOULD_NOT_APPEAR");
    expect(view200k!).toContain("1 writes");
    expect(view200k!).toContain("1 commit");
    expect(view200k!).toContain("branch: ~200k tokens (");
    expect(view200k!).toContain("prior context (~");
    expect(view200k!).toContain('-> "done repo A"');
    expect(view200k!).not.toContain("grafts:");
    expect(view200k!).not.toContain("Fog carries no felt signal");
    expect(view200k!).not.toContain("in fog zone");

    // 2b. Incremental stepTokens bucket crossing below 48%:
    // - Turn with 20k tool (< 60k on 1M window, even with 30k static overhead) -> compact 1-line coordinate bar
    // - Adding another 50k tool (total 70k crosses 60k bucket) -> expands full map once without fog footer
    // - Subsequent short follow-up turn (0 new tool, still 70k total) -> returns to compact 1-line bar (no nagging!)
    const smInc = createFakeSession("sess-inc-bucket");
    smInc.append({ type: "message", message: { role: "user", content: "turn 1" } } as any);
    smInc.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 30_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 30_100 } } } as any);
    smInc.append({ type: "message", message: { role: "toolResult", toolCallId: "i1", toolName: "codemode", content: [{ type: "text", text: "a".repeat(80_000) }] } } as any); // ~20k tool
    smInc.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "t1 done" }], usage: { input: 50_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 50_100 } } } as any);
    smInc.append({ type: "message", message: { role: "user", content: "turn 2" } } as any);
    const vLight1 = buildTurnViewport(smInc.getBranch(), smInc.getEntries(), smInc.getSessionId(), 1_000_000);
    expect(vLight1).not.toBeNull();
    expect(vLight1!).toContain("branch: ~50k tokens (");
    expect(vLight1!).toContain("· leaf L6");
    expect(vLight1!).not.toContain("prior context");
    expect(vLight1!).not.toContain("Fog carries no felt signal");

    smInc.append({ type: "message", message: { role: "toolResult", toolCallId: "i2", toolName: "codemode", content: [{ type: "text", text: "b".repeat(200_000) }] } } as any); // +50k -> 70k tool (crosses 60k!)
    smInc.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "t2 done" }], usage: { input: 100_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 100_100 } } } as any);
    smInc.append({ type: "message", message: { role: "user", content: "turn 3" } } as any);
    const vExpanded = buildTurnViewport(smInc.getBranch(), smInc.getEntries(), smInc.getSessionId(), 1_000_000);
    expect(vExpanded).not.toBeNull();
    expect(vExpanded!).toContain("prior context (~");
    expect(vExpanded!).toContain('current ask: L9 "turn 3"');
    expect(vExpanded!).not.toContain("Fog carries no felt signal");

    smInc.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "quick answer" }], usage: { input: 101_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 101_100 } } } as any);
    smInc.append({ type: "message", message: { role: "user", content: "turn 4 follow up" } } as any);
    const vBackToLight = buildTurnViewport(smInc.getBranch(), smInc.getEntries(), smInc.getSessionId(), 1_000_000);
    expect(vBackToLight).not.toBeNull();
    expect(vBackToLight!).not.toContain("prior context");
    expect(vBackToLight!).not.toContain("Fog carries no felt signal");
    expect(view200k!).not.toContain("HARD REDLINE");
    expect(view200k!).not.toContain("48%");
    expect(view200k!).not.toContain("84%");
    expect(view200k!).toContain('current ask: L8 "now work on repo B"');

    // 3. Past 48% fog line (200k on 400k window = 50% >= 48%, < 84%) -> objective fog-zone indicator only, no threshold leak
    const viewFog = buildTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 400_000);
    expect(viewFog).not.toBeNull();
    expect(viewFog!).toContain("(in fog zone)");
    expect(viewFog!).not.toContain("48%");
    expect(viewFog!).not.toContain("HARD REDLINE");
    expect(viewFog!).toContain("Fog carries no felt signal; judge by the trail");

    // 4. Past 84% physical redline (200k on 230k window = 87% >= 84%) -> hard redline ceiling, no threshold or spare-room leak
    const viewRed = buildTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 230_000);
    expect(viewRed).not.toBeNull();
    expect(viewRed!).toContain("(HARD REDLINE — window ceiling reached)");
    expect(viewRed!).toContain("HARD REDLINE: cross via acm.graft before any further tool calls or work — do not defer into host compaction.");
    expect(viewRed!).not.toContain("left, nearing window limit");
    expect(viewRed!).not.toContain("84%");

    // 5. context_with_system hook routing (A7: keeps context hook untouched so host never folds mid-convo system patches into head)
    const h = createHarness();
    const baseMsgs: any[] = [
      { role: "system", content: "leading prompt" },
      { role: "user", content: "audit repo A" },
      { role: "assistant", content: [{ type: "text", text: "done repo A" }] },
      { role: "system", content: "mid-convo section patch" },
      { role: "user", content: [{ type: "text", text: "What does literal <acm_view> mean?" }] },
      { role: "custom", customType: "day-pulse", content: "<day_pulse_tick>ok</day_pulse_tick>" },
    ];
    const origUserContentRef = baseMsgs[4].content;

    // context hook alone does not inject <acm_view> (preserves mid-convo system patch placement)
    const ctxOnly = await h.emit(
      "context",
      { messages: baseMsgs.filter((m) => m.role !== "system") },
      { sessionManager: sm, model: { contextWindow: 1_000_000, compat: { supportsMidConvoSystemMessages: true } } },
    );
    expect(ctxOnly).toBeUndefined();

    // Always appends ephemerally to the cloned trailing user message (even when compat.supportsMidConvoSystemMessages is true),
    // preserves prior mid-convo system patch at index 3, handles literal "<acm_view>" in user prose, and dedups on re-entry.
    for (const supportsMidConvoSystemMessages of [true, false]) {
      const res = await h.emit(
        "context_with_system",
        { messages: baseMsgs },
        { sessionManager: sm, model: { contextWindow: 1_000_000, compat: { supportsMidConvoSystemMessages } } },
      );
      expect(res?.messages).toBeDefined();
      expect(res.messages.length).toBe(baseMsgs.length);
      expect(res.messages[3].content).toBe("mid-convo section patch");
      expect(res.messages[4].role).toBe("user");
      expect(res.messages[4].content).toHaveLength(2);
      expect(res.messages[4].content[1].text).toContain("<acm_view>");
      // Re-running context_with_system on already-projected messages must NOT add a 2nd <acm_view>
      const reRes = await h.emit(
        "context_with_system",
        { messages: structuredClone(res.messages) },
        { sessionManager: sm, model: { contextWindow: 1_000_000, compat: { supportsMidConvoSystemMessages } } },
      );
      expect(reRes).toBeUndefined();
      expect(baseMsgs[4].content).toBe(origUserContentRef);
      expect(baseMsgs[4].content.length).toBe(1);
    }

    // Mid-turn toolResult on a branch whose latest entry is still user (no tool steps in current turn) -> does NOT inject <acm_view>
    const toolMsgs: any[] = [
      ...baseMsgs,
      { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "codemode", arguments: {} }] },
      { role: "toolResult", toolCallId: "tc1", toolName: "codemode", content: [{ type: "text", text: "ok" }] },
    ];
    const toolRes = await h.emit(
      "context_with_system",
      { messages: toolMsgs },
      { sessionManager: sm, model: { contextWindow: 1_000_000, compat: { supportsMidConvoSystemMessages: true } } },
    );
    expect(toolRes).toBeUndefined();

    // 5b. A9 regression: under forced system prompt (set before or after ACM's before_agent_start),
    //     user-turn <acm_view> falls back to cloning the user message so forced prompt projection never drops it.
    const hForced = createHarness();
    const forcedOpts: { forceSystemPrompt?: string; sections: Record<string, string> } = { sections: {} };
    await hForced.emit("before_agent_start", { systemPrompt: "base", systemPromptOptions: forcedOpts }, { sessionManager: sm });
    // Even if a later before_agent_start extension sets forceSystemPrompt on the shared options object:
    forcedOpts.forceSystemPrompt = "Forced system prompt.";
    const forcedRes = await hForced.emit(
      "context_with_system",
      {
        messages: [
          { role: "system", content: "base" },
          { role: "user", content: [{ type: "text", text: "follow up" }, { type: "image", data: "IMG", mimeType: "image/png" }] },
        ],
      },
      { sessionManager: sm, model: { contextWindow: 1_000_000, compat: { supportsMidConvoSystemMessages: true } } },
    );
    expect(forcedRes?.messages).toHaveLength(2);
    expect((forcedRes.messages[1] as { role: string }).role).toBe("user");
    expect(JSON.stringify(forcedRes.messages[1])).toContain("<acm_view>");
    expect(JSON.stringify(forcedRes.messages[1])).toContain("IMG");
    // agent_end alone (e.g. queued follow-up continuation in the same forced run) must keep forced-prompt routing
    await hForced.emit("agent_end", { messages: [] }, { sessionManager: sm });
    const contRes = await hForced.emit(
      "context_with_system",
      { messages: [{ role: "system", content: "base" }, { role: "user", content: "queued follow-up" }] },
      { sessionManager: sm, model: { contextWindow: 1_000_000, compat: { supportsMidConvoSystemMessages: true } } },
    );
    expect(contRes?.messages).toHaveLength(2);
    expect((contRes.messages[1] as { role: string }).role).toBe("user");
    expect(JSON.stringify(contRes.messages[1])).toContain("<acm_view>");

    // After agent_settled, subsequent runs continue appending ephemerally to the trailing user message (never emitting role:"system")
    await hForced.emit("agent_settled", { aborted: false }, { sessionManager: sm });
    const afterSettledRes = await hForced.emit(
      "context_with_system",
      { messages: [{ role: "system", content: "base" }, { role: "user", content: "next" }] },
      { sessionManager: sm, model: { contextWindow: 1_000_000, compat: { supportsMidConvoSystemMessages: true } } },
    );
    expect(afterSettledRes?.messages).toHaveLength(2);
    expect((afterSettledRes.messages[1] as { role: string }).role).toBe("user");
    expect(String((afterSettledRes.messages[1] as { content: unknown }).content)).toContain("<acm_view>");

    // 6. disableTelemetry keeps context_with_system a no-op and preserves mid-convo system patches
    const hDisabled = createHarness({ disableTelemetry: true });
    const disabledSysMsgs: any[] = [
      { role: "system", content: "head" },
      { role: "system", content: "mid-patch" },
      { role: "user", content: "next question" },
    ];
    expect(await hDisabled.emit("context_with_system", { messages: disabledSysMsgs }, { sessionManager: sm, model: { contextWindow: 1_000_000 } })).toBeUndefined();

    // 7. R1-A12/A17 & R2-A12/A15/A16: mid-turn compaction keeps summary separate across merges, drops superseded compactions, respects assistant context_edit replacement, and sums displayCalls on merge
    const smComp = createFakeSession("sess-comp-calls");
    smComp.append({ type: "message", message: { role: "user", content: "initial" } } as any); // L2
    const keptAsst = smComp.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "p1", name: "read", arguments: { path: "a" } },
          { type: "toolCall", id: "p2", name: "read", arguments: { path: "b" } },
        ],
      },
    } as any); // L3
    smComp.append({ type: "message", message: { role: "toolResult", toolCallId: "p1", toolName: "read", content: [{ type: "text", text: "a".repeat(90_000) }] } } as any); // L4
    const tr2 = smComp.append({ type: "message", message: { role: "toolResult", toolCallId: "p2", toolName: "read", content: [{ type: "text", text: "b".repeat(400) }] } } as any); // L5
    smComp.append({ type: "compaction", summary: "superseded summary", firstKeptEntryId: keptAsst.id, tokensBefore: 50_000 } as any); // L6
    smComp.append({ type: "compaction", summary: "latest summary", firstKeptEntryId: keptAsst.id, tokensBefore: 60_000 } as any); // L7
    smComp.append({ type: "context_edit", targetId: tr2.id, replacement: null } as any); // L8
    smComp.append({ type: "context_edit", targetId: keptAsst.id, replacement: [{ type: "toolCall", id: "p1", name: "read", arguments: { path: "a" } }] } as any); // L9
    smComp.append({ type: "message", message: { role: "user", content: "r-only" } } as any);
    const hiddenAsst = smComp.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "q1", name: "read", arguments: {} }] } } as any);
    smComp.append({ type: "message", message: { role: "toolResult", toolCallId: "q1", toolName: "read", content: [{ type: "text", text: "ok" }] } } as any);
    smComp.append({ type: "context_edit", targetId: hiddenAsst.id, replacement: null } as any);
    smComp.append({ type: "message", message: { role: "user", content: "c-turn" } } as any);
    smComp.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "q2", name: "read", arguments: {} }] } } as any);
    smComp.append({ type: "message", message: { role: "toolResult", toolCallId: "q2", toolName: "read", content: [{ type: "text", text: "ok" }] } } as any);
    for (let k = 1; k <= 5; k++) {
      smComp.append({ type: "message", message: { role: "user", content: `turn-${k}` } } as any);
      smComp.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `ans-${k}` }] } } as any);
    }
    smComp.append({ type: "message", message: { role: "user", content: "follow up" } } as any);
    const compView = buildTurnViewport(smComp.getBranch(), smComp.getEntries(), smComp.getSessionId(), 40_000);
    expect(compView).not.toBeNull();
    expect(compView!).not.toContain("superseded summary");
    expect(compView!).toContain("latest summary");
    expect(compView!).toContain("L3..L4");
    expect(compView!).not.toMatch(/L3\.\.L[1-9]\d/);
    expect(compView!).toContain("2 calls");
    // Merged multi-turn prior rows drop single-turn reply preview, while unmerged tail turns keep visible reply preview
    expect(compView!).toContain('-> "ans-5"');
    expect(compView!).not.toMatch(/\(\+\d+ turns\)" -> /);

    // 8. prepareGraft skips excludeFromContext bashExecution in target ancestry budget
    const smExcl = createFakeSession("sess-excl-budget");
    smExcl.append({ type: "message", message: { role: "user", content: "keep" } } as any); // L2
    const exclTarget = smExcl.append({
      type: "message",
      message: { role: "bashExecution", command: "cat huge.log", output: "H".repeat(80_000), excludeFromContext: true },
    } as any); // L3 (~20k excluded)
    smExcl.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } } as any); // L4
    const exclIdx = buildSessionIndex(smExcl.getEntries(), smExcl.getSessionId(), smExcl.getBranch());
    const exclPrep = prepareGraft(exclIdx, smExcl.getBranch(), `L${exclIdx.lineById.get(exclTarget.id)}`, "test branch", "short", 10_000);
    expect(exclPrep.ok).toBe(true);
    if (exclPrep.ok) {
      expect(exclPrep.prepared.estimatedResultTokens).toBeLessThan(1_000);
    }
  });

  test("tool receipt emptiness follows the visible text extractor, including controls and barriers", () => {
    const sm = SessionManager.inMemory("/tmp");
    const receipt = (text: string, toolName = "read", details = {}, isError = false) => {
      const id = sm.appendMessage({ role: "toolResult", toolName, toolCallId: "t", details, isError,
        content: [{ type: "text", text }], timestamp: 1 });
      return sm.getEntry(id)!;
    };
    const staged = "Graft staged -> L2";
    const barrier = { postBarrier: { tool: "acm_graft", hasContent: false } };
    for (const text of ["", "\0\r\n\t\x1f\x7f\x85\x9f\u3000\ufeff", "\u200b", "\0中\r", "😀", staged, `pre\r\n${staged}\npost`]) {
      for (const row of [receipt(text), receipt(text, "acm_graft"), receipt(text, "other", { status: "staged", target: "L2" }),
        receipt(text, "codemode", barrier), receipt(text, "codemode", barrier, true)]) {
        expect(isGraftStagedToolResult(row)).toBe(extractVisibleToolResultText(row).length === 0);
      }
    }
    const mixed = receipt(`pre\r\n${staged}\npost`, "codemode", barrier);
    expect(extractVisibleToolResultText(mixed)).toBe("pre\npost");
    expect(isGraftStagedToolResult(mixed, new Map([[mixed.id, ""]]))).toBe(false);
  });

  test("viewport counts projected media in active history and retained anchor prefixes", () => {
    const sm = createFakeSession("media");
    const image = { type: "image", data: "AAAA".repeat(250000), mimeType: "image/png" };
    const msg = (role: string, content: unknown, extra = {}) => sm.append({ type: "message", message: { role, content, ...extra } } as any);
    const old = msg("user", [image]);
    const ref = { sessionId: sm.sessionId, entryId: old.id, line: 2 };
    sm.branchWithSummary(null, "prior", { kind: "acm_graft", target: "root", blocks: [
      { kind: "verbatim", ref }, { kind: "verbatim_range", refs: [ref], view: "dialogue" },
    ] });
    msg("user", "inspect");
    msg("assistant", [{ type: "toolCall", id: "see", name: "read", arguments: {} }], { stopReason: "toolUse" });
    const result = msg("toolResult", [image, image, { type: "text", text: "x".repeat(300000) }], { toolName: "read", toolCallId: "see" });
    msg("assistant", [{ type: "text", text: "done" }], { stopReason: "stop" });
    msg("user", "next");
    const view = () => buildTurnViewportWithDiagnostics(sm.getBranch(), sm.entries, sm.sessionId, 150_000).text;
    expect(view()).toContain("3 imgs 3.00 MB b64");
    expect(view()).toMatch(/L3 .*keeps 0 tool · 1 img 1.00 MB b64/);
    sm.appendContextEdit(result.id, { content: [image] });
    expect(view()).toContain("2 imgs 2.00 MB b64");
  });

  test("read preview attaches no images unless requested, with one-based selection", async () => {
    const h = createHarness();
    const sm = createFakeSession("preview");
    const pics = Array.from({ length: 15 }, (_, i) => ({ type: "image", mimeType: "image/png", data: Buffer.from([i]).toString("base64") }));
    sm.append({ type: "message", message: { role: "user", content: [{ type: "text", text: "x".repeat(100) }, ...pics] } } as any);
    const query = (opts = {}) => h.tools.get("acm_read")!.execute("read", { ref: "L2", ...opts }, undefined, undefined, { sessionManager: sm });
    const preview = await query({ maxChars: 48 });
    expect(preview.content.length).toBe(1);
    expect(preview.structuredContent.text.length).toBe(48);
    expect(preview.structuredContent.imageInfo[7]).toEqual({ index: 8, mimeType: "image/png", bytes: 1 });
    expect((await query()).structuredContent.imageCount).toBe(0);
    expect((await query({ images: [8] })).content.slice(1)).toEqual([pics[7]]);
    expect((await query({ images: true })).content.slice(1)).toEqual(pics);
    expect((await query({ images: [16] })).isError).toBe(true);
  });

  test("graft image selection preserves captions and does not reattach omitted images", async () => {
    const { buildProjectedContent } = await import("../src/graft.js");
    const sm = createFakeSession("select");
    const image = (data: string) => ({ type: "image", mimeType: "image/png", data });
    sm.append({ type: "message", message: { role: "toolResult", toolName: "read", toolCallId: "read", content: [
      image("YQ=="), { type: "text", text: "caption" }, image("Yg=="),
    ] } } as any);
    const select = (images: boolean | number[], ref = "L2") => {
      const index = buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch());
      const result = prepareGraft(index, sm.getBranch(), "root", "selected", [{ ref, images }]);
      if (!result.ok) throw Error(result.message);
      const details: AcmGraftDetails = { kind: "acm_graft", version: 1, origin: null, preserveVm: false,
        target: "root", targetId: null, blocks: result.prepared.blocks };
      return { details, parts: buildProjectedContent(details, index) };
    };
    expect(select(false).parts.map(p => p.type)).toEqual(["text"]);
    const selected = select([2]);
    expect(selected.parts.filter(p => p.type === "image")).toEqual([image("Yg==")]);
    expect(JSON.stringify(selected.parts)).toMatch(/image 1\/2.*caption.*Yg==/);
    expect(() => select([3])).toThrow();
    sm.branchWithSummary(null, "old", selected.details);
    const { estimateEntryTokens } = await import("../src/coords.js");
    const estimate = estimateEntryTokens(sm.entries.at(-1)!, buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch()));
    expect(estimate).toBeGreaterThan(1600);
    expect(estimate).toBeLessThan(3200);
    expect(select(false, "L3").parts.map(p => p.type)).toEqual(["text"]);
    expect(select(true, "L3").parts.filter(p => p.type === "image")).toEqual([image("Yg==")]);
    const mixed = { ...selected.details, blocks: [...select(false, "L3").details.blocks, ...select(true, "L3").details.blocks] };
    sm.branchWithSummary(null, "merged", mixed);
    expect(estimateEntryTokens(sm.entries.at(-1)!, buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch()))).toBeGreaterThan(1600);
  });

  test("sparse dialogue quotes keep only picked messages in order and honor later redaction", async () => {
    const { buildProjectedContent, formatPlainGraftSummary } = await import("../src/graft.js");
    const sm = createFakeSession("picks");
    const msg = (text: string) => sm.append({ type: "message", message: { role: "user", content: text } } as any);
    const first = msg("first message");
    msg("skip me");
    msg("last message");
    const index = () => buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch());
    const select = (refs: string[]) => prepareGraft(index(), sm.getBranch(), "root", "pick", [{ refs, view: "dialogue" }]);
    const choice = select(["L4", "L2"]);
    if (!choice.ok) throw Error(choice.message);
    expect(choice.prepared.blocks.length).toBe(1);
    const summary = formatPlainGraftSummary(index(), choice.prepared, null);
    expect(summary).toContain("L4, L2");
    const details: AcmGraftDetails = { kind: "acm_graft", version: 1, origin: null, preserveVm: false,
      target: "root", targetId: null, blocks: choice.prepared.blocks };
    const render = () => JSON.stringify(buildProjectedContent(details, index()));
    expect(render()).toMatch(/last message.*first message/);
    expect(render()).not.toContain("skip me");
    expect(select([]).ok).toBe(false);
    expect(select(["L2", "L99"]).ok).toBe(false);
    sm.branchWithSummary(null, summary, details);
    const result = await createHarness().tools.get("acm_path")!.execute("path", {}, undefined, undefined, { sessionManager: sm });
    expect(result.structuredContent.nodes[0].graft.blocks[0]).toEqual({ refs: ["L4", "L2"], view: "dialogue" });
    const turns = await createHarness().tools.get("acm_path")!.execute("turns", { view: "turns" }, undefined, undefined, { sessionManager: sm });
    expect(turns.structuredContent.turns[0].graft.carriedRefs).toEqual(["L4", "L2"]);
    sm.appendContextEdit(first.id, null);
    expect(render()).not.toContain("first message");
    expect(select(["L2"]).ok).toBe(false);
  });

  test("source-edited dialogue cannot keep an open ask by ID alone", async () => {
    const { buildProjectedContent, collectDroppedUserEntries } = await import("../src/graft.js");
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const sm = createFakeSession();
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const index = () => buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch());
    const ask = user("defer inventory"); // L2
    const kept = user("keep this"); // L3
    const comp = sm.append({ type: "compaction", firstKeptEntryId: kept.id, summary: "base", tokensBefore: 100 } as any); // L4
    const inner = prepareGraft(index(), sm.getBranch(), "L4", "prior", [{ ref: "L2" }]);
    if (!inner.ok) throw Error(inner.message);
    sm.branchWithSummary(comp.id, "prior", { kind: "acm_graft", blocks: inner.prepared.blocks }); // L5
    sm.appendContextEdit(ask.id, { content: "placeholder" });
    user("visible"); // L7
    const outer = prepareGraft(index(), sm.getBranch(), "L4", "outer", [{ range: ["L5", "L7"], view: "dialogue" }]);
    if (!outer.ok) throw Error(outer.message);
    const details: AcmGraftDetails = { kind: "acm_graft", version: 1, target: "L4", targetId: comp.id,
      preserveVm: false, origin: null, blocks: outer.prepared.blocks };
    const old = sm.branchWithSummary(comp.id, "outer", details); // L8
    const projection = JSON.stringify(buildProjectedContent(details, index()));
    expect(projection).toContain("placeholder");
    expect(projection).not.toContain("defer inventory");
    const sameVersion = collectDroppedUserEntries(index(), sm.getBranch(), comp.id, details.blocks);
    expect(sameVersion.some(d => d.entryId === ask.id)).toBe(false);
    const restore = prepareGraft(index(), sm.getBranch(), "L8", "restore", [{ ref: "L2" }]);
    if (!restore.ok) throw Error(restore.message);
    sm.branchWithSummary(old, "restore", { kind: "acm_graft", blocks: restore.prepared.blocks });
    user("x".repeat(120_000));
    const phase = (open: boolean) => computeEligibleSafeAnchors(sm.getBranch(), sm.entries, sm.sessionId, 100_000,
      { priorSlot2EntryId: old, openItems: open ? [{ entryId: ask.id, line: 2, ref: "L2", preview: "defer inventory", kind: "deferred" }] : [] })
      .anchors.find(a => a.slot === "clean_phase_boundary")?.entryId;
    expect(phase(false)).toBe(old);
    expect(phase(true)).not.toBe(old);
    const drops = (blocks: AcmGraftDetails["blocks"]) => collectDroppedUserEntries(index(), sm.getBranch(), comp.id, blocks)
      .some(d => d.entryId === ask.id);
    expect(drops(details.blocks)).toBe(true);
    expect(drops([...details.blocks, ...restore.prepared.blocks])).toBe(false);
  });

  test("projected request selected by the open ledger survives only in the matching dialogue", async () => {
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const sm = SessionManager.inMemory("/tmp");
    const user = (content: string) => sm.appendMessage({ role: "user", content, timestamp: Date.now() });
    const ask = user("draft");
    const root = sm.appendCompaction("Checkpoint", user("keep"), 5000);
    const graft = (to: string, ref: string, payload: Parameters<typeof prepareGraft>[4]) => {
      const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
      const prep = prepareGraft(index, sm.getBranch(), ref, "carry", payload);
      if (!prep.ok) throw Error(prep.message);
      return sm.branchWithSummary(to, "carry", { kind: "acm_graft", blocks: prep.prepared.blocks });
    };
    const inner = graft(root, "L4", [{ ref: "L2" }]);
    sm.appendContextEdit(ask, { content: "placeholder" });
    user("source");
    const old = graft(root, "L4", [{ range: ["L5", "L7"], view: "dialogue" }]);
    sm.branch(inner);
    sm.appendContextEdit(ask, { content: "defer inventory" });
    user("revised source");
    graft(old, "L8", [{ range: ["L5", "L10"], view: "dialogue" }]);
    user("x".repeat(120_000));
    const anchors = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000,
      { priorSlot2EntryId: old, openItems: [{ entryId: ask, ref: "L2", line: 2, kind: "deferred", preview: "defer inventory" }] }).anchors;
    expect(anchors.find(a => a.slot === "clean_phase_boundary")?.entryId).not.toBe(old);
    for (const anchor of anchors.filter(a => a.entryId === old)) expect(anchor.dropsOpenRefs).toContain("L2");
  });

  test("projected request retention compares normalized line endings", async () => {
    const { matchingUserIds } = await import("../src/coords.js");
    const sm = createFakeSession();
    const ask = sm.append({ type: "message", message: { role: "user", content: "defer\r\ninventory" } } as any);
    const retained = new Set<string>();
    sm.appendContextEdit(ask.id, { content: "defer\r\ninventory" });
    matchingUserIds(new Map([[ask.id, "defer\ninventory"]]), retained)(ask, buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch()));
    expect(retained.has(ask.id)).toBe(true);
  });

  for (const mode of ["redacted", "original", "both"]) {
    test(`source-edited dialogue sends only projected handoff text to classifiers (${mode})`, async () => {
      const activeOriginal = mode !== "redacted";
      const h = createHarness({ ambientJev: { enabled: true, cacheDir: null } });
      const sm = createFakeSession();
      const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
      const ask = user("defer inventory"); // L2
      const kept = user("keep this");
      const comp = sm.append({ type: "compaction", firstKeptEntryId: kept.id, summary: "base", tokensBefore: 100 } as any); // L4
      const inner = sm.branchWithSummary(comp.id, "prior", { kind: "acm_graft", blocks: [
        { kind: "verbatim", ref: { sessionId: sm.sessionId, entryId: ask.id, line: 2 } },
      ] }); // L5
      sm.appendContextEdit(ask.id, { content: "placeholder" });
      sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] } } as any); // L7
      if (activeOriginal) sm.leafId = inner;
      user("next task");
      const batch = sm.append({ type: "message", message: { role: "assistant", content: [
        { type: "toolCall", id: "move", name: "acm_graft", arguments: {} },
      ] } } as any);
      let preflight: any;
      const departed = Promise.withResolvers<any>();
      const ctx = { sessionManager: sm, model: { contextWindow: 200_000 }, modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_: unknown, req: any) => {
          if (req.questions.branch_status) departed.resolve(req.state);
          if (req.questions.dropped_has_open_obligation) preflight = req.state;
          return { stopReason: "stop", answers: { dropped_has_open_obligation: { type: "bool", probability: 0.1 } } };
        },
      } };
      const staged = await h.tools.get("acm_graft")!.execute("move", {
        to: "L4", headline: "move", payload: [
          ...(mode === "both" ? [{ ref: "L2" }] : []), { range: ["L5", "L7"], view: "dialogue" },
        ],
      }, undefined, undefined, ctx);
      expect(staged.details.targetId).toBe(comp.id);
      const result = { role: "toolResult", toolCallId: "move", toolName: "acm_graft", content: staged.content, isError: false };
      sm.append({ type: "message", message: result } as any);
      await h.emit("turn_end", { outcome: "completed", messageEntryId: batch.id, toolResults: [result] }, ctx);
      const state = await departed.promise;
      if (mode === "both") {
        expect(state.graft_carried_user_refs.L2).toContain("placeholder");
        expect(state.graft_carried_user_refs.L2).toContain("defer inventory");
        return;
      }
      expect(preflight.carried_verbatim_refs.L2).toBe("placeholder");
      expect(state.graft_carried_user_refs.L2).toBe("placeholder");
      expect(state.user_asks).toContain(activeOriginal ? "defer inventory" : "placeholder");
      if (activeOriginal) {
        expect(preflight.dropped_user_turns.L2.user).toBe("defer inventory");
      } else {
        expect(JSON.stringify([preflight, state])).not.toContain("defer inventory");
        expect(preflight.dropped_user_turns.L2).toBeUndefined();
      }
    });
  }

  test("nested dialogue anchor retains only users visible through its source, even when another path restores them", async () => {
    const { buildProjectedContent, collectDroppedUserEntries } = await import("../src/graft.js");
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const sm = createFakeSession("nested-dialogue");
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const index = () => buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch());
    const carry = (to: string, payload: Parameters<typeof prepareGraft>[4]) => {
      const result = prepareGraft(index(), sm.getBranch(), to, "checkpoint", payload);
      if (!result.ok) throw Error(result.message);
      const details: AcmGraftDetails = { kind: "acm_graft", version: 1, target: to, targetId: result.prepared.targetId,
        preserveVm: false, origin: null, blocks: result.prepared.blocks };
      const id = sm.branchWithSummary(details.targetId, "checkpoint", details);
      return { id, details };
    };
    user("keep this"); // L2
    const ask = user("deferred work"); // L3
    carry("root", [{ range: ["L2", "L3"] }]); // L4
    sm.appendContextEdit(ask.id, null);
    user("end of source"); // L6
    const old = carry("root", [{ range: ["L4", "L6"], view: "dialogue" }]); // L7
    sm.appendContextEdit(ask.id, { content: "deferred work" }); // L8: restore only outside the source path
    const projected = JSON.stringify(buildProjectedContent(old.details, index()));
    expect(projected).toContain("keep this");
    expect(projected).not.toContain("deferred work");
    const restored = carry("L7", [{ ref: "L3" }]); // L9
    expect(JSON.stringify(buildProjectedContent(restored.details, index()))).toContain("deferred work");
    user("x".repeat(120_000));
    const anchors = (entryId: string, line: number) => computeEligibleSafeAnchors(sm.getBranch(), sm.entries, sm.sessionId,
      100_000, { openItems: [{ entryId, line, ref: `L${line}`, preview: "pending", kind: "deferred" }] }).anchors;
    expect(anchors(sm.entries[0]!.id, 2).find(a => a.slot === "clean_phase_boundary")?.entryId).toBe(old.id);
    expect(anchors(ask.id, 3).find(a => a.slot === "clean_phase_boundary")?.entryId).not.toBe(old.id);
    const dropsAsk = (blocks: AcmGraftDetails["blocks"]) => collectDroppedUserEntries(index(), sm.getBranch(), null, blocks)
      .some(item => item.entryId === ask.id);
    expect(dropsAsk(old.details.blocks)).toBe(true);
    expect(dropsAsk([...old.details.blocks, { kind: "verbatim", ref: { sessionId: sm.sessionId, entryId: sm.entries[2]!.id, line: 4 } }])).toBe(false);
  });

  test("dialogue range reprojects earlier grafts without logs or images and respects later edits", async () => {
    const { buildProjectedContent, formatPlainGraftSummary } = await import("../src/graft.js");
    const { estimateEntryTokens } = await import("../src/coords.js");
    const sm = createFakeSession("dialogue");
    const message = (role: string, content: unknown, extra = {}) => sm.append({ type: "message", message: { role, content, ...extra } } as any);
    const index = () => buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch());
    const image = { type: "image", data: "ZmFrZQ==", mimeType: "image/png" };
    const user = message("user", [{ type: "text", text: "original question" }, image, { type: "text", text: "between" }, image]);
    message("assistant", [{ type: "thinking", thinking: "hidden thought" }, { type: "text", text: "checking" },
      { type: "toolCall", id: "batch", name: "runner", arguments: { description: "private draft" } }]);
    const result = message("toolResult", [{ type: "text", text: "log".repeat(9000) }], {
      toolCallId: "batch", toolName: "runner", nestedCalls: { complete: false, calls: [
        { name: "deliver", status: "ok", arguments: { threadId: "peer", message: "actual letter" } },
        { name: "deliver", status: "error", arguments: { message: "failed draft" } },
        { name: "other", status: "ok", arguments: { message: "unrelated" } },
        { name: "deliver", status: "ok", argumentsBytes: 9000 },
      ] },
    });
    const peer = message("user", '[T3 Code: the agent in T3 thread "peer" sent this message, not the user.]\n\nreply');
    message("user", "Delegated task node:delegated-task:xyz [completed]:\nnoise");
    const path = createHarness().tools.get("acm_path")!;
    const browse = async (options = {}) => (await path.execute("browse", { view: "dialogue", ...options }, undefined, undefined, { sessionManager: sm })).structuredContent;
    const previous = process.env.PI_ACM_DIALOGUE_TOOLS;
    try {
      process.env.PI_ACM_DIALOGUE_TOOLS = "deliver";
      const page = await browse({ limit: 2 });
      expect(page.view).toBe("dialogue");
      expect(page.nodes[0]).toMatchObject({ ref: "L2", images: 2 });
      expect(page.nodes[0].preview).toContain("image 2/2");
      expect(page.nodes[1].preview).toBe("checking");
      const sent = await browse({ role: "toolResult" });
      expect(sent.nodes.map((n: any) => n.role)).toEqual(["outgoing"]);
      expect((await browse({ role: "user" })).nodes.map((n: any) => n.ref)).toEqual(["L2"]);
      const tail = await browse({ offset: 3, includeText: true });
      expect(tail.nodes.map((n: any) => n.role)).toEqual(["outgoing", "incoming agent (not user)"]);
      expect(tail.nodes[0].text).toContain("actual letter");
      expect(JSON.stringify(tail)).not.toMatch(/failed draft|unrelated|noise|loglog/);
      expect((await browse({ offset: -1 })).nodes[0].ref).toBe("L5");
    } finally {
      if (previous === undefined) delete process.env.PI_ACM_DIALOGUE_TOOLS;
      else process.env.PI_ACM_DIALOGUE_TOOLS = previous;
    }
    const full = prepareGraft(index(), sm.getBranch(), "root", "old", [{ range: ["L2", "leaf"] }]);
    if (!full.ok) throw Error(full.message);
    sm.branchWithSummary(null, "old", { kind: "acm_graft", blocks: [...full.prepared.blocks, { kind: "synthesis", text: "old decision" }] });
    const project = (view: string) => prepareGraft(index(), sm.getBranch(), "root", "new", [{ range: ["L7", "leaf"], view } as any], 3000);
    expect(project("unknown").ok).toBe(false);
    const saved = process.env.PI_ACM_DIALOGUE_TOOLS;
    try {
      process.env.PI_ACM_DIALOGUE_TOOLS = "deliver";
      const next = project("dialogue");
      if (!next.ok) throw Error(next.message);
      const summary = formatPlainGraftSummary(index(), next.prepared, null);
      expect(summary).not.toContain("actual letter");
      const details: AcmGraftDetails = { kind: "acm_graft", version: 1, origin: null, preserveVm: false,
        target: "root", targetId: null, blocks: next.prepared.blocks };
      const render = () => JSON.stringify(buildProjectedContent(details, index()));
      const text = render();
      expect(text).toMatch(/L2.*original question.*image.*checking.*outgoing.*peer.*actual letter.*omitted.*incoming.*reply.*old decision/);
      expect(JSON.parse(text)[0].text).toContain("[image 1/2 · L2 · image/png · omitted]\nbetween\n[image 2/2 · L2 · image/png · omitted]");
      expect(text).not.toMatch(/ZmFrZQ|private draft|hidden thought|failed draft|unrelated|noise|loglog/);
      sm.branchWithSummary(null, summary, { ...details });
      expect(estimateEntryTokens(sm.getBranch().at(-1)!, index())).toBeLessThan(1000);
      sm.appendContextEdit(peer.id, { content: "redacted reply" });
      expect(render()).toContain("incoming agent (not user)]\\nredacted reply");
      expect(render()).not.toContain("sent this message");
      message("user", "Delegated task node:delegated-task:later [completed]:\nnoise");
      const follow = prepareGraft(index(), sm.getBranch(), "root", "continue", [{ ref: "current_user" }]);
      if (!follow.ok) throw Error(follow.message);
      expect(follow.prepared.blocks[0]).toMatchObject({ ref: { entryId: user.id } });
      sm.appendContextEdit(result.id, { content: "replacement" });
      sm.appendContextEdit(user.id, null);
      expect(render()).not.toMatch(/actual letter|original question|image 1\/2/);
    } finally {
      if (saved === undefined) delete process.env.PI_ACM_DIALOGUE_TOOLS;
      else process.env.PI_ACM_DIALOGUE_TOOLS = saved;
    }
  });

  test("dialogue range filters before the range limit and never treats tool arguments as dialogue", () => {
    const sm = createFakeSession("dialogue-limit");
    sm.append({ type: "message", message: { role: "user", content: "hello" } } as any);
    for (let i = 0; i < 260; i++) sm.append({ type: "message", message: { role: "toolResult", content: "output" } } as any);
    const idx = buildSessionIndex(sm.entries, sm.sessionId, sm.getBranch());
    const range: [string, string] = ["L2", "leaf"];
    expect(prepareGraft(idx, sm.getBranch(), "root", "full", [{ range }]).ok).toBe(false);
    const next = prepareGraft(idx, sm.getBranch(), "root", "filtered", [{ range, view: "dialogue" }]);
    if (!next.ok) throw Error(next.message);
    expect(next.prepared.blocks[0]).toMatchObject({ view: "dialogue", refs: [{ line: 2 }] });
  });

  test('16. Causal { range: [start, end] } carries hot tails verbatim with "leaf", skips excluded-bash/redacted, spans archive, and enforces validation/redaction/budget', async () => {
    const h = createHarness();
    const graftTool = h.tools.get("acm_graft")!;
    const pathTool = h.tools.get("acm_path")!;

    // Schema compatibility: must not emit Draft 2020-12 prefixItems (rejected by some OpenAI/Gemini validators)
    expect(JSON.stringify(graftTool.parameters)).not.toContain("prefixItems");

    const sm = createFakeSession("sess-range");
    sm.append({ type: "model_change", provider: "local-openai", modelId: "gemini-4-neon" } as any);
    const u1 = sm.append({ type: "message", message: { role: "user", content: "audit repo A then repo B" } } as any);
    const a1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-old", name: "codemode", arguments: { description: "scout A" } }] },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-old", toolName: "codemode", content: [{ type: "text", text: "OLD-SCOUT-A-100K" }] },
    } as any);

    // Hot tail starts at aTail1, includes metadata + excluded bash + redacted middle node + image + trTail2
    const aTail1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-tail-1", name: "codemode", arguments: { description: "read B1" } }] },
    } as any);
    const trTail1 = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-tail-1",
        toolName: "codemode",
        content: [
          { type: "text", text: "TAIL-RESULT-1-BEFORE-IMG" },
          { type: "image", data: "ZmFrZS1wbmc=", mimeType: "image/png" },
          { type: "text", text: "TAIL-RESULT-1-AFTER-IMG" },
        ],
      },
    } as any);
    sm.append({ type: "thinking_level_change", thinkingLevel: "high" } as any);
    const excludedBash = sm.append({
      type: "message",
      message: { role: "bashExecution", command: "echo secret-bang", output: "SECRET-EXCLUDED-BANG", excludeFromContext: true },
    } as any);
    const midSecret = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "MIDDLE-REDACTED-SECRET" }] },
    } as any);
    sm.append({ type: "context_edit", targetId: midSecret.id, replacement: null } as any);
    const trTail2 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "TAIL-STEP-2-ACTIVE" }] },
    } as any);

    // Archived sibling branch forked off a1 to verify cross-branch rejection & archived range support
    sm.leafId = a1.id;
    const arch1 = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-old", toolName: "codemode", content: [{ type: "text", text: "ARCHIVED-SLICE-1" }] },
    } as any);
    const arch2 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ARCHIVED-SLICE-2" }] },
    } as any);

    // Return to main branch leaf (trTail2) and issue an active graft batch
    sm.leafId = trTail2.id;
    const idxPre = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const lU1 = `L${idxPre.lineById.get(u1.id)!}`;
    const lTail1 = `L${idxPre.lineById.get(aTail1.id)!}`;
    const lTrTail1 = `L${idxPre.lineById.get(trTail1.id)!}`;
    const lTrTail2 = `L${idxPre.lineById.get(trTail2.id)!}`;
    const lExcluded = `L${idxPre.lineById.get(excludedBash.id)!}`;
    const lMidSecret = `L${idxPre.lineById.get(midSecret.id)!}`;
    const lArch1 = `L${idxPre.lineById.get(arch1.id)!}`;
    const lArch2 = `L${idxPre.lineById.get(arch2.id)!}`;
    const lMeta = `L${idxPre.lineById.get(sm.getEntries()[0]!.id)!}`;

    const graftBatch = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-graft-range",
            name: "acm_graft",
            arguments: {
              to: "before_current_turn",
              headline: "test branch", payload: [
                { ref: "current_user" },
                { text: "Repo A settled: 0 blockers.", refs: [lU1] },
                { range: [lTail1, "leaf"] },
              ],
            },
          },
        ],
      },
    } as any);

    // Validation errors before committing the valid graft
    const idxWithBatch = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const badCross = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: [lTail1, lArch2] }], 200_000, {
      activeBatchEntryId: graftBatch.id,
    });
    expect(badCross.ok).toBe(false);
    if (!badCross.ok) expect(badCross.code).toBe("INVALID_RANGE");

    const badReversed = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: [lTrTail2, lTail1] }], 200_000, {
      activeBatchEntryId: graftBatch.id,
    });
    expect(badReversed.ok).toBe(false);
    if (!badReversed.ok) expect(badReversed.code).toBe("INVALID_RANGE");

    // "leaf" is strictly an end-position semantic alias (rejected as start, to, ref, or provenance refs)
    const badLeafStart = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: ["leaf", lTrTail2] }], 200_000, {
      activeBatchEntryId: graftBatch.id,
    });
    expect(badLeafStart.ok).toBe(false);
    if (!badLeafStart.ok) expect(badLeafStart.code).toBe("INVALID_RANGE");

    const badRedactedEnd = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: [lTail1, lMidSecret] }], 200_000, {
      activeBatchEntryId: graftBatch.id,
    });
    expect(badRedactedEnd.ok).toBe(false);
    if (!badRedactedEnd.ok) expect(badRedactedEnd.code).toBe("REF_NOT_FOUND");

    const badMetaEnd = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: [lMeta, lTail1] }], 200_000, {
      activeBatchEntryId: graftBatch.id,
    });
    expect(badMetaEnd.ok).toBe(false);
    if (!badMetaEnd.ok) expect(badMetaEnd.code).toBe("REF_NOT_CONTENT");

    const badEmpty = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: [lExcluded, lExcluded] }], 200_000, {
      activeBatchEntryId: graftBatch.id,
    });
    expect(badEmpty.ok).toBe(false);
    if (!badEmpty.ok) expect(badEmpty.code).toBe("EMPTY_RANGE");

    const badMixed = prepareGraft(
      idxWithBatch,
      sm.getBranch(),
      "root",
      "test branch",
      [{ ref: lTail1, range: [lTail1, lTrTail2] } as any],
      200_000,
    );
    expect(badMixed.ok).toBe(false);
    if (!badMixed.ok) expect(badMixed.code).toBe("INVALID_BLOCK");

    const badShape = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: [lTail1] as any }], 200_000);
    expect(badShape.ok).toBe(false);
    if (!badShape.ok) expect(badShape.code).toBe("INVALID_RANGE");

    // Archived branch range works cleanly without pulling active branch nodes
    const archPrep = prepareGraft(idxWithBatch, sm.getBranch(), "root", "test branch", [{ range: [lArch1, lArch2] }], 200_000);
    expect(archPrep.ok).toBe(true);
    if (archPrep.ok) {
      expect(archPrep.prepared.blocks).toHaveLength(1);
      const blk = archPrep.prepared.blocks[0]!;
      expect(blk.kind).toBe("verbatim_range");
      if (blk.kind === "verbatim_range") {
        expect(blk.refs.map((r) => r.entryId)).toEqual([arch1.id, arch2.id]);
      }
    }

    // Execute valid public acm_graft with { range: [lTail1, "leaf"] } and commit on turn_end
    const stageRes = await graftTool.execute(
      "tc-graft-range",
      {
        to: "before_current_turn",
        headline: "test branch", payload: [
          { ref: "current_user" },
          { text: "Repo A settled: 0 blockers.", refs: [lU1] },
          { range: [lTail1, "leaf"] },
        ],
      },
      undefined,
      undefined,
      { sessionManager: sm, model: { contextWindow: 200_000 } },
    );
    expect(stageRes.isError).toBeFalsy();
    await h.emit(
      "turn_end",
      { outcome: "completed", messageEntryId: graftBatch.id, toolResults: [{ isError: false }] },
      { sessionManager: sm, model: { contextWindow: 200_000 } },
    );

    const summaryEntry = sm.getBranch().at(-1) as any;
    expect(summaryEntry.type).toBe("branch_summary");
    // Plain summary never bakes verbatim source text
    expect(summaryEntry.summary).toContain(`[verbatim range ${lTail1}..${lTrTail2} · 3 node(s)]`);
    expect(summaryEntry.summary).not.toContain("TAIL-RESULT-1-BEFORE-IMG");
    expect(summaryEntry.summary).not.toContain("MIDDLE-REDACTED-SECRET");
    expect(summaryEntry.summary).not.toContain("SECRET-EXCLUDED-BANG");

    // Project via projectAcmContext: verifies exact order, interleaved image, exclusion of in-flight graft batch / excluded bash / redacted node
    const projected = projectAcmContext(
      [
        {
          role: "branchSummary",
          summary: summaryEntry.summary,
          fromId: summaryEntry.fromId,
          timestamp: new Date(summaryEntry.timestamp).getTime(),
        } as any,
      ],
      sm.getBranch(),
      sm.getEntries(),
      sm.getSessionId(),
    );
    expect(projected).toHaveLength(1);
    const parts = (projected[0] as any).content as Array<{ type: string; text?: string; data?: string }>;
    expect(parts.some((p) => p.type === "image" && p.data === "ZmFrZS1wbmc=")).toBe(true);
    const joinedText = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n");
    expect(joinedText).toContain("audit repo A then repo B");
    expect(joinedText).toContain("Repo A settled: 0 blockers.");
    expect(joinedText).toContain(`[historical verbatim · ${lTail1} · assistant]`);
    expect(joinedText).toContain("TAIL-RESULT-1-BEFORE-IMG");
    expect(joinedText).toContain("TAIL-RESULT-1-AFTER-IMG");
    expect(joinedText).toContain("TAIL-STEP-2-ACTIVE");
    expect(joinedText).not.toContain("OLD-SCOUT-A-100K");
    expect(joinedText).not.toContain("MIDDLE-REDACTED-SECRET");
    expect(joinedText).not.toContain("SECRET-EXCLUDED-BANG");
    expect(joinedText).not.toContain("tc-graft-range");

    // acm_path exposes compact range block metadata and token accounting includes the expanded range
    const pRes = await pathTool.execute("tc-p-range", {}, undefined, undefined, { sessionManager: sm });
    const pData = pRes.structuredContent as any;
    const sumItem = pData.nodes.find((it: any) => it.role === "summary");
    expect(sumItem.graft.blocks[2]).toEqual({ range: [lTail1, lTrTail2], count: 3 });
    expect(sumItem.tokens).toBeGreaterThan(500); // includes image (1600) + text tokens

    // Repeated projection of the same branchSummary object across normal appended turns preserves object identity (===)
    const stableSummaryMsg = {
      role: "branchSummary",
      summary: summaryEntry.summary,
      fromId: summaryEntry.fromId,
      timestamp: new Date(summaryEntry.timestamp).getTime(),
    } as any;
    const projStable1 = projectAcmContext([stableSummaryMsg], sm.getBranch(), sm.getEntries(), sm.getSessionId());
    sm.append({ type: "message", message: { role: "user", content: "follow-up turn", timestamp: Date.now() } } as any);
    const projStable2 = projectAcmContext([stableSummaryMsg], sm.getBranch(), sm.getEntries(), sm.getSessionId());
    expect(projStable2[0]).toBe(projStable1[0]);

    // Post-graft context_edit(null) redacting one node inside the range immediately invalidates cache, blocks it on next projection and reports missingCount
    sm.append({ type: "context_edit", targetId: trTail1.id, replacement: null } as any);
    const projAfterRedact = projectAcmContext(
      [stableSummaryMsg],
      sm.getBranch(),
      sm.getEntries(),
      sm.getSessionId(),
    );
    expect(projAfterRedact[0]).not.toBe(projStable1[0]);
    const redactedText = JSON.stringify(projAfterRedact);
    expect(redactedText).not.toContain("TAIL-RESULT-1-BEFORE-IMG");
    expect(redactedText).not.toContain("ZmFrZS1wbmc=");
    expect(redactedText).toContain(`missing ref · ${lTrTail1}`);
    expect(redactedText).toContain("TAIL-STEP-2-ACTIVE");

    const pResRed = await pathTool.execute("tc-p-range-red", {}, undefined, undefined, { sessionManager: sm });
    const sumItemRed = (pResRed.structuredContent as any).nodes.find((it: any) => it.role === "summary");
    expect(sumItemRed.graft.blocks[2]).toEqual({ range: [lTail1, lTrTail2], count: 3, missingCount: 1 });

    // Cross-session /fork renders every node in verbatim_range as missing ref (never mis-indexes by line number)
    const projForked = projectAcmContext(
      [
        {
          role: "branchSummary",
          summary: summaryEntry.summary,
          fromId: summaryEntry.fromId,
          timestamp: new Date(summaryEntry.timestamp).getTime(),
        } as any,
      ],
      sm.getBranch(),
      sm.getEntries(),
      "different-forked-session",
    );
    const forkedText = JSON.stringify(projForked);
    expect(forkedText).not.toContain("TAIL-STEP-2-ACTIVE");
    expect(forkedText).toContain(`missing ref · ${lTrTail2}`);

    // 92% budget guard accounts for verbatim_range expansion (and nested graft containing verbatim_range)
    const smBig = createFakeSession("sess-range-budget");
    const big1 = smBig.append({ type: "message", message: { role: "user", content: "X".repeat(12_000) } } as any);
    const big2 = smBig.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Y".repeat(12_000) }] } } as any);
    const idxBig = buildSessionIndex(smBig.getEntries(), smBig.getSessionId(), smBig.getBranch());
    const lBig1 = `L${idxBig.lineById.get(big1.id)!}`;
    const lBig2 = `L${idxBig.lineById.get(big2.id)!}`;
    const overBudget = prepareGraft(idxBig, smBig.getBranch(), "root", "test branch", [{ range: [lBig1, lBig2] }], 5_000);
    expect(overBudget.ok).toBe(false);
    if (!overBudget.ok) expect(overBudget.code).toBe("BUDGET_EXCEEDED");

    // RANGE_TOO_LARGE rejects >256 eligible nodes in one range
    const smHuge = createFakeSession("sess-range-cap");
    const firstHuge = smHuge.append({ type: "message", message: { role: "user", content: "n0" } } as any);
    let lastHuge = firstHuge;
    for (let k = 1; k <= 260; k++) {
      lastHuge = smHuge.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `n${k}` }] } } as any);
    }
    const idxHuge = buildSessionIndex(smHuge.getEntries(), smHuge.getSessionId(), smHuge.getBranch());
    const tooLarge = prepareGraft(
      idxHuge,
      smHuge.getBranch(),
      "root",
      "test branch",
      [{ range: [`L${idxHuge.lineById.get(firstHuge.id)!}`, `L${idxHuge.lineById.get(lastHuge.id)!}`] }],
      1_000_000,
    );
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) expect(tooLarge.code).toBe("RANGE_TOO_LARGE");
  });

  test("17. End-to-end pi-codemode execution of acm.graft with { range: [start, 'leaf'] } keeps VM alive and projects hot tail", async () => {
    const { createPiCodemodeExtension } = await loadSiblingPiCodemode();
    const dir = mkdtempSync(join(tmpdir(), "acm-cm-range-e2e-"));
    const sm = createFakeSession("sess-cm-range");
    const tools = new Map<string, any>();
    const handlers = new Map<string, Array<(...args: any[]) => any>>();

    const pi: any = {
      registerTool: (def: any) => tools.set(def.name, def),
      on: (ev: string, fn: any) => {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      appendEntry: (customType: string, data: unknown) => sm.append({ type: "custom", customType, data } as any),
      sendMessage: () => {},
      getActiveTools: () => [...tools.keys()],
      setActiveTools: () => {},
    };

    const { controller } = createPiCodemodeExtension({
      settings: {
        codemode: {
          baseDir: join(dir, "cm"),
          jobRunDir: join(dir, "run"),
          toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS],
        },
      },
    })(pi);
    createAcmExtension({ disableTelemetry: true })(pi);

    let currentToolCallId = "";
    const makeCtx = (): any => ({
      cwd: dir,
      model: { contextWindow: 1_000_000 },
      tools: [...tools.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      sessionManager: sm,
      executeTool: async (name: string, args: unknown) => {
        const t = tools.get(name);
        if (!t) throw new Error(`Missing tool ${name}`);
        const res = await t.execute(currentToolCallId, args, undefined, undefined, makeCtx());
        return { result: res, isError: Boolean(res.isError) };
      },
    });

    const runCodemodeTurn = async (callId: string, code: string) => {
      currentToolCallId = callId;
      const asst = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "codemode", arguments: { code } }] },
      } as any);
      const res = await tools.get("codemode").execute(callId, { code }, undefined, undefined, makeCtx());
      const tr = sm.append({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: callId,
          toolName: "codemode",
          content: res.content,
          details: res.details,
          isError: Boolean(res.isError),
        },
      } as any);
      for (const fn of handlers.get("turn_end") ?? []) {
        await fn(
          { type: "turn_end", messageEntryId: asst.id, toolResultEntryIds: [tr.id], toolResults: tr.type === "message" ? [tr.message] : [], outcome: "completed" },
          makeCtx(),
        );
      }
      return res;
    };

    try {
      sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
      sm.append({ type: "message", message: { role: "user", content: "audit part 1 then part 2" } } as any);
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "OLD-PART1-NOISE" }] } } as any);
      const hotStart = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "HOT-PART2-START" }] } } as any);
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "HOT-PART2-TAIL" }] } } as any);

      const idxBefore = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
      const lHotStart = `L${idxBefore.lineById.get(hotStart.id)!}`;

      const res = await runCodemodeTurn(
        "cm-range-1",
        `const kept = 42;
         await acm.graft("before_current_turn", "test branch", [
           { ref: "current_user" },
           { text: "Part 1 done." },
           { range: [${JSON.stringify(lHotStart)}, "leaf"] }
         ]);`,
      );
      expect(res.isError).toBe(false);

      const summary = sm.getBranch().at(-1) as any;
      expect(summary.type).toBe("branch_summary");
      const projected = projectAcmContext(
        [
          {
            role: "branchSummary",
            summary: summary.summary,
            fromId: summary.fromId,
            timestamp: new Date(summary.timestamp).getTime(),
          } as any,
        ],
        sm.getBranch(),
        sm.getEntries(),
        sm.getSessionId(),
      );
      const rendered = JSON.stringify(projected);
      expect(rendered).toContain("audit part 1 then part 2");
      expect(rendered).toContain("Part 1 done.");
      expect(rendered).toContain("HOT-PART2-START");
      expect(rendered).toContain("HOT-PART2-TAIL");
      expect(rendered).not.toContain("OLD-PART1-NOISE");

      // Verify VM bindings cleared by default after the range graft (preserveVm defaults to false)
      expect(summary.details.preserveVm).toBe(false);
      const res2 = await runCodemodeTurn("cm-range-2", `return typeof kept;`);
      expect(res2.isError).toBe(false);
      expect(res2.content[0].text).toBe("undefined");
    } finally {
      await controller.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("18. Ephemeral mid-turn <acm_view> enforces 4-step floor, formula/10-step/48%-fog/84%-redline cadence, in-memory baseline commit, step breakdown, and redaction", async () => {
    const appendStep = (
      sm: FakeSession,
      stepIdx: number,
      opts: {
        desc?: string;
        resultText?: string;
        isError?: boolean;
        writes?: Array<{ path: string; op?: string }>;
        commands?: Array<{ cmd: string; exitCode: number }>;
        usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number };
        multiTools?: number;
      } = {},
    ) => {
      const count = opts.multiTools ?? 1;
      const calls = Array.from({ length: count }, (_, k) => ({
        type: "toolCall",
        id: `tc-${stepIdx}-${k}`,
        name: count === 1 ? "codemode" : k === 0 ? "read" : "grep",
        arguments: count === 1 ? { description: opts.desc ?? `step ${stepIdx}` } : { path: `f${k}.ts` },
      }));
      const asst = sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: calls,
          ...(opts.usage
            ? {
                usage: {
                  input: opts.usage.input,
                  output: opts.usage.output,
                  cacheRead: opts.usage.cacheRead ?? 0,
                  cacheWrite: opts.usage.cacheWrite ?? 0,
                  totalTokens: opts.usage.totalTokens ?? opts.usage.input + opts.usage.output,
                },
              }
            : {}),
        },
      } as any);
      let lastRes: SessionEntry = asst;
      for (let k = 0; k < count; k++) {
        lastRes = sm.append({
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: `tc-${stepIdx}-${k}`,
            toolName: count === 1 ? "codemode" : k === 0 ? "read" : "grep",
            isError: Boolean(opts.isError && k === count - 1),
            content: [{ type: "text", text: opts.resultText ?? `res-${stepIdx}-${k}` }],
            ...(opts.writes || opts.commands
              ? {
                  details: {
                    verifiedEffects: {
                      writes: opts.writes ?? [],
                      commands: opts.commands ?? [],
                    },
                  },
                }
              : {}),
          },
        } as any);
      }
      return { asst, lastRes };
    };

    const buildMsgsForBranch = (sm: FakeSession) =>
      sm
        .getBranch()
        .filter((e) => e.type === "message")
        .map((e) => structuredClone((e as any).message));

    // A. 4-step floor blocks early heavy token growth (< 84% redline); step 4 fires on token formula (60k on 1M window)
    const h = createHarness();
    const sm = createFakeSession("sess-mid-a");
    sm.append({ type: "message", message: { role: "user", content: "audit big repo" } } as any);

    // Steps 1..3 dump 30k tokens each (90k total > 60k formula, but steps < 4 and < 84% redline) -> must stay silent
    for (let s = 1; s <= 3; s++) {
      appendStep(sm, s, { desc: `heavy scout ${s}`, resultText: "x".repeat(120_000) });
      const res = await h.emit(
        "context_with_system",
        { messages: buildMsgsForBranch(sm) },
        { sessionManager: sm, model: { contextWindow: 1_000_000 } },
      );
      expect(res).toBeUndefined();
    }

    // Step 4 reaches floor (4 steps) + formula (>= 60k) -> injects ephemeral <acm_view> onto cloned trailing toolResult
    appendStep(sm, 4, { desc: "edit target file", resultText: "ok", writes: [{ path: "src/a.ts", op: "edit" }] });
    const msgs4 = buildMsgsForBranch(sm);
    const origLastContent = msgs4[msgs4.length - 1].content;
    const res4 = await h.emit(
      "context_with_system",
      { messages: msgs4 },
      { sessionManager: sm, model: { contextWindow: 1_000_000 } },
    );
    expect(res4?.messages).toBeDefined();
    const injectedTool = res4.messages[res4.messages.length - 1];
    expect(injectedTool.role).toBe("toolResult");
    expect(injectedTool.content).toHaveLength(2);
    const view4 = injectedTool.content[1].text as string;
    expect(view4).toContain("<acm_view>");
    expect(view4).toContain("current turn:");
    expect(view4).toContain("4 steps");
    expect(view4).toContain("tokens (");
    expect(view4).not.toContain("grafts:");
    expect(view4).toContain("codemode (edit target file)  [write]");
    expect(view4).not.toContain("Fog carries no felt signal");
    expect(view4).not.toContain("48%");
    expect(view4).not.toContain("84%");
    // Original messages array and content must NOT be mutated; re-entry is idempotent
    expect(msgs4[msgs4.length - 1].content).toBe(origLastContent);
    expect(msgs4[msgs4.length - 1].content).toHaveLength(1);
    expect(
      await h.emit(
        "context_with_system",
        { messages: structuredClone(res4.messages) },
        { sessionManager: sm, model: { contextWindow: 1_000_000 } },
      ),
    ).toBeUndefined();

    // Aborted turn_end must NOT advance baseline -> retry at step 4 still injects
    await h.emit(
      "turn_end",
      { outcome: "aborted", toolResults: [] },
      { sessionManager: sm, model: { contextWindow: 1_000_000 } },
    );
    const retry4 = await h.emit(
      "context_with_system",
      { messages: buildMsgsForBranch(sm) },
      { sessionManager: sm, model: { contextWindow: 1_000_000 } },
    );
    expect(retry4?.messages).toBeDefined();

    // Completed turn_end commits baseline (using real post-stage assistant usage when present) & never persists custom messages
    const step5 = appendStep(sm, 5, {
      desc: "post-view step 5",
      resultText: "y".repeat(260_000),
      usage: { input: 95_000, output: 500, totalTokens: 95_500 },
    });
    await h.emit(
      "turn_end",
      { outcome: "completed", messageEntryId: step5.asst.id, toolResults: [] },
      { sessionManager: sm, model: { contextWindow: 1_000_000 } },
    );
    expect(h.sentMessages.length).toBe(0);

    // Steps 5, 6, 7 are within 4-step cooldown (1, 2, 3 steps after step 4) -> silent even with huge growth
    expect(
      await h.emit(
        "context_with_system",
        { messages: buildMsgsForBranch(sm) },
        { sessionManager: sm, model: { contextWindow: 1_000_000 } },
      ),
    ).toBeUndefined();
    for (let s = 6; s <= 7; s++) {
      appendStep(sm, s, { desc: `cooldown ${s}`, resultText: "z".repeat(80_000) });
      expect(
        await h.emit(
          "context_with_system",
          { messages: buildMsgsForBranch(sm) },
          { sessionManager: sm, model: { contextWindow: 1_000_000 } },
        ),
      ).toBeUndefined();
    }

    // Step 8 (4 steps after step 4) with > 60k growth fires again
    appendStep(sm, 8, { desc: "step 8 error check", resultText: "fail", isError: true });
    const res8 = await h.emit(
      "context_with_system",
      { messages: buildMsgsForBranch(sm) },
      { sessionManager: sm, model: { contextWindow: 1_000_000 } },
    );
    expect(res8?.messages).toBeDefined();
    const view8 = res8.messages[res8.messages.length - 1].content[1].text as string;
    expect(view8).toContain("8 steps");
    expect(view8).toContain("codemode (step 8 error check)  [err]");

    // B. 10-step fallback fires on low-token grind; parallel multi-tool call counts as 1 step; breakdown shows heaviest 3 + recent 3 and folds unselected runs
    const hSteps = createHarness();
    const smSteps = createFakeSession("sess-mid-steps");
    smSteps.append({ type: "message", message: { role: "user", content: "small grind" } } as any);
    for (let s = 1; s <= 9; s++) {
      const heavy = s === 2 || s === 5 ? "h".repeat(12_000) : "tiny";
      appendStep(smSteps, s, {
        desc: `grind ${s}`,
        resultText: heavy,
        multiTools: s === 4 ? 3 : 1,
        ...(s === 6 ? { commands: [{ cmd: "git commit -m ok", exitCode: 0 }] } : {}),
      });
      const r = await hSteps.emit(
        "context_with_system",
        { messages: buildMsgsForBranch(smSteps) },
        { sessionManager: smSteps, model: { contextWindow: 1_000_000 } },
      );
      expect(r).toBeUndefined();
    }
    appendStep(smSteps, 10, { desc: "grind 10", resultText: "tiny" });
    const res10 = await hSteps.emit(
      "context_with_system",
      { messages: buildMsgsForBranch(smSteps) },
      { sessionManager: smSteps, model: { contextWindow: 1_000_000 } },
    );
    expect(res10?.messages).toBeDefined();
    const view10 = res10.messages[res10.messages.length - 1].content[1].text as string;
    expect(view10).toContain("10 steps");
    expect(view10).toContain("codemode (grind 2)");
    expect(view10).toContain("codemode (grind 5)");
    expect(view10).toContain("codemode (grind 10)");
    // Unselected consecutive steps between heaviest and recent collapse into compact summary line
    expect(view10).toMatch(/\(\d+ steps/);

    // B2 (A2): mid-turn effective boundaries (genuine model switch, context_edit, compaction keeping old tail) reset step count scope, while no-op same-model model_change preserves it
    for (const mode of ["switch", "edit", "compact", "same"] as const) {
      const hScope = createHarness();
      const smScope = createFakeSession(`sess-mid-scope-${mode}`);
      smScope.append({ type: "model_change", provider: "local", modelId: "m-a" } as any);
      smScope.append({ type: "message", message: { role: "user", content: "scope task" } } as any);
      let keepId = "";
      let editId = "";
      for (let s = 1; s <= 9; s++) {
        const st = appendStep(smScope, s, { desc: `pre-${s}`, resultText: "tiny" });
        if (s === 2) keepId = st.asst.id;
        if (s === 5) editId = st.lastRes.id;
      }
      if (mode === "switch") {
        smScope.append({ type: "model_change", provider: "local", modelId: "m-b" } as any);
      } else if (mode === "edit") {
        smScope.append({ type: "context_edit", targetId: editId, replacement: [{ type: "text", text: "trimmed" }] } as any);
      } else if (mode === "compact") {
        smScope.append({ type: "compaction", summary: "mid summary", firstKeptEntryId: keepId, tokensBefore: 5_000 } as any);
      } else {
        smScope.append({ type: "model_change", provider: "local", modelId: "m-a" } as any);
      }
      const hits: number[] = [];
      for (let s = 10; s <= 19; s++) {
        appendStep(smScope, s, { desc: `post-${s}`, resultText: "tiny" });
        const r = await hScope.emit(
          "context_with_system",
          { messages: buildMsgsForBranch(smScope) },
          { sessionManager: smScope, model: { contextWindow: 1_000_000 } },
        );
        if (r?.messages) {
          hits.push(s);
          await hScope.emit(
            "turn_end",
            { outcome: "completed", toolResults: [] },
            { sessionManager: smScope, model: { contextWindow: 1_000_000 } },
          );
        }
      }
      expect(hits).toEqual(mode === "same" ? [10] : [19]);
    }

    // B3 (A4): missing usage on step 1 does not drop step 1's in-scope growth when step 2 resumes usage
    const hPre = createHarness();
    const smPre = createFakeSession("sess-mid-pre-usage");
    smPre.append({ type: "message", message: { role: "user", content: "read two big files" } } as any);
    appendStep(smPre, 1, { desc: "no-usage step 1", resultText: "r".repeat(88_000) });
    appendStep(smPre, 2, { desc: "usage resumes", resultText: "ok", usage: { input: 25_030, output: 10, totalTokens: 25_040 } });
    appendStep(smPre, 3, { desc: "step 3", resultText: "ok", usage: { input: 25_060, output: 10, totalTokens: 25_070 } });
    appendStep(smPre, 4, { desc: "step 4", resultText: "ok", usage: { input: 25_090, output: 10, totalTokens: 25_100 } });
    const resPre = await hPre.emit(
      "context_with_system",
      { messages: buildMsgsForBranch(smPre) },
      { sessionManager: smPre, model: { contextWindow: 128_000 } },
    );
    expect(resPre?.messages).toBeDefined();
    expect(resPre.messages[resPre.messages.length - 1].content[1].text).toContain("<acm_view>");

    // B4 (A10): trailing host tool-set update system patch does not block mid-turn delivery to trailing toolResult, while ordinary system messages are not skipped
    const hPatch = createHarness();
    const smPatch = createFakeSession("sess-mid-tool-patch");
    smPatch.append({ type: "message", message: { role: "user", content: "search tools" } } as any);
    for (let s = 1; s <= 10; s++) {
      appendStep(smPatch, s, { desc: `patch-${s}`, resultText: "tiny" });
    }
    const patchMsgs: any[] = [
      ...buildMsgsForBranch(smPatch),
      { role: "system", content: "", toolsAdded: [{ name: "local_archive", description: "archive", parameters: {} }], timestamp: Date.now() },
    ];
    const resPatch = await hPatch.emit(
      "context_with_system",
      { messages: patchMsgs },
      { sessionManager: smPatch, model: { contextWindow: 1_000_000 } },
    );
    expect(resPatch?.messages).toBeDefined();
    expect(resPatch.messages.length).toBe(patchMsgs.length);
    expect(resPatch.messages[resPatch.messages.length - 1].role).toBe("system");
    expect(resPatch.messages[resPatch.messages.length - 1].toolsAdded[0].name).toBe("local_archive");
    expect(resPatch.messages[resPatch.messages.length - 2].role).toBe("toolResult");
    expect(resPatch.messages[resPatch.messages.length - 2].content[1].text).toContain("<acm_view>");
    // Idempotency when re-entering with the trailing tool-set system patch intact
    expect(
      await hPatch.emit(
        "context_with_system",
        { messages: structuredClone(resPatch.messages) },
        { sessionManager: smPatch, model: { contextWindow: 1_000_000 } },
      ),
    ).toBeUndefined();
    // Ordinary trailing system message without toolsAdded/toolsRemoved is NOT skipped
    const plainSysMsgs: any[] = [
      ...buildMsgsForBranch(smPatch),
      { role: "system", content: "plain system instruction", timestamp: Date.now() },
    ];
    expect(
      await hPatch.emit(
        "context_with_system",
        { messages: plainSysMsgs },
        { sessionManager: smPatch, model: { contextWindow: 1_000_000 } },
      ),
    ).toBeUndefined();

    // B5 (R2-A14): idempotent re-projection of a single-result patched request preserves staged baseline commit at turn_end
    const hReplay = createHarness();
    const smReplay = createFakeSession("sess-mid-replay-commit");
    smReplay.append({ type: "message", message: { role: "user", content: "replay cadence" } } as any);
    for (let s = 1; s <= 10; s++) {
      appendStep(smReplay, s, { desc: `rp-${s}`, resultText: "tiny" });
    }
    const rpMsgs10: any[] = [
      ...buildMsgsForBranch(smReplay),
      { role: "system", content: "", toolsAdded: [{ name: "local_archive", description: "archive", parameters: {} }], timestamp: Date.now() },
    ];
    const rpFirst = await hReplay.emit(
      "context_with_system",
      { messages: rpMsgs10 },
      { sessionManager: smReplay, model: { contextWindow: 1_000_000 } },
    );
    expect(rpFirst?.messages).toBeDefined();
    // Re-project the already-injected patched messages before consuming -> must return undefined WITHOUT clearing stagedMidViews
    expect(
      await hReplay.emit(
        "context_with_system",
        { messages: structuredClone(rpFirst.messages) },
        { sessionManager: smReplay, model: { contextWindow: 1_000_000 } },
      ),
    ).toBeUndefined();
    const rpStep11 = appendStep(smReplay, 11, { desc: "rp-11", resultText: "tiny" });
    await hReplay.emit(
      "turn_end",
      { outcome: "completed", messageEntryId: rpStep11.asst.id, toolResults: [] },
      { sessionManager: smReplay, model: { contextWindow: 1_000_000 } },
    );
    // Step 11 must now be in cooldown (baseline committed at step 10), not re-triggering
    expect(
      await hReplay.emit(
        "context_with_system",
        { messages: buildMsgsForBranch(smReplay) },
        { sessionManager: smReplay, model: { contextWindow: 1_000_000 } },
      ),
    ).toBeUndefined();

    // B6 (R2-A3): in-flight parallel tool results initiated before a model_change do not split into extra new-scope steps
    const hFlight = createHarness();
    const smFlight = createFakeSession("sess-mid-inflight-switch");
    smFlight.append({ type: "model_change", provider: "local", modelId: "m-old" } as any);
    smFlight.append({ type: "message", message: { role: "user", content: "in-flight switch" } } as any);
    smFlight.append({
      type: "message",
      message: {
        role: "assistant",
        content: [0, 1, 2, 3].map((k) => ({ type: "toolCall", id: `inflight-${k}`, name: "read", arguments: { path: `f${k}.ts` } })),
      },
    } as any);
    smFlight.append({ type: "model_change", provider: "local", modelId: "m-new" } as any);
    for (let k = 0; k < 4; k++) {
      smFlight.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `inflight-${k}`, toolName: "read", content: [{ type: "text", text: "tiny" }] },
      } as any);
    }
    const flightHits: number[] = [];
    for (let s = 1; s <= 10; s++) {
      appendStep(smFlight, s, { desc: `new-${s}`, resultText: "tiny" });
      const r = await hFlight.emit(
        "context_with_system",
        { messages: buildMsgsForBranch(smFlight) },
        { sessionManager: smFlight, model: { contextWindow: 1_000_000 } },
      );
      if (r?.messages) flightHits.push(s);
    }
    expect(flightHits).toEqual([10]);

    // C. 48% fog line waits for 4-step floor, fires once per scope; 84% redline bypasses 4-step floor immediately & persists on every step until below redline
    const smFog = createFakeSession("sess-mid-fog");
    smFog.append({ type: "message", message: { role: "user", content: "fog check" } } as any);
    // Prior context already at 49% of 200k (= 98k) via usage
    appendStep(smFog, 1, { desc: "s1", resultText: "ok", usage: { input: 97_000, output: 1_000, totalTokens: 98_000 } });
    // Step 1 < 4-step floor -> fog waits
    expect(evaluateMidTurnViewport(smFog.getBranch(), smFog.getEntries(), smFog.getSessionId(), 200_000, undefined)).toBeNull();
    appendStep(smFog, 2, { desc: "s2", resultText: "ok", usage: { input: 98_100, output: 200, totalTokens: 98_300 } });
    appendStep(smFog, 3, { desc: "s3", resultText: "ok", usage: { input: 98_400, output: 200, totalTokens: 98_600 } });
    expect(evaluateMidTurnViewport(smFog.getBranch(), smFog.getEntries(), smFog.getSessionId(), 200_000, undefined)).toBeNull();
    appendStep(smFog, 4, { desc: "s4", resultText: "ok", usage: { input: 98_700, output: 200, totalTokens: 98_900 } });
    const fogHit = evaluateMidTurnViewport(smFog.getBranch(), smFog.getEntries(), smFog.getSessionId(), 200_000, undefined);
    expect(fogHit).not.toBeNull();
    expect(fogHit!.reason).toBe("fog");
    expect(fogHit!.text).toContain("(in fog zone)");
    expect(fogHit!.text).not.toContain("48%");

    // Next 4 steps still in fog with tiny growth must NOT re-trigger on fog alone
    const fogBaseline = fogHit!.staged;
    for (let s = 5; s <= 8; s++) {
      appendStep(smFog, s, { desc: `s${s}`, resultText: "ok", usage: { input: 99_000 + s * 100, output: 100, totalTokens: 99_100 + s * 100 } });
    }
    expect(evaluateMidTurnViewport(smFog.getBranch(), smFog.getEntries(), smFog.getSessionId(), 200_000, fogBaseline)).toBeNull();

    // 84% redline bypasses 4-step floor immediately (even at step 1 after turn start!) and persists on consecutive steps until context drops below redline
    const smRed = createFakeSession("sess-mid-red");
    smRed.append({ type: "message", message: { role: "user", content: "redline check" } } as any);
    appendStep(smRed, 1, { desc: "huge dump", resultText: "ok", usage: { input: 168_000, output: 1_000, totalTokens: 169_000 } });
    const redHit = evaluateMidTurnViewport(smRed.getBranch(), smRed.getEntries(), smRed.getSessionId(), 200_000, undefined);
    expect(redHit).not.toBeNull();
    expect(redHit!.reason).toBe("redline");
    expect(redHit!.text).toContain("(HARD REDLINE — window ceiling reached)");
    expect(redHit!.text).toContain("HARD REDLINE: cross via acm.graft before any further tool calls or work (VM bindings clear by default — pass { preserveVm: true } to keep them; clearing bindings does not delete @pN pages; work resumes immediately on the lighter branch) — do not defer into host compaction.");
    expect(redHit!.text).not.toContain("left, nearing window limit");
    expect(redHit!.text).not.toContain("84%");

    // Consecutive steps still at >=84% keep firing HARD REDLINE (anti-amnesia)
    appendStep(smRed, 2, { desc: "after redline 1", resultText: "ok", usage: { input: 170_000, output: 500, totalTokens: 170_500 } });
    const redHit2 = evaluateMidTurnViewport(smRed.getBranch(), smRed.getEntries(), smRed.getSessionId(), 200_000, redHit!.staged);
    expect(redHit2).not.toBeNull();
    expect(redHit2!.reason).toBe("redline");
    expect(redHit2!.text).toContain("HARD REDLINE");

    appendStep(smRed, 3, { desc: "after redline 2", resultText: "ok", usage: { input: 171_000, output: 500, totalTokens: 171_500 } });
    const redHit3 = evaluateMidTurnViewport(smRed.getBranch(), smRed.getEntries(), smRed.getSessionId(), 200_000, redHit2!.staged);
    expect(redHit3).not.toBeNull();
    expect(redHit3!.reason).toBe("redline");

    // Once a graft drops context below redline, normal 4-step floor resumes
    smRed.branchWithSummary(null, "<!-- ACM-GRAFT -->\ncompacted", {
      kind: "acm_graft",
      version: 1,
      preserveVm: true,
      target: "root",
      targetId: null,
      origin: null,
      blocks: [{ kind: "synthesis", text: "compacted" }],
    }, true);
    appendStep(smRed, 4, { desc: "post graft 1", resultText: "ok", usage: { input: 20_000, output: 300, totalTokens: 20_300 } });
    expect(evaluateMidTurnViewport(smRed.getBranch(), smRed.getEntries(), smRed.getSessionId(), 200_000, redHit3!.staged)).toBeNull();

    // D. Post-graft branch without an active user entry still emits the neutral terrain mirror cleanly
    const smPostGraft = createFakeSession("sess-mid-postgraft");
    smPostGraft.branchWithSummary(null, "<!-- ACM-GRAFT -->\nsettled", {
      kind: "acm_graft",
      version: 1,
      preserveVm: true,
      target: "root",
      targetId: null,
      origin: null,
      blocks: [{ kind: "synthesis", text: "settled" }],
    }, true);
    for (let s = 1; s <= 4; s++) {
      appendStep(smPostGraft, s, { desc: `pg ${s}`, resultText: "p".repeat(100_000) });
    }
    const pgHit = evaluateMidTurnViewport(smPostGraft.getBranch(), smPostGraft.getEntries(), smPostGraft.getSessionId(), 1_000_000, undefined);
    expect(pgHit).not.toBeNull();
    expect(pgHit!.text).not.toContain("Fog carries no felt signal");
    expect(pgHit!.text).not.toContain("current_user");
  });

  test("19. Panoramic audit (coords/read primitives): skips superseded compactions, keeps edited toolCall arg weights, excludes !! bash tokens, resolves /fork graft targets & post-compaction lastGraftOrigin", async () => {
    const h = createHarness();
    const callTool = (name: string, params: Record<string, unknown>, ctx: any) =>
      h.tools.get(name)!.execute(`tc-${name}`, params, undefined, undefined, ctx);

    // A. Overlapping compactions: superseded compaction inside kept range is excluded from tree & path
    const smComp = createFakeSession("sess-p1-comp");
    const u1 = smComp.append({ type: "message", message: { role: "user", content: "turn one" } } as any);
    const a1 = smComp.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "ans one" }] } } as any);
    const c1 = smComp.append({ type: "compaction", summary: "OLD_COMPACT_SUMMARY " + "x".repeat(400), firstKeptEntryId: u1.id } as any);
    smComp.append({ type: "message", message: { role: "user", content: "turn two" } } as any);
    const c2 = smComp.append({ type: "compaction", summary: "NEW_COMPACT_SUMMARY", firstKeptEntryId: a1.id } as any);
    smComp.append({ type: "message", message: { role: "user", content: "turn three" } } as any);
    const pathNodes = (await callTool("acm_path", { view: "nodes" }, { sessionManager: smComp })).structuredContent;
    const pathTurns = (await callTool("acm_path", { view: "turns" }, { sessionManager: smComp })).structuredContent;
    const c1Ref = `L${smComp.getEntries().findIndex((e) => e.id === c1.id) + 2}`;
    const c2Ref = `L${smComp.getEntries().findIndex((e) => e.id === c2.id) + 2}`;
    expect(pathNodes.nodes.some((it: any) => it.ref === c2Ref)).toBe(true);
    expect(pathNodes.nodes.some((it: any) => it.ref === c1Ref)).toBe(false);
    expect(pathTurns.turns.some((t: any) => t.startRef === c1Ref)).toBe(false);

    // B. !! bashExecution (excludeFromContext) stays visible in path/tree but contributes 0 model tokens
    const smBash = createFakeSession("sess-p1-bash");
    smBash.append({ type: "message", message: { role: "user", content: "run shell" } } as any);
    const baseTree = (await callTool("acm_tree", {}, { sessionManager: smBash })).structuredContent;
    const baseTok = baseTree.branches[0].tokens;
    smBash.append({
      type: "message",
      message: { role: "bashExecution", command: "printf ok", output: "b".repeat(4096), excludeFromContext: true },
    } as any);
    const afterExclTree = (await callTool("acm_tree", {}, { sessionManager: smBash })).structuredContent;
    const afterExclPath = (await callTool("acm_path", { view: "turns" }, { sessionManager: smBash })).structuredContent;
    expect(afterExclTree.branches[0].tokens).toBe(baseTok);
    expect(afterExclPath.totalTokens).toBe(baseTok);
    smBash.append({
      type: "message",
      message: { role: "bashExecution", command: "printf ok", output: "b".repeat(4096), excludeFromContext: false },
    } as any);
    const afterInclTree = (await callTool("acm_tree", {}, { sessionManager: smBash })).structuredContent;
    expect(afterInclTree.branches[0].tokens).toBeGreaterThan(baseTok + 900);

    // C. context_edit replacing assistant narration while keeping toolCall arguments preserves argument token weight
    const smEdit = createFakeSession("sess-p1-edit");
    smEdit.append({ type: "message", message: { role: "user", content: "edit toolcall" } } as any);
    const longCode = "const x = 1;\n".repeat(400);
    const asstEdit = smEdit.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Original narration" },
          { type: "toolCall", id: "tc-edit", name: "codemode", arguments: { description: "Private export", code: longCode } },
        ],
      },
    } as any);
    const beforeTok = (await callTool("acm_path", { view: "nodes" }, { sessionManager: smEdit })).structuredContent.nodes[1].tokens;
    smEdit.append({
      type: "context_edit",
      targetId: asstEdit.id,
      replacement: {
        role: "assistant",
        content: [
          { type: "text", text: "Short" },
          { type: "toolCall", id: "tc-edit", name: "codemode", arguments: { description: "Public export", code: longCode } },
        ],
      },
    } as any);
    const afterNode = (await callTool("acm_path", { view: "nodes" }, { sessionManager: smEdit })).structuredContent.nodes[1];
    expect(afterNode.preview).toContain("Short");
    expect(afterNode.tokens).toBeGreaterThan(1000);
    expect(Math.abs(beforeTok - afterNode.tokens)).toBeLessThan(50);

    // D. /fork renumbered lines: numeric graft.target resolves via targetId across tree/path; missing anchor marked "(missing)"
    const smFork = createFakeSession("sess-p1-fork");
    const anchor = smFork.append({ type: "message", message: { role: "user", content: "retained anchor" } } as any);
    smFork.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "after anchor" }] } } as any);
    // Simulate a forked branch_summary whose persisted target string was L8 before sibling lines were stripped, while anchor is now L2
    smFork.branchWithSummary(
      anchor.id,
      "grafted",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: true,
        target: "L8",
        targetId: anchor.id,
        origin: null,
        blocks: [{ kind: "synthesis", text: "carried" }],
      },
      true,
    );
    const forkTree = (await callTool("acm_tree", {}, { sessionManager: smFork })).structuredContent;
    const forkNodes = (await callTool("acm_path", { view: "nodes" }, { sessionManager: smFork })).structuredContent;
    const forkTurns = (await callTool("acm_path", { view: "turns" }, { sessionManager: smFork })).structuredContent;
    const curBranch = forkTree.branches.find((b: any) => b.active);
    expect(curBranch.lastGraftTarget).toBe("L2");
    expect(forkNodes.nodes.find((it: any) => it.graft)?.graft.target).toBe("L2");
    expect(forkTurns.turns.find((t: any) => t.graft)?.graft.target).toBe("L2");

    // E. Post-graft compaction keeps still-valid lastGraftOrigin on acm_tree; redacting origin omits it without falling back
    const smOrig = createFakeSession("sess-p1-orig");
    const ou1 = smOrig.append({ type: "message", message: { role: "user", content: "start" } } as any);
    const oa1 = smOrig.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "branch a" }] } } as any);
    const origLine = smOrig.getEntries().findIndex((e) => e.id === oa1.id) + 2;
    smOrig.branchWithSummary(
      ou1.id,
      "graft 1",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: true,
        target: `L${smOrig.getEntries().findIndex((e) => e.id === ou1.id) + 2}`,
        targetId: ou1.id,
        origin: { sessionId: smOrig.getSessionId(), entryId: oa1.id, line: origLine },
        blocks: [{ kind: "synthesis", text: "from branch a" }],
      },
      true,
    );
    const keptPost = smOrig.append({ type: "message", message: { role: "user", content: "post graft work" } } as any);
    smOrig.append({ type: "compaction", summary: "compacted after graft", firstKeptEntryId: keptPost.id } as any);
    const origTree = (await callTool("acm_tree", {}, { sessionManager: smOrig })).structuredContent;
    expect(origTree.branches.find((b: any) => b.active).lastGraftOrigin).toBe(`L${origLine}`);
  });

  test("20. Panoramic audit (graft/projection/turn_end): preserves turn_end redaction drafts, enforces source-path range redaction, and budgets payload under target view", async () => {
    const h = createHarness();

    // A. Same-turn context_edit(null) hiding an exposed graft ref cancels graft so host keeps redaction
    const smTurn = createFakeSession("sess-p2-turn");
    const uSecret = smTurn.append({ type: "message", message: { role: "user", content: "SECRET_TOKEN_XYZ" } } as any);
    const aCall = smTurn.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g1", name: "acm_graft", arguments: {} }] },
    } as any);
    const rCall = await h.tools.get("acm_graft")!.execute(
      "tc-g1",
      { to: "root", headline: "test branch", payload: [{ ref: "current_user" }] },
      undefined,
      undefined,
      { sessionManager: smTurn },
    );
    expect(rCall.isError).toBeUndefined();
    const entriesBefore = smTurn.getEntries().length;
    const turnRes = await h.emit(
      "turn_end",
      {
        outcome: "completed",
        messageEntryId: aCall.id,
        toolResults: [{ isError: false }],
        entries: [{ type: "context_edit", targetId: uSecret.id, replacement: null }],
      },
      { sessionManager: smTurn },
    );
    expect(turnRes).toBeUndefined();
    expect(smTurn.getEntries().length).toBe(entriesBefore);

    // B. Cross-sibling verbatim_range filters out entries redacted on the source (end) branch
    const smArch = createFakeSession("sess-p2-arch");
    const shared1 = smArch.append({ type: "message", message: { role: "user", content: "shared start" } } as any);
    const shared2 = smArch.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "shared secret" }] } } as any);
    smArch.append({ type: "context_edit", targetId: shared2.id, replacement: null } as any);
    const branchAEnd = smArch.append({ type: "message", message: { role: "user", content: "branch A end" } } as any);
    // Switch to sibling branch B forked from shared2 (does NOT inherit branch A's context_edit)
    smArch.leafId = shared2.id;
    smArch.append({ type: "message", message: { role: "user", content: "branch B ask" } } as any);
    const bAsst = smArch.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g2", name: "acm_graft", arguments: {} }] },
    } as any);
    const sLine = `L${smArch.getEntries().findIndex((e) => e.id === shared1.id) + 2}`;
    const eLine = `L${smArch.getEntries().findIndex((e) => e.id === branchAEnd.id) + 2}`;
    const idxB = buildSessionIndex(smArch.getEntries(), smArch.getSessionId(), smArch.getBranch());
    const prepArch = prepareGraft(idxB, smArch.getBranch(), "root", "test branch", [{ range: [sLine, eLine] }], undefined, {
      activeBatchEntryId: bAsst.id,
    });
    expect(prepArch.ok).toBe(true);
    if (prepArch.ok) {
      const blk = prepArch.prepared.blocks[0];
      expect(blk?.kind).toBe("verbatim_range");
      if (blk?.kind === "verbatim_range") {
        expect(blk.refs.some((r) => r.entryId === shared2.id)).toBe(false);
        expect(blk.refs.some((r) => r.entryId === shared1.id)).toBe(true);
        expect(blk.refs.some((r) => r.entryId === branchAEnd.id)).toBe(true);
      }
    }

    // C. Payload budget evaluates under targetIndex: node shortened by departure-branch edit restores full size at earlier target
    const smBud = createFakeSession("sess-p2-bud");
    const bigNode = smBud.append({ type: "message", message: { role: "user", content: "H".repeat(40_000) } } as any);
    smBud.append({ type: "context_edit", targetId: bigNode.id, replacement: { role: "user", content: "short" } } as any);
    smBud.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g3", name: "acm_graft", arguments: {} }] },
    } as any);
    const bigLine = `L${smBud.getEntries().findIndex((e) => e.id === bigNode.id) + 2}`;
    // Graft to bigNode itself (before the departure-branch edit): ancestry alone (~10k) fits 92% of 16k (14.7k),
    // so only evaluating payload under targetIndex (~10k restored, total ~20k) triggers BUDGET_EXCEEDED.
    const budRes = await h.tools.get("acm_graft")!.execute(
      "tc-g3",
      { to: bigLine, headline: "test branch", payload: [{ ref: bigLine }] },
      undefined,
      undefined,
      { sessionManager: smBud, model: { contextWindow: 16_000 } },
    );
    expect(budRes.isError).toBe(true);
    expect(budRes.details.code).toBe("BUDGET_EXCEEDED");
  });

  test("21. Panoramic audit (telemetry/viewports): skips aborted replies, splits physical provider switches, uses host getContextUsage window, and computes checkpoint net growth without cross-regime jumps", async () => {
    const h = createHarness();

    // A. Aborted assistant partial text is not replayed by Pi and must not inflate viewport trailing tokens
    const smAbort = createFakeSession("sess-p3-abort");
    smAbort.append({ type: "message", message: { role: "user", content: "start work" } } as any);
    smAbort.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-a1", name: "codemode", arguments: { description: "check" } }],
        usage: { input: 1_500, output: 200, totalTokens: 1_700 },
      },
    } as any);
    smAbort.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-a1", toolName: "codemode", content: [{ type: "text", text: "ok" }] } } as any);
    smAbort.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "aborted",
        content: [{ type: "text", text: "P".repeat(16_000) }],
        usage: { input: 0, output: 0, totalTokens: 0 },
      },
    } as any);
    smAbort.append({ type: "message", message: { role: "user", content: "try again" } } as any);
    const abortView = buildTurnViewport(smAbort.getBranch(), smAbort.getEntries(), smAbort.getSessionId(), 100_000);
    expect(abortView).toContain("branch: ~2k tokens");

    // B. Virtual model stable selection switching physical provider starts a fresh calibration & step segment
    const smPhys = createFakeSession("sess-p3-phys");
    smPhys.append({ type: "model_change", provider: "virtual", modelId: "router-1" } as any);
    smPhys.append({ type: "message", message: { role: "user", content: "loop" } } as any);
    for (let s = 1; s <= 9; s++) {
      smPhys.append({
        type: "message",
        message: {
          role: "assistant",
          provider: "provA",
          model: "modA",
          content: [{ type: "toolCall", id: `pa-${s}`, name: "codemode", arguments: { description: `s${s}` } }],
          usage: { input: 10_000 + s * 2_000, output: 500, totalTokens: 10_500 + s * 2_000 },
        },
      } as any);
      smPhys.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `pa-${s}`, toolName: "codemode", content: [{ type: "text", text: "x".repeat(4_000) }] },
      } as any);
    }
    // 10th step switches physical provider to provB -> resets step count to 1 and liveScale to 1 (no 10-step trigger)
    smPhys.append({
      type: "message",
      message: {
        role: "assistant",
        provider: "provB",
        model: "modB",
        content: [{ type: "toolCall", id: "pb-1", name: "codemode", arguments: { description: "after switch" } }],
        usage: { input: 30_000, output: 200, totalTokens: 30_200 },
      },
    } as any);
    smPhys.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "pb-1", toolName: "codemode", content: [{ type: "text", text: "ok" }] },
    } as any);
    const calPhys = computeBranchCalibration(
      buildSessionIndex(smPhys.getEntries(), smPhys.getSessionId(), smPhys.getBranch()),
      smPhys.getBranch(),
    );
    expect(calPhys.liveScale).toBe(1);
    expect(evaluateMidTurnViewport(smPhys.getBranch(), smPhys.getEntries(), smPhys.getSessionId(), 1_000_000, undefined)).toBeNull();

    // C. context_with_system uses ctx.getContextUsage().contextWindow so virtual 1M selection routed to 10k model flags HARD REDLINE
    const smVirt = createFakeSession("sess-p3-virt");
    smVirt.append({ type: "message", message: { role: "user", content: "small physical window" } } as any);
    smVirt.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tv-1", name: "codemode", arguments: { description: "work" } }],
        usage: { input: 8_700, output: 200, totalTokens: 8_900 },
      },
    } as any);
    smVirt.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tv-1", toolName: "codemode", content: [{ type: "text", text: "done" }] },
    } as any);
    const virtRes = await h.emit(
      "context_with_system",
      {
        messages: [
          { role: "user", content: "small physical window" },
          { role: "toolResult", toolCallId: "tv-1", toolName: "codemode", content: [{ type: "text", text: "done" }] },
        ],
      },
      {
        sessionManager: smVirt,
        model: { contextWindow: 1_000_000 },
        getContextUsage: () => ({ tokens: 8_900, contextWindow: 10_000, percent: 89 }),
      },
    );
    expect(virtRes?.messages).toBeDefined();
    expect(JSON.stringify(virtRes.messages[1])).toContain("HARD REDLINE");

    // D. Mid-turn checkpoint delta ignores newly recovered static overhead when usage resumes after an estimated-only view
    const smJump = createFakeSession("sess-p3-jump");
    smJump.append({ type: "message", message: { role: "user", content: "resume usage" } } as any);
    for (let s = 1; s <= 4; s++) {
      smJump.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: `tj-${s}`, name: "codemode", arguments: { description: `s${s}` } }] },
      } as any);
      smJump.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `tj-${s}`, toolName: "codemode", content: [{ type: "text", text: "a".repeat(25_000) }] },
      } as any);
    }
    // Step 4 fires with estimated tokens (~25k >= 20k step on 100k window)
    const firstHit = evaluateMidTurnViewport(smJump.getBranch(), smJump.getEntries(), smJump.getSessionId(), 100_000, undefined);
    expect(firstHit).not.toBeNull();
    // Steps 5..8 add tiny content (~400 tokens total) while provider starts reporting 30k static system/tools overhead
    for (let s = 5; s <= 8; s++) {
      smJump.append({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: `tj-${s}`, name: "codemode", arguments: { description: `s${s}` } }],
          usage: { input: 55_000 + s * 100, output: 50, totalTokens: 55_050 + s * 100 },
        },
      } as any);
      smJump.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `tj-${s}`, toolName: "codemode", content: [{ type: "text", text: "tiny" }] },
      } as any);
    }
    // Total is ~56k (> 48% fog only if fogEmitted false, so keep window 200k so fog=96k, step=24k)
    const secondHit = evaluateMidTurnViewport(smJump.getBranch(), smJump.getEntries(), smJump.getSessionId(), 200_000, firstHit!.staged);
    expect(secondHit).toBeNull();
  });

  test("22. Panoramic audit (blind-spot INC1/A20): edited assistant removing toolCalls updates turns.toolCalls, allows post-edit graft targets, and records accurate origin", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-inc1");
    sm.append({ type: "message", message: { role: "user", content: "run two tools" } } as any);
    const asst = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-rm-1", name: "read", arguments: { path: "a" } },
          { type: "toolCall", id: "tc-rm-2", name: "read", arguments: { path: "b" } },
        ],
      },
    } as any);
    const r1 = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-rm-1", toolName: "read", content: [{ type: "text", text: "r1" }] },
    } as any);
    const r2 = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-rm-2", toolName: "read", content: [{ type: "text", text: "r2" }] },
    } as any);
    // Replace assistant with plain text and hide its toolResults (valid Pi context_edit pair)
    sm.append({ type: "context_edit", targetId: asst.id, replacement: { role: "assistant", content: [{ type: "text", text: "Summarized away" }] } } as any);
    sm.append({ type: "context_edit", targetId: r1.id, replacement: null } as any);
    sm.append({ type: "context_edit", targetId: r2.id, replacement: null } as any);
    const postUser = sm.append({ type: "message", message: { role: "user", content: "post-edit question" } } as any);

    // 1. turns view reports 0 effective toolCalls on the edited turn
    const turnsRes = (await h.tools.get("acm_path")!.execute("tc-turns", { view: "turns" }, undefined, undefined, { sessionManager: sm }))
      .structuredContent;
    expect(turnsRes.turns[0].toolCalls).toBe(0);

    // 2. Post-edit user node is a safe numeric graft target and nearest safe origin stays after the edit
    const postLine = `L${sm.getEntries().findIndex((e) => e.id === postUser.id) + 2}`;
    const graftAsst = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g-inc1", name: "acm_graft", arguments: {} }] },
    } as any);
    const graftRes = await h.tools.get("acm_graft")!.execute(
      "tc-g-inc1",
      { to: postLine, headline: "test branch", payload: "resume here" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(graftRes.isError).toBeUndefined();

    // 3. Committing a root graft records the post-edit departure position (not pre-edit) as origin
    const graftTr = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-g-inc1", toolName: "acm_graft", content: [{ type: "text", text: "staged" }] },
    } as any);
    await h.emit(
      "turn_end",
      { outcome: "completed", messageEntryId: graftAsst.id, toolResults: [{ isError: false }], entries: [] },
      { sessionManager: sm },
    );
    const treeRes = (await h.tools.get("acm_tree")!.execute("tc-tree", {}, undefined, undefined, { sessionManager: sm })).structuredContent;
    const activeBranchInfo = treeRes.branches.find((b: any) => b.active);
    const trLine = `L${sm.getEntries().findIndex((e) => e.id === graftTr.id) + 2}`;
    expect(activeBranchInfo.lastGraftOrigin).toBe(trLine);
  });

  test("23. Round-2 A12: ancestor acm_graft summary is priced by projected content (not raw unprojected toolCall args)", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-r2-a12");
    sm.append({ type: "message", message: { role: "user", content: "write long file" } } as any);
    const writeAsst = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-w1",
            name: "codemode",
            arguments: { description: "write spec", code: "x".repeat(40_000) },
          },
        ],
      },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-w1", toolName: "codemode", content: [{ type: "text", text: "wrote file" }] },
    } as any);
    // Graft carrying writeAsst into a new branch: projection only includes "[toolCall: codemode (write spec)]", NOT the 40k code arg.
    const priorGraftId = sm.branchWithSummary(
      null,
      "prior graft",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: true,
        target: "root",
        targetId: null,
        origin: null,
        blocks: [{ kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: writeAsst.id, line: 3 } }],
      },
      true,
    );
    const followSpec = sm.append({ type: "message", message: { role: "user", content: "follow-on spec" } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g-a12", name: "acm_graft", arguments: {} }] },
    } as any);
    const priorGraftLine = `L${sm.getEntries().findIndex((e) => e.id === priorGraftId) + 2}`;
    const specLine = `L${sm.getEntries().findIndex((e) => e.id === followSpec.id) + 2}`;
    // Under a 6k window (92% = 5520), charging the unprojected 40k (~10k tokens) toolCall arg would reject with BUDGET_EXCEEDED;
    // pricing by projected content (~100 tokens) allows the follow-on graft cleanly.
    const res = await h.tools.get("acm_graft")!.execute(
      "tc-g-a12",
      { to: priorGraftLine, headline: "test branch", payload: [{ ref: specLine }] },
      undefined,
      undefined,
      { sessionManager: sm, model: { contextWindow: 6_000 } },
    );
    expect(res.isError).toBeUndefined();
  });

  test("24. repeated mid-turn grafts resolve current_user and before_current_turn through acm_graft branch_summary", () => {
    // Case A: 2nd mid-turn graft after graft("root", [..., { ref: "current_user" }])
    const sm = createFakeSession("sess-repeat-graft");
    const setup = sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    const oldUser = sm.append({ type: "message", message: { role: "user", content: "turn 1 standing rule" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "noted" }] } } as any);
    const curUser = sm.append({ type: "message", message: { role: "user", content: "turn 2 read 10 files" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "batch 1 done" }] } } as any);

    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const oldUserLine = idx1.lineById.get(oldUser.id)!;
    const curUserLine = idx1.lineById.get(curUser.id)!;

    // 1st graft onto root carries curUser first AND oldUser second (reverse order to verify max-line wins)
    const g1Id = sm.branchWithSummary(
      setup.id,
      "graft 1",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: true,
        target: "root",
        targetId: setup.id,
        origin: null,
        blocks: [
          { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: curUser.id, line: curUserLine } },
          { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: oldUser.id, line: oldUserLine } },
          { kind: "synthesis", text: "batch 1 findings" },
        ],
      },
      true,
    );
    const midAsst = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "batch 2 done" }] } } as any);

    const idx2 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const prep2 = prepareGraft(idx2, sm.getBranch(), "before_current_turn", "test branch", [
      { text: "batch 1+2 findings", refs: ["current_user"] },
      { ref: "current_user" },
      { range: ["current_user", "leaf"] },
    ]);
    expect(prep2.ok).toBe(true);
    if (prep2.ok) {
      // Linear-chain fix: post-graft continuation with no new literal user turn anchors on g1 instead of collapsing to root.
      const g1Line = idx2.lineById.get(g1Id)!;
      expect(prep2.prepared.targetId).toBe(g1Id);
      expect(prep2.prepared.targetDisplay).toBe(`L${g1Line}`);
      const synthBlock = prep2.prepared.blocks[0]!;
      expect(synthBlock.kind === "synthesis" && synthBlock.refs?.[0]?.entryId).toBe(curUser.id);
      const verbBlock = prep2.prepared.blocks[1]!;
      expect(verbBlock.kind === "verbatim" && verbBlock.ref.entryId).toBe(curUser.id);
      const rangeBlock = prep2.prepared.blocks[2]!;
      expect(rangeBlock.kind === "verbatim_range" && rangeBlock.start.entryId).toBe(g1Id);
      expect(rangeBlock.kind === "verbatim_range" && rangeBlock.end.entryId).toBe(midAsst.id);
    }

    // Case B: 2nd mid-turn graft after grafting onto prior turn's safe node (oldUser sits before oldAsst on active branch)
    const smB = createFakeSession("sess-repeat-nonroot");
    smB.append({ type: "message", message: { role: "user", content: "turn 1 prompt" } } as any);
    const t1Asst = smB.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "turn 1 answer" }] } } as any);
    const t2User = smB.append({ type: "message", message: { role: "user", content: "turn 2 prompt" } } as any);
    const idxB1 = buildSessionIndex(smB.getEntries(), smB.getSessionId(), smB.getBranch());
    const t2UserLine = idxB1.lineById.get(t2User.id)!;
    const t1AsstLine = idxB1.lineById.get(t1Asst.id)!;

    // 1st graft lands on t1Asst carrying t2User
    const gB1 = smB.branchWithSummary(
      t1Asst.id,
      "graft onto t1Asst",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: true,
        target: `L${t1AsstLine}`,
        targetId: t1Asst.id,
        origin: null,
        blocks: [{ kind: "verbatim", ref: { sessionId: smB.getSessionId(), entryId: t2User.id, line: t2UserLine } }],
      },
      true,
    );
    smB.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "scouting" }] } } as any);

    // Nested 3rd-level branch_summary referencing gB1 verbatim
    const idxB2 = buildSessionIndex(smB.getEntries(), smB.getSessionId(), smB.getBranch());
    const gB1Line = idxB2.lineById.get(gB1)!;
    const gB2 = smB.branchWithSummary(
      t1Asst.id,
      "nested graft",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: true,
        target: `L${t1AsstLine}`,
        targetId: t1Asst.id,
        origin: null,
        blocks: [{ kind: "verbatim", ref: { sessionId: smB.getSessionId(), entryId: gB1, line: gB1Line } }],
      },
      true,
    );
    smB.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "more scouting" }] } } as any);

    const idxB3 = buildSessionIndex(smB.getEntries(), smB.getSessionId(), smB.getBranch());
    const gB2Line = idxB3.lineById.get(gB2)!;
    const prepB = prepareGraft(idxB3, smB.getBranch(), "before_current_turn", "test branch", [{ ref: "current_user" }]);
    expect(prepB.ok).toBe(true);
    if (prepB.ok) {
      expect(prepB.prepared.targetId).toBe(gB2);
      expect(prepB.prepared.targetDisplay).toBe(`L${gB2Line}`);
      expect(prepB.prepared.blocks[0]?.kind === "verbatim" && prepB.prepared.blocks[0].ref.entryId).toBe(t2User.id);
    }

    // Case C: Redacted carried user must NOT be resurrected via current_user
    const smC = createFakeSession("sess-redacted-carried-user");
    const cSetup = smC.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    const cUser = smC.append({ type: "message", message: { role: "user", content: "secret prompt" } } as any);
    const idxC1 = buildSessionIndex(smC.getEntries(), smC.getSessionId(), smC.getBranch());
    smC.branchWithSummary(
      cSetup.id,
      "graft carrying secret",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: true,
        target: "root",
        targetId: cSetup.id,
        origin: null,
        blocks: [{ kind: "verbatim", ref: { sessionId: smC.getSessionId(), entryId: cUser.id, line: idxC1.lineById.get(cUser.id)! } }],
      },
      true,
    );
    smC.append({ type: "context_edit", targetId: cUser.id, replacement: null } as any);
    const idxC2 = buildSessionIndex(smC.getEntries(), smC.getSessionId(), smC.getBranch());
    const prepC = prepareGraft(idxC2, smC.getBranch(), "root", "test branch", [{ ref: "current_user" }]);
    expect(prepC.ok).toBe(false);
    if (!prepC.ok) expect(prepC.code).toBe("REF_NOT_FOUND");

    // Case D: L1/L0 invalid ref/target gives clear header hint (L2+)
    const prepL1Ref = prepareGraft(idx2, sm.getBranch(), "root", "test branch", [{ text: "x", refs: ["L1"] }]);
    expect(prepL1Ref.ok).toBe(false);
    if (!prepL1Ref.ok) {
      expect(prepL1Ref.code).toBe("INVALID_REFS");
      expect(prepL1Ref.message).toContain("L1");
      expect(prepL1Ref.message).toContain("L2");
      expect(prepL1Ref.message).toContain("acm.path()");
    }
    const prepL1Target = prepareGraft(idx2, sm.getBranch(), "L1", "test branch", "summary");
    expect(prepL1Target.ok).toBe(false);
    if (!prepL1Target.ok) {
      expect(prepL1Target.code).toBe("INVALID_TARGET");
      expect(prepL1Target.message).toContain("L2");
    }
  });

  test("25. End-to-end barrier continuation with pi-codemode: mid-cell clean scope, post-barrier output/effects/pages commit, error isolation, preserveVm opt-in, and failed-barrier abort", async () => {
    const { createPiCodemodeExtension } = await loadSiblingPiCodemode();
    const dir = mkdtempSync(join(tmpdir(), "acm-barrier-e2e-"));
    const sm = createFakeSession("sess-barrier-e2e");
    const tools = new Map<string, any>();
    const handlers = new Map<string, Array<(...args: any[]) => any>>();

    const pi: any = {
      registerTool: (def: any) => tools.set(def.name, def),
      on: (ev: string, fn: any) => {
        const list = handlers.get(ev) ?? [];
        list.push(fn);
        handlers.set(ev, list);
      },
      appendEntry: (customType: string, data: unknown) => sm.append({ type: "custom", customType, data } as any),
      sendMessage: () => {},
      getActiveTools: () => [...tools.keys()],
      getAllTools: () => [...tools.values()],
      setActiveTools: () => {},
    };

    const { controller } = createPiCodemodeExtension({
      settings: {
        codemode: {
          baseDir: join(dir, "cm"),
          jobRunDir: join(dir, "run"),
          toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS],
        },
      },
    })(pi);
    createAcmExtension({ disableTelemetry: true })(pi);

    const makeCtx = (): any => ({
      cwd: dir,
      model: { contextWindow: 1_000_000 },
      tools: [...tools.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
      sessionManager: sm,
      executeTool: async (name: string, args: unknown) => {
        const t = tools.get(name);
        if (!t) throw new Error(`Missing tool ${name}`);
        const res = await t.execute(currentToolCallId, args, undefined, undefined, makeCtx());
        return { result: res, isError: Boolean(res.isError) };
      },
    });

    let currentToolCallId = "";
    const runCodemodeTurn = async (callId: string, code: string) => {
      currentToolCallId = callId;
      const asst = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "codemode", arguments: { code } }] },
      } as any);
      const res = await tools.get("codemode").execute(callId, { code }, undefined, undefined, makeCtx());
      const tr = sm.append({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: callId,
          toolName: "codemode",
          content: res.content,
          details: res.details,
          isError: Boolean(res.isError),
        },
      } as any);
      for (const fn of handlers.get("turn_end") ?? []) {
        await fn(
          {
            type: "turn_end",
            messageEntryId: asst.id,
            toolResultEntryIds: [tr.id],
            toolResults: tr.type === "message" ? [tr.message] : [],
            outcome: "completed",
          },
          makeCtx(),
        );
      }
      return res;
    };

    try {
      sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
      sm.append({ type: "message", message: { role: "user", content: "Investigate then act in one cell" } } as any);

      // 0. Seed a prior-turn VM variable on the old branch
      const t0 = await runCodemodeTurn("b0", `const priorBranchVar = 999; return priorBranchVar;`);
      expect(t0.isError).toBe(false);

      // 1. Mid-cell barrier crossing (default preserveVm: false) with clean post-barrier scope (A4), post-barrier write, page.put, and return
      const t1 = await runCodemodeTurn(
        "b1",
        `const preCellLocal = 123;
         await page.put({ origin: "pre" }, "pre");
         await acm.graft("before_current_turn", "test branch", [{ ref: "current_user" }, { text: "Phase 1 done." }]);
         const postVar = "fresh-after-barrier";
         await write("post.txt", "hello-post");
         const postPage = await page.put({ origin: "post" }, "post");
         return {
           postVarsNow: vars().map((v) => v.name),
           priorType: typeof priorBranchVar,
           preLocalType: typeof preCellLocal,
           postVar,
           postPageRef: postPage.ref,
         };`,
      );
      expect(t1.isError).toBe(false);
      expect(t1.content[0].text).toContain("Graft staged -> root");
      expect(t1.details.postBarrier?.ok).toBe(true);
      expect(t1.details.postBarrier?.hasContent).toBe(true);

      const branch1 = sm.getBranch();
      expect(branch1.map((e) => e.type)).toEqual(["model_change", "branch_summary", "custom_message"]);
      const bs1 = branch1[1] as any;
      expect(bs1.details.preserveVm).toBe(false);
      expect(bs1.details.handedOffPageIds).toContain("p1");
      const postMsg1 = branch1[2] as any;
      expect(postMsg1.customType).toBe("acm:post_barrier");
      expect(postMsg1.content).toContain("[Post-barrier acm.graft output]");
      expect(postMsg1.content).toContain("fresh-after-barrier");
      expect(postMsg1.content).toContain('"postVarsNow": []');
      expect(postMsg1.content).toContain('"priorType": "undefined"');
      expect(postMsg1.content).toContain('"preLocalType": "undefined"');
      expect(postMsg1.details.ok).toBe(true);
      expect(postMsg1.details.pageIds).toContain("p2");
      expect(postMsg1.details.verifiedEffects?.writes?.some((w: any) => String(w.path).endsWith("post.txt"))).toBe(true);


      // acm_path (nodes & turns) exposes post-barrier effects and @p2
      const pathNodes = await tools.get("acm_path").execute("p-nodes", {}, undefined, undefined, makeCtx());
      const postNode = pathNodes.structuredContent.nodes.find((i: any) => i.role === "custom:acm:post_barrier");
      expect(postNode).toBeDefined();
      expect(postNode.pages).toContain("@p2");
      expect(postNode.effects?.writes?.some((w: any) => String(w.path).endsWith("post.txt"))).toBe(true);

      const pathTurns = await tools.get("acm_path").execute("p-turns", { view: "turns" }, undefined, undefined, makeCtx());
      expect(pathTurns.structuredContent.turns[0].pages).toContain("@p2");

      // Next turn: postVar survives on the new branch, priorBranchVar & preCellLocal stay gone, and BOTH @p1 & @p2 remain readable!
      const t2 = await runCodemodeTurn(
        "b2",
        `const a = await page("p1", { json: true });
         const b = await page("p2", { json: true });
         return { priorType: typeof priorBranchVar, preLocalType: typeof preCellLocal, postVar, a: a.json.origin, b: b.json.origin };`,
      );
      expect(t2.isError).toBe(false);
      expect(JSON.parse(t2.content[0].text)).toEqual({
        priorType: "undefined",
        preLocalType: "undefined",
        postVar: "fresh-after-barrier",
        a: "pre",
        b: "post",
      });

      // A17: hiding the sole post custom_message source via context_edit(null) must revoke live page.list() and page("p2")
      sm.append({ type: "context_edit", targetId: postMsg1.id, replacement: null } as any);
      const tA17 = await runCodemodeTurn(
        "b1_a17",
        `const listed = (await page.list()).map((p) => p.id);
         let errCode = null;
         try { await page("p2"); } catch (e) { errCode = e.code; }
         return { listed, errCode };`,
      );
      expect(tA17.isError).toBe(false);
      expect(tA17.content[0].text).toContain('"errCode": "ENOENT"');
      expect(tA17.content[0].text).not.toContain('"p2"');

      // 2. Post-barrier throw: outer codemode succeeds, graft STILL commits, post-barrier error committed as custom_message
      const t3 = await runCodemodeTurn(
        "b3",
        `await acm.graft("root", "test branch", [{ text: "Fresh start before risky post-barrier step." }]);
         await write("before-boom.txt", "saved");
         throw new Error("post-boom");`,
      );
      expect(t3.isError).toBe(false);
      const branch3 = sm.getBranch();
      expect(branch3.map((e) => e.type)).toEqual(["model_change", "branch_summary", "custom_message"]);
      const postErrMsg = branch3[2] as any;
      expect(postErrMsg.customType).toBe("acm:post_barrier");
      expect(postErrMsg.content).toContain("error (graft committed; post-barrier code failed)");
      expect(postErrMsg.content).toContain("post-boom");
      expect(postErrMsg.content).toContain("Effect ledger:");
      expect(postErrMsg.content).toContain("before-boom.txt");
      expect(postErrMsg.details.ok).toBe(false);

      // 3. Pure graft (no post-barrier content) appends NO acm:post_barrier message
      const t4 = await runCodemodeTurn("b4", `await acm.graft("root", "test branch", [{ text: "Quiet crossing" }]);`);
      expect(t4.isError).toBe(false);
      expect(sm.getBranch().map((e) => e.type)).toEqual(["model_change", "branch_summary"]);

      // 4. preserveVm: true keeps pre-barrier bindings alive both post-barrier and in next turn
      const t5 = await runCodemodeTurn(
        "b5",
        `const keepMe = 777;
         await acm.graft("root", "test branch", [{ text: "Carry VM forward" }], { preserveVm: true });
         const derived = keepMe + 1;
         return { keepMe, derived };`,
      );
      expect(t5.isError).toBe(false);
      const branch5 = sm.getBranch();
      expect(branch5.map((e) => e.type)).toEqual(["model_change", "branch_summary", "custom_message"]);
      expect((branch5[1] as any).details.preserveVm).toBe(true);
      expect((branch5[2] as any).content).toContain("778");

      const t6 = await runCodemodeTurn("b6", `return { keepMe, derived };`);
      expect(t6.isError).toBe(false);
      expect(JSON.parse(t6.content[0].text)).toEqual({ keepMe: 777, derived: 778 });

      // 5. Failed barrier aborts cell, throws, does NOT clear VM, does NOT commit graft
      const leafBeforeFail = sm.getLeafId();
      const t7 = await runCodemodeTurn(
        "b7",
        `await acm.graft("L999999", "test branch", [{ text: "bad target" }]);
         return "unreachable";`,
      );
      expect(t7.isError).toBe(true);
      expect(sm.getBranch().at(-1)?.type).toBe("message"); // toolResult on same branch, no branch_summary
      expect(sm.getBranch().some((e) => e.id === leafBeforeFail)).toBe(true);

      const t8 = await runCodemodeTurn("b8", `return keepMe;`);
      expect(t8.isError).toBe(false);
      expect(t8.content[0].text).toBe("777");

      // 6. Same-turn redaction draft hiding the barrier toolResult commits graft without re-publishing hidden postBarrier output (A18)
      currentToolCallId = "b9";
      const asstA18 = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "b9", name: "codemode", arguments: { code: "" } }] },
      } as any);
      const resA18 = await tools.get("codemode").execute(
        "b9",
        { code: `await acm.graft("root", "test branch", [{ text: "Redacted batch graft" }]); return "HIDDEN_POST_MARKER_99";` },
        undefined,
        undefined,
        makeCtx(),
      );
      expect(resA18.isError).toBe(false);
      expect(resA18.details.postBarrier?.text).toContain("HIDDEN_POST_MARKER_99");
      const trA18 = sm.append({
        type: "message",
        message: { role: "toolResult", toolCallId: "b9", toolName: "codemode", content: resA18.content, details: resA18.details, isError: false },
      } as any);
      for (const fn of handlers.get("turn_end") ?? []) {
        await fn(
          {
            type: "turn_end",
            messageEntryId: asstA18.id,
            toolResultEntryIds: [trA18.id],
            toolResults: trA18.type === "message" ? [trA18.message] : [],
            entries: [
              { type: "context_edit", targetId: asstA18.id, replacement: null },
              { type: "context_edit", targetId: trA18.id, replacement: null },
            ],
            outcome: "completed",
          },
          makeCtx(),
        );
      }
      const branchA18 = sm.getBranch();
      expect(branchA18.map((e) => e.type)).toEqual(["model_change", "branch_summary"]);
      expect(JSON.stringify(branchA18)).not.toContain("HIDDEN_POST_MARKER_99");
    } finally {
      await controller.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("26. acm.tree counts carried verbatim user turns and acm.path turns view surfaces carriedRefs & carriedUserRef across nested grafts and redactions", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const pi = createHarness();
    const ctx = { sessionManager: sm };

    const u1 = sm.appendMessage({ role: "user", content: "Original draft prompt for CSS HMR diagnostics", timestamp: 1 });
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Draft outline v1" }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 2,
    });
    const u2 = sm.appendMessage({ role: "user", content: "Second prompt in range", timestamp: 3 });
    const a2 = sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Second reply in range" }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 4,
    });

    const idx0 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u1Ref = `L${idx0.lineById.get(u1)!}`;
    const u2Ref = `L${idx0.lineById.get(u2)!}`;
    const a2Ref = `L${idx0.lineById.get(a2)!}`;

    // 1. Root graft carrying verbatim u1 + synthesis -> branch has userTurns=1, carriedUserTurns=1
    const prep1 = prepareGraft(idx0, sm.getBranch(), "root", "test branch", [{ text: "Carried summary" }, { ref: u1Ref }], 100_000);
    expect(prep1.ok).toBe(true);
    if (!prep1.ok) throw new Error(prep1.message);
    const g1Id = sm.branchWithSummary(
      null,
      "root graft 1",
      { kind: "acm_graft", version: 1, preserveVm: false, target: "root", targetId: null, origin: { sessionId: sm.getSessionId(), entryId: a2, line: idx0.lineById.get(a2)! }, blocks: prep1.prepared.blocks },
      true,
    );
    const g1Reply = sm.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "Completed CSS draft on grafted branch" }],
      api: "openai-responses",
      provider: "test",
      model: "test",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: 5,
    });

    const tree1 = (await pi.tools.get("acm_tree")!.execute("t26-tree1", {}, undefined, undefined, ctx)).structuredContent as any;
    const g1Branch = tree1.branches.find((b: any) => b.active);
    expect(g1Branch.userTurns).toBe(1);
    expect(g1Branch.carriedUserTurns).toBe(1);
    const origBranch = tree1.branches.find((b: any) => !b.active);
    expect(origBranch.userTurns).toBe(2);
    expect(origBranch.carriedUserTurns).toBeUndefined();

    const turns1 = (await pi.tools.get("acm_path")!.execute("t26-path1", { view: "turns" }, undefined, undefined, ctx)).structuredContent as any;
    expect(turns1.turns[0].kind).toBe("summary");
    expect(turns1.turns[0].graft.carriedRefs).toEqual([u1Ref]);
    expect(turns1.turns[0].graft.carriedUserRef).toBe(u1Ref);

    // 2. Nested graft carrying g1 + verbatim_range [u2..a2] -> resolves carriedUserRef across nested graft & range
    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const g1Ref = `L${idx1.lineById.get(g1Id)!}`;
    const prep2 = prepareGraft(
      idx1,
      sm.getBranch(),
      "root",
      "test branch",
      [{ ref: g1Ref }, { range: [u2Ref, a2Ref] }],
      100_000,
    );
    expect(prep2.ok).toBe(true);
    if (!prep2.ok) throw new Error(prep2.message);
    const g2Id = sm.branchWithSummary(
      null,
      "root graft 2",
      { kind: "acm_graft", version: 1, preserveVm: false, target: "root", targetId: null, origin: { sessionId: sm.getSessionId(), entryId: g1Reply, line: idx1.lineById.get(g1Reply)! }, blocks: prep2.prepared.blocks },
      true,
    );
    const turns2 = (await pi.tools.get("acm_path")!.execute("t26-path2", { view: "turns" }, undefined, undefined, ctx)).structuredContent as any;
    expect(turns2.turns[0].graft.carriedRefs).toEqual([g1Ref, `${u2Ref}..${a2Ref}`]);
    expect(turns2.turns[0].graft.carriedUserRef).toBe(u2Ref);
    const tree2 = (await pi.tools.get("acm_tree")!.execute("t26-tree2", {}, undefined, undefined, ctx)).structuredContent as any;
    const g2Branch = tree2.branches.find((b: any) => b.active);
    expect(g2Branch.userTurns).toBe(2);
    expect(g2Branch.carriedUserTurns).toBe(2);

    // 3. Adding a direct user turn increments userTurns without double-counting carriedUserTurns
    sm.appendMessage({ role: "user", content: "Follow-up direct turn", timestamp: 6 });
    const tree3 = (await pi.tools.get("acm_tree")!.execute("t26-tree3", {}, undefined, undefined, ctx)).structuredContent as any;
    const g2BranchAfterUser = tree3.branches.find((b: any) => b.active);
    expect(g2BranchAfterUser.userTurns).toBe(3);
    expect(g2BranchAfterUser.carriedUserTurns).toBe(2);

    // 4. Redacting u1 & u2 removes them from carriedUserTurns, carriedRefs, and carriedUserRef
    sm.branch(a2);
    sm.appendContextEdit(u1, null);
    sm.appendContextEdit(u2, null);
    sm.branch(g1Reply);

    const treeRed = (await pi.tools.get("acm_tree")!.execute("t26-tree-red", {}, undefined, undefined, ctx)).structuredContent as any;
    const g1Red = treeRed.branches.find((b: any) => b.active);
    expect(g1Red.userTurns).toBe(0);
    expect(g1Red.carriedUserTurns).toBeUndefined();

    const turnsRed = (await pi.tools.get("acm_path")!.execute("t26-path-red", { view: "turns" }, undefined, undefined, ctx)).structuredContent as any;
    expect(turnsRed.turns[0].graft.carriedRefs).toBeUndefined();
    expect(turnsRed.turns[0].graft.carriedUserRef).toBeUndefined();

    // And on g2 branch, range [u2..a2] shrinks to just [a2Ref] (u2 redacted)
    sm.branch(g2Id);
    const turnsG2Red = (await pi.tools.get("acm_path")!.execute("t26-path-g2red", { view: "turns" }, undefined, undefined, ctx)).structuredContent as any;
    expect(turnsG2Red.turns[0].graft.carriedRefs).toEqual([g1Ref, a2Ref]);
    expect(turnsG2Red.turns[0].graft.carriedUserRef).toBeUndefined();
  });

  test("27. acm_search skips the currently executing assistant toolCall entry (direct and nested codemode) while preserving prior hits", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const pi = createHarness();
    const ctx = { sessionManager: sm };

    const asstBase = {
      api: "openai-responses" as const,
      provider: "test",
      model: "test",
      usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop" as const,
    };

    // Earlier turn with a real historical hit
    const u1 = sm.appendMessage({ role: "user", content: "Old mention of SELF_MATCH_NEEDLE_77", timestamp: 1 });
    sm.appendMessage({
      role: "assistant",
      ...asstBase,
      content: [{ type: "text", text: "Acknowledged SELF_MATCH_NEEDLE_77" }],
      timestamp: 2,
    });

    // Current in-flight assistant turn invoking acm_search directly (with assistant prose mentioning the needle)
    const directCallId = "tc-direct-search";
    const aDirect = sm.appendMessage({
      role: "assistant",
      ...asstBase,
      stopReason: "toolUse",
      content: [
        { type: "text", text: "Searching for SELF_MATCH_NEEDLE_77 in earlier turns" },
        { type: "toolCall", id: directCallId, name: "acm_search", arguments: { pattern: "SELF_MATCH_NEEDLE_77" } },
      ],
      timestamp: 3,
    });
    const resDirect = (await pi.tools.get("acm_search")!.execute(
      directCallId,
      { pattern: "SELF_MATCH_NEEDLE_77", scope: "all" },
      undefined,
      undefined,
      ctx,
    )).structuredContent as any;
    const directRefs = resDirect.matches.map((h: any) => h.ref);
    const aDirectLine = `L${sm.getEntries().findIndex((e) => e.id === aDirect) + 2}`;
    expect(directRefs).not.toContain(aDirectLine);
    expect(resDirect.count).toBe(2);

    // Finish direct call and start a new in-flight codemode batch whose description mentions the needle (reproduces E2E L580)
    sm.appendMessage({
      role: "toolResult",
      toolCallId: directCallId,
      toolName: "acm_search",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 4,
    });
    const outerCmId = "tc-cm-outer";
    const aCm = sm.appendMessage({
      role: "assistant",
      ...asstBase,
      stopReason: "toolUse",
      content: [
        {
          type: "toolCall",
          id: outerCmId,
          name: "codemode",
          arguments: {
            description: "Search branches for ONLY_IN_CURRENT_QUERY_99",
            code: 'return await acm.search("ONLY_IN_CURRENT_QUERY_99");',
          },
        },
      ],
      timestamp: 5,
    });
    const resNested = (await pi.tools.get("acm_search")!.execute(
      `${outerCmId}/1`,
      { pattern: "ONLY_IN_CURRENT_QUERY_99", scope: "all" },
      undefined,
      undefined,
      ctx,
    )).structuredContent as any;
    expect(resNested.count).toBe(0);
    const aCmLine = `L${sm.getEntries().findIndex((e) => e.id === aCm) + 2}`;
    expect(resNested.matches.map((h: any) => h.ref)).not.toContain(aCmLine);
    expect(u1).toBeTruthy();
  });

  test("28. collectDepartedPageIds hands off only pages produced directly on the departed branch (single-hop, no snowballing across grafts)", async () => {
    const sm = createFakeSession("sess-single-hop-pages");
    sm.append({ type: "message", message: { role: "user", content: "turn 1" } } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "codemode",
        content: [{ type: "text", text: "big output 1" }],
        details: { pageId: "p1" },
      },
    } as any);
    // Graft #1 departs branch containing p1 -> hands off p1
    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const handed1 = collectDepartedPageIds(idx1, sm.getBranch(), null);
    expect(handed1).toEqual(["p1"]);

    sm.branchWithSummary(null, "graft 1", { kind: "acm_graft", version: 1, preserveVm: false, target: "root", targetId: null, origin: null, handedOffPageIds: handed1, blocks: [] }, true);
    // On the new branch, p2 is produced directly (and p3 via post-barrier custom_message)
    sm.append({
      type: "custom_message",
      customType: "acm:post_barrier",
      content: "post",
      display: false,
      details: { pageIds: ["p2"], handedOffPageIds: ["p99"] },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "t2",
        toolName: "codemode",
        content: [{ type: "text", text: "big output 3" }],
        details: { pageId: "p3" },
      },
    } as any);

    // Graft #2 departs branch containing branch_summary(handedOffPageIds:["p1"]), post_barrier(p2), and toolResult(p3)
    // Must hand off ONLY ["p2", "p3"] — NOT recursively snowball "p1"!
    const idx2 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const handed2 = collectDepartedPageIds(idx2, sm.getBranch(), null);
    expect(handed2).toEqual(["p2", "p3"]);
  });

  test("29. createBranchIndexView reuses shared base maps and matches full buildSessionIndex edits per branch", () => {
    const sm = createFakeSession("sess-branch-view");
    const root = sm.append({ type: "message", message: { role: "user", content: "shared root" } } as any);
    const aMsg = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "branch A secret" }] } } as any);
    sm.appendContextEdit(aMsg.id, null);
    const aTip = sm.append({ type: "message", message: { role: "user", content: "branch A tip" } } as any);

    // Fork branch B from root: branch B does not carry branch A's context_edit,
    // while off-branch archive A still retains session-level redaction.
    sm.leafId = root.id;
    const bMsg = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "branch B body" }] } } as any);
    sm.appendContextEdit(bMsg.id, { content: "archived-b-replaced" });
    const bTip = sm.append({ type: "message", message: { role: "user", content: "branch B tip" } } as any);

    const base = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch(bTip.id));
    const pathA = sm.getBranch(aTip.id);
    const viewA = createBranchIndexView(base, pathA);
    const fullA = buildSessionIndex(sm.getEntries(), sm.getSessionId(), pathA);

    // Shared maps must be identical object references (no O(N) rebuild)
    expect(viewA.byId).toBe(base.byId);
    expect(viewA.lineById).toBe(base.lineById);
    expect(viewA.idByLine).toBe(base.idByLine);
    expect(viewA.childrenByParent).toBe(base.childrenByParent);
    expect(viewA.globalEdits).toBe(base.globalEdits);

    // Per-branch hiddenIds & replacements must match full buildSessionIndex exactly
    expect([...viewA.hiddenIds].sort()).toEqual([...fullA.hiddenIds].sort());
    expect([...viewA.replacements.entries()]).toEqual([...fullA.replacements.entries()]);
    expect(viewA.hiddenIds.has(aMsg.id)).toBe(true);
    expect(viewA.replacements.get(bMsg.id)).toBe("archived-b-replaced");
  });

  test("30. acm_search rejects overly long regexes and nested quantifiers while allowing safe regex patterns", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-regex-guard");
    sm.append({ type: "message", message: { role: "user", content: "token ARCHIVED_NEEDLE_42 foo bar" } } as any);
    const searchTool = h.tools.get("acm_search")!;
    const ctx = { sessionManager: sm };

    // Over-length regex (> 500 chars) is rejected
    const tooLong = await searchTool.execute("r1", { pattern: "a".repeat(501), regex: true }, undefined, undefined, ctx);
    expect(tooLong.isError).toBe(true);
    expect(tooLong.content[0].text).toMatch(/exceeds maximum of 500/);

    // Direct, indirect, lazy, and braced nested quantifiers are rejected
    for (const bad of ["(a+)+", "((a*))+", "(\\w+){2,}", "(?:a+?)+", ".*.*.*"]) {
      const res = await searchTool.execute("r-bad", { pattern: bad, regex: true }, undefined, undefined, ctx);
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(/backtracking|nested quantifier|wildcard/i);
    }

    // Safe regexes including char classes containing '+' and non-nested alternations still work
    for (const good of ["ARCHIVED_NEEDLE_\\d+", "(foo|bar)+", "[a+]+", "token.*42"]) {
      const res = await searchTool.execute("r-good", { pattern: good, regex: true }, undefined, undefined, ctx);
      expect(res.isError).toBeUndefined();
      const payload = JSON.parse(res.content[0].text);
      expect(payload.count).toBe(1);
    }
  });

  test("31. AcmGraftDetails emits generic structuredPageHandoff + explicit handedOffPageIds and ACM_CODEMODE_TOOL_ADAPTERS declares helpDescription", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-structured-handoff");
    sm.append({ type: "message", message: { role: "user", content: "hello" } } as any);
    const asst = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-g", name: "acm_graft", arguments: { to: "root", headline: "test branch", payload: "clean handoff" } }],
      },
    } as any);
    const graftRes = await h.tools.get("acm_graft")!.execute(
      "tc-g",
      { to: "root", headline: "test branch", payload: "clean handoff" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(graftRes.isError).toBeUndefined();
    await h.emit(
      "turn_end",
      { outcome: "completed", messageEntryId: asst.id, toolResults: [{ toolCallId: "tc-g", isError: false }] },
      { sessionManager: sm },
    );

    const summaryEntry = sm.getEntries().find((e) => e.type === "branch_summary") as any;
    expect(summaryEntry).toBeDefined();
    expect(summaryEntry.details.structuredPageHandoff).toBe(true);
    expect(summaryEntry.details.handedOffPageIds).toEqual([]);

    const graftAdapter = ACM_CODEMODE_TOOL_ADAPTERS.find((a) => a.tool === "acm_graft") as { helpDescription?: string } | undefined;
    expect(typeof graftAdapter?.helpDescription).toBe("string");
    expect(graftAdapter!.helpDescription!.length).toBeGreaterThan(20);
  });

  test("32. acm.graft requires non-empty headline, persists on details/summary, and supports positional + named calls in codemode", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-headline");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Investigate auth timeout" } } as any);
    const a1 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Checking logs." }] } } as any);
    const aGraft = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-hl", name: "acm_graft", arguments: {} }] },
    } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    // Reject empty, whitespace, and non-string headline
    const emptyPrep = prepareGraft(idx, sm.getBranch(), "root", "", "summary");
    expect(emptyPrep.ok).toBe(false);
    if (!emptyPrep.ok) {
      expect(emptyPrep.code).toBe("INVALID_HEADLINE");
      expect(emptyPrep.message).toContain("headline");
    }
    const wsPrep = prepareGraft(idx, sm.getBranch(), "root", "   \n\t  ", "summary");
    expect(wsPrep.ok).toBe(false);
    if (!wsPrep.ok) expect(wsPrep.code).toBe("INVALID_HEADLINE");

    const missingPrep = prepareGraft(idx, sm.getBranch(), "root", undefined as unknown as string, "summary");
    expect(missingPrep.ok).toBe(false);
    if (!missingPrep.ok) expect(missingPrep.code).toBe("INVALID_HEADLINE");

    // Long headline is accepted (never rejected for length; truncated only on display)
    const longHeadline = "Investigated OAuth token refresh timeout in gateway middleware across " + "detail ".repeat(40);
    const longRes = await h.tools.get("acm_graft")!.execute(
      "tc-hl",
      { to: "root", headline: longHeadline, payload: [{ ref: `L${idx.lineById.get(u1.id)!}` }, { text: "Found 5s upstream timeout." }] },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(longRes.isError).toBeUndefined();
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-hl", toolName: "acm_graft", content: longRes.content, details: longRes.details },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: aGraft.id, toolResults: [{ isError: false }] }, { sessionManager: sm });

    const summaryEntry = sm.getBranch().at(-1) as any;
    expect(summaryEntry.type).toBe("branch_summary");
    expect(summaryEntry.details.headline).toBe(longHeadline.replace(/\s+/g, " ").trim());
    expect(summaryEntry.summary).toContain(`headline: ${summaryEntry.details.headline}`);
    // Verbatim source text is still NOT statically baked into summary (preserves context_edit(null) redaction)
    expect(summaryEntry.summary).not.toContain("Investigate auth timeout");

    // Verify ACM_CODEMODE_TOOL_ADAPTERS declares positionalArgs: ["to", "headline", "payload"]
    const graftAdapter = ACM_CODEMODE_TOOL_ADAPTERS.find((a) => a.tool === "acm_graft") as { positionalArgs?: readonly string[] } | undefined;
    expect(graftAdapter?.positionalArgs).toEqual(["to", "headline", "payload"]);

    // End-to-end QuickJS test with named object { to, headline, payload, preserveVm }
    const { createPiCodemodeExtension } = await loadSiblingPiCodemode();
    const dir = mkdtempSync(join(tmpdir(), "acm-hl-e2e-"));
    try {
      const smCm = createFakeSession("sess-hl-cm");
      const toolsCm = new Map<string, any>();
      const handlersCm = new Map<string, Array<(...args: any[]) => any>>();
      const piCm: any = {
        registerTool: (def: any) => toolsCm.set(def.name, def),
        on: (ev: string, fn: any) => {
          const list = handlersCm.get(ev) ?? [];
          list.push(fn);
          handlersCm.set(ev, list);
        },
        appendEntry: (customType: string, data: unknown) => smCm.append({ type: "custom", customType, data } as any),
        sendMessage: () => {},
        getActiveTools: () => [...toolsCm.keys()],
        setActiveTools: () => {},
      };
      const cm = createPiCodemodeExtension({
        settings: {
          codemode: {
            baseDir: join(dir, "cm"),
            jobRunDir: join(dir, "run"),
            toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS],
          },
        },
      })(piCm);
      try {
        createAcmExtension({ disableTelemetry: true })(piCm);
        const makeCtxCm = (): any => ({
          cwd: dir,
          model: { contextWindow: 1_000_000 },
          tools: [...toolsCm.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
          sessionManager: smCm,
          executeTool: async (name: string, args: any) => {
            const t = toolsCm.get(name);
            if (!t) throw new Error(`Unknown tool: ${name}`);
            return t.execute("cm-n1", args, undefined, undefined, makeCtxCm());
          },
        });
        smCm.append({ type: "message", message: { role: "user", content: "Test named graft" } } as any);
        const asstNamed = smCm.append({
          type: "message",
          message: { role: "assistant", content: [{ type: "toolCall", id: "cm-n1", name: "codemode", arguments: {} }] },
        } as any);
        const resNamed = await toolsCm.get("codemode")!.execute(
          "cm-n1",
          {
            code: `const x = 99; await acm.graft({ to: "root", headline: "Named object branch", payload: [{ ref: "current_user" }, { text: "Kept x" }], preserveVm: true });`,
          },
          undefined,
          undefined,
          makeCtxCm(),
        );
        expect(resNamed.isError).toBe(false);
        smCm.append({
          type: "message",
          message: { role: "toolResult", toolCallId: "cm-n1", toolName: "codemode", content: resNamed.content, details: resNamed.details },
        } as any);
        for (const fn of handlersCm.get("turn_end") ?? []) {
          await fn({ outcome: "completed", messageEntryId: asstNamed.id, toolResults: [{ toolCallId: "cm-n1", isError: false, details: resNamed.details }] }, makeCtxCm());
        }
        const sumNamed = smCm.getBranch().at(-1) as any;
        expect(sumNamed.type).toBe("branch_summary");
        expect(sumNamed.details.headline).toBe("Named object branch");
        expect(sumNamed.details.preserveVm).toBe(true);
      } finally {
        await cm.controller.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(a1.id).toBeTruthy();
  });

  test("33. acm.tree() reverse-maps departed headlines via fromId & origin.entryId, respects hiddenIds, isolates sibling branches, and skips Graft staged noise", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-tree-hl");

    // Branch A: user -> real assistant reply -> assistant acm_graft call -> toolResult "Graft staged -> ..."
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Audit billing retries" } } as any); // L2
    const a1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Found exponential backoff missing jitter in RetryPolicy." }] },
    } as any); // L3
    const aGraftA = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-ga", name: "acm_graft", arguments: {} }] },
    } as any); // L4
    const resA = await h.tools.get("acm_graft")!.execute(
      "tc-ga",
      { to: "root", headline: "Billing retry audit (backoff jitter)", payload: "Carried billing retry findings" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(resA.isError).toBeUndefined();
    const trA = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-ga", toolName: "acm_graft", content: resA.content, details: resA.details },
    } as any); // L5
    await h.emit("turn_end", { outcome: "completed", messageEntryId: aGraftA.id, toolResults: [{ isError: false }] }, { sessionManager: sm });
    const summaryA = sm.getBranch().at(-1)!; // L6

    // Branch B (active): user -> assistant -> graft to L2 (shared fork with Branch A)
    sm.append({ type: "message", message: { role: "user", content: "Now check webhook signing" } } as any);
    const aB1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "HMAC verification uses timingSafeEqual." }] },
    } as any);

    // Branch C: synthetic branch_summary without fromId (origin.entryId-only fallback)
    const savedLeaf = sm.leafId;
    sm.leafId = u1.id;
    const c1 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Dead end: Redis cache not used." }] } } as any);
    const idxBeforeC = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const c1Line = idxBeforeC.lineById.get(c1.id)!;
    // Restore active leaf and create a branch_summary on an archived sibling referencing c1 via origin.entryId only
    sm.leafId = savedLeaf;
    const originOnlySummary = sm.append({
      type: "branch_summary",
      fromId: "unrelated-node-id",
      summary: "headline: Redis dead end\ntarget: root | origin: L" + c1Line,
      details: {
        kind: "acm_graft",
        version: 1,
        headline: "Redis dead end (origin-only)",
        preserveVm: false,
        target: "root",
        targetId: null,
        origin: { sessionId: sm.getSessionId(), entryId: c1.id, line: c1Line },
        blocks: [{ kind: "synthesis", text: "Redis not used." }],
      },
      fromHook: true,
    } as any);
    // Keep active leaf after originOnlySummary
    sm.append({ type: "message", message: { role: "user", content: "Continue webhook work" } } as any);

    const tree1 = await h.tools.get("acm_tree")!.execute("t1", {}, undefined, undefined, { sessionManager: sm });
    const branches1 = tree1.structuredContent.branches as Array<Record<string, any>>;

    const idxNow = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const tipARef = `L${idxNow.lineById.get(trA.id)!}`;
    const tipCRef = `L${idxNow.lineById.get(c1.id)!}`;
    const branchA = branches1.find((b) => b.tip === tipARef)!;
    const branchC = branches1.find((b) => b.tip === tipCRef)!;
    const activeBr = branches1.find((b) => b.active)!;

    expect(branchA.headline).toBe("Billing retry audit (backoff jitter)");
    // Preview skips "Graft staged -> ..." and bare acm_graft assistant call, landing on real assistant reply a1
    expect(branchA.preview).toContain("Found exponential backoff missing jitter");
    expect(branchA.preview).not.toContain("Graft staged");
    expect(branchA.lastContentRef).toBe(`L${idxNow.lineById.get(a1.id)!}`);

    // Origin-only reverse map works for Branch C
    expect(branchC.headline).toBe("Redis dead end (origin-only)");
    // Active branch does not inherit Branch A's or C's departed headline
    expect(activeBr.headline).toBeUndefined();

    // Redacting summaryA via context_edit(null) suppresses Branch A's headline!
    sm.appendContextEdit(summaryA.id, null);
    const tree2 = await h.tools.get("acm_tree")!.execute("t2", {}, undefined, undefined, { sessionManager: sm });
    const branchAAfter = (tree2.structuredContent.branches as Array<Record<string, any>>).find((b) => b.tip === tipARef)!;
    expect(branchAAfter.headline).toBeUndefined();
    // Still skips Graft staged noise even without headline
    expect(branchAAfter.preview).toContain("Found exponential backoff missing jitter");
    expect(aB1.id).toBeTruthy();
    expect(originOnlySummary.id).toBeTruthy();
  });

  test("34. <acm_view> boundary branch_summary preview prefers details.headline, falls back to synthesis text on legacy grafts, and respects replacements", () => {
    const sm = createFakeSession("sess-view-hl");
    // 1. New graft with headline
    sm.branchWithSummary(
      null,
      "headline: Phase 1 CPA plugin\ntarget: root | origin: L99\n\n[synthesis] Plugin built and verified.",
      {
        kind: "acm_graft",
        version: 1,
        headline: "Phase 1 CPA plugin",
        preserveVm: false,
        target: "root",
        targetId: null,
        origin: null,
        blocks: [{ kind: "synthesis", text: "Plugin built and verified." }],
      },
      true,
    );
    sm.append({ type: "message", message: { role: "user", content: "Run phase 2" } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: {} }] },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [{ type: "text", text: "x".repeat(90_000) }] },
    } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Next step" } } as any);

    const view1 = buildTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 40_000);
    expect(view1).not.toBeNull();
    expect(view1!).toContain('"Phase 1 CPA plugin"');
    expect(view1!).not.toContain("target: root | origin:");

    // 2. Legacy graft without headline -> prefers first [synthesis] body instead of "target: root | origin:"
    const smLegacy = createFakeSession("sess-view-legacy");
    const legacySumId = smLegacy.branchWithSummary(
      null,
      "target: root | origin: L173\n\n[verbatim L144 · user]\n\n[synthesis] Legacy synthesis body here",
      {
        kind: "acm_graft",
        version: 1,
        preserveVm: false,
        target: "root",
        targetId: null,
        origin: null,
        blocks: [
          { kind: "verbatim", ref: { sessionId: "other", entryId: "x", line: 144 } },
          { kind: "synthesis", text: "Legacy synthesis body here" },
        ],
      },
      true,
    );
    smLegacy.append({ type: "message", message: { role: "user", content: "Work on legacy" } } as any);
    smLegacy.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-l", name: "bash", arguments: {} }] },
    } as any);
    smLegacy.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-l", toolName: "bash", content: [{ type: "text", text: "x".repeat(90_000) }] },
    } as any);
    smLegacy.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } } as any);
    smLegacy.append({ type: "message", message: { role: "user", content: "Check next" } } as any);

    const viewLegacy = buildTurnViewport(smLegacy.getBranch(), smLegacy.getEntries(), smLegacy.getSessionId(), 40_000);
    expect(viewLegacy).not.toBeNull();
    expect(viewLegacy!).toContain('"Legacy synthesis body here"');
    expect(viewLegacy!).not.toContain("target: root | origin:");

    // 3. context_edit replacement on the branch_summary still wins over details.headline / synthesis
    smLegacy.appendContextEdit(legacySumId, { content: "Redacted summary replacement" });
    const viewReplaced = buildTurnViewport(smLegacy.getBranch(), smLegacy.getEntries(), smLegacy.getSessionId(), 40_000);
    expect(viewReplaced).not.toBeNull();
    expect(viewReplaced!).toContain('"Redacted summary replacement"');
    expect(viewReplaced!).not.toContain("Legacy synthesis body here");
  });

  for (const inherited of [true, false]) {
    test(`Boundary edit of an archived source blocks graft only when inherited (inherited=${inherited})`, async () => {
      const h = createHarness({ ambientJev: { enabled: false } });
      const sm = createFakeSession();
      const source = sm.append({ type: "message", message: { role: "user", content: "original" } } as any); // L2
      const target = sm.branchWithSummary(null, "prior handoff", {
        kind: "acm_graft",
        blocks: inherited
          ? [{ kind: "verbatim", ref: { sessionId: sm.sessionId, entryId: source.id, line: 2 } }]
          : [{ kind: "synthesis", text: "independent" }],
      }); // L3
      const batch = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "move", name: "acm_graft", arguments: {} }] },
      } as any);
      const ctx = { sessionManager: sm, getContextUsage: () => ({ tokens: 1000, contextWindow: 200_000, percent: 0.5 }) };
      const staged = await h.tools.get("acm_graft")!.execute(
        "move", { to: "L3", headline: "move", payload: "next" }, undefined, undefined, ctx,
      );
      expect(staged.details.targetId).toBe(target);
      const result = { role: "toolResult", toolCallId: "move", toolName: "acm_graft", content: staged.content, isError: false };
      const leaf = sm.append({ type: "message", message: result } as any);
      const draft = { type: "context_edit", targetId: source.id, replacement: null };
      const end = await h.emit("turn_end", {
        outcome: "completed", messageEntryId: batch.id, toolResults: [result], entries: [draft],
      }, ctx);
      if (inherited) {
        expect(end).toBeUndefined();
        expect(sm.getLeafId()).toBe(leaf.id);
        sm.appendContextEdit(draft.targetId, draft.replacement); // Host applies the unconsumed draft.
      } else {
        expect(end).toEqual({ entries: [] });
      }
      const edits = sm.getEntries().filter((e) => e.type === "context_edit");
      expect(edits).toHaveLength(1);
      expect(edits[0]).toMatchObject({ ...draft, parentId: leaf.id });
      expect(sm.getEntries().filter((e) => e.type === "branch_summary")).toHaveLength(inherited ? 1 : 2);
    });
  }

  test("35. L1 archive terrain reminder triggers only on user runs, enforces redaction, surfaces neutral coordinate lines in <acm_view>, and caches/clears cleanly", async () => {
    const sm = createFakeSession("sess-l1-e2e");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Design payment retry policy; never touch legacy billing table" } } as any);
    const a1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Drafted retry backoff spec." }] },
    } as any);
    const secret = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "TOP_SECRET_API_KEY_999" }] },
    } as any);
    sm.appendContextEdit(secret.id, null);

    // Depart branch 1 onto root (so branch 1 is now archived; active branch starts clean with 0 prior tool calls!)
    const h = createHarness();
    const gCall = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g", name: "acm_graft", arguments: {} }] },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "tc-g",
      { to: "root", headline: "Payment retry draft & billing constraint", payload: [{ text: "Switching to webhook task." }] },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-g", toolName: "acm_graft", content: [{ type: "text", text: "Graft staged -> root" }] },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: gCall.id, toolResults: [{ isError: false }] }, { sessionManager: sm });

    let classifyCalls = 0;
    let seenPayloadJson = "";
    let seenQuestions: Record<string, any> = {};
    const mockRegistry = {
      findOfType: (_type: string, provider: string, id: string) => ({ id, provider, type: "classifier" }),
      classify: async (_model: any, context: any) => {
        classifyCalls++;
        seenPayloadJson = JSON.stringify(context.state);
        seenQuestions = context.questions;
        return {
          stopReason: "stop",
          model: "jev-latest",
          answers: {
            resumes_archived: { type: "bool", probability: 0.91 },
            recalls_archived: { type: "bool", probability: 0.40 },
            repeats_dead_end: { type: "bool", probability: 0.10 },
          },
        };
      },
    };

    const baseCtx = { sessionManager: sm, model: { contextWindow: 200_000 }, modelRegistry: mockRegistry };

    // 1. Custom run must NEVER invoke classifier
    await h.emit(
      "before_agent_start",
      { messageType: "custom", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      baseCtx,
    );
    expect(classifyCalls).toBe(0);

    // 2. User run invokes classifier ONCE with 3 atomic bool questions (no choice needed when only 1 archived branch) and strictly redacted state
    const promptText = "Now let's resume payment retry policy and update billing";
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: promptText, systemPrompt: "base", systemPromptOptions: { sections: {} } },
      baseCtx,
    );
    expect(classifyCalls).toBe(1);
    expect(Object.keys(seenQuestions).sort()).toEqual([
      "recalls_archived",
      "repeats_dead_end",
      "resumes_archived",
    ]);
    expect(seenPayloadJson).toContain("Payment retry draft & billing constraint");
    expect(seenPayloadJson).not.toContain("TOP_SECRET_API_KEY_999");

    // 3. Repeat same (leafIdBeforeUser, normalizedPrompt) hits cache (no second classifier call)
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "  Now   let's resume payment retry policy and update billing  ", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      baseCtx,
    );
    expect(classifyCalls).toBe(1);

    // 4. Append user message (as Pi does after before_agent_start) and run context_with_system -> renders neutral coordinate line in <acm_view> even with 0 prior tool calls!
    const uNext = sm.append({ type: "message", message: { role: "user", content: promptText } } as any);
    const msgs = [{ role: "user", content: promptText }];
    const projected = await h.emit("context_with_system", { messages: msgs }, baseCtx);
    expect(projected).toBeDefined();
    const userOut = (projected.messages[0] as { content: string }).content;
    expect(userOut).toContain("<acm_view>");
    expect(userOut).toContain("archived branches:");
    expect(userOut).toContain('"Payment retry draft & billing constraint"');
    // Neutral coordinate only: no subjective bracket tag or imperative action command
    expect(userOut).not.toContain("[constraint]");
    expect(userOut).not.toContain("[draft]");
    expect(userOut).not.toContain("acm.read");

    // 5. Mid-turn toolResult must NEVER trigger archive hints
    const midOut = await h.emit(
      "context_with_system",
      { messages: [{ role: "user", content: promptText }, { role: "toolResult", content: "ok" }] },
      baseCtx,
    );
    expect(midOut).toBeUndefined();
    expect(classifyCalls).toBe(1);

    // 6. session_tree clears cache -> re-running before_agent_start on same prompt calls classifier again
    await h.emit("session_tree", {}, baseCtx);
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: promptText, systemPrompt: "base", systemPromptOptions: { sections: {} } },
      baseCtx,
    );
    expect(classifyCalls).toBe(2);

    // 7. agent_settled clears cache as well
    await h.emit("agent_settled", {}, baseCtx);
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: promptText, systemPrompt: "base", systemPromptOptions: { sections: {} } },
      baseCtx,
    );
    expect(classifyCalls).toBe(3);

    // 8. disableTelemetry or archiveHints.enabled=false skips classifier completely
    const hOff = createHarness({ archiveHints: { enabled: false } });
    await hOff.emit(
      "before_agent_start",
      { messageType: "user", prompt: promptText, systemPrompt: "base", systemPromptOptions: { sections: {} } },
      baseCtx,
    );
    expect(classifyCalls).toBe(3);
    expect(u1.id && a1.id && uNext.id).toBeTruthy();
  });

  test("36. L1 archive hints apply uniform 0.65 gate across 3 atomic Nouls, select top-1 via pure Choice, and emit top-2 only on clear dual-peak split", async () => {
    const candidates = [
      { tip: "L10", tipLine: 10, forkTip: "L4", semanticKey: "L10_config_sort", displayLabel: "Config sorting analysis", touchedPaths: ["src/config.ts"], errors: [] },
      { tip: "L20", tipLine: 20, forkTip: "L4", semanticKey: "L20_ws_disconnect", displayLabel: "WS disconnect pitfalls", touchedPaths: ["src/ws.ts"], errors: [] },
      { tip: "L30", tipLine: 30, forkTip: "L15", semanticKey: "L30_css_hmr_draft", displayLabel: "CSS HMR draft", touchedPaths: ["src/css.ts"], errors: [] },
    ];

    // 1. Below uniform threshold (0.64 < 0.65) -> suppressed even if Choice is 1.00
    expect(
      selectArchiveHints(
        candidates,
        {
          resumes_archived: { type: "bool", probability: 0.64 },
          recalls_archived: { type: "bool", probability: 0.20 },
          repeats_dead_end: { type: "bool", probability: 0.10 },
          which_archived_branch: {
            type: "choice",
            choice: "L30_css_hmr_draft",
            probabilities: { L10_config_sort: 0, L20_ws_disconnect: 0, L30_css_hmr_draft: 1 },
            confidence: 1,
          },
        },
        0.65,
        2,
      ),
    ).toEqual([]);

    // 2. Clear single winner -> emits ONLY top-1 with deterministic forkTip
    const single = selectArchiveHints(
      candidates,
      {
        resumes_archived: { type: "bool", probability: 0.10 },
        recalls_archived: { type: "bool", probability: 0.88 },
        repeats_dead_end: { type: "bool", probability: 0.05 },
        which_archived_branch: {
          type: "choice",
          choice: "L10_config_sort",
          probabilities: { L10_config_sort: 0.78, L20_ws_disconnect: 0.18, L30_css_hmr_draft: 0.04 },
          confidence: 0.78,
        },
      },
      0.65,
      2,
    );
    expect(single).toEqual([{ tip: "L10", forkTip: "L4", label: "Config sorting analysis", score: 0.88 }]);

    // 3. Clear dual-peak split (p1 + p2 = 0.94 >= 0.85 and p2 = 0.36 >= 0.30) -> emits both top-2
    const dual = selectArchiveHints(
      candidates,
      {
        resumes_archived: { type: "bool", probability: 0.05 },
        recalls_archived: { type: "bool", probability: 0.95 },
        repeats_dead_end: { type: "bool", probability: 0.02 },
        which_archived_branch: {
          type: "choice",
          choice: "L20_ws_disconnect",
          probabilities: { L20_ws_disconnect: 0.58, L10_config_sort: 0.36, L30_css_hmr_draft: 0.06 },
          confidence: 0.58,
        },
      },
      0.65,
      2,
    );
    expect(dual.map((h) => [h.tip, h.forkTip])).toEqual([
      ["L20", "L4"],
      ["L10", "L4"],
    ]);

    // 4. End-to-end: uniform threshold applies identically regardless of model id (no azureThreshold drift)
    const sm = createFakeSession("sess-uniform-thr");
    const u0 = sm.append({ type: "message", message: { role: "user", content: "Root topic" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Branch A findings about config.ts" }] } } as any);
    sm.leafId = u0.id;
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Branch B findings about ws.ts" }] } } as any);
    sm.leafId = u0.id;
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Active branch work" }] } } as any);

    let capturedQuestions: Record<string, any> = {};
    const hints = await evaluateArchiveHints({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.getLeafId(),
      userPrompt: "Check Branch A findings",
      config: {
        enabled: true,
        provider: "typesafe",
        model: "jev-latest",
        threshold: 0.65,
        timeoutMs: 4000,
        maxHints: 2,
        maxCandidates: 60,
      },
      ctx: {
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            capturedQuestions = ctx.questions;
            const keys = Object.keys(ctx.questions.which_archived_branch.criteria);
            return {
              stopReason: "stop",
              model: "microsoft-decision-1",
              answers: {
                resumes_archived: { type: "bool", probability: 0.1 },
                recalls_archived: { type: "bool", probability: 0.72 },
                repeats_dead_end: { type: "bool", probability: 0.05 },
                which_archived_branch: {
                  type: "choice",
                  choice: keys[0]!,
                  probabilities: { [keys[0]!]: 0.96, [keys[1]!]: 0.04 },
                  confidence: 0.96,
                },
              },
            };
          },
        },
      } as any,
    });
    expect(Object.keys(capturedQuestions).sort()).toEqual([
      "recalls_archived",
      "repeats_dead_end",
      "resumes_archived",
      "which_archived_branch",
    ]);
    expect(hints.length).toBe(1);
    expect(hints[0]!.forkTip).toBe("L2");
  });

  test("37. L1 archive hints fail open on missing classifier/timeout/error, cap state size under budget, and exclude fully redacted archived branches", async () => {
    const sm = createFakeSession("sess-failopen");
    const u0 = sm.append({ type: "message", message: { role: "user", content: "Shared root question" } } as any);
    // Archived branch 1: completely redacted exclusive tail -> MUST be excluded from candidates!
    const secretOnly = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ONLY_REDACTED_SECRET" }] },
    } as any);
    sm.appendContextEdit(secretOnly.id, null);

    // Fork back to u0 and create archived branch 2 with huge text
    sm.leafId = u0.id;
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Huge log: " + "A".repeat(40_000) }] } } as any);

    // Fork back to u0 for active branch
    sm.leafId = u0.id;
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Active work" }] } } as any);

    // 1. Fully redacted archived branch is omitted from candidates (never leaks shared ancestor u0)
    const { candidates } = buildArchiveCandidates(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.getLeafId());
    expect(candidates.length).toBe(1);
    expect(JSON.stringify(candidates)).not.toContain("ONLY_REDACTED_SECRET");
    expect(JSON.stringify(candidates)).not.toContain("Shared root question");

    const baseCfg = {
      enabled: true,
      provider: "typesafe",
      model: "jev-latest",
      threshold: 0.65,
      timeoutMs: 60,
      maxHints: 2,
      maxCandidates: 60,
    };

    // 2. Missing classifier fails open silently
    expect(
      await evaluateArchiveHints({
        allEntries: sm.getEntries(),
        activeBranch: sm.getBranch(),
        sessionId: sm.getSessionId(),
        activeLeafId: sm.getLeafId(),
        userPrompt: "Next",
        config: baseCfg,
        ctx: { modelRegistry: { findOfType: () => undefined, classify: async () => ({}) } } as any,
      }),
    ).toEqual([]);

    // 3. Throwing classifier fails open silently
    expect(
      await evaluateArchiveHints({
        allEntries: sm.getEntries(),
        activeBranch: sm.getBranch(),
        sessionId: sm.getSessionId(),
        activeLeafId: sm.getLeafId(),
        userPrompt: "Next",
        config: baseCfg,
        ctx: {
          modelRegistry: {
            findOfType: () => ({ id: "jev-latest" }),
            classify: async () => {
              throw new Error("network down");
            },
          },
        } as any,
      }),
    ).toEqual([]);

    // 4. Slow classifier respects timeoutMs, aborts signal, and caps state well under budget
    let aborted = false;
    let stateChars = 0;
    const t0 = Date.now();
    const timedOut = await evaluateArchiveHints({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.getLeafId(),
      userPrompt: "Next " + "B".repeat(5_000),
      config: baseCfg,
      ctx: {
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest" }),
          classify: (_m: any, context: any, opts: any) => {
            stateChars = JSON.stringify(context.state).length;
            opts?.signal?.addEventListener("abort", () => {
              aborted = true;
            });
            return new Promise(() => {}); // never resolves
          },
        },
      } as any,
    });
    const elapsed = Date.now() - t0;
    expect(timedOut).toEqual([]);
    expect(aborted).toBe(true);
    expect(elapsed).toBeLessThan(1500);
    expect(stateChars).toBeGreaterThan(0);
    expect(stateChars).toBeLessThan(75_000);
  });

  test("38. A10/A17/A26 E2E regressions: pre-barrier codemode output survives tree preview, active verbatim refs enter classifier summary, and host system patch / image dimension notes preserve archive hints", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-r1-e2e");

    // 1. A10: codemode cell emits pre-barrier visible output and then calls tools.acm_graft with postBarrier.hasContent=false
    sm.append({ type: "message", message: { role: "user", content: "Measure queue latency and keep constraint: NEVER_TOUCH_BILLING_V1" } } as any);
    const asstCm = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "cm-pre", name: "codemode", arguments: { code: 'text("Queue measurements: p95=143ms"); await tools.acm_graft({ to: "root", headline: "Queue latency measurements", payload: [{ ref: "current_user" }] });' } }],
      },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "cm-pre",
      { to: "root", headline: "Queue latency measurements", payload: [{ ref: "current_user" }, { text: "Switching tracks." }] },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    const trPre = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "cm-pre",
        toolName: "codemode",
        content: [{ type: "text", text: "Queue measurements: p95=143ms\nGraft staged -> root (2 block(s), ~200 tokens, clearing VM)." }],
        details: { postBarrier: { tool: "acm_graft", ok: true, hasContent: false } },
      },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: asstCm.id, toolResults: [{ toolCallId: "cm-pre", isError: false }] }, { sessionManager: sm });

    // Check acm.tree(): departed branch keeps real pre-barrier text ("Queue measurements: p95=143ms") and strips "Graft staged ->"
    const tree = await h.tools.get("acm_tree")!.execute("t-a10", {}, undefined, undefined, { sessionManager: sm });
    const idxNow = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const tipPreRef = `L${idxNow.lineById.get(trPre.id)!}`;
    const departed = (tree.structuredContent.branches as Array<Record<string, any>>).find((b) => b.tip === tipPreRef)!;
    expect(departed.headline).toBe("Queue latency measurements");
    expect(departed.preview).toContain("Queue measurements: p95=143ms");
    expect(departed.preview).not.toContain("Graft staged ->");

    // 2. A17 & A26: active branch carried { ref: "current_user" } verbatim -> classifier active_branch MUST include NEVER_TOUCH_BILLING_V1;
    //    AND when Pi inserts a host tool-set update system message OR appends a resized-image dimension note, hints MUST still attach!
    let capturedActiveSummary = "";
    const mockRegistry = {
      findOfType: (_t: string, p: string, id: string) => ({ id, provider: p, type: "classifier" }),
      classify: async (_m: any, context: any) => {
        capturedActiveSummary = JSON.stringify(context.state.active_branch ?? {});
        return {
          stopReason: "stop",
          model: "jev-latest",
          answers: {
            resumes_archived: { type: "bool", probability: 0.10 },
            recalls_archived: { type: "bool", probability: 0.91 },
            repeats_dead_end: { type: "bool", probability: 0.05 },
          },
        };
      },
    };
    const baseCtx = { sessionManager: sm, model: { contextWindow: 200_000 }, modelRegistry: mockRegistry };

    // A26a: host inserts a tool-set update system message between leafIdBeforeUser and the user message
    const askA = "Check queue latency screenshot";
    await h.emit("before_agent_start", { messageType: "user", prompt: askA, systemPrompt: "base", systemPromptOptions: { sections: {} } }, baseCtx);
    // A17 assertion: active_branch includes verbatim carried user constraint!
    expect(capturedActiveSummary).toContain("NEVER_TOUCH_BILLING_V1");

    sm.append({ type: "message", message: { role: "system", content: "Tools updated", toolsAdded: ["extra_tool"] } } as any);
    const resizedText = `${askA}\n\n[Image: original 3200x800, displayed at 2000x500. Multiply coordinates by 1.60 to map to original image.]`;
    const userContentWithImg = [
      { type: "text" as const, text: resizedText },
      { type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" },
    ];
    sm.append({ type: "message", message: { role: "user", content: userContentWithImg } } as any);

    const projected = await h.emit("context_with_system", { messages: [{ role: "user", content: userContentWithImg }] }, baseCtx);
    expect(projected).toBeDefined();
    const injectedParts = (projected.messages[0] as { content: Array<{ type: string; text?: string }> }).content;
    const combinedText = injectedParts.filter((p) => p.type === "text").map((p) => p.text ?? "").join("\n");
    expect(combinedText).toContain("archived branches:");
    expect(combinedText).toContain("Queue latency measurements");
  });

  test("39. A5/A6 E2E regressions: ordinary read/image/error toolResults preserve text & [image], while mixed barrier toolResult strips staging receipt in archive classifier cards", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-r2-e2e");

    // Branch 1 (archived): ordinary read containing example "Graft staged ->" prose + image read + mixed barrier toolResult
    const u0 = sm.append({ type: "message", message: { role: "user", content: "Inspect docs and image" } } as any);
    const trDoc = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-doc",
        toolName: "read",
        content: [{ type: "text", text: "Tool output example:\nGraft staged -> root (1 block)." }],
      },
    } as any);
    // Fork branch 2 off u0: image toolResult
    sm.leafId = u0.id;
    const trImg = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-img",
        toolName: "read",
        content: [
          { type: "text", text: "Read image file [image/png]" },
          { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        ],
      },
    } as any);
    // Fork branch 3 off u0: failed acm_graft toolResult (isError: true)
    sm.leafId = u0.id;
    const trErr = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-err",
        toolName: "acm_graft",
        isError: true,
        content: [{ type: "text", text: "acm_graft refused (TARGET_NOT_FOUND): L999 does not exist" }],
      },
    } as any);
    // Fork branch 4 off u0: mixed barrier codemode toolResult (pre-barrier measurement + staging receipt) -> graft onto root
    sm.leafId = u0.id;
    const aMix = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-mix", name: "codemode", arguments: {} }] },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "tc-mix",
      { to: "root", headline: "Mixed barrier latency check", payload: "Carry latency work" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    const trMix = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-mix",
        toolName: "codemode",
        content: [{ type: "text", text: "PRE p95=42ms\nGraft staged -> root (1 block(s), ~200 tokens, clearing VM)." }],
        details: { postBarrier: { tool: "acm_graft", ok: true, hasContent: false } },
      },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: aMix.id, toolResults: [{ toolCallId: "tc-mix", isError: false }] }, { sessionManager: sm });

    // A5 checks via acm_tree
    const tree = await h.tools.get("acm_tree")!.execute("t-a5", {}, undefined, undefined, { sessionManager: sm });
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const byTip = new Map((tree.structuredContent.branches as Array<Record<string, any>>).map((b) => [b.tip, b]));
    expect(byTip.get(`L${idx.lineById.get(trDoc.id)!}`)!.preview).toBe("Tool output example: Graft staged -> root (1 block).");
    expect(byTip.get(`L${idx.lineById.get(trImg.id)!}`)!.preview).toBe("Read image file [image/png] [image]");
    expect(byTip.get(`L${idx.lineById.get(trErr.id)!}`)!.preview).toContain("TARGET_NOT_FOUND");

    // A6 check via before_agent_start -> modelRegistry.classify payload
    const mixTip = `L${idx.lineById.get(trMix.id)!}`;
    let mixCard: any = null;
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "What was the queue p95 latency?", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: sm,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, context: any) => {
            const branches = context.state.archived_branches as Record<string, any>;
            const foundKey = Object.keys(branches).find((k) => k === mixTip || k.startsWith(`${mixTip}_`));
            mixCard = foundKey ? branches[foundKey] : null;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );
    expect(mixCard).not.toBeNull();
    expect(String(mixCard.excerpt ?? "")).toContain("PRE p95=42ms");
    expect(JSON.stringify(mixCard)).not.toContain("Graft staged ->");
  });

  test("40. Exclusive work cards retain >6 archived branches, extract codemode/native paths, ignore benign search-command exits, keep real command errors, and omit carried synthesis", () => {
    const sm = createFakeSession("sess-rich-cards");
    const rootU = sm.append({ type: "message", message: { role: "user", content: "Session root" } } as any);

    // Create 10 archived branches (exceeding old maxCandidates=6 cap)
    for (let i = 1; i <= 10; i++) {
      sm.leafId = rootU.id;
      sm.append({ type: "message", message: { role: "user", content: `Investigate module_${i}` } } as any);
      if (i === 1) {
        // Branch 1: codemode read + benign rg exit=1/exit=2 + real alembic exit=1 error + redacted toolCall
        sm.append({
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "cm-1",
                name: "codemode",
                arguments: { code: "await read('src/server/bundledDev.ts'); await edit('src/server/hmr.ts', 'a', 'b');" },
              },
            ],
          },
        } as any);
        sm.append({
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "cm-1",
            toolName: "codemode",
            content: [{ type: "text", text: "ok" }],
            details: {
              verifiedEffects: {
                writes: [{ path: "src/server/hmr.ts", op: "edit" }],
                commands: [
                  { cmd: 'rg -n "foo" src/', exitCode: 1, errTail: "no matches" },
                  { cmd: 'rg -n "(unclosed" src/', exitCode: 2, errTail: "regex parse error" },
                  { cmd: "fd --type f nonexistent", exitCode: 1, errTail: "none" },
                  { cmd: "alembic upgrade head", exitCode: 1, errTail: "DeadlockDetected on user_sessions" },
                ],
              },
            },
          },
        } as any);
        const secretCall = sm.append({
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "cm-sec", name: "read", arguments: { path: "secrets/prod.env" } }],
          },
        } as any);
        sm.appendContextEdit(secretCall.id, null);
      }
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: `Let me inspect module_${i} first before drawing conclusions.\n\nChecked call sites and helper wiring across three files in detail.\n\nFinal conclusion for module_${i}: verified the null-guard edge case, added regression coverage, and confirmed all unit suites pass cleanly.` }],
        },
      } as any);
    }

    // Active branch with a carried synthesis rule that must NOT leak into archived cards
    sm.leafId = rootU.id;
    sm.branchWithSummary(
      rootU.id,
      "Carried standing rule: NEVER_TOUCH_CLIENT_DIR",
      {
        kind: "acm_graft",
        version: 1,
        headline: "Active graft",
        preserveVm: false,
        target: "L2",
        targetId: rootU.id,
        origin: null,
        blocks: [{ kind: "synthesis", text: "Carried standing rule: NEVER_TOUCH_CLIENT_DIR" }],
      },
      true,
    );

    const { candidates } = buildArchiveCandidates(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.getLeafId());
    // All 10 archived branches retained (not capped at 6!)
    expect(candidates.length).toBe(10);
    // Branch 1 (oldest) is still present with deterministic paths, terminal conclusion, real error, no benign rg/fd exits, and no redacted path
    const b1 = candidates[0]!;
    expect(b1.forkTip).toBe("L2");
    expect(b1.touchedPaths).toContain("src/server/bundledDev.ts");
    expect(b1.touchedPaths).toContain("src/server/hmr.ts");
    expect(b1.touchedPaths).not.toContain("secrets/prod.env");
    expect(b1.errors.length).toBe(1);
    expect(b1.errors[0]).toContain("alembic upgrade head");
    expect(b1.errors[0]).toContain("DeadlockDetected");
    expect(b1.conclusion).toContain("Final conclusion for module_1");
    expect(b1.conclusion).not.toContain("Let me inspect");
    expect(JSON.stringify(candidates)).not.toContain("NEVER_TOUCH_CLIENT_DIR");
  });

  test("41. Review regressions (A5/A6/A9/A11/A12/A19/A20/A22): E2E classifier state handles hidden-cap contention, exact 72k JSON budget + compact fallback, rewind/graft exclusive tails, short CJK conclusions, batch/barrier paths, post-graft active turns, multi-graft refs, and CJK disambiguated choice keys", async () => {
    const h = createHarness({ archiveHints: { maxCandidates: 3 } });
    const sm = createFakeSession("sess-review-e2e");

    // 1. A19 & A20: two chained grafts where the second keeps the first summary as ancestor,
    //    followed by a post-graft assistant reply with no ordinary user entry after the summary.
    const uRule = sm.append({ type: "message", message: { role: "user", content: "RULE_A20: never re-sort by amount" } } as any);
    const g1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "g1", name: "acm_graft", arguments: {} }] },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "g1",
      { to: "root", headline: "阶段小结", payload: [{ ref: `L${buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch()).lineById.get(uRule.id)!}` }, { text: "Carry FIFO rule." }] },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "g1", toolName: "acm_graft", content: [{ type: "text", text: "Graft staged -> root" }] } } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: g1.id, toolResults: [{ isError: false }] }, { sessionManager: sm });
    const firstSummaryId = sm.getLeafId()!;

    // 2. A9 (confirm prose + graft), A11 (short Chinese conclusion + trailing toolCall), A12 (batch map read), A22 (CJK duplicate title)
    sm.append({ type: "message", message: { role: "user", content: "检查订单重复扣款" } } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "先检查支付回调。\n\n结论：缓存已修复。" },
          {
            type: "toolCall",
            id: "cm-batch",
            name: "codemode",
            arguments: {
              description: "Cross-check batch files",
              code: 'const reviewFiles = ["src/a.ts", "src/b.ts"]; await Promise.all(reviewFiles.map((f) => read(f, { lineNumbers: true })));',
            },
          },
        ],
      },
    } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "cm-batch", toolName: "codemode", content: [{ type: "text", text: "ok" }] } } as any);
    // Trailing tool-call-only assistant entry must NOT overwrite the real conclusion
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "cm-check", name: "codemode", arguments: { description: "Synthetic tool description noise", code: 'await read("src/c.ts");' } }],
      },
    } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "cm-check", toolName: "codemode", content: [{ type: "text", text: "ok" }] } } as any);
    // Graft-triggering user turn with assistant confirmation prose -> must be stripped from user_ask
    sm.append({ type: "message", message: { role: "user", content: "切回上面继续" } } as any);
    const g2 = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "好的，这就把当前进度打包切回到前面的共享节点继续处理下一项任务。" },
          { type: "toolCall", id: "g2", name: "acm_graft", arguments: {} },
        ],
      },
    } as any);
    const firstSummaryLine = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch()).lineById.get(firstSummaryId)!;
    await h.tools.get("acm_graft")!.execute(
      "g2",
      { to: `L${firstSummaryLine}`, headline: "阶段小结", payload: [{ ref: "current_user" }, { text: "Continue after checkpoint." }] },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "g2", toolName: "acm_graft", content: [{ type: "text", text: "Graft staged -> L" + firstSummaryLine }] } } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: g2.id, toolResults: [{ isError: false }] }, { sessionManager: sm });

    // 3. A12 mixed-barrier branch: single codemode cell reads "src/barrier-guide.txt" then calls acm.graft
    const activeLeafAfterG2 = sm.getLeafId()!;
    sm.leafId = firstSummaryId;
    sm.append({ type: "message", message: { role: "user", content: "诊断图片缓存失效" } } as any);
    const gMix = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "cm-barrier",
            name: "codemode",
            arguments: { code: 'await read("src/barrier-guide.txt"); await acm.graft("root", "混合屏障排查", "Carry");' },
          },
        ],
      },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "cm-barrier",
      { to: "root", headline: "混合屏障排查", payload: "Carry" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "cm-barrier",
        toolName: "codemode",
        content: [{ type: "text", text: "Guide loaded\nGraft staged -> root (1 block(s), ~100 tokens, clearing VM)." }],
        details: { postBarrier: { tool: "acm_graft", ok: true, hasContent: false } },
      },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: gMix.id, toolResults: [{ toolCallId: "cm-barrier", isError: false }] }, { sessionManager: sm });

    // Restore active branch back to g2's summary and add a post-graft assistant reply (A19)
    sm.leafId = activeLeafAfterG2;
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Measured retry interval is 47 seconds." }] },
    } as any);

    // 4. A5 cap contention (maxCandidates=3): we already have 3 visible archived branches (g1's departed branch,
    //    g2's departed order branch, gMix's departed barrier branch). Now add a NEWER 4th sibling branch whose
    //    exclusive tail is fully hidden -> it MUST NOT steal a slot from the oldest visible branch!
    const activeLeafFinal = sm.getLeafId()!;
    sm.leafId = firstSummaryId;
    const hMsg = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "HIDDEN_ONLY" }] } } as any);
    sm.appendContextEdit(hMsg.id, null);
    sm.leafId = activeLeafFinal;

    let capturedState: any = null;
    let capturedQuestions: any = null;
    const mockRegistry = {
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
      classify: async (_m: any, ctx: any) => {
        capturedState = ctx.state;
        capturedQuestions = ctx.questions;
        return { stopReason: "stop", model: "jev-latest", answers: {} };
      },
    };
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "继续排查", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      { sessionManager: sm, model: { contextWindow: 200_000 }, modelRegistry: mockRegistry },
    );

    expect(capturedState).not.toBeNull();
    // A19 & A20: active_branch carries both earlier graft verbatim ref AND post-graft assistant reply
    expect(JSON.stringify(capturedState.active_branch)).toContain("RULE_A20: never re-sort by amount");
    expect(JSON.stringify(capturedState.active_branch)).toContain("47 seconds");

    const archEntries = Object.entries<any>(capturedState.archived_branches);
    // A5: maxCandidates=3 retains all 3 visible branches despite newer hidden sibling!
    expect(archEntries.length).toBe(3);
    expect(JSON.stringify(archEntries)).not.toContain("HIDDEN_ONLY");
    expect(archEntries.some(([, card]) => card.user_ask === "RULE_A20: never re-sort by amount")).toBe(true);

    // A9 + A11 + A12 (batch map) + A22 (duplicate CJK disambiguation)
    const orderEntry = archEntries.find(([, card]) => card.user_ask === "检查订单重复扣款");
    expect(orderEntry).toBeDefined();
    expect(orderEntry![0]).toContain("阶段小结");
    expect(orderEntry![0]).toContain("检查订单重复扣款");
    expect(orderEntry![1].conclusion).toBe("结论：缓存已修复。");
    expect(orderEntry![1].touched_paths).toBe("src/a.ts, src/b.ts, src/c.ts");
    expect(capturedQuestions.which_archived_branch.criteria[orderEntry![0]]).toContain("检查订单重复扣款");

    // A12 (mixed-barrier pre-graft read) + A22 (Chinese semantic key)
    const barrierEntry = archEntries.find(([, card]) => card.headline === "混合屏障排查");
    expect(barrierEntry).toBeDefined();
    expect(barrierEntry![0]).toContain("混合屏障排查");
    expect(barrierEntry![1].touched_paths).toContain("src/barrier-guide.txt");

    // 5. A6 exact 72_000 serialized budget + compact card degradation under heavy JSON escaping
    const hBudget = createHarness();
    const smBudget = createFakeSession("sess-a6-budget");
    const rootB = smBudget.append({ type: "message", message: { role: "user", content: "Root" } } as any);
    for (let i = 1; i <= 60; i++) {
      smBudget.leafId = rootB.id;
      smBudget.append({ type: "message", message: { role: "user", content: `Branch ${i}: ${"x".repeat(220)}` } } as any);
      smBudget.append({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `Conclusion ${i}: ${"y".repeat(220)}` },
            {
              type: "toolCall",
              id: `tc-${i}`,
              name: "codemode",
              arguments: {
                code: `const fs = [${Array.from({ length: 12 }, (_, j) => `"packages/svc_${i}/src/mod_${j}/file_${j}.ts"`).join(",")}]; await Promise.all(fs.map((f) => read(f)));`,
              },
            },
          ],
        },
      } as any);
      smBudget.append({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: `tc-${i}`,
          toolName: "codemode",
          content: [{ type: "text", text: "ok" }],
          details: {
            verifiedEffects: {
              commands: [
                { cmd: `pnpm test suite_${i}`, exitCode: 1, errTail: `AssertionError in module_${i}: ${"z".repeat(80)}` },
                { cmd: `pnpm build pkg_${i}`, exitCode: 1, errTail: `TypeError in pkg_${i}: ${"w".repeat(80)}` },
                { cmd: `pnpm lint pkg_${i}`, exitCode: 1, errTail: `LintError in pkg_${i}: ${"v".repeat(80)}` },
              ],
            },
          },
        },
      } as any);
    }
    smBudget.leafId = rootB.id;
    smBudget.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Active" }] } } as any);

    let budgetState: any = null;
    let budgetQuestions: any = null;
    await hBudget.emit(
      "before_agent_start",
      {
        messageType: "user",
        prompt: "Inspect escaped log: " + JSON.stringify({ payload: '"\\n\\\\"'.repeat(210) }),
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      },
      {
        sessionManager: smBudget,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            budgetState = ctx.state;
            budgetQuestions = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );
    expect(budgetState).not.toBeNull();
    const serializedLen = JSON.stringify(budgetState).length;
    expect(serializedLen).toBeLessThanOrEqual(72_000);
    const estTokens = estimateJevRequestTokens(budgetState, budgetQuestions);
    expect(estTokens).toBeGreaterThan(20_000);
    expect(estTokens).toBeLessThanOrEqual(27_000);
    const budgetCards = Object.values<any>(budgetState.archived_branches);
    expect(budgetCards.length).toBeLessThan(60);
    expect(budgetCards.some((c) => typeof c.label === "string" && c.conclusion === undefined)).toBe(true);
  });

  test("42. Round-2 review regressions (A6/A7/A10/A14): pre-barrier-only paths, post-barrier-error pure handoff stripping, toolCall-only replacement conclusion isolation, and non-root ancestor recent_turns retention", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-r2-review-e2e");

    // Ancestor work turn that will stay on active path after non-root graft (A14)
    sm.append({ type: "message", message: { role: "user", content: "Establish queue drain policy." } } as any);
    const ancAsst = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Quiescent drains require 83 seconds." }] },
    } as any);
    const ancLine = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch()).lineById.get(ancAsst.id)!;

    // Branch A (A10 + A6): mixed barrier cell reads README.md before acm.graft and README.en.md after acm.graft -> departed card keeps ONLY README.md
    sm.append({ type: "message", message: { role: "user", content: "Check Chinese docs then switch to English docs." } } as any);
    const gMix = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "cm-split",
            name: "codemode",
            arguments: { code: 'await read("README.md"); await acm.graft("L' + ancLine + '", "Chinese docs branch", "Carry"); await read("README.en.md");' },
          },
        ],
      },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "cm-split",
      { to: `L${ancLine}`, headline: "Chinese docs branch", payload: "Carry" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "cm-split",
        toolName: "codemode",
        content: [{ type: "text", text: "SOURCE CN\nGraft staged -> L" + ancLine }],
        details: { postBarrier: { tool: "acm_graft", ok: true, hasContent: true, text: "DEST EN" } },
      },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: gMix.id, toolResults: [{ toolCallId: "cm-split", isError: false }] }, { sessionManager: sm });

    // Branch B (A6 post-barrier error + A7 toolCall-only replacement): work turn with conclusion, followed by replaced toolCall-only entry,
    // followed by pure handoff turn whose post-barrier code failed (postBarrier.ok=false)
    sm.leafId = ancAsst.id;
    sm.append({ type: "message", message: { role: "user", content: "Measure queue latency." } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "结论：缓存已修复。" }] },
    } as any);
    const repAsst = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Verbose preamble" },
          { type: "toolCall", id: "cm-rep", name: "codemode", arguments: { description: "复核缓存", code: 'return 1;' } },
        ],
      },
    } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "cm-rep", toolName: "codemode", content: [{ type: "text", text: "1" }] } } as any);
    // context_edit strips prose and leaves only the toolCall block -> must NOT overwrite conclusion with "[toolCall: ...]"
    sm.appendContextEdit(repAsst.id, {
      content: [{ type: "toolCall", id: "cm-rep", name: "codemode", arguments: { description: "复核缓存", code: "return 1;" } }],
    });
    sm.append({ type: "message", message: { role: "user", content: "Return to checkpoint with brief handoff." } } as any);
    const gPostErr = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "cm-pe",
            name: "codemode",
            arguments: { code: 'await acm.graft("L' + ancLine + '", "Latency branch", "Carry"); await read("next-stage-report.txt");' },
          },
        ],
      },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "cm-pe",
      { to: `L${ancLine}`, headline: "Latency branch", payload: "Carry" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "cm-pe",
        toolName: "codemode",
        content: [{ type: "text", text: "Graft staged -> L" + ancLine }],
        details: { postBarrier: { tool: "acm_graft", ok: false, hasContent: true, text: "ENOENT next-stage-report.txt" } },
      },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: gPostErr.id, toolResults: [{ toolCallId: "cm-pe", isError: false }] }, { sessionManager: sm });

    // Post-graft reply on active branch (sits after non-root branch_summary over ancAsst)
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "收到。" }] } } as any);

    let capturedState: any = null;
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "Next check", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: sm,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            capturedState = ctx.state;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );

    expect(capturedState).not.toBeNull();
    // A14: ancestor turn before non-root branch_summary AND post-graft reply are BOTH in active_branch.recent_turns
    const activeJson = JSON.stringify(capturedState.active_branch.recent_turns);
    expect(activeJson).toContain("83 seconds");
    expect(activeJson).toContain("收到。");

    const cards = Object.values<any>(capturedState.archived_branches);
    // A10: mixed barrier card includes README.md (pre-barrier) and excludes README.en.md (post-barrier)
    const docsCard = cards.find((c) => c.headline === "Chinese docs branch");
    expect(docsCard).toBeDefined();
    expect(docsCard.touched_paths).toBe("README.md");

    // A6 (postBarrier.ok=false pure handoff stripped & no post-barrier path) + A7 (toolCall-only replacement does not overwrite conclusion)
    const latCard = cards.find((c) => c.headline === "Latency branch");
    expect(latCard).toBeDefined();
    expect(latCard.user_ask).toBe("Measure queue latency.");
    expect(latCard.conclusion).toBe("结论：缓存已修复。");
    expect(latCard.touched_paths).toBeUndefined();
  });

  test("43. Unified API contracts: acm.path view=nodes + 1-based offset/nextOffset (A01 regression), acm.read lineNumbers + next continuation, acm.search pattern/matches/truncated/flags, acm.tree tokens", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-unified-api");
    const longSingleLine = "HEAD_" + "x".repeat(45) + "_TAIL";
    const e1 = sm.append({ type: "message", message: { role: "user", content: "Alpha case: FooBar()" } } as any);
    const e2 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "line1\nline2\n" + longSingleLine }] } } as any);
    const e3 = sm.append({ type: "message", message: { role: "user", content: "Second FooBar() hit" } } as any);
    const e4 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Third foobar() hit" }] } } as any);
    const ctx = { sessionManager: sm };

    // 1. acm_tree exposes tokens (not estimatedTokens)
    const treeRes = await h.tools.get("acm_tree")!.execute("u-tree", {}, undefined, undefined, ctx);
    expect(typeof treeRes.structuredContent.branches[0].tokens).toBe("number");
    expect(treeRes.structuredContent.branches[0].estimatedTokens).toBeUndefined();

    // 2. acm_path default view returns { view: "nodes", nodes } (A01 regression: p.nodes.filter works) + 1-based offset/nextOffset
    const pathAll = await h.tools.get("acm_path")!.execute("u-path-all", {}, undefined, undefined, ctx);
    expect(pathAll.structuredContent.view).toBe("nodes");
    expect(pathAll.structuredContent.offset).toBe(1);
    expect(pathAll.structuredContent.items).toBeUndefined();
    const userNodes = pathAll.structuredContent.nodes.filter((n: any) => n.role === "user");
    expect(userNodes).toHaveLength(2);

    const pathP1 = await h.tools.get("acm_path")!.execute("u-path-p1", { offset: 1 }, undefined, undefined, ctx);
    expect(pathP1.structuredContent.nodes.map((n: any) => n.ref)).toEqual(["L2", "L3", "L4", "L5"]);
    expect(pathP1.structuredContent.truncated).toBe(false);
    expect(pathP1.structuredContent.nextOffset).toBeUndefined();

    const pathP2 = await h.tools.get("acm_path")!.execute("u-path-p2", { offset: 3 }, undefined, undefined, ctx);
    expect(pathP2.structuredContent.nodes.map((n: any) => n.ref)).toEqual(["L4", "L5"]);
    expect(pathP2.structuredContent.truncated).toBe(false);
    expect(pathP2.structuredContent.nextOffset).toBeUndefined();

    const pathZero = await h.tools.get("acm_path")!.execute("u-path-0", { offset: 0 }, undefined, undefined, ctx);
    expect(pathZero.isError).toBe(true);

    // 3. acm_read lineNumbers + lossless next continuation over char-truncated and line-truncated slices
    const rLineNum = await h.tools.get("acm_read")!.execute("u-read-ln", { ref: "L3", offset: 1, limit: 2, lineNumbers: true }, undefined, undefined, ctx);
    expect(rLineNum.structuredContent.text).toBe("1: line1\n2: line2");
    expect(rLineNum.structuredContent.truncated).toBe(true);
    expect(rLineNum.structuredContent.next).toEqual({ offset: 3, limit: 2, lineNumbers: true });

    // Char-truncated single line reassembled via next
    let reassembled = "";
    let cur: any = { ref: "L3", offset: 3, limit: 1, maxChars: 20 };
    let steps = 0;
    while (true) {
      const r = await h.tools.get("acm_read")!.execute("u-read-c-" + steps, cur, undefined, undefined, ctx);
      reassembled += r.structuredContent.text;
      steps++;
      if (!r.structuredContent.truncated) break;
      expect(r.structuredContent.next).toBeDefined();
      cur = { ref: "L3", ...r.structuredContent.next, maxChars: 20 };
      expect(steps).toBeLessThan(10);
    }
    expect(steps).toBeGreaterThanOrEqual(3);
    expect(reassembled).toBe(longSingleLine);

    // 4. acm_search pattern/matches/truncated lookahead + literal/regex/ignoreCase/caseSensitive flags & conflicts
    const sLit = await h.tools.get("acm_search")!.execute("u-s1", { pattern: "FooBar()" }, undefined, undefined, ctx);
    expect(sLit.structuredContent.pattern).toBe("FooBar()");
    expect(sLit.structuredContent.hits).toBeUndefined();
    expect(sLit.structuredContent.count).toBe(3);
    expect(sLit.structuredContent.truncated).toBe(false);
    expect(sLit.structuredContent.matches).toHaveLength(3);

    const sCase = await h.tools.get("acm_search")!.execute("u-s2", { pattern: "FooBar()", caseSensitive: true }, undefined, undefined, ctx);
    expect(sCase.structuredContent.count).toBe(2);
    expect(sCase.structuredContent.truncated).toBe(false);

    // Full matches returned with no artificial limit cap
    const sAll = await h.tools.get("acm_search")!.execute("u-s3", { pattern: "FooBar()", caseSensitive: true }, undefined, undefined, ctx);
    expect(sAll.structuredContent.count).toBe(2);
    expect(sAll.structuredContent.truncated).toBe(false);

    // Conflicting flags rejected
    const sConflict1 = await h.tools.get("acm_search")!.execute("u-s5", { pattern: "Foo", literal: true, regex: true }, undefined, undefined, ctx);
    expect(sConflict1.isError).toBe(true);
    const sConflict2 = await h.tools.get("acm_search")!.execute("u-s6", { pattern: "Foo", ignoreCase: true, caseSensitive: true }, undefined, undefined, ctx);
    expect(sConflict2.isError).toBe(true);

    // Keep unused local vars referenced for typecheck cleanliness
    expect([e1.id, e2.id, e3.id, e4.id].length).toBe(4);
  });

  test("A5/A23: prepareArguments rejects non-integer numeric params before coercion & all first sentences <= 240 chars", () => {
    const h = createHarness();
    const pathTool = h.tools.get("acm_path")!;
    const readTool = h.tools.get("acm_read")!;
    // Non-integer floats & strings must throw before Ajv coerceTypes can truncate them
    for (const bad of [1.5, 0.5, "1.5", "1", NaN, Infinity, null, true]) {
      expect(() => pathTool.prepareArguments!({ offset: bad })).toThrow(/INVALID_INTEGER/);
      expect(() => readTool.prepareArguments!({ ref: "L1", offset: bad })).toThrow(/INVALID_INTEGER/);
      expect(() => readTool.prepareArguments!({ ref: "L1", charOffset: bad })).toThrow(/INVALID_INTEGER/);
      expect(() => readTool.prepareArguments!({ ref: "L1", limit: bad })).toThrow(/INVALID_INTEGER/);
      expect(() => readTool.prepareArguments!({ ref: "L1", maxChars: bad })).toThrow(/INVALID_INTEGER/);
    }

    // Valid integers (including charOffset: 0 and maxChars: 0) and omitted fields pass untouched
    const pArgs = { offset: 1 };
    expect(pathTool.prepareArguments!(pArgs)).toBe(pArgs);
    expect(pathTool.prepareArguments!({})).toEqual({});
    const rArgs = { ref: "L1", offset: 1, charOffset: 0, maxChars: 0, limit: 50 };
    expect(readTool.prepareArguments!(rArgs)).toBe(rArgs);

    // Every registered ACM tool's first sentence fits well within the 240-char budget
    // Match pi-codemode compactFirstSentence boundary (do not stop at `?` before closing `}`/`]`/`)`).
    for (const name of ["acm_tree", "acm_path", "acm_read", "acm_search", "acm_graft"]) {
      const desc = h.tools.get(name)!.description ?? "";
      const compact = desc.trim().replace(/\s+/g, " ");
      let end = -1;
      for (const m of compact.matchAll(/[.!?](?=\s|$)/g)) {
        const idx = m.index ?? -1;
        if (m[0] === "?" && /^\s*[}\])]/.test(compact.slice(idx + 1))) continue;
        end = idx;
        break;
      }
      const firstSentence = end === -1 ? compact : compact.slice(0, end + 1);
      expect(firstSentence.length).toBeLessThanOrEqual(240);
    }
  });

  test("INC1: acm_search rejects undeclared keys like legacy query via SearchParams additionalProperties: false", async () => {
    const { validateToolArguments } = await import("@earendil-works/pi-ai");
    const h = createHarness();
    const searchTool = h.tools.get("acm_search")!;
    expect(() =>
      validateToolArguments(searchTool as any, {
        type: "toolCall",
        id: "tc-inc1-bad",
        name: "acm_search",
        arguments: { pattern: "bronze", query: "silver" },
      }),
    ).toThrow(/query|additional/i);
    expect(() =>
      validateToolArguments(searchTool as any, {
        type: "toolCall",
        id: "tc-inc1-limit-neg",
        name: "acm_search",
        arguments: { pattern: "bronze", limit: -1 },
      }),
    ).toThrow(/limit|>= 0|minimum/i);
    expect(
      validateToolArguments(searchTool as any, {
        type: "toolCall",
        id: "tc-inc1-limit-zero",
        name: "acm_search",
        arguments: { pattern: "bronze", limit: 0 },
      }),
    ).toEqual({ pattern: "bronze", limit: 0 });
    expect(
      validateToolArguments(searchTool as any, {
        type: "toolCall",
        id: "tc-inc1-ok",
        name: "acm_search",
        arguments: { pattern: "bronze", scope: "all", limit: 10 },
      }),
    ).toEqual({ pattern: "bronze", scope: "all", limit: 10 });
  });

  test("acm_search honors limit (omit or 0 = unlimited, >0 caps with exact lookahead truncated) and rejects negative limit", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-search-limit");
    sm.append({ type: "message", message: { role: "user", content: "LIMIT_NEEDLE_FIRST" } } as any);
    sm.append({ type: "message", message: { role: "user", content: "LIMIT_NEEDLE_SECOND" } } as any);
    sm.append({ type: "message", message: { role: "user", content: "LIMIT_NEEDLE_THIRD" } } as any);
    const ctx = { sessionManager: sm };
    const searchTool = h.tools.get("acm_search")!;

    const limOmit = (await searchTool.execute("lim-omit", { pattern: "LIMIT_NEEDLE" }, undefined, undefined, ctx)).structuredContent as {
      count: number;
      truncated: boolean;
      matches: Array<{ snippet: string }>;
    };
    expect(limOmit.count).toBe(3);
    expect(limOmit.truncated).toBe(false);

    const lim0 = (await searchTool.execute("lim-0", { pattern: "LIMIT_NEEDLE", limit: 0 }, undefined, undefined, ctx)).structuredContent as {
      count: number;
      truncated: boolean;
      matches: Array<{ snippet: string }>;
    };
    expect(lim0.count).toBe(3);
    expect(lim0.truncated).toBe(false);

    const lim2 = (await searchTool.execute("lim-2", { pattern: "LIMIT_NEEDLE", limit: 2 }, undefined, undefined, ctx)).structuredContent as {
      count: number;
      truncated: boolean;
      matches: Array<{ snippet: string }>;
    };
    expect(lim2.count).toBe(2);
    expect(lim2.truncated).toBe(true);
    expect(lim2.matches.map((m) => m.snippet)).toEqual(["LIMIT_NEEDLE_THIRD", "LIMIT_NEEDLE_SECOND"]);

    const lim3 = (await searchTool.execute("lim-3", { pattern: "LIMIT_NEEDLE", limit: 3 }, undefined, undefined, ctx)).structuredContent as {
      count: number;
      truncated: boolean;
      matches: Array<{ snippet: string }>;
    };
    expect(lim3.count).toBe(3);
    expect(lim3.truncated).toBe(false);

    const lim5 = (await searchTool.execute("lim-5", { pattern: "LIMIT_NEEDLE", limit: 5 }, undefined, undefined, ctx)).structuredContent as {
      count: number;
      truncated: boolean;
    };
    expect(lim5.count).toBe(3);
    expect(lim5.truncated).toBe(false);

    const invalid = await searchTool.execute("lim-neg", { pattern: "LIMIT_NEEDLE", limit: -1 }, undefined, undefined, ctx);
    expect((invalid as any).isError).toBe(true);
  });

  test("46. Jev billing optimization: CJK+CamelCase token budget caps state+questions <= 27k, flattens paths/errors, strips shared path_base, and omits redundant files from choice criteria", async () => {
    // 1. Unit checks for home shortening & common path_base boundary
    expect(shortenHomePath("/Users/alice/Coding/app/src/index.ts")).toBe("~/Coding/app/src/index.ts");
    expect(shortenHomePath("/home/bob/work/a.ts")).toBe("~/work/a.ts");
    expect(
      extractCommonPathBase([
        "/Users/alice/Coding/demo-app/src/archiveHints.ts",
        "/Users/alice/Coding/demo-app/src/contextProjection.ts",
      ]),
    ).toBe("~/Coding/demo-app/src/");
    // Mixed relative + absolute paths must NOT strip a misleading path_base
    expect(
      extractCommonPathBase([
        "/Users/alice/Coding/demo-app/src/a.ts",
        "README.md",
      ]),
    ).toBe("");

    // 2. End-to-end 60 heavy CJK + CamelCase archived branches stay strictly within 28k Jev token budget
    const h = createHarness();
    const sm = createFakeSession("sess-jev-cjk-budget");
    const root = sm.append({ type: "message", message: { role: "user", content: "初始化会话" } } as any);

    for (let i = 1; i <= 60; i++) {
      sm.leafId = root.id;
      sm.append({
        type: "message",
        message: {
          role: "user",
          content: `第${i}个分支：排查中文会话长上下文切枝时历史约束丢失、驼峰文件名计费膨胀与单题超限的问题记录，补充细节编号${i}。`.repeat(2),
        },
      } as any);
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: `第${i}轮结论：确认需要按中文与驼峰分词倍率估算计费总量，避免撞穿默认三万二千七百三十六的单题上限并拍平数组结构。`.repeat(2),
            },
            {
              type: "toolCall",
              id: `tc-cn-${i}`,
              name: "codemode",
              arguments: {
                code: `const fs = [${Array.from({ length: 10 }, (_, j) => `"/Users/alice/Coding/demo-app/src/mod${i}/ArchiveHintBuilder${j}.ts"`).join(",")}]; await Promise.all(fs.map((f) => read(f)));`,
              },
            },
          ],
        },
      } as any);
      sm.append({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: `tc-cn-${i}`,
          toolName: "codemode",
          content: [{ type: "text", text: "ok" }],
          details: {
            verifiedEffects: {
              commands: [
                { cmd: `bun test suite_${i}`, exitCode: 1, errTail: `AssertionError 中文断言失败模块_${i}` },
                { cmd: `tsc --noEmit pkg_${i}`, exitCode: 2, errTail: `TypeError 类型不匹配_${i}` },
              ],
            },
          },
        },
      } as any);
    }

    // Active branch with shared path prefix
    sm.leafId = root.id;
    sm.append({ type: "message", message: { role: "user", content: "查看当前活动文件" } } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "已读取入口文件。" },
          { type: "toolCall", id: "tc-act", name: "read", arguments: { path: "/Users/alice/Coding/demo-app/src/index.ts" } },
        ],
      },
    } as any);

    let capturedState: any = null;
    let capturedQuestions: any = null;
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "回看刚才排查的中文截断问题", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: sm,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            capturedState = ctx.state;
            capturedQuestions = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );

    expect(capturedState).not.toBeNull();
    expect(capturedState.path_base).toBe("~/Coding/demo-app/src/");
    expect(JSON.stringify(capturedState).length).toBeLessThanOrEqual(72_000);
    const estTotal = estimateJevRequestTokens(capturedState, capturedQuestions);
    expect(estTotal).toBeLessThanOrEqual(27_000);

    // Active branch paths stripped & flattened to single string
    const activeTurnVals = Object.values<any>(capturedState.active_branch.recent_turns);
    expect(activeTurnVals[activeTurnVals.length - 1].touched_paths).toBe("index.ts");

    // Archived cards: flattened strings, stripped path_base, preserved semantic keys, slim choice criteria without "files:"
    const archEntries = Object.entries<any>(capturedState.archived_branches);
    expect(archEntries.length).toBeGreaterThan(10);
    expect(archEntries.length).toBeLessThan(60);
    for (const [key, card] of archEntries) {
      expect(key).toMatch(/^L\d+_/);
      if (card.touched_paths !== undefined) {
        expect(typeof card.touched_paths).toBe("string");
        expect(card.touched_paths).not.toContain("/Users/alice/");
        expect(card.touched_paths).not.toContain("~/Coding/demo-app/src/");
      }
      if (card.errors !== undefined) {
        expect(typeof card.errors).toBe("string");
      }
      const crit = capturedQuestions.which_archived_branch.criteria[key];
      expect(typeof crit).toBe("string");
      expect(crit).not.toContain("files:");
      expect(crit.length).toBeLessThanOrEqual(80);
    }
  });

  test("47. Review regressions (A4/A10/A13/A16): public buildActiveBranchSummary preserves path arrays, duplicate-title colliding choice criteria fall back to conclusion, and budget packing computes path_base/choice costs on retained set only", async () => {
    // 1. A16: 2-arg public buildActiveBranchSummary keeps unshortened touched_paths string[]
    const smPub = createFakeSession("sess-a16-pub");
    smPub.append({ type: "message", message: { role: "user", content: "Inspect retry queue" } } as any);
    smPub.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Checked RetryQueue." },
          { type: "toolCall", id: "tc-pub", name: "read", arguments: { path: "/Users/dev/workspace/payments/src/RetryQueue.ts" } },
        ],
      },
    } as any);
    const pubIdx = buildSessionIndex(smPub.getEntries(), smPub.getSessionId(), smPub.getBranch());
    const pubSummary = buildActiveBranchSummary(pubIdx, smPub.getBranch()) as any;
    const pubTurns = Object.values<any>(pubSummary.recent_turns);
    expect(pubTurns[0].touched_paths).toEqual(["/Users/dev/workspace/payments/src/RetryQueue.ts"]);

    // 2. A13 + A10 (repeated single unique path): duplicate-title branches with identical follow-up prompt
    //    differentiate choice criteria via visible conclusion, and two references to one long path still extract path_base
    const hDup = createHarness();
    const smDup = createFakeSession("sess-a13-a10");
    const rootDup = smDup.append({ type: "message", message: { role: "user", content: "Root" } } as any);

    const makeDupBranch = async (id: string, conclusion: string) => {
      smDup.leafId = rootDup.id;
      smDup.append({ type: "message", message: { role: "user", content: "按刚才的方案继续，完成后告诉我结论。" } } as any);
      const a = smDup.append({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: conclusion },
            { type: "toolCall", id: `tc-${id}`, name: "read", arguments: { path: "/Users/dev/workspace/payments/src/RetryQueue.ts" } },
          ],
        },
      } as any);
      const g = smDup.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: `g-${id}`, name: "acm_graft", arguments: {} }] },
      } as any);
      await hDup.tools.get("acm_graft")!.execute(
        `g-${id}`,
        { to: "root", headline: "阶段小结", payload: "Carry" },
        undefined,
        undefined,
        { sessionManager: smDup },
      );
      smDup.append({ type: "message", message: { role: "toolResult", toolCallId: `g-${id}`, toolName: "acm_graft", content: [{ type: "text", text: "ok" }] } } as any);
      await hDup.emit("turn_end", { outcome: "completed", messageEntryId: g.id, toolResults: [{ isError: false }] }, { sessionManager: smDup });
      expect(a.id).toBeTruthy();
    };

    await makeDupBranch("ord", "回调重试导致同一订单被扣两次。");
    await makeDupBranch("img", "缩略图请求遗漏了缓存键中的尺寸。");
    smDup.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Active." },
          { type: "toolCall", id: "tc-act-dup", name: "read", arguments: { path: "/Users/dev/workspace/payments/src/RetryQueue.ts" } },
        ],
      },
    } as any);

    let dupState: any = null;
    let dupQs: any = null;
    await hDup.emit(
      "before_agent_start",
      { messageType: "user", prompt: "看下前面结论", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: smDup,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            dupState = ctx.state;
            dupQs = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );
    expect(dupState.path_base).toBe("~/workspace/payments/src/");
    const dupDescs = Object.values<string>(dupQs.which_archived_branch.criteria);
    expect(new Set(dupDescs).size).toBe(2);
    expect(dupDescs.some((d) => d.includes("回调重试导致同一订单被扣两次"))).toBe(true);
    expect(dupDescs.some((d) => d.includes("缩略图请求遗漏了缓存键中的尺寸"))).toBe(true);

    // 3. A10 (evicted outlier branch): an evicted oldest branch with an outlier path (docs/setup.md)
    //    must not suppress path_base for the retained branches that all live under services/payments/src/.
    const hPack = createHarness();
    const smPack = createFakeSession("sess-a10-pack");
    const rootP = smPack.append({ type: "message", message: { role: "user", content: "Root" } } as any);
    smPack.leafId = rootP.id;
    smPack.append({ type: "message", message: { role: "user", content: `旧分支${"甲".repeat(200)}` } } as any);
    smPack.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: `旧结论${"乙".repeat(200)}` },
          { type: "toolCall", id: "tc-old-out", name: "read", arguments: { path: "docs/setup.md" } },
        ],
      },
    } as any);
    for (let i = 1; i <= 55; i++) {
      smPack.leafId = rootP.id;
      smPack.append({ type: "message", message: { role: "user", content: `模块${i}排查：${"中文细节内容测试".repeat(28)}` } } as any);
      smPack.append({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: `模块${i}结论：${"处理结果说明文本".repeat(28)}` },
            {
              type: "toolCall",
              id: `tc-p-${i}`,
              name: "codemode",
              arguments: {
                code: `const fs = [${Array.from({ length: 8 }, (_, j) => `"services/payments/src/mod${i}/Worker${j}.ts"`).join(",")}]; await Promise.all(fs.map((f) => read(f)));`,
              },
            },
          ],
        },
      } as any);
    }
    smPack.leafId = rootP.id;
    smPack.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Active" },
          { type: "toolCall", id: "tc-p-act", name: "read", arguments: { path: "services/payments/src/index.ts" } },
        ],
      },
    } as any);

    let packState: any = null;
    let packQs: any = null;
    await hPack.emit(
      "before_agent_start",
      { messageType: "user", prompt: "继续检查支付模块", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: smPack,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            packState = ctx.state;
            packQs = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );
    expect(packState.path_base).toBe("services/payments/src/");
    expect(JSON.stringify(packState.archived_branches)).not.toContain("docs/setup.md");
    expect(estimateJevRequestTokens(packState, packQs)).toBeLessThanOrEqual(27_000);
    expect(JSON.stringify(packState).length).toBeLessThanOrEqual(72_000);

    // 4. A4 (single-variable control): changing ONLY evicted older branches' headlines so they
    //    collide with retained branches' headlines must NOT downgrade any retained full card to
    //    compact (choice disambiguation cost is computed on the retained set, not all candidates).
    const runRepeatSession = async (duplicateOlderHeadlines: boolean) => {
      const hA4 = createHarness();
      const smA4 = createFakeSession(`sess-a4-${duplicateOlderHeadlines ? "dup" : "ctrl"}`);
      const rootA4 = smA4.append({ type: "message", message: { role: "user", content: "Root" } } as any);
      for (let round = 1; round <= 2; round++) {
        for (let i = 1; i <= 40; i++) {
          smA4.leafId = rootA4.id;
          smA4.append({
            type: "message",
            message: { role: "user", content: `第${round}轮核查模块${i}：${"详细排查说明与上下文记录".repeat(18)}` },
          } as any);
          smA4.append({
            type: "message",
            message: {
              role: "assistant",
              content: [
                { type: "text", text: `第${round}轮结论模块${i}：${"最终确认结果与约束条件".repeat(18)}` },
                {
                  type: "toolCall",
                  id: `tc-a4-${round}-${i}`,
                  name: "codemode",
                  arguments: {
                    code: `const fs = [${Array.from({ length: 10 }, (_, j) => `"services/core/mod${i}/PartWorkerHandler${j}.ts"`).join(",")}]; await Promise.all(fs.map((f) => read(f)));`,
                  },
                },
              ],
            },
          } as any);
          smA4.append({
            type: "message",
            message: {
              role: "toolResult",
              toolCallId: `tc-a4-${round}-${i}`,
              toolName: "codemode",
              content: [{ type: "text", text: "ok" }],
              details: {
                verifiedEffects: {
                  commands: [
                    { cmd: `bun test core_mod_${i}`, exitCode: 1, errTail: `AssertionError 核心模块校验失败_${round}_${i}` },
                    { cmd: `tsc --noEmit core_mod_${i}`, exitCode: 2, errTail: `TypeError 类型约束不匹配_${round}_${i}` },
                  ],
                },
              },
            },
          } as any);
          const gCall = smA4.append({
            type: "message",
            message: { role: "assistant", content: [{ type: "toolCall", id: `g-a4-${round}-${i}`, name: "acm_graft", arguments: {} }] },
          } as any);
          const headline =
            round === 1 && !duplicateOlderHeadlines ? `历史归档主题_${i}` : `核心模块主题_${i}`;
          await hA4.tools.get("acm_graft")!.execute(
            `g-a4-${round}-${i}`,
            { to: "root", headline, payload: "Carry" },
            undefined,
            undefined,
            { sessionManager: smA4 },
          );
          smA4.append({
            type: "message",
            message: { role: "toolResult", toolCallId: `g-a4-${round}-${i}`, toolName: "acm_graft", content: [{ type: "text", text: "ok" }] },
          } as any);
          await hA4.emit(
            "turn_end",
            { outcome: "completed", messageEntryId: gCall.id, toolResults: [{ isError: false }] },
            { sessionManager: smA4 },
          );
        }
      }
      smA4.leafId = rootA4.id;
      smA4.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Active" }] } } as any);

      let capturedState: any = null;
      let capturedQs: any = null;
      await hA4.emit(
        "before_agent_start",
        { messageType: "user", prompt: "查看最近一轮核查结果", systemPrompt: "base", systemPromptOptions: { sections: {} } },
        {
          sessionManager: smA4,
          model: { contextWindow: 200_000 },
          modelRegistry: {
            findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
            classify: async (_m: any, ctx: any) => {
              capturedState = ctx.state;
              capturedQs = ctx.questions;
              return { stopReason: "stop", model: "jev-latest", answers: {} };
            },
          },
        },
      );
      return { state: capturedState, qs: capturedQs, sm: smA4 };
    };

    const dup = await runRepeatSession(true);
    const dupCards = Object.entries<any>(dup.state.archived_branches);
    // Ensure round-1 duplicate-headline branches were evicted (only round-2 branches survive)
    expect(dupCards.length).toBeGreaterThan(15);
    expect(dupCards.length).toBeLessThan(40);
    // Every retained Choice criterion must be the short unique headline (no duplicate-title inflation)
    for (const [k, card] of dupCards) {
      expect(dup.qs.which_archived_branch.criteria[k]).toBe(card.headline);
    }
    // For the newest retained card that degraded to compact (if any), restoring its full card in
    // the exact final (state, qs) MUST genuinely exceed the 27k-token or 72k-char budget (proving
    // it was never falsely downgraded by evicted duplicate-title candidates).
    const compactEntries = dupCards.filter(([, c]) => c.user_ask === undefined);
    expect(compactEntries.length).toBeGreaterThan(0);
    const [newestCompactKey] = compactEntries[compactEntries.length - 1]!;
    const cand = buildArchiveCandidates(
      dup.sm.getEntries(),
      dup.sm.getBranch(),
      dup.sm.getSessionId(),
      dup.sm.getLeafId(),
    ).candidates.find((c) => c.semanticKey === newestCompactKey)!;
    const upgradedState = structuredClone(dup.state);
    const base = dup.state.path_base ?? "";
    upgradedState.archived_branches[newestCompactKey] = {
      headline: cand.headline,
      user_ask: cand.userAsk,
      conclusion: cand.conclusion,
      touched_paths: cand.touchedPaths.map((p) => (base && p.startsWith(base) ? p.slice(base.length) : p)).join(", "),
      errors: cand.errors.join("; "),
    };
    const overTokens = estimateJevRequestTokens(upgradedState, dup.qs) > 27_000;
    const overChars = JSON.stringify(upgradedState).length > 72_000;
    expect(overTokens || overChars).toBe(true);

    // 5. Round-2 A2: long headlines colliding after 80-char clip AND 3-way fallback collision
    //    both disambiguate via visible conclusions without restoring files: or changing semanticKey.
    const hA2 = createHarness();
    const smA2 = createFakeSession("sess-r2-a2");
    const rootA2 = smA2.append({ type: "message", message: { role: "user", content: "Root" } } as any);
    const addGrafted = async (id: string, ask: string, conclusion: string, headline: string) => {
      smA2.leafId = rootA2.id;
      smA2.append({ type: "message", message: { role: "user", content: ask } } as any);
      smA2.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: conclusion }] } } as any);
      const g = smA2.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: `g-${id}`, name: "acm_graft", arguments: {} }] },
      } as any);
      await hA2.tools.get("acm_graft")!.execute(
        `g-${id}`,
        { to: "root", headline, payload: "Carry" },
        undefined,
        undefined,
        { sessionManager: smA2 },
      );
      smA2.append({ type: "message", message: { role: "toolResult", toolCallId: `g-${id}`, toolName: "acm_graft", content: [{ type: "text", text: "ok" }] } } as any);
      await hA2.emit("turn_end", { outcome: "completed", messageEntryId: g.id, toolResults: [{ isError: false }] }, { sessionManager: smA2 });
    };
    const sharedPrefix = "Investigate duplicate payment callbacks after retry queue recovery in the integration ";
    await addGrafted("long1", "Check capture path", "Capture webhook lacked idempotency key.", `${sharedPrefix}capture path`);
    await addGrafted("long2", "Check refunds path", "Refund job retried after partial write.", `${sharedPrefix}refunds path`);
    await addGrafted("tri1", "继续核对。", "下一步核对退款流水。", "回放核查");
    await addGrafted("tri2", "继续核对。", "订单扣款已幂等修复。", "回放核查");
    await addGrafted("tri3", "下一步核对退款流水。", "退款记录已经补齐。", "回放核查");
    smA2.leafId = rootA2.id;
    smA2.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Active" }] } } as any);

    let a2Qs: any = null;
    await hA2.emit(
      "before_agent_start",
      { messageType: "user", prompt: "看下退款记录和捕获路径", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: smA2,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            a2Qs = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );
    const a2Descs = Object.values<string>(a2Qs.which_archived_branch.criteria);
    expect(a2Descs.length).toBe(5);
    expect(new Set(a2Descs).size).toBe(5);
    expect(a2Descs.some((d) => d.includes("Capture webhook lacked idempotency key."))).toBe(true);
    expect(a2Descs.some((d) => d.includes("Refund job retried after partial write."))).toBe(true);
    expect(a2Descs.some((d) => d.includes("退款记录已经补齐。"))).toBe(true);
  });

  test("48. Batch ACM-A regressions (ACM-08/ACM-10): tools.acm_graft preview skip and forked graft target header line", async () => {
    // ACM-08: codemode calling tools.acm_graft() is treated as graft-only assistant entry
    const h = createHarness();
    const sm = createFakeSession("sess-acm-a");
    sm.append({ type: "message", message: { role: "user", content: "Check schema constraints." } } as any);
    const realReply = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Audit schema constraints." }] },
    } as any);
    const graftCall = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "cm-raw-graft",
            name: "codemode",
            arguments: { code: 'await tools.acm_graft({to:"root",headline:"Schema constraints",payload:"carry-D"});' },
          },
        ],
      },
    } as any);
    await h.tools.get("acm_graft")!.execute(
      "cm-raw-graft",
      { to: "root", headline: "Schema constraints", payload: "carry-D" },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "cm-raw-graft",
        toolName: "codemode",
        content: [{ type: "text", text: "" }],
        details: { barrier: { tool: "acm_graft", ok: true }, result: { ok: true } },
      },
    } as any);
    await h.emit("turn_end", { outcome: "completed", messageEntryId: graftCall.id, toolResults: [{ isError: false }] }, { sessionManager: sm });

    const treeRes = await h.tools.get("acm_tree")!.execute("t1", {}, undefined, undefined, { sessionManager: sm });
    const treeJson = JSON.parse(treeRes.content[0].text);
    const archived = treeJson.branches.find((b: any) => !b.active);
    expect(archived.preview).toBe("Audit schema constraints.");
    expect(archived.lastContentRef).toBe(`L${sm.entries.findIndex((e) => e.id === realReply.id) + 2}`);

    // ACM-10: projected graft header resolves targetId to current line after fork shifts coordinates
    const forkedSm = createFakeSession("sess-acm-a-forked");
    const targetNode = forkedSm.append({ type: "message", message: { role: "user", content: "Anchor target" } } as any); // L2
    const summaryEntry = forkedSm.append({
      type: "branch_summary",
      fromId: "missing-old-origin",
      summary: "carried",
      details: {
        kind: "acm_graft",
        target: "L15",
        targetId: targetNode.id,
        origin: { sessionId: "sess-old", entryId: "missing-old-origin", line: 18 },
        blocks: [{ kind: "synthesis", text: "summary" }],
      },
    } as any);
    const projected = projectAcmContextWithDiagnostics(
      [{ role: "branchSummary", summary: "carried", fromId: "missing-old-origin", timestamp: new Date(summaryEntry.timestamp).getTime() } as any],
      forkedSm.getBranch(),
      forkedSm.getEntries(),
      forkedSm.getSessionId(),
    );
    const headerText = (projected.messages[0] as any).content[0].text as string;
    expect(headerText).toContain("[ACM GRAFT · to L2 · origin L18 (unavailable)]");
    expect(headerText).not.toContain("to L15");

    // When targetId is absent from the forked session, mark target unavailable instead of claiming old line
    const missingSm = createFakeSession("sess-acm-a-missing");
    const missingSummary = missingSm.append({
      type: "branch_summary",
      fromId: "missing-old-origin",
      summary: "carried",
      details: {
        kind: "acm_graft",
        target: "L15",
        targetId: "nonexistent-target-id",
        origin: { sessionId: "sess-old", entryId: "missing-old-origin", line: 18 },
        blocks: [{ kind: "synthesis", text: "summary" }],
      },
    } as any);
    const missingProj = projectAcmContextWithDiagnostics(
      [{ role: "branchSummary", summary: "carried", fromId: "missing-old-origin", timestamp: new Date(missingSummary.timestamp).getTime() } as any],
      missingSm.getBranch(),
      missingSm.getEntries(),
      missingSm.getSessionId(),
    );
    expect((missingProj.messages[0] as any).content[0].text).toContain("[ACM GRAFT · to L15 (unavailable) · origin L18 (unavailable)]");
  });

  test("49. Batch ACM-B regressions (ACM-02/ACM-03/ACM-04): strict raw payload validation, custom_message boundary draft safety, and staged barrier page handoff metadata", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-acm-b");
    sm.append({ type: "message", message: { role: "user", content: "Initial task" } } as any); // L2
    const a1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-b1", name: "acm_graft", arguments: {} }] },
    } as any); // L3

    const graftTool = h.tools.get("acm_graft")!;
    // ACM-02: prepareArguments rejects non-string/non-array payloads & invalid block combinations before Ajv coercion
    expect(() => graftTool.prepareArguments!({ to: "root", headline: "h", payload: 42 })).toThrow(/INVALID_PAYLOAD/);
    expect(() =>
      graftTool.prepareArguments!({
        to: "root",
        headline: "h",
        payload: [{ text: "first" }, { ref: "current_user", refs: ["L999999"] }],
      }),
    ).toThrow(/INVALID_BLOCK/);
    expect(() =>
      graftTool.prepareArguments!({
        to: "root",
        headline: "h",
        payload: [{ range: ["L2", "L2"], refs: ["L2"] }],
      }),
    ).toThrow(/INVALID_BLOCK/);
    expect(() =>
      graftTool.prepareArguments!({
        to: "root",
        headline: "h",
        payload: [{ text: "ok", unexpected: true }],
      }),
    ).toThrow(/INVALID_BLOCK/);
    expect(() =>
      graftTool.prepareArguments!({
        to: "root",
        headline: "h",
        payload: [{ ref: 123 }],
      }),
    ).toThrow(/INVALID_REF/);

    // Direct prepareGraft also rejects { ref, refs }
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const badPrep = prepareGraft(idx, sm.getBranch(), "root", "h", [
      { text: "first" },
      { ref: "current_user", refs: ["L999999"] } as any,
    ]);
    expect(badPrep.ok).toBe(false);
    if (!badPrep.ok) expect(badPrep.code).toBe("INVALID_BLOCK");

    // ACM-03: custom_message boundary draft at turn_end blocks graft so host keeps the model-visible draft once
    const ctx = { sessionManager: sm, getContextUsage: () => ({ tokens: 1000, contextWindow: 200_000, percent: 0.5 }) };
    const staged = await graftTool.execute(
      "tc-b1",
      { to: "root", headline: "leaving", payload: [{ ref: "current_user" }] },
      undefined,
      undefined,
      ctx,
    );
    expect(staged.isError).toBeUndefined();
    expect(staged.details.targetId).toBeNull();
    expect(Array.isArray(staged.details.handedOffPageIds)).toBe(true);

    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-b1", toolName: "acm_graft", content: [{ type: "text", text: "staged" }] },
    } as any);
    const leafBefore = sm.getLeafId();
    const turnEndResult = await h.emit(
      "turn_end",
      {
        outcome: "completed",
        messageEntryId: a1.id,
        message: { role: "assistant", content: [] },
        toolResults: [{ toolCallId: "tc-b1", toolName: "acm_graft", isError: false, content: [{ type: "text", text: "staged" }] }],
        entries: [{ type: "custom_message", customType: "orchestra-review-due", content: "Please review", display: true }],
      },
      ctx,
    );
    // Graft must be dropped and drafts left unconsumed for host to commit once on active branch
    expect(turnEndResult).toBeUndefined();
    expect(sm.getLeafId()).toBe(leafBefore);
    expect(sm.getEntries().some((e) => e.type === "branch_summary")).toBe(false);
    expect(sm.getEntries().some((e) => e.type === "custom_message")).toBe(false);

    // ACM-04: staged graft details expose targetId and single-hop departed handedOffPageIds (excluding shared ancestors)
    const sm2 = createFakeSession("sess-acm-b-pages");
    sm2.append({ type: "message", message: { role: "user", content: "shared" } } as any);
    const sharedTool = sm2.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "shared-c", toolName: "codemode", details: { pageIds: ["p1"] }, content: [{ type: "text", text: "@p1" }] },
    } as any);
    // Archived branch A with p2
    sm2.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "arch-c", toolName: "codemode", details: { pageIds: ["p2"] }, content: [{ type: "text", text: "@p2" }] },
    } as any);
    const archSafe = sm2.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "arch done" }] } } as any);
    // Active branch B forked from sharedTool with p3 directly and p4 only via prior graft handoff
    sm2.branchWithSummary(
      sharedTool.id,
      "prior graft",
      { kind: "acm_graft", version: 1, preserveVm: false, structuredPageHandoff: true, handedOffPageIds: ["p4"], target: "L3", targetId: sharedTool.id, origin: null, blocks: [] },
      true,
    );
    sm2.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "dep-c", toolName: "codemode", details: { pageIds: ["p3"] }, content: [{ type: "text", text: "@p3" }] },
    } as any);
    sm2.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-leap", name: "acm_graft", arguments: {} }] },
    } as any);
    const idx2 = buildSessionIndex(sm2.getEntries(), sm2.getSessionId(), sm2.getBranch());
    const archSafeLine = `L${idx2.lineById.get(archSafe.id)}`;
    const leapRes = await graftTool.execute(
      "tc-leap",
      { to: archSafeLine, headline: "leaving B", payload: "Back to A" },
      undefined,
      undefined,
      { sessionManager: sm2, getContextUsage: () => ({ tokens: 1000, contextWindow: 200_000, percent: 0.5 }) },
    );
    expect(leapRes.isError).toBeUndefined();
    expect(leapRes.details.targetId).toBe(archSafe.id);
    // p3 is directly on departing branch B; p1 is a shared ancestor already on target ancestry; p4 was only handed off
    expect(leapRes.details.handedOffPageIds).toEqual(["p3"]);
  });

  test("50. Batch ACM-C regressions (ACM-05/11/12/13/14/17): system token load, native bash errors & absolute search paths, context_with_system graft projection, B->A model switch, compaction segment split, and sections anchor", async () => {
    // ACM-05: Effective system prompt & tool deltas reflected in both usage and no-usage viewports
    const smSys = createFakeSession("sess-acm-c-sys");
    smSys.append({
      type: "message",
      message: { role: "system", content: "base system", toolsAdded: [{ name: "read", description: "r".repeat(400) }] },
    } as any);
    smSys.append({ type: "message", message: { role: "user", content: "hi" } } as any);
    smSys.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], usage: { input: 5000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 5200 } },
    } as any);
    smSys.append({ type: "message", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }] } } as any);
    // Add a large tool declaration AFTER last usage
    smSys.append({
      type: "message",
      message: { role: "system", content: "", toolsAdded: [{ name: "huge_tool", description: "X".repeat(800) }] },
    } as any);
    const midSys = evaluateMidTurnViewportWithDiagnostics(
      smSys.getBranch(),
      smSys.getEntries(),
      smSys.getSessionId(),
      200_000,
      undefined,
    );
    expect(midSys.diagnostics.totalTokens).toBeGreaterThan(5350);

    // No-usage compaction with systemMessage snapshot
    const smCompSys = createFakeSession("sess-acm-c-comp-sys");
    const preUser = smCompSys.append({ type: "message", message: { role: "user", content: "old" } } as any);
    smCompSys.append({
      type: "compaction",
      summary: "short",
      firstKeptEntryId: preUser.id,
      tokensBefore: 10_000,
      systemMessage: { role: "system", content: "S".repeat(12_000) },
    } as any);
    smCompSys.append({ type: "message", message: { role: "user", content: "next" } } as any);
    const tvCompSys = buildTurnViewportWithDiagnostics(smCompSys.getBranch(), smCompSys.getEntries(), smCompSys.getSessionId(), 200_000);
    expect(tvCompSys.diagnostics.totalTokens).toBeGreaterThanOrEqual(3000);

    // ACM-11: Native bash tool failures extracted & absolute-path search commands ignored
    const smBashErr = createFakeSession("sess-acm-c-bash");
    const r0 = smBashErr.append({ type: "message", message: { role: "user", content: "root" } } as any);
    smBashErr.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "toolCall", id: "b-wc", name: "bash", arguments: { command: "wc -l missing.txt" } },
          { type: "toolCall", id: "b-grep", name: "bash", arguments: { command: "/usr/bin/grep NOMATCH native.txt" } },
        ],
      },
    } as any);
    smBashErr.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "b-wc",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "wc: missing.txt: No such file or directory\n\nCommand exited with code 1" }],
      },
    } as any);
    smBashErr.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "b-grep",
        toolName: "bash",
        isError: true,
        content: [{ type: "text", text: "Command exited with code 1" }],
      },
    } as any);
    smBashErr.leafId = r0.id;
    smBashErr.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "active" }] } } as any);
    const { candidates: bashCands } = buildArchiveCandidates(smBashErr.getEntries(), smBashErr.getBranch(), smBashErr.getSessionId(), smBashErr.getLeafId());
    expect(bashCands[0]!.errors).toHaveLength(1);
    expect(bashCands[0]!.errors[0]).toContain("wc -l missing.txt (exit=1)");
    expect(bashCands[0]!.errors[0]).not.toContain("grep");

    // ACM-12: Graft projection runs in context_with_system, preserving mid-conversation system & trailing plain system
    const h12 = createHarness();
    const sm12 = createFakeSession("sess-acm-c-12");
    const u12 = sm12.append({ type: "message", message: { role: "user", content: "ORIG_TASK" } } as any);
    const bs12 = sm12.append({
      type: "branch_summary",
      fromId: u12.id,
      summary: "carried",
      details: {
        kind: "acm_graft",
        version: 1,
        headline: "h",
        preserveVm: false,
        target: "root",
        targetId: null,
        origin: null,
        blocks: [{ kind: "synthesis", text: "Synthesized state" }],
      },
    } as any);
    const msgs12: any[] = [
      { role: "system", content: "lead" },
      { role: "branchSummary", summary: "carried", fromId: u12.id, timestamp: new Date(bs12.timestamp).getTime() },
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] },
      { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "ok" }] },
      { role: "system", content: "", sections: { tools: "updated" } },
    ];
    const res12 = await h12.emit("context_with_system", { messages: msgs12 }, { sessionManager: sm12, model: { contextWindow: 200_000 } });
    expect(res12?.messages).toHaveLength(5);
    expect((res12.messages[1] as any).customType).toBe("acm:graft");
    expect((res12.messages[4] as any).role).toBe("system");
    // Trailing plain/sections system message suppresses mid-turn viewport injection onto toolResult
    expect(JSON.stringify(res12.messages[3])).not.toContain("<acm_view>");

    // ACM-13: Direct B -> A switch after grafting to root with pre-graft model_change(A) opens new boundary
    const sm13 = createFakeSession("sess-acm-c-13");
    sm13.append({ type: "model_change", provider: "local-claude", modelId: "model-a" } as any);
    sm13.append({ type: "branch_summary", fromId: "prev", summary: "graft", details: { kind: "acm_graft", version: 1, preserveVm: false, target: "root", targetId: null, origin: null, blocks: [] } } as any);
    sm13.append({ type: "message", message: { role: "user", content: "u" } } as any);
    sm13.append({
      type: "message",
      message: { role: "assistant", provider: "local-openai", model: "model-b", content: [{ type: "text", text: "from B" }], usage: { input: 85_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 85_100 } },
    } as any);
    const mcA = sm13.append({ type: "model_change", provider: "local-claude", modelId: "model-a" } as any);
    const idx13 = buildSessionIndex(sm13.getEntries(), sm13.getSessionId(), sm13.getBranch());
    const cal13 = computeBranchCalibration(idx13, sm13.getBranch());
    expect(cal13.hasUsage).toBe(false);
    expect(resolveCurrentBoundaryId(sm13.getBranch())).toBe(mcA.id);

    // ACM-14: Pre-compaction kept entries and post-compaction entries do not merge across compaction boundary
    const sm14 = createFakeSession("sess-acm-c-14");
    const keptU = sm14.append({ type: "message", message: { role: "user", content: "Pre-compaction ask" } } as any); // L2
    sm14.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c14", name: "read", arguments: {} }] } } as any); // L3
    sm14.append({ type: "message", message: { role: "toolResult", toolCallId: "c14", toolName: "read", content: [{ type: "text", text: "r".repeat(40_000) }] } } as any); // L4
    sm14.append({ type: "compaction", summary: "Compact summary of file checks.", firstKeptEntryId: keptU.id, tokensBefore: 50_000 } as any); // L5
    sm14.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "After-compaction final reply" }] } } as any); // L6
    sm14.append({ type: "message", message: { role: "user", content: "Next question" } } as any); // L7
    const tv14 = buildTurnViewportWithDiagnostics(sm14.getBranch(), sm14.getEntries(), sm14.getSessionId(), 20_000);
    expect(tv14.text).toContain("L5");
    expect(tv14.text).not.toContain("L2..L6");
    expect(tv14.text).toContain("L2..L4");
    expect(tv14.text).toContain("L6");

    // ACM-17: Host sections system patch between before_agent_start and user message still delivers archive hints
    const h17 = createHarness();
    const sm17 = createFakeSession("sess-acm-c-17");
    const r17 = sm17.append({ type: "message", message: { role: "user", content: "root" } } as any);
    sm17.append({ type: "message", message: { role: "user", content: "Benchmark Redis latency" } } as any);
    sm17.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Redis p99 was 12ms." }] } } as any);
    sm17.leafId = r17.id;
    sm17.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "active" }] } } as any);
    const mockReg17 = {
      findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
      classify: async () => ({
        stopReason: "stop",
        model: "jev-latest",
        answers: {
          resumes_archived: { type: "bool", probability: 0.1 },
          recalls_archived: { type: "bool", probability: 0.91 },
          repeats_dead_end: { type: "bool", probability: 0.05 },
        },
      }),
    };
    const ctx17 = { sessionManager: sm17, model: { contextWindow: 200_000 }, modelRegistry: mockReg17 };
    const ask17 = "What was the Redis p99 latency?";
    await h17.emit("before_agent_start", { messageType: "user", prompt: ask17, systemPrompt: "base", systemPromptOptions: { sections: {} } }, ctx17);
    // Host inserts sections-only system patch before persisting user message
    sm17.append({ type: "message", message: { role: "system", content: "", sections: { review_style: "concise" } } } as any);
    sm17.append({ type: "message", message: { role: "user", content: ask17 } } as any);
    const res17 = await h17.emit("context_with_system", { messages: [{ role: "user", content: ask17 }] }, ctx17);
    expect(res17).toBeDefined();
    expect(JSON.stringify(res17.messages[0])).toContain("archived branches:");
  });
  test("51. acm_read truncated hint reports remaining lines/chars/pages and copyable next call, omitting hint when untruncated", async () => {
    const sm = SessionManager.inMemory("/tmp");
    const pi = createHarness();
    const ctx = { sessionManager: sm };

    const multiLines = Array.from({ length: 12 }, (_, i) => `row-${i + 1}-${"a".repeat(20)}`).join("\n");
    sm.appendMessage({ role: "user", content: multiLines, timestamp: 1 }); // L2
    const hugeLine = "Z".repeat(521_000);
    sm.appendMessage({ role: "user", content: hugeLine, timestamp: 2 }); // L3

    // Line-truncated read: hint reports remaining lines, chars, pages, and copyable Next call without nagging acm.search
    const rLine = await pi.tools.get("acm_read")!.execute("h-r1", { ref: "L2", offset: 1, limit: 4 }, undefined, undefined, ctx);
    const dLine = rLine.structuredContent as { truncated: boolean; hint?: string; next?: Record<string, unknown> };
    expect(dLine.truncated).toBe(true);
    expect(dLine.next).toEqual({ offset: 5, limit: 4 });
    expect(typeof dLine.hint).toBe("string");
    expect(dLine.hint).not.toContain("acm.search");
    expect(dLine.hint).toContain("8 lines");
    expect(dLine.hint).toContain("~2 pages left");

    // Char-truncated single-line read (above 512k default guardrail): reports remaining chars, ~1 page left, and charOffset continuation
    const rChar = await pi.tools.get("acm_read")!.execute("h-r2", { ref: "L3" }, undefined, undefined, ctx);
    const dChar = rChar.structuredContent as { truncated: boolean; hint?: string; returnedChars: number };
    expect(dChar.truncated).toBe(true);
    expect(dChar.returnedChars).toBe(512_000);
    expect(dChar.hint).not.toContain("acm.search");
    expect(dChar.hint).toContain("9000 chars");
    expect(dChar.hint).toContain("~1 page left");
    expect(dChar.hint).toContain("charOffset: 512000");

    // A9: explicit maxChars (small non-default and 0) is preserved in the copyable Next: hint
    const rSmallCap = await pi.tools.get("acm_read")!.execute("h-r-small", { ref: "L2", offset: 1, limit: 2, maxChars: 8, lineNumbers: true }, undefined, undefined, ctx);
    const dSmallCap = rSmallCap.structuredContent as { truncated: boolean; hint?: string; next?: Record<string, unknown> };
    expect(dSmallCap.truncated).toBe(true);
    expect(dSmallCap.hint).toContain("maxChars: 8");
    const nextMatch = /Next: acm\.read\("([^"]+)",\s*(\{[^}]+\})\)/.exec(dSmallCap.hint ?? "");
    expect(nextMatch).not.toBeNull();
    const parsedNextOpts = new Function(`return (${nextMatch![2]});`)() as Record<string, unknown>;
    const rSmallNext = await pi.tools.get("acm_read")!.execute("h-r-small-2", { ref: nextMatch![1], ...parsedNextOpts }, undefined, undefined, ctx);
    expect((rSmallNext.structuredContent as { returnedChars: number }).returnedChars).toBe(8);

    const rZeroCap = await pi.tools.get("acm_read")!.execute("h-r-zero", { ref: "L2", offset: 1, limit: 1, maxChars: 0 }, undefined, undefined, ctx);
    const dZeroCap = rZeroCap.structuredContent as { truncated: boolean; hint?: string };
    expect(dZeroCap.truncated).toBe(true);
    expect(dZeroCap.hint).toContain("maxChars: 0");

    // A4: fixed-width windows that each exceed maxChars count pages per window without merging across window boundaries
    const fixedRows = Array.from({ length: 41 }, (_, i) => `${String(i).padStart(2, "0")}${"x".repeat(39)}`).join("\n");
    sm.appendMessage({ role: "user", content: fixedRows, timestamp: 3 }); // L4
    const rPerWin = await pi.tools.get("acm_read")!.execute("h-r-perwin", { ref: "L4", offset: 1, limit: 1, maxChars: 40 }, undefined, undefined, ctx);
    expect((rPerWin.structuredContent as { hint?: string }).hint).toContain("~81 pages left");

    // Untruncated read omits hint
    const rFull = await pi.tools.get("acm_read")!.execute("h-r3", { ref: "L2", offset: 1, limit: 20 }, undefined, undefined, ctx);
    const dFull = rFull.structuredContent as { truncated: boolean; hint?: string };
    expect(dFull.truncated).toBe(false);
    expect(dFull.hint).toBeUndefined();
  });

  test("36. acm_path({ from }) on archived branches uses createBranchIndexView(index, rawPath) instead of active branch edits", async () => {
    const sm = createFakeSession("sess-path-branch-view");
    const sharedA = sm.append({ type: "message", message: { role: "user", content: "Shared ancestor A" } } as any);
    const sharedB = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Shared ancestor B" }] },
    } as any);

    // Archived branch hides sharedA and keeps sharedB unedited
    sm.appendContextEdit(sharedA.id, null);
    const archivedTip = sm.append({
      type: "message",
      message: { role: "user", content: "Archived tip message" },
    } as any);

    // Active branch forks from sharedB, hides sharedB instead, and replaces sharedA
    sm.leafId = sharedB.id;
    sm.appendContextEdit(sharedB.id, null);
    sm.appendContextEdit(sharedA.id, { content: "Active branch replacement for A" });
    sm.append({ type: "message", message: { role: "user", content: "Active tip message" } } as any);

    const h = createHarness();
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const sharedARef = `L${idx.lineById.get(sharedA.id)!}`;
    const sharedBRef = `L${idx.lineById.get(sharedB.id)!}`;
    const archivedTipRef = `L${idx.lineById.get(archivedTip.id)!}`;

    // Querying archived branch in nodes view must apply archived branch's own edits (sharedA hidden, sharedB visible)
    const nodesRes = await h.tools.get("acm_path")!.execute(
      "p1",
      { from: archivedTipRef, view: "nodes", includeText: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    const archivedRefs = (nodesRes.structuredContent.nodes as Array<{ ref: string }>).map((n) => n.ref);
    expect(archivedRefs).not.toContain(sharedARef);
    expect(archivedRefs).toContain(sharedBRef);
    expect(archivedRefs).toContain(archivedTipRef);

    // Same in turns view
    const turnsRes = await h.tools.get("acm_path")!.execute(
      "p2",
      { from: archivedTipRef, view: "turns", includeText: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    const turnStartRefs = (turnsRes.structuredContent.turns as Array<{ startRef: string }>).map((t) => t.startRef);
    expect(turnStartRefs).not.toContain(sharedARef);
    expect(turnStartRefs).toContain(sharedBRef);
    expect(turnStartRefs).toContain(archivedTipRef);

    // Active branch default path still sees active edits (sharedA replaced, sharedB hidden)
    const activeRes = await h.tools.get("acm_path")!.execute(
      "p3",
      { view: "nodes", includeText: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    const activeNodes = activeRes.structuredContent.nodes as Array<{ ref: string; text?: string }>;
    expect(activeNodes.map((n) => n.ref)).toContain(sharedARef);
    expect(activeNodes.find((n) => n.ref === sharedARef)?.text).toContain("Active branch replacement for A");
    expect(activeNodes.map((n) => n.ref)).not.toContain(sharedBRef);
  });

  test("52. acm_read and acm_search include toolCall code/args while keeping previews compact, plus callRef and nonContent adjacent previews", async () => {
    const sm = createFakeSession("sess-toolcall-read-search");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Check template URL on staging" } } as any);
    const a1 = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Checking now." },
          {
            type: "toolCall",
            id: "tc-code-1",
            name: "codemode",
            arguments: {
              description: "Curl staging endpoint",
              code: 'const url = "http://10.231.95.209:8410/api/v4/poi/search";\nconst r = await $`curl -s ${url}`.text();\nreturn r.slice(0, 200);',
            },
          },
          {
            type: "toolCall",
            id: "tc-read-1",
            name: "read",
            arguments: { path: "/tmp/staging-resp.json", offset: 1, limit: 20 },
          },
        ],
      },
    } as any);
    const dur = sm.append({
      type: "custom",
      customType: "pi-tool-duration",
      data: { toolCallId: "tc-code-1", duration: "1.2s" },
    } as any);
    const tr1 = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-code-1",
        toolName: "codemode",
        content: [{ type: "text", text: '{"http":200,"cards":7}' }],
        isError: false,
      },
    } as any);
    const tr2 = sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-read-1",
        toolName: "read",
        content: [{ type: "text", text: '{"ok":true}' }],
        isError: false,
      },
    } as any);

    // Archive this branch so we test archived search/read as well
    sm.branchWithSummary(null, "Archived staging check", { kind: "acm_graft", version: 1, blocks: [] });
    sm.append({ type: "message", message: { role: "user", content: "New topic" } } as any);

    const h = createHarness();
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const a1Ref = `L${idx.lineById.get(a1.id)!}`;
    const durRef = `L${idx.lineById.get(dur.id)!}`;
    const tr1Ref = `L${idx.lineById.get(tr1.id)!}`;
    const tr2Ref = `L${idx.lineById.get(tr2.id)!}`;
    const call = (name: string, params: Record<string, unknown>) =>
      h.tools.get(name)!.execute(`t-${name}`, params, undefined, undefined, { sessionManager: sm });

    // acm_search finds the URL inside archived codemode toolCall.arguments.code and read path
    const sUrl = (await call("acm_search", { pattern: "10.231.95.209:8410", scope: "archive" })).structuredContent as {
      count: number;
      matches: Array<{ ref: string; role: string; snippet: string }>;
    };
    expect(sUrl.count).toBe(1);
    expect(sUrl.matches[0]!.ref).toBe(a1Ref);
    expect(sUrl.matches[0]!.role).toBe("assistant");
    expect(sUrl.matches[0]!.snippet).toContain("10.231.95.209:8410");

    const sPath = (await call("acm_search", { pattern: "staging-resp.json", scope: "archive" })).structuredContent as {
      count: number;
      matches: Array<{ ref: string }>;
    };
    expect(sPath.count).toBe(1);
    expect(sPath.matches[0]!.ref).toBe(a1Ref);

    // acm_read on assistant returns multi-line code and JSON args, supporting lineNumbers/paging
    const readAsst = (await call("acm_read", { ref: a1Ref, lineNumbers: true })).structuredContent as {
      text: string;
      totalLines: number;
      callRef?: string;
    };
    expect(readAsst.callRef).toBeUndefined();
    expect(readAsst.text).toContain("[toolCall: codemode (Curl staging endpoint)]");
    expect(readAsst.text).toContain('const url = "http://10.231.95.209:8410/api/v4/poi/search";');
    expect(readAsst.text).toContain("[toolCall: read]");
    expect(readAsst.text).toContain('"/tmp/staging-resp.json"');
    expect(readAsst.totalLines).toBeGreaterThanOrEqual(6);

    // acm_read on both chained toolResults resolves callRef across intervening custom entry
    const readTr1 = (await call("acm_read", { ref: tr1Ref })).structuredContent as { callRef?: string };
    const readTr2 = (await call("acm_read", { ref: tr2Ref })).structuredContent as { callRef?: string };
    expect(readTr1.callRef).toBe(a1Ref);
    expect(readTr2.callRef).toBe(a1Ref);

    // acm_path preview stays compact (no code arg), while includeText: true includes toolCall code
    const pathPreview = (await call("acm_path", { from: tr2Ref, view: "nodes" })).structuredContent as {
      nodes: Array<{ ref: string; preview?: string }>;
    };
    const asstPreviewNode = pathPreview.nodes.find((n) => n.ref === a1Ref);
    expect(asstPreviewNode?.preview).toContain("[toolCall: codemode (Curl staging endpoint)]");
    expect(asstPreviewNode?.preview).not.toContain("10.231.95.209:8410");

    const pathFull = (await call("acm_path", { from: tr2Ref, view: "nodes", includeText: true })).structuredContent as {
      nodes: Array<{ ref: string; text?: string }>;
    };
    const asstFullNode = pathFull.nodes.find((n) => n.ref === a1Ref);
    expect(asstFullNode?.text).toContain("10.231.95.209:8410");

    // Non-content custom entry returns nonContent: true + adjacent prev/next short previews without throwing
    const readDurRes = await call("acm_read", { ref: durRef });
    expect(readDurRes.isError).not.toBe(true);
    const readDur = readDurRes.structuredContent as {
      ref: string;
      role: string;
      nonContent?: boolean;
      text: string;
      hint?: string;
      adjacent?: {
        prev?: { ref: string; role: string; preview: string };
        next?: { ref: string; role: string; preview: string };
      };
    };
    expect(readDur.role).toBe("custom:pi-tool-duration");
    expect(readDur.nonContent).toBe(true);
    expect(readDur.text).toBe("");
    expect(readDur.adjacent?.prev?.ref).toBe(a1Ref);
    expect(readDur.adjacent?.prev?.role).toBe("assistant");
    expect(readDur.adjacent?.prev?.preview.length).toBeLessThanOrEqual(81);
    expect(readDur.adjacent?.next?.ref).toBe(tr1Ref);
    expect(readDur.adjacent?.next?.role).toBe("toolResult");
    expect(readDur.hint).toContain(a1Ref);
    expect(readDur.hint).toContain(tr1Ref);
    expect(u1.id).toBeTruthy();
  });

  test("53. acm_path supports negative tail offset (nodes & turns) and acm_read adjacent follows tree across forks", async () => {
    const sm = createFakeSession("sess-neg-offset-and-fork");
    const entryIds: string[] = [];
    for (let i = 1; i <= 6; i++) {
      const u = sm.append({ type: "message", message: { role: "user", content: `Question ${i}` } } as any);
      const a = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: `Answer ${i}` }] },
      } as any);
      entryIds.push(u.id, a.id);
    }

    const h = createHarness();
    const idx0 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const refs = entryIds.map((id) => `L${idx0.lineById.get(id)!}`);
    const call = (name: string, params: Record<string, unknown>) =>
      h.tools.get(name)!.execute(`t-${name}`, params, undefined, undefined, { sessionManager: sm });

    // Negative offset on nodes: last 4 of 12 nodes -> offset 9, nodes 9..12
    const tailNodes = (await call("acm_path", { view: "nodes", offset: -4 })).structuredContent as {
      total: number;
      offset: number;
      truncated: boolean;
      nextOffset?: number;
      nodes: Array<{ ref: string }>;
    };
    expect(tailNodes.total).toBe(12);
    expect(tailNodes.offset).toBe(9);
    expect(tailNodes.truncated).toBe(false);
    expect(tailNodes.nextOffset).toBeUndefined();
    expect(tailNodes.nodes.map((n) => n.ref)).toEqual(refs.slice(-4));

    // Negative offset returns all nodes from that tail offset without artificial limit
    const tailPaged = (await call("acm_path", { view: "nodes", offset: -5 })).structuredContent as {
      offset: number;
      truncated: boolean;
      nextOffset?: number;
      nodes: Array<{ ref: string }>;
    };
    expect(tailPaged.offset).toBe(8);
    expect(tailPaged.truncated).toBe(false);
    expect(tailPaged.nextOffset).toBeUndefined();
    expect(tailPaged.nodes.map((n) => n.ref)).toEqual(refs.slice(7));

    // Negative offset larger than total clamps to 1
    const tailClamp = (await call("acm_path", { view: "turns", offset: -99 })).structuredContent as {
      total: number;
      offset: number;
      turns: Array<{ turn?: number }>;
    };
    expect(tailClamp.total).toBe(6);
    expect(tailClamp.offset).toBe(1);
    expect(tailClamp.turns.length).toBe(6);

    // Negative offset on turns: last 2 turns
    const tailTurns = (await call("acm_path", { view: "turns", offset: -2 })).structuredContent as {
      offset: number;
      truncated: boolean;
      turns: Array<{ turn?: number }>;
    };
    expect(tailTurns.offset).toBe(5);
    expect(tailTurns.truncated).toBe(false);
    expect(tailTurns.turns.map((t) => t.turn)).toEqual([5, 6]);

    // offset: 0 is rejected
    const zeroErr = await call("acm_path", { view: "nodes", offset: 0 });
    expect(zeroErr.isError).toBe(true);

    // Fork test for non-content adjacent: create custom entry at fork point, ensure next prefers active branch child
    const forkParentId = sm.getLeafId()!;
    const meta = sm.append({ type: "custom", customType: "token-stats", data: { tokens: 123 } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Archived fork child" } } as any);
    sm.leafId = meta.id;
    const activeChild = sm.append({ type: "message", message: { role: "user", content: "Active fork child" } } as any);

    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const readMeta = (await call("acm_read", { ref: `L${idx1.lineById.get(meta.id)!}` })).structuredContent as {
      nonContent?: boolean;
      adjacent?: { prev?: { ref: string }; next?: { ref: string } };
    };
    expect(readMeta.nonContent).toBe(true);
    expect(readMeta.adjacent?.prev?.ref).toBe(`L${idx1.lineById.get(forkParentId)!}`);
    expect(readMeta.adjacent?.next?.ref).toBe(`L${idx1.lineById.get(activeChild.id)!}`);
  });

  test("54. L1 archive hints skip host-synthesized user prompts without false positives and clear cache after delivery/turn_end", async () => {
    const metrics: Array<Record<string, unknown>> = [];
    const sm = Object.assign(createFakeSession("sess-l1-synthetic-and-cache"), {
      isPersisted: () => true,
      getSessionFile: () => undefined,
    });
    sm.append({ type: "message", message: { role: "user", content: "Old branch task about review ledger" } } as any);
    const oldAsst = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "Analyzed review ledger findings." }] },
    } as any);
    sm.branchWithSummary(null, "Archived review ledger", { kind: "acm_graft", version: 1, blocks: [] });

    let classifierCalls = 0;
    let seenRecallsInstructions = "";
    const mockRegistry = {
      findOfType: (_type: string, provider: string, id: string) => ({ id, provider, type: "classifier" }),
      classify: async (_model: any, context: any) => {
        classifierCalls++;
        seenRecallsInstructions = String(context?.questions?.recalls_archived?.instructions ?? "");
        return {
          stopReason: "stop",
          model: "jev-latest",
          answers: {
            resumes_archived: { type: "bool", probability: 0.1 },
            recalls_archived: { type: "bool", probability: 0.85 },
            repeats_dead_end: { type: "bool", probability: 0.05 },
          },
        };
      },
    };

    const h = createHarness({
      metrics: { enabled: true, sink: (r) => metrics.push(r as unknown as Record<string, unknown>) },
      archiveHints: { enabled: true },
    });
    const ctx = {
      sessionManager: sm,
      model: { provider: "test", id: "m1", contextWindow: 200_000 },
      modelRegistry: mockRegistry,
      getContextUsage: () => ({ tokens: 20_000, contextWindow: 200_000, percent: 10 }),
    };

    // 1. Host-synthesized prompts are skipped with skipped_synthetic_user and zero classifier calls
    const syntheticPrompts = [
      '[T3 Code: scheduled task "scheduled-task:abc" sent this prompt, not the user typing in this chat.]\n\nDaily check',
      '[T3 Code: the agent in T3 thread "b718ef2b" sent this message, not the user.]\n\nCross-thread handoff',
      "Delegated task node:delegated-task:command%3Amcp%3A123 (child summary) finished",
      "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished.",
    ];
    for (const prompt of syntheticPrompts) {
      await h.emit(
        "before_agent_start",
        { prompt, messageType: "user", systemPrompt: "base", systemPromptOptions: { sections: {} } },
        ctx,
      );
    }
    expect(classifierCalls).toBe(0);
    await h.emit("session_shutdown", {}, ctx);
    const skipOutcomes = metrics.filter((m) => m.event === "archive_hints_eval").map((m) => m.outcome);
    expect(skipOutcomes).toEqual([
      "skipped_synthetic_user",
      "skipped_synthetic_user",
      "skipped_synthetic_user",
      "skipped_synthetic_user",
    ]);

    // 2. Human prompts with <skill ...> wrapper or pasted job notices are NOT skipped
    await h.emit(
      "before_agent_start",
      {
        prompt: '<skill name="move-37" location="/tmp/SKILL.md">\n# Move 37\n</skill>\n\n`$move-37` review earlier findings',
        messageType: "user",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      },
      ctx,
    );
    expect(classifierCalls).toBe(1);
    expect(seenRecallsInstructions).toContain("session history");

    await h.emit(
      "before_agent_start",
      {
        prompt: "这个 [pi-codemode:job-done] job=5dd3ae6d status=exited",
        messageType: "user",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      },
      ctx,
    );
    expect(classifierCalls).toBe(2);

    // 3. After delivery on user turn, mid-turn toolResult calls and turn_end steering do NOT emit dropped_non_user_tail or prompt_mismatch
    metrics.length = 0;
    const realAsk = "Summarize our earlier review ledger findings";
    await h.emit(
      "before_agent_start",
      { prompt: realAsk, messageType: "user", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      ctx,
    );
    sm.append({ type: "message", message: { role: "user", content: realAsk } } as any);
    await h.emit(
      "context_with_system",
      { messages: [{ role: "user", content: realAsk }], systemPrompt: "base" },
      ctx,
    );
    const aCall = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }] },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }] },
    } as any);
    await h.emit(
      "context_with_system",
      {
        messages: [
          { role: "user", content: realAsk },
          { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }] },
          { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }] },
        ],
        systemPrompt: "base",
      },
      ctx,
    );
    await h.emit(
      "turn_end",
      { outcome: "completed", message: { role: "assistant", content: [] }, messageEntryId: aCall.id, toolResults: [] },
      ctx,
    );
    await h.emit(
      "context_with_system",
      { messages: [{ role: "user", content: "mid-turn steering message" }], systemPrompt: "base" },
      ctx,
    );

    await h.emit("session_shutdown", {}, ctx);
    const deliveries = metrics.filter((m) => m.event === "archive_hints_delivery").map((m) => m.status);
    expect(deliveries).toContain("delivered");
    expect(deliveries).not.toContain("dropped_non_user_tail");
    expect(deliveries).not.toContain("prompt_mismatch");
    expect(oldAsst.id).toBeTruthy();
  });

  test("55. A3 regression: acm_read and acm_search preserve verbatim multiline toolCall object args (e.g. write)", async () => {
    const sm = createFakeSession("sess-a3-multiline-args");
    const h = createHarness();
    const readTool = h.tools.get("acm_read")!;
    const searchTool = h.tools.get("acm_search")!;

    sm.append({ type: "message", message: { role: "user", content: "write helper module" } } as any);
    const writeCall = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-write-1",
            name: "write",
            arguments: {
              path: "src/example.ts",
              content: "const payload = 'WRITE_MARKER_BLUE';\n\n  const left = payload.length;\nconsole.log(left);\n",
            },
          },
        ],
      },
    } as any);
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const ref = `L${idx.lineById.get(writeCall.id)!}`;

    const readRes = await readTool.execute("tc-r-a3", { ref }, undefined, undefined, { sessionManager: sm });
    const readData = readRes.structuredContent as any;
    expect(readData.totalLines).toBeGreaterThanOrEqual(7);
    expect(readData.text).toContain('{"path":"src/example.ts"}');
    expect(readData.text).toContain("content:\nconst payload = 'WRITE_MARKER_BLUE';\n\n  const left = payload.length;\nconsole.log(left);\n");

    const lineSlice = await readTool.execute("tc-r-a3-line", { ref, offset: 6, limit: 1 }, undefined, undefined, {
      sessionManager: sm,
    });
    expect((lineSlice.structuredContent as any).text).toBe("  const left = payload.length;");

    const searchRes = await searchTool.execute(
      "tc-s-a3",
      { pattern: "\n  const left = payload.length;", literal: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect((searchRes.structuredContent as any).matches.map((m: any) => m.ref)).toEqual([ref]);
  });

  test("56. A1 regression: acm_path({ from }) on historic archived node enforces unbranched downstream context_edits without borrowing sibling edits", async () => {
    const sm = createFakeSession("sess-a1-archived-historic");
    const h = createHarness();
    const pathTool = h.tools.get("acm_path")!;

    const uShared = sm.append({ type: "message", message: { role: "user", content: "SHARED_SECRET_A" } } as any);
    const aShared = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "SHARED_REPLY_B" }] },
    } as any);
    const aPriv = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ARCHIVE_PRIVATE_SECRET" }] },
    } as any);
    const aHistoric = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "HISTORIC_CHECKPOINT" }] },
    } as any);
    sm.append({ type: "context_edit", targetId: uShared.id, replacement: null } as any);
    sm.append({ type: "context_edit", targetId: aPriv.id, replacement: null } as any);
    sm.append({
      type: "context_edit",
      targetId: aShared.id,
      replacement: { content: [{ type: "text", text: "ARCHIVE_B_REWRITTEN" }] },
    } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ARCHIVE_TIP" }] },
    } as any);

    // Branch off aShared to a clean active branch
    sm.leafId = aShared.id;
    sm.append({ type: "message", message: { role: "user", content: "active continuation" } } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const historicRef = `L${idx.lineById.get(aHistoric.id)!}`;
    const sharedRef = `L${idx.lineById.get(aShared.id)!}`;

    const nodesRes = await pathTool.execute(
      "tc-p-a1-nodes",
      { from: historicRef, view: "nodes", includeText: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    const nodesText = JSON.stringify(nodesRes.structuredContent);
    expect(nodesText).not.toContain("SHARED_SECRET_A");
    expect(nodesText).not.toContain("ARCHIVE_PRIVATE_SECRET");
    expect(nodesText).not.toContain("SHARED_REPLY_B");
    expect(nodesText).toContain("ARCHIVE_B_REWRITTEN");

    const turnsRes = await pathTool.execute(
      "tc-p-a1-turns",
      { from: historicRef, view: "turns", includeText: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    const turnsText = JSON.stringify(turnsRes.structuredContent);
    expect(turnsText).not.toContain("SHARED_SECRET_A");
    expect(turnsText).not.toContain("ARCHIVE_PRIVATE_SECRET");
    expect(turnsText).toContain("ARCHIVE_B_REWRITTEN");

    // Active branch still sees its own unedited shared nodes
    const activeRes = await pathTool.execute(
      "tc-p-a1-active",
      { from: sharedRef, view: "nodes", includeText: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect(JSON.stringify(activeRes.structuredContent)).toContain("SHARED_REPLY_B");
  });

  test("57. A4 regression: acm_read scopes callRef and adjacent previews to the target node's own branch edits", async () => {
    const sm = createFakeSession("sess-a4-branch-scoped-read");
    const h = createHarness();
    const readTool = h.tools.get("acm_read")!;

    sm.append({ type: "message", message: { role: "user", content: "run tool" } } as any);
    const callEntry = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-shared-1", name: "read", arguments: { path: "a.ts" } }],
      },
    } as any);

    // Archived branch 1: hides callEntry and replaces a shared message before metadata
    const trHidden = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-shared-1", toolName: "read", content: [{ type: "text", text: "res1" }] },
    } as any);
    sm.append({ type: "context_edit", targetId: callEntry.id, replacement: null } as any);

    // Archived branch 2: keeps callEntry visible, replaces a message before metadata
    sm.leafId = callEntry.id;
    const trVisible = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-shared-1", toolName: "read", content: [{ type: "text", text: "res2" }] },
    } as any);
    const msgBeforeMeta = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "RAW_SHARED_MARKER" }] },
    } as any);
    sm.append({
      type: "context_edit",
      targetId: msgBeforeMeta.id,
      replacement: { content: [{ type: "text", text: "ARCHIVE_REPLACEMENT_MARKER" }] },
    } as any);
    const archMeta = sm.append({ type: "custom", customType: "review:marker", data: { k: 1 } } as any);

    // Active branch: branches from callEntry and hides callEntry only on the active branch
    sm.leafId = callEntry.id;
    sm.append({ type: "context_edit", targetId: callEntry.id, replacement: null } as any);
    sm.append({ type: "message", message: { role: "user", content: "active branch" } } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const callRefExpected = `L${idx.lineById.get(callEntry.id)!}`;
    const refTrHidden = `L${idx.lineById.get(trHidden.id)!}`;
    const refTrVisible = `L${idx.lineById.get(trVisible.id)!}`;
    const refArchMeta = `L${idx.lineById.get(archMeta.id)!}`;

    // Archived branch 1 hid callEntry -> omit callRef
    const resHidden = await readTool.execute("tc-r-a4-1", { ref: refTrHidden }, undefined, undefined, { sessionManager: sm });
    expect((resHidden.structuredContent as any).callRef).toBeUndefined();

    // Archived branch 2 kept callEntry visible even though active branch hid it -> return callRef
    const resVisible = await readTool.execute("tc-r-a4-2", { ref: refTrVisible }, undefined, undefined, { sessionManager: sm });
    expect((resVisible.structuredContent as any).callRef).toBe(callRefExpected);

    // Archived metadata adjacent preview uses archived branch replacement, not raw unedited text
    const resMeta = await readTool.execute("tc-r-a4-3", { ref: refArchMeta }, undefined, undefined, { sessionManager: sm });
    expect((resMeta.structuredContent as any).adjacent?.prev?.preview).toBe("ARCHIVE_REPLACEMENT_MARKER");
  });

  test("58. A5 regression: acm_read marks context_edit-emptied replies as nonContent and skips them in adjacent previews", async () => {
    const sm = createFakeSession("sess-a5-empty-replaced");
    const h = createHarness();
    const readTool = h.tools.get("acm_read")!;

    const u1 = sm.append({ type: "message", message: { role: "user", content: "PREV_REAL_CONTENT" } } as any);
    const emptied = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "TO_BE_EMPTIED" }] },
    } as any);
    const editMeta = sm.append({
      type: "context_edit",
      targetId: emptied.id,
      replacement: { content: [] },
    } as any);
    const nextReal = sm.append({
      type: "message",
      message: { role: "user", content: "NEXT_REAL_CONTENT" },
    } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const refU1 = `L${idx.lineById.get(u1.id)!}`;
    const refEmptied = `L${idx.lineById.get(emptied.id)!}`;
    const refEditMeta = `L${idx.lineById.get(editMeta.id)!}`;
    const refNext = `L${idx.lineById.get(nextReal.id)!}`;

    const emptiedRes = await readTool.execute("tc-r-a5-1", { ref: refEmptied }, undefined, undefined, { sessionManager: sm });
    const emptiedData = emptiedRes.structuredContent as any;
    expect(emptiedData.nonContent).toBe(true);
    expect(emptiedData.adjacent?.prev?.ref).toBe(refU1);
    expect(emptiedData.adjacent?.next?.ref).toBe(refNext);

    const metaRes = await readTool.execute("tc-r-a5-2", { ref: refEditMeta }, undefined, undefined, { sessionManager: sm });
    const metaData = metaRes.structuredContent as any;
    expect(metaData.nonContent).toBe(true);
    expect(metaData.adjacent?.prev?.ref).toBe(refU1);
    expect(metaData.adjacent?.prev?.preview).toContain("PREV_REAL_CONTENT");
    expect(metaData.adjacent?.next?.ref).toBe(refNext);
  });

  test("59. R2 A3 regression: acm_read, acm_path(includeText), and acm_search preserve verbatim CRLF in toolCall args across paging", async () => {
    const sm = createFakeSession("sess-r2-a3-crlf");
    const h = createHarness();
    const readTool = h.tools.get("acm_read")!;
    const pathTool = h.tools.get("acm_path")!;
    const searchTool = h.tools.get("acm_search")!;

    const crlfBody = "@echo off\r\n\r\n  echo CRLF_MARKER\r\n";
    sm.append({ type: "message", message: { role: "user", content: "write batch file" } } as any);
    const call = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-crlf-1",
            name: "write",
            arguments: { path: "win.bat", content: crlfBody },
          },
        ],
      },
    } as any);
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const ref = `L${idx.lineById.get(call.id)!}`;

    const readRes = await readTool.execute("tc-r-crlf", { ref }, undefined, undefined, { sessionManager: sm });
    const full = (readRes.structuredContent as any).text as string;
    expect(full).toContain(crlfBody);

    // Char-paged reassembly preserves exact CRLF bytes
    let reassembled = "";
    let curParams: Record<string, unknown> = { ref, maxChars: 18 };
    for (let i = 0; i < 20; i++) {
      const page = await readTool.execute(`tc-r-crlf-p${i}`, curParams, undefined, undefined, { sessionManager: sm });
      const d = page.structuredContent as any;
      reassembled += d.text;
      if (!d.next) break;
      curParams = { ref, ...d.next, maxChars: 18 };
    }
    expect(reassembled).toBe(full);

    const pathRes = await pathTool.execute("tc-p-crlf", { view: "nodes", includeText: true }, undefined, undefined, {
      sessionManager: sm,
    });
    const callNode = (pathRes.structuredContent as any).nodes.find((n: any) => n.ref === ref);
    expect(callNode.text).toContain(crlfBody);

    const searchRes = await searchTool.execute(
      "tc-s-crlf",
      { pattern: "@echo off\r\n\r\n  echo CRLF_MARKER\r\n", literal: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect((searchRes.structuredContent as any).matches.map((m: any) => m.ref)).toEqual([ref]);
  });

  test("60. R2 INC2 regression: code-carrying toolCalls expand other top-level multiline args and multiline descriptions verbatim", async () => {
    const sm = createFakeSession("sess-r2-inc2-code-multiline");
    const h = createHarness();
    const readTool = h.tools.get("acm_read")!;
    const searchTool = h.tools.get("acm_search")!;

    sm.append({ type: "message", message: { role: "user", content: "save example" } } as any);
    const call = sm.append({
      type: "message",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-ex-1",
            name: "save_example",
            arguments: {
              description: "Header line\n  Indented desc\n",
              lang: "ts",
              sampleInput: "IN_HEAD\n  IN_BODY",
              expectedOutput: "EXPECTED_HEAD\n  EXPECTED_END",
              code: "export const x = 1;\n",
            },
          },
        ],
      },
    } as any);
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const ref = `L${idx.lineById.get(call.id)!}`;

    const readRes = await readTool.execute("tc-r-inc2", { ref }, undefined, undefined, { sessionManager: sm });
    const text = (readRes.structuredContent as any).text as string;
    expect(text).toContain("[toolCall: save_example]\n{\"lang\":\"ts\"}");
    expect(text).toContain("description:\nHeader line\n  Indented desc\n");
    expect(text).toContain("sampleInput:\nIN_HEAD\n  IN_BODY");
    expect(text).toContain("expectedOutput:\nEXPECTED_HEAD\n  EXPECTED_END");
    expect(text).toContain("export const x = 1;\n");

    const s1 = await searchTool.execute(
      "tc-s-inc2-1",
      { pattern: "EXPECTED_HEAD\n  EXPECTED_END", literal: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect((s1.structuredContent as any).matches.map((m: any) => m.ref)).toEqual([ref]);

    const s2 = await searchTool.execute(
      "tc-s-inc2-2",
      { pattern: "Header line\n  Indented desc\n", literal: true },
      undefined,
      undefined,
      { sessionManager: sm },
    );
    expect((s2.structuredContent as any).matches.map((m: any) => m.ref)).toEqual([ref]);
  });

  test("61. R2 A5 regression: T3 restart cancel note + User message body triggers L1 evaluation while standalone/auto-resume stay skipped", async () => {
    const sm = createFakeSession("sess-r2-a5-cancel-note");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "audit cache keys" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Found cache bug" }] } } as any);
    sm.leafId = u1.parentId ?? null;
    sm.append({ type: "message", message: { role: "user", content: "fresh active thread" } } as any);

    const h = createHarness({
      archiveHints: { enabled: true, provider: "typesafe", model: "jev-latest", threshold: 0.65 },
    });
    let classifyCount = 0;
    const ctx: any = {
      sessionManager: sm,
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest" }),
        classify: async () => {
          classifyCount++;
          return {
            stopReason: "stop",
            answers: {
              resumes_archived: { type: "bool", probability: 0.9 },
              recalls_archived: { type: "bool", probability: 0.8 },
              repeats_dead_end: { type: "bool", probability: 0.05 },
            },
          };
        },
      },
    };
    const cancelNote =
      "Note: the T3 server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n- shell: Cache check (id local-cache-check)";

    // Standalone cancel note -> skipped
    await h.emit("before_agent_start", { prompt: cancelNote, messageType: "user", systemPrompt: "base", systemPromptOptions: { sections: {} } }, ctx);
    // Cancel note + auto-resume -> skipped
    await h.emit(
      "before_agent_start",
      {
        prompt: `${cancelNote}\n\nContinue where you left off. Your last turn was cut short, so verify before repeating.`,
        messageType: "user",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      },
      ctx,
    );
    expect(classifyCount).toBe(0);

    // Cancel note + real User message body -> evaluated
    await h.emit(
      "before_agent_start",
      {
        prompt: `${cancelNote}\n\nUser message:\nPlease resume the earlier cache key audit.`,
        messageType: "user",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      },
      ctx,
    );
    expect(classifyCount).toBe(1);
  });

  test("62. R2 A4 regression: acm_read adjacent previews enforce direct-read visibility across redacted archived fork ancestors", async () => {
    const sm = createFakeSession("sess-r2-a4-adjacent-redact");
    const h = createHarness();
    const readTool = h.tools.get("acm_read")!;

    const rootUser = sm.append({ type: "message", message: { role: "user", content: "start" } } as any);
    const prevVisible = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "VISIBLE_PREV" }] },
    } as any);
    const emptied = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "TO_EMPTY" }] },
    } as any);
    sm.append({ type: "context_edit", targetId: emptied.id, replacement: { content: [] } } as any);
    const forkRedacted = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "ARCHIVED_REDACTED_MARKER" }] },
    } as any);
    // Archived sub-branch 1: hides forkRedacted
    sm.append({ type: "context_edit", targetId: forkRedacted.id, replacement: null } as any);
    // Archived sub-branch 2: has visible descendant after forkRedacted
    sm.leafId = forkRedacted.id;
    const readableChild = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "READABLE_DESCENDANT" }] },
    } as any);
    // Active branch forks from rootUser
    sm.leafId = rootUser.id;
    sm.append({ type: "message", message: { role: "user", content: "active side" } } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const refEmptied = `L${idx.lineById.get(emptied.id)!}`;
    const refPrev = `L${idx.lineById.get(prevVisible.id)!}`;
    const refForkRedacted = `L${idx.lineById.get(forkRedacted.id)!}`;
    const refChild = `L${idx.lineById.get(readableChild.id)!}`;

    // Direct read rejects forkRedacted
    const directRes = await readTool.execute("tc-r-a4-dir", { ref: refForkRedacted }, undefined, undefined, {
      sessionManager: sm,
    });
    expect(directRes.isError).toBe(true);

    // Adjacent navigation from emptied archived reply skips forkRedacted and resolves to readableChild
    const emptyRes = await readTool.execute("tc-r-a4-emp", { ref: refEmptied }, undefined, undefined, {
      sessionManager: sm,
    });
    const data = emptyRes.structuredContent as any;
    expect(data.nonContent).toBe(true);
    expect(data.adjacent?.prev?.ref).toBe(refPrev);
    expect(data.adjacent?.next?.ref).toBe(refChild);
    expect(JSON.stringify(data)).not.toContain("ARCHIVED_REDACTED_MARKER");
  });

  test("63. L1 elastic detail ladder preserves rich branch/active/prompt context when few archived branches exist", async () => {
    const h = createHarness({
      archiveHints: { enabled: true, provider: "typesafe", model: "jev-latest", threshold: 0.65 },
    });
    const sm = createFakeSession("sess-l1-elastic-rich");
    sm.append({ type: "message", message: { role: "user", content: "Root setup" } } as any);
    const rootA = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Root ready" }] } } as any);

    // Archived branch with a long user ask (>600c) and multi-paragraph conclusion (>1,000c)
    const longBranchAsk = `Branch ask start ${"CONTEXT_DETAIL_".repeat(50)} BRANCH_ASK_TAIL_MARKER`;
    const longBranchConclusion = `Preamble line.\n\nSubstantive section one: ${"ANALYSIS_".repeat(80)}\n\nFinal verdict: BRANCH_CONCLUSION_TAIL_MARKER`;
    sm.append({ type: "message", message: { role: "user", content: longBranchAsk } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: longBranchConclusion }] } } as any);

    // Active branch with a 2,400-char graft synthesis
    sm.leafId = rootA.id;
    const richSynth = `ACTIVE_SYNTH_HEAD ${"HANDOFF_STATE_".repeat(160)} ACTIVE_SYNTH_TAIL`;
    sm.append({
      type: "branch_summary",
      fromId: rootA.id,
      summary: richSynth,
      details: { kind: "acm_graft", headline: "Active work", blocks: [{ kind: "synthesis", text: richSynth }] },
    } as any);

    let capturedState: any = null;
    let capturedQuestions: any = null;
    const longPrompt = `<skill name="big">${"SKILL_DOC_".repeat(350)}</skill>\nREAL_USER_PROMPT_AT_TAIL`;
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: longPrompt, systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: sm,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            capturedState = ctx.state;
            capturedQuestions = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );

    expect(capturedState).not.toBeNull();
    expect(capturedState.current_user_ask).toContain("REAL_USER_PROMPT_AT_TAIL");
    expect(capturedState.active_branch.carried_from_last_graft.length).toBeGreaterThan(1_500);
    expect(capturedState.active_branch.carried_from_last_graft).toContain("ACTIVE_SYNTH_TAIL");
    const cards = Object.values<any>(capturedState.archived_branches);
    expect(cards.length).toBe(1);
    expect(cards[0].user_ask.length).toBeGreaterThan(500);
    expect(cards[0].user_ask).toContain("BRANCH_ASK_TAIL_MARKER");
    expect(cards[0].conclusion.length).toBeGreaterThan(500);
    expect(cards[0].conclusion).toContain("BRANCH_CONCLUSION_TAIL_MARKER");
    expect(cards[0].conclusion).not.toContain("Preamble line.");
    expect(estimateJevRequestTokens(capturedState, capturedQuestions)).toBeLessThanOrEqual(27_000);
    expect(JSON.stringify(capturedState).length).toBeLessThanOrEqual(72_000);
  });

  test("64. R1 A4/A5/INC3 regressions: public buildActiveBranchSummary & buildArchiveCandidates preserve baseline caps while 60 multi-paragraph branches keep full L1 standard coverage", async () => {
    const sm = createFakeSession("sess-r1-a4-a5-inc3");
    const rootU = sm.append({ type: "message", message: { role: "user", content: "Root setup" } } as any);
    const rootA = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Ready." }] } } as any);

    // 60 archived branches with multi-paragraph conclusions (final paragraph ~120c, middle ~200c) and >3 errors
    for (let i = 0; i < 60; i++) {
      sm.leafId = rootA.id;
      sm.append({ type: "message", message: { role: "user", content: `Module ${i} audit: verify config bounds (${"detail_".repeat(i === 0 ? 50 : 2)})` } } as any);
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: `先检查模块${i}的入口。\n\n中间过程核对了配置项与并发锁边界，记录细节：${"过程详情".repeat(45)}。\n\n模块${i}最终结论：核心逻辑验证通过，边界已覆盖，无需额外改动。`,
            },
          ],
        },
      } as any);
      if (i === 0) {
        for (let e = 0; e < 5; e++) {
          sm.append({
            type: "message",
            message: {
              role: "toolResult",
              toolCallId: `err-${e}`,
              toolName: "bash",
              isError: true,
              content: [{ type: "text", text: `Command failed #${e}: exit code 1` }],
              details: { exitCode: 1 },
            },
          } as any);
        }
      }
    }

    // Active branch with long synthesis (>2,000c), 8 carried refs (>400c each), and 5 recent turns (>500c each)
    sm.leafId = rootA.id;
    const refIds: string[] = [];
    for (let r = 0; r < 8; r++) {
      const ru = sm.append({ type: "message", message: { role: "user", content: `Ref-${r}: ${"R".repeat(450)}` } } as any);
      refIds.push(ru.id);
    }
    const idxRef = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const blocks: any[] = [
      { kind: "synthesis", text: `SYNTH_START ${"S".repeat(2200)} SYNTH_END` },
      ...refIds.map((id) => ({
        kind: "verbatim",
        ref: { sessionId: sm.getSessionId(), entryId: id, line: idxRef.lineById.get(id)! },
      })),
    ];
    sm.leafId = rootA.id;
    sm.append({
      type: "branch_summary",
      fromId: rootA.id,
      summary: "carried",
      details: { kind: "acm_graft", headline: "Active", blocks },
    } as any);
    for (let t = 0; t < 5; t++) {
      sm.append({ type: "message", message: { role: "user", content: `Turn-${t}: ${"U".repeat(500)}` } } as any);
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `Reply-${t}: ${"A".repeat(500)}` }] } } as any);
    }

    // A5: public buildActiveBranchSummary preserves baseline caps (1200 / 6x320 / 3x(320/240))
    const pubIdx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const pubActive = buildActiveBranchSummary(pubIdx, sm.getBranch()) as any;
    expect(pubActive.carried_from_last_graft.length).toBeLessThanOrEqual(1_200);
    expect(Object.keys(pubActive.carried_refs).length).toBeLessThanOrEqual(6);
    for (const v of Object.values<string>(pubActive.carried_refs)) expect(v.length).toBeLessThanOrEqual(320);
    expect(Object.keys(pubActive.recent_turns).length).toBeLessThanOrEqual(3);
    for (const turn of Object.values<any>(pubActive.recent_turns)) {
      expect(turn.user_ask.length).toBeLessThanOrEqual(320);
      expect(turn.conclusion.length).toBeLessThanOrEqual(240);
    }

    // INC3: public buildArchiveCandidates preserves baseline caps (240/240/240 and <=3 errors)
    const { candidates } = buildArchiveCandidates(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.getLeafId());
    expect(candidates.length).toBe(60);
    for (const c of candidates) {
      if (c.userAsk) expect(c.userAsk.length).toBeLessThanOrEqual(240);
      if (c.conclusion) expect(c.conclusion.length).toBeLessThanOrEqual(240);
      if (c.excerpt) expect(c.excerpt.length).toBeLessThanOrEqual(240);
      expect(c.errors.length).toBeLessThanOrEqual(3);
    }

    // A4: L1 standard fallback keeps all 60 multi-paragraph branches without rich conclusion leakage
    const h = createHarness({
      archiveHints: { enabled: true, provider: "typesafe", model: "jev-latest", threshold: 0.65 },
    });
    const oldestCand = candidates[0]!;
    let l1State: any = null;
    let l1Questions: any = null;
    const l1Ctx: any = {
      sessionManager: sm,
      model: { contextWindow: 200_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, ctx: any) => {
          l1State = ctx.state;
          l1Questions = ctx.questions;
          const choiceKeys = Object.keys(ctx.questions.which_archived_branch?.criteria ?? {});
          return {
            stopReason: "stop",
            model: "jev-latest",
            answers: {
              resumes_archived: { type: "bool", probability: 0.92 },
              recalls_archived: { type: "bool", probability: 0.85 },
              repeats_dead_end: { type: "bool", probability: 0.04 },
              which_archived_branch: {
                type: "choice",
                choice: oldestCand.semanticKey,
                probabilities: Object.fromEntries(choiceKeys.map((k) => [k, k === oldestCand.semanticKey ? 0.94 : 0.001])),
                confidence: 0.94,
              },
            },
          };
        },
      },
    };
    const promptText = "回顾一下模块0到模块59的历史核查结果";
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: promptText, systemPrompt: "base", systemPromptOptions: { sections: {} } },
      l1Ctx,
    );
    expect(l1State).not.toBeNull();
    expect(Object.keys(l1State.archived_branches).length).toBe(60);
    expect(l1Questions.which_archived_branch.criteria[oldestCand.semanticKey]).toBeDefined();
    expect(estimateJevRequestTokens(l1State, l1Questions)).toBeLessThanOrEqual(27_000);
    expect(JSON.stringify(l1State).length).toBeLessThanOrEqual(72_000);

    // Append user message (as Pi does after before_agent_start) and verify oldest retained branch coordinate renders into <acm_view>
    sm.append({ type: "message", message: { role: "user", content: promptText } } as any);
    const projected = (await h.emit(
      "context_with_system",
      {
        systemPrompt: "base",
        messages: [{ role: "user", content: promptText }],
      },
      l1Ctx,
    )) as { messages?: Array<{ content?: unknown }> };
    const injectedText = JSON.stringify(projected?.messages ?? []);
    expect(injectedText).toContain("<acm_view>");
    expect(injectedText).toContain(oldestCand.tip);
    expect(rootU.id).toBeTruthy();
  });

  test("65. R2 A7 regression: L1 standard fallback uses baseline 600-char synthesis block & baseline conclusion extraction so 60 branches fit full", async () => {
    const h = createHarness({ archiveHints: { enabled: true } });
    const sm = createFakeSession("sess-r2-a7");
    const rootU = sm.append({ type: "message", message: { role: "user", content: "系统迁移架构总览" } } as any);
    const rootA = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "总览建立完成。" }] } } as any);

    for (let i = 0; i < 60; i++) {
      sm.leafId = rootA.id;
      sm.append({
        type: "message",
        message: {
          role: "user",
          content: `分析模块 ${i} 的数据库事务、重试预算与降级边界条件，核对慢查询日志、连接池上限与幂等键冲突策略，并核查灰度切流开关、回滚预案及核心监控告警阈值是否完整覆盖。`,
        },
      } as any);
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: `第一段分析模块 ${i} 的日志与锁竞争详情：${"核查索引选择性与事务持锁时长及死锁回滚路径。".repeat(20)}

第二段结论：模块 ${i} 已确认幂等键与超时阈值配置完整，连接池水位、慢查询回归指标与告警阈值均核对稳定，压测未出现死锁或超时抖动，暂无额外上线风险。`,
            },
          ],
        },
      } as any);
    }

    // Active branch: single long >1000-char CJK synthesis block + 3 multi-paragraph turns (where rich extraction would inflate active_branch by ~1000 tokens)
    sm.leafId = rootA.id;
    const longSingleSynth = `中文交接核心背景与阶段约束。`.repeat(90); // >1200 chars in one block; baseline clips single block to 600
    sm.branchWithSummary(rootA.id, "Active handoff", {
      kind: "acm_graft",
      version: 1,
      headline: "active-handoff",
      blocks: [{ kind: "synthesis", text: longSingleSynth }],
    });
    for (let t = 0; t < 3; t++) {
      sm.append({ type: "message", message: { role: "user", content: `当前分支第 ${t + 1} 轮复核：${"请逐项确认迁移清单。".repeat(35)}` } } as any);
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: `第一段铺垫细节：${"展开排查每项配置和历史变更。".repeat(25)}

第二段中间过程：${"中间核验数据一致性。".repeat(15)}

第三段简短收尾：第 ${t + 1} 轮核验全部通过。`,
            },
          ],
        },
      } as any);
    }

    let l1State: any = null;
    let l1Questions: any = null;
    const l1Ctx: any = {
      sessionManager: sm,
      model: { contextWindow: 200_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, ctx: any) => {
          l1State = ctx.state;
          l1Questions = ctx.questions;
          const ks = Object.keys(ctx.questions.which_archived_branch?.criteria ?? {});
          return {
            stopReason: "stop",
            model: "jev-latest",
            answers: {
              resumes_archived: { type: "bool", probability: 0.9 },
              recalls_archived: { type: "bool", probability: 0.8 },
              repeats_dead_end: { type: "bool", probability: 0.05 },
              which_archived_branch: {
                type: "choice",
                choice: ks[0]!,
                probabilities: Object.fromEntries(ks.map((k, idx) => [k, idx === 0 ? 0.9 : 0.001])),
                confidence: 0.9,
              },
            },
          };
        },
      },
    };

    const longPrompt = `回查模块0到模块59的历史事务核验结论，重点对照迁移预算与连接池水位：${"请逐项确认数据库索引与锁竞争排查记录。".repeat(60)}`;
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: longPrompt, systemPrompt: "base", systemPromptOptions: { sections: {} } },
      l1Ctx,
    );
    expect(l1State).not.toBeNull();
    expect(Object.keys(l1State.archived_branches).length).toBe(60);
    // Standard fallback must use baseline 600-char single-block synthesis cap (not 1200-char rich re-clip)
    expect(l1State.active_branch.carried_from_last_graft.length).toBeLessThanOrEqual(600);
    expect(estimateJevRequestTokens(l1State, l1Questions)).toBeLessThanOrEqual(27_000);
    expect(JSON.stringify(l1State).length).toBeLessThanOrEqual(72_000);
    expect(rootU.id).toBeTruthy();
  });

  test("66. Graft-started archived branch recovers carried verbatim userAsk while honoring inheritance, zero-work, and redaction boundaries", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-l1-carried-user-ask");

    // Shared setup ancestor (inherited across branches)
    const setupU = sm.append({ type: "message", message: { role: "user", content: "Inherited standing rule: Node server side only." } } as any);
    const setupA = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Understood." }] } } as any);

    // Departed source branch where user sent the real CSS HMR prompt, then agent immediately grafted onto setupA
    const olderConstraintU = sm.append({ type: "message", message: { role: "user", content: "Earlier unrelated constraint from old branch." } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Checklist completed." }] } } as any);
    const cssAskU = sm.append({
      type: "message",
      message: {
        role: "user",
        content: "顺着清单深挖 css.ts / importAnalysis.ts / hmr.ts 的 CSS 热更新退化成 full-reload 逻辑，给一份「CSS 热更新退化诊断方案」详细草稿，先别改代码。".repeat(3),
      },
    } as any);
    const idxBefore = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const setupLine = idxBefore.lineById.get(setupA.id)!;
    const olderLine = idxBefore.lineById.get(olderConstraintU.id)!;
    const cssAskLine = idxBefore.lineById.get(cssAskU.id)!;

    // 1. Paused graft-started branch (departed via /tree, no raw user entry after branch_summary):
    //    fromId stays at cssAskU.id (matching real acm.graft) so the departed source branch gets the headline,
    //    while the new branch carries setupU (inherited), olderConstraintU (older), and cssAskU (newest).
    sm.branchWithSummary(setupA.id, "Carry CSS HMR ask", {
      kind: "acm_graft",
      version: 1,
      headline: "Prior checklist completed",
      target: `L${setupLine}`,
      targetId: setupA.id,
      blocks: [
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: setupU.id, line: idxBefore.lineById.get(setupU.id)! } },
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: olderConstraintU.id, line: olderLine } },
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: cssAskU.id, line: cssAskLine } },
      ],
    });
    const cssTip = sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "下面是 CSS 热更新退化诊断方案草稿：Phase 1 只读埋点，Phase 2 定点修复。" }],
      },
    } as any);

    // 2. Zero-work graft-started stub (only branch_summary, no exclusive assistant/tool work) -> must NOT attach carried userAsk
    sm.leafId = setupA.id;
    const zeroWorkTipId = sm.branchWithSummary(setupA.id, "Empty carry stub", {
      kind: "acm_graft",
      version: 1,
      target: `L${setupLine}`,
      targetId: setupA.id,
      blocks: [{ kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: cssAskU.id, line: cssAskLine } }],
    });

    // 3. Graft-started branch where carried user entry is redacted via context_edit(null) -> must NOT leak redacted text
    sm.leafId = setupA.id;
    const secretU = sm.append({ type: "message", message: { role: "user", content: "TOP_SECRET_CREDENTIAL_ASK" } } as any);
    const secretLine = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch()).lineById.get(secretU.id)!;
    sm.leafId = setupA.id;
    sm.branchWithSummary(setupA.id, "Carry secret ask", {
      kind: "acm_graft",
      version: 1,
      target: `L${setupLine}`,
      targetId: setupA.id,
      blocks: [{ kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: secretU.id, line: secretLine } }],
    });
    sm.appendContextEdit(secretU.id, null);
    const redactedTip = sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Redacted branch visible conclusion." }] },
    } as any);

    // Active branch forked from setupA via /tree
    sm.leafId = setupA.id;
    sm.append({ type: "message", message: { role: "user", content: "检查 ws.ts 断连与重启逻辑" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ws.ts 断连检查完毕。" }] } } as any);

    const { index, candidates } = buildArchiveCandidates(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.getLeafId());
    const cssTipRef = `L${index.lineById.get(cssTip.id)!}`;
    const zeroTipRef = `L${index.lineById.get(zeroWorkTipId)!}`;
    const redactedTipRef = `L${index.lineById.get(redactedTip.id)!}`;

    const cssCand = candidates.find((c) => c.tip === cssTipRef);
    expect(cssCand).toBeDefined();
    expect(cssCand!.userAsk).toContain("CSS 热更新退化诊断方案");
    expect(cssCand!.userAsk!.length).toBeLessThanOrEqual(240);
    expect(cssCand!.displayLabel).toContain("顺着清单深挖");
    expect(cssCand!.semanticKey).toContain("css");

    // Zero-work branch has no work and no headline -> omitted
    expect(candidates.find((c) => c.tip === zeroTipRef)).toBeUndefined();

    // Redacted carried user ref must not leak
    const redactedCand = candidates.find((c) => c.tip === redactedTipRef);
    expect(redactedCand).toBeDefined();
    expect(redactedCand!.userAsk).toBeUndefined();
    expect(JSON.stringify(redactedCand)).not.toContain("TOP_SECRET_CREDENTIAL_ASK");

    // Live L1 wire payload must carry full rich user_ask (>240 chars) and clean choice criterion for cssCand
    let capturedState: any = null;
    let capturedQuestions: any = null;
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "回到刚才的 CSS 热更新退化诊断方案草稿继续", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: sm,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            capturedState = ctx.state;
            capturedQuestions = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );
    expect(capturedState).not.toBeNull();
    const cssWireCard = capturedState.archived_branches[cssCand!.semanticKey];
    expect(cssWireCard).toBeDefined();
    expect(cssWireCard.user_ask.length).toBeGreaterThan(240);
    expect(capturedQuestions.which_archived_branch.criteria[cssCand!.semanticKey]).toContain("顺着清单深挖");
  });

  test("67. Headline-less, userAsk-less long assistant branch uses clean opening label and token-boundary tail clipping", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-l1-clean-tail-and-label");

    const rootU = sm.append({ type: "message", message: { role: "user", content: "Root topic" } } as any);
    const rootA = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Root done." }] } } as any);

    // Branch with no headline and no userAsk (assistant-only fork after rootA), long multi-paragraph reply
    // where an ASCII identifier sits across the 240-char tail boundary of the last two paragraphs.
    const filler = "前期排查过程说明，补充节点依赖与缓存状态。".repeat(8);
    const longParaWithIdent = `${filler} 请补齐 SPECIAL_QUERY_RE.test(importer) 守卫，消除 SSR 无 @import CSS 的 isSelfAccepting 覆写不一致；4. 去掉 LightningCSS glob 冗余遍历。`;
    const shortClosing = "你看这份核实结果和诊断方案草稿是否符合你的预期？如果确认，我可以按 Phase 1 或 Phase 1 + Phase 2 来推进。";
    const longAsstText = `好的，我看一下：

## 一、Dev 侧 CSS 热更新退化诊断方案

${longParaWithIdent}

${shortClosing}`;

    sm.leafId = rootA.id;
    const longTip = sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: longAsstText }] },
    } as any);

    // Active branch forked from rootA
    sm.leafId = rootA.id;
    sm.append({ type: "message", message: { role: "user", content: "Switch to active task" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Active done." }] } } as any);

    const { index, candidates } = buildArchiveCandidates(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.getLeafId());
    const longTipRef = `L${index.lineById.get(longTip.id)!}`;
    const cand = candidates.find((c) => c.tip === longTipRef);
    expect(cand).toBeDefined();

    // displayLabel & semanticKey must skip short preamble ("好的，我看一下：") and use the clean heading, NOT a leading "…" tail fragment
    expect(cand!.displayLabel).toBe("一、Dev 侧 CSS 热更新退化诊断方案");
    expect(cand!.displayLabel.startsWith("…")).toBe(false);
    expect(cand!.semanticKey).toContain("css");
    expect(cand!.semanticKey).not.toContain("cial_query_re");

    // conclusion must be <= 240 chars and must NOT start with a mid-identifier slice like "…CIAL_QUERY_RE"
    expect(cand!.conclusion).toBeDefined();
    expect(cand!.conclusion!.length).toBeLessThanOrEqual(240);
    expect(cand!.conclusion!.startsWith("…")).toBe(true);
    expect(cand!.conclusion).not.toMatch(/^…[A-Za-z0-9_]*QUERY_RE/);

    // Add a second sibling branch so which_archived_branch choice criteria are emitted and verify criterion uses clean displayLabel
    sm.leafId = rootA.id;
    sm.append({ type: "message", message: { role: "user", content: "Sibling task" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Sibling done." }] } } as any);

    let capturedQuestions: any = null;
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "回到 CSS 热更新诊断方案", systemPrompt: "base", systemPromptOptions: { sections: {} } },
      {
        sessionManager: sm,
        model: { contextWindow: 200_000 },
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async (_m: any, ctx: any) => {
            capturedQuestions = ctx.questions;
            return { stopReason: "stop", model: "jev-latest", answers: {} };
          },
        },
      },
    );
    expect(capturedQuestions?.which_archived_branch?.criteria[cand!.semanticKey]).toBe("一、Dev 侧 CSS 热更新退化诊断方案");
    expect(rootU.id).toBeTruthy();
  });

  test("Telemetry retained compaction load excludes later system additions and hidden tools", async () => {
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const sm = createFakeSession();
    const measure = () => computeEligibleSafeAnchors(sm.getBranch(), sm.entries, sm.sessionId, 200_000,
      undefined, { hiddenTools: new Set(["hidden"]) });
    const tail = sm.append({ type: "message", message: { role: "user", content: "kept" } } as any);
    const comp = sm.append({
      type: "compaction", summary: "checkpoint", firstKeptEntryId: tail.id, tokensBefore: 8000,
      systemMessage: { role: "system", sections: { goal: "x".repeat(4000) }, toolsAdded: [
        { name: "visible", description: "x".repeat(4000) }, { name: "hidden", description: "x".repeat(40_000) },
      ] },
    } as any);
    const kept = measure().totalTokens;
    expect(kept).toBeGreaterThan(2000);
    expect(kept).toBeLessThan(3000);
    sm.append({ type: "message", message: { role: "system", content: "late".repeat(1500) } } as any);
    sm.append({ type: "message", message: { role: "user", content: "x".repeat(120_000) } } as any);
    expect(measure().anchors.find(a => a.entryId === comp.id)?.targetTokens).toBe(kept);
    const live = computeEligibleSafeAnchors(sm.getBranch(), sm.entries, sm.sessionId, 200_000, undefined,
      { hiddenTools: new Set(["hidden"]), systemPrompt: "x".repeat(4000) + "\n\n" + "late".repeat(1500) });
    expect(live.anchors.find(a => a.entryId === comp.id)).toMatchObject({ targetTokens: kept, shedTokens: live.totalTokens - kept });
  });

  for (const withSystem of [false, true]) {
    for (const withUsage of [false, true]) {
      test(`Telemetry retained compaction load (system=${withSystem}, usage=${withUsage})`, async () => {
        const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
        const sm = createFakeSession("sess-retained-system");
        const measure = () => computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000);
        const tail = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } } as any);
        const comp = sm.append({
          type: "compaction", summary: "Checkpoint", firstKeptEntryId: tail.id, tokensBefore: 60_000,
          systemMessage: withSystem ? { role: "system", content: "S".repeat(12_000) } : undefined,
        } as any);
        const kept = measure().totalTokens;
        if (withSystem) expect(kept).toBeGreaterThanOrEqual(3000);
        sm.append({ type: "message", message: { role: "user", content: "continue" } } as any);
        const input = measure().totalTokens;
        sm.append({
          type: "message",
          message: {
            role: "assistant", stopReason: "stop", content: [{ type: "text", text: "x".repeat(160_000) }],
            usage: withUsage ? { input, output: 40_000, cacheRead: 0, cacheWrite: 0, totalTokens: input + 40_000 } : undefined,
          },
        } as any);
        const current = measure();
        expect(current.anchors.find((a) => a.entryId === comp.id)).toMatchObject({
          targetTokens: kept,
          shedTokens: current.totalTokens - kept,
        });
      });
    }
  }

  test("Telemetry compaction anchor counts only the projected retained prefix, including graft images", async () => {
    const { makeDurableRef } = await import("../src/coords.js");
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    for (const keepGraft of [true, false]) {
      const sm = createFakeSession("sess-compaction-anchor");
      const source = sm.append({ type: "message", message: { role: "user", content: Array.from({ length: 3 }, () => ({ type: "image", mimeType: "image/png", data: "YQ==" })) } } as any);
      const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
      sm.leafId = null;
      const graft = sm.append({
        type: "branch_summary", fromId: source.id, summary: "Prior graft",
        details: { kind: "acm_graft", headline: "Prior graft", target: "root", blocks: [{ kind: "verbatim", ref: makeDurableRef(index, source.id)! }] },
      } as any);
      const tail = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] } } as any);
      const comp = sm.append({ type: "compaction", summary: "Checkpoint", firstKeptEntryId: keepGraft ? graft.id : tail.id, tokensBefore: 6000 } as any);
      const target = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000);
      sm.append({ type: "message", message: { role: "user", content: "continue" } } as any);
      sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "x".repeat(160_000) }] } } as any);
      const current = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000);
      expect(current.anchors.find((a) => a.entryId === comp.id)).toMatchObject({
        prefixCached: true,
        retained: { images: keepGraft ? 3 : 0 },
        targetTokens: target.totalTokens,
        shedTokens: current.totalTokens - target.totalTokens,
      });
    }
  });

  test("68. Telemetry Slot 3 preserves prior milestone when Slot 2 is deeper, caps crossed milestones, filters synthetic user turns, and compacts >6 user refs", async () => {
    const sm = createFakeSession("sess-slot3-milestones");
    const bigTool = "x".repeat(160_000); // ~40k tokens per toolResult

    // Early casual greeting (shallow prefix where Slot 2 can land with huge shedTokens)
    sm.append({ type: "message", message: { role: "user", content: "hello there" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "hi!" }] } } as any);

    // Three prior graft milestones so >2 crossed-milestone capping is exercised
    const m1 = sm.append({
      type: "branch_summary",
      summary: "headline: Milestone One\n\n[synthesis] kept one",
      details: { kind: "acm_graft", headline: "Milestone One", target: "root", blocks: [{ kind: "synthesis", text: "kept one" }] },
    } as any);
    sm.append({ type: "message", message: { role: "user", content: "Shared talk one" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Reply one" }] } } as any);
    const m2 = sm.append({
      type: "branch_summary",
      summary: "headline: Milestone Two\n\n[synthesis] kept two",
      details: { kind: "acm_graft", headline: "Milestone Two", target: `L${sm.getEntries().length}`, blocks: [{ kind: "synthesis", text: "kept two" }] },
    } as any);
    sm.append({ type: "message", message: { role: "user", content: "Shared talk two" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Reply two" }] } } as any);
    const m3 = sm.append({
      type: "branch_summary",
      summary: "headline: Preserve overnight chat verbatim\n\n[synthesis] kept three",
      details: { kind: "acm_graft", headline: "Preserve overnight chat verbatim", target: `L${sm.getEntries().length}`, blocks: [{ kind: "synthesis", text: "kept three" }] },
    } as any);

    // Heavy mixed work after m3: starts with synthetic callback, followed by 8 real user turns (>6 to test collapse) + heavy tool dumps
    sm.append({
      type: "message",
      message: { role: "user", content: "Delegated task node:delegated-task:abc [completed]:\nDone" },
    } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-syn", name: "read", arguments: {} }] },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-syn", toolName: "read", content: [{ type: "text", text: bigTool }] },
    } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Processed callback." }] } } as any);

    for (let i = 1; i <= 8; i++) {
      sm.append({ type: "message", message: { role: "user", content: `Real user question #${i}` } } as any);
      sm.append({
        type: "message",
        message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `tc-u-${i}`, name: "read", arguments: {} }] },
      } as any);
      sm.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `tc-u-${i}`, toolName: "read", content: [{ type: "text", text: bigTool }] },
      } as any);
      sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Answer #${i}` }] } } as any);
    }

    // Current trailing user turn
    sm.append({ type: "message", message: { role: "user", content: "Current active ask" } } as any);

    const { buildTurnViewportWithDiagnostics, computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const branch = sm.getBranch();
    const all = sm.getEntries();
    const { anchors } = computeEligibleSafeAnchors(branch, all, sm.getSessionId(), 1_000_000, undefined, undefined, false);

    // Slot 3 must surface m3 ("Preserve overnight chat verbatim") even when a deeper Slot 2 exists
    const msAnchor = anchors.find((a) => a.slot === "milestone_summary");
    expect(msAnchor).toBeDefined();
    expect(msAnchor!.entryId).toBe(m3.id);
    expect(msAnchor!.reason).toContain("Preserve overnight chat verbatim");
    // 8 real user turns after m3 (excluding the 1 synthetic callback and excluding trailing current ask)
    expect(msAnchor!.droppedUserTurns).toBe(8);
    expect(msAnchor!.shedToolTokens).toBeGreaterThan(0);

    // Deeper Slot 2 anchor must record all 3 crossed milestones (m1, m2, m3)
    const phaseAnchor = anchors.find((a) => a.slot === "clean_phase_boundary");
    expect(phaseAnchor).toBeDefined();
    expect(phaseAnchor!.crossedMilestones.map((x) => x.headline)).toEqual([
      "Milestone One",
      "Milestone Two",
      "Preserve overnight chat verbatim",
    ]);

    const vp = buildTurnViewportWithDiagnostics(branch, all, sm.getSessionId(), 1_000_000);
    expect(vp.text).toBeTruthy();
    const anchorSec = vp.text!.slice(vp.text!.indexOf("safe anchors"));
    // >2 crossed milestones capped to total count + latest 2 in safe anchors
    expect(anchorSec).toContain("crosses 3 prior milestones (latest:");
    expect(anchorSec).toContain("Milestone Two");
    expect(anchorSec).toContain("Preserve overnight chat verbatim");
    expect(anchorSec).not.toContain('"Milestone One"'); expect(m1.id).toBeTruthy();
    // >6 user messages in a compacted segment collapse to count + first..last, and preview prefers real user message over synthetic callback
    expect(vp.text!).toMatch(/\[7 user msgs: L\d+\.\.L\d+\]/);
    expect(vp.text!).toContain("Real user question #1");
    expect(vp.text!).not.toContain('"Delegated task node:delega');
    expect(m2.id).toBeTruthy();
  });

  test("69. prepareGraft REF_NOT_CONTENT suggests nearest same-path prev/next content, omits next at forks, and skips hidden nodes", () => {
    const sm = createFakeSession("sess-ref-not-content-hint");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "First ask" } } as any); // L2
    const metaLinear = sm.append({ type: "custom", customType: "token-stats", data: {} } as any); // L3
    const a1 = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "First reply" }] } } as any); // L4
    const metaRedactedNeighbor = sm.append({ type: "custom", customType: "token-stats", data: {} } as any); // L5
    const uHidden = sm.append({ type: "message", message: { role: "user", content: "Secret ask" } } as any); // L6 (will redact)
    const aAfterHidden = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Visible after hidden" }] } } as any); // L7
    // Redact uHidden via context_edit(null)
    sm.append({ type: "context_edit", targetId: uHidden.id, replacement: null } as any); // L8
    const metaFork = sm.append({ type: "custom", customType: "token-stats", data: {} } as any); // L9
    // Fork two children under metaFork
    sm.append({ type: "message", message: { role: "user", content: "Branch A" } } as any); // L10
    sm.leafId = metaFork.id;
    const uB = sm.append({ type: "message", message: { role: "user", content: "Branch B" } } as any); // L11
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Branch B reply" }] } } as any); // L12

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const l = (id: string) => `L${idx.lineById.get(id)}`;

    // 1. Linear metadata node: reports both prev and next content with roles
    const rLinear = prepareGraft(idx, sm.getBranch(), l(u1.id), "test", [{ ref: l(metaLinear.id) }]);
    expect(rLinear.ok).toBe(false);
    if (!rLinear.ok) {
      expect(rLinear.code).toBe("REF_NOT_CONTENT");
      expect(rLinear.message).toContain(`Nearest content: prev ${l(u1.id)} (user), next ${l(a1.id)} (assistant).`);
    }

    // 2. Metadata before hidden node: skips redacted uHidden (never leaks its line!), suggests aAfterHidden
    const rHidden = prepareGraft(idx, sm.getBranch(), l(u1.id), "test", [{ range: [l(metaRedactedNeighbor.id), l(uB.id)] }]);
    expect(rHidden.ok).toBe(false);
    if (!rHidden.ok) {
      expect(rHidden.code).toBe("REF_NOT_CONTENT");
      expect(rHidden.message).not.toContain(l(uHidden.id));
      expect(rHidden.message).toContain(`prev ${l(a1.id)} (assistant)`);
      expect(rHidden.message).toContain(`next ${l(aAfterHidden.id)} (assistant)`);
    }

    // 3. Metadata at fork: reports prev only, omits ambiguous next
    const rFork = prepareGraft(idx, sm.getBranch(), l(u1.id), "test", [{ range: [l(u1.id), l(metaFork.id)] }]);
    expect(rFork.ok).toBe(false);
    if (!rFork.ok) {
      expect(rFork.code).toBe("REF_NOT_CONTENT");
      expect(rFork.message).toContain(`Nearest content: prev ${l(aAfterHidden.id)} (assistant).`);
      expect(rFork.message).not.toContain("next ");
    }
  });

  test("70. ACM_DAO_GUIDANCE widens preservation criteria while keeping falsified paths and <4200 char budget", async () => {
    const { ACM_DAO_GUIDANCE } = await import("../src/guidance.js");
    expect(ACM_DAO_GUIDANCE.length).toBeLessThan(4200);
    expect(ACM_DAO_GUIDANCE).toContain("Preserve what would be costly to lose");
    expect(ACM_DAO_GUIDANCE).toContain("falsified paths and why");
    expect(ACM_DAO_GUIDANCE).toContain("A finished conversation can still matter");
  });

  test("71. A4 regression: anchor droppedUserTurns counts verbatim carried user messages inside crossed milestones while excluding synthetic callbacks and current turn", async () => {
    const sm = createFakeSession("sess-a4-carry");
    const bigTool = "x".repeat(120_000);
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    const u0 = sm.append({ type: "message", message: { role: "user", content: "Setup ask" } } as any);
    const a0 = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Setup ok" }] } } as any);
    const uCarried = sm.append({ type: "message", message: { role: "user", content: "Keep this carried human ask" } } as any);
    const uSyn = sm.append({ type: "message", message: { role: "user", content: "Delegated task node:delegated-task:xyz [completed]:\nDone" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Noted" }] } } as any);

    const { makeDurableRef } = await import("../src/coords.js");
    const preIdx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const uCarriedRef = makeDurableRef(preIdx, uCarried.id)!;
    const uSynRef = makeDurableRef(preIdx, uSyn.id)!;
    sm.leafId = a0.id;
    const ms = sm.append({
      type: "branch_summary",
      summary: "headline: Carried milestone\n\n[synthesis] ok",
      details: {
        kind: "acm_graft",
        headline: "Carried milestone",
        target: `L${preIdx.lineById.get(a0.id)}`,
        blocks: [{ kind: "verbatim", ref: uCarriedRef }, { kind: "verbatim", ref: uSynRef }],
      },
    } as any);

    sm.append({ type: "message", message: { role: "user", content: "Direct historical ask" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-a4", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-a4", toolName: "read", content: [{ type: "text", text: bigTool }] } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Current trailing ask" } } as any);

    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const { anchors } = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000, undefined, undefined, false);
    const anchorBeforeMs = anchors.find((a) => a.entryId === a0.id);
    const anchorAtMs = anchors.find((a) => a.entryId === ms.id);
    expect(anchorBeforeMs?.droppedUserTurns).toBe(2); // uCarried + direct historical ask (excludes uSyn + current)
    expect(anchorAtMs?.droppedUserTurns).toBe(1); // only direct historical ask
    expect(u0.id).toBeTruthy();
  });

  test("nested graft prefix reuse requires equivalent visibility of a compacted source", async () => {
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const sm = SessionManager.inMemory("/tmp");
    const sessionId = sm.getSessionId();
    const source = sm.appendMessage({ role: "user", content: "original", timestamp: 1 });
    const carry = (entryId: string, line: number) => sm.branchWithSummary(sm.getLeafId(), `carry ${line}`, {
      kind: "acm_graft", target: "root", targetId: null, origin: null,
      blocks: [{ kind: "verbatim", ref: { sessionId, entryId, line } }],
    });
    const inner = carry(source, 2);
    sm.appendCompaction("earlier context", inner, 100);
    sm.appendContextEdit(source, { content: "corrected" });
    const outer = carry(inner, 3);
    const anchor = () => computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sessionId, 100_000)
      .anchors.find(a => a.entryId === outer);
    const ask = () => sm.appendMessage({ role: "user", content: "x".repeat(100_000), timestamp: 2 });
    ask();
    expect(anchor()?.prefixCached).toBe(true);

    // The original is outside the effective prefix but still referenced by the graft.
    sm.branch(outer);
    sm.appendContextEdit(source, { content: "different" });
    ask();
    expect(anchor()?.prefixCached).toBe(false);
    sm.branch(outer);
    sm.appendContextEdit(source, null);
    ask();
    expect(anchor()?.prefixCached).toBe(false);
  });

  test("deep clean phase anchors keep stable ties and the prior eligible anchor", async () => {
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const sm = SessionManager.inMemory("/tmp");
    for (let i = 0; i < 40; i++) sm.appendMessage({ role: "user", content: `step ${i} ` + "x".repeat(4000), timestamp: i });
    const entries = sm.getEntries();
    const branch = sm.getBranch();
    const phase = (prior?: string) => computeEligibleSafeAnchors(branch, entries, sm.getSessionId(), 100_000,
      { priorSlot2EntryId: prior ?? null }, undefined, false).anchors.find(a => a.slot === "clean_phase_boundary");
    expect(phase()?.entryId).toBe(branch[0]!.id);
    expect(phase(branch[7]!.id)?.entryId).toBe(branch[7]!.id);
  });

  test("72. INC3 regression: before_current_turn landing on excluded local bash entry does not count retained prior segments as shed", async () => {
    const sm = createFakeSession("sess-inc3-bash");
    const bigTool = "x".repeat(120_000);
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    sm.append({ type: "message", message: { role: "user", content: "Earlier ask" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-old", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-old", toolName: "read", content: [{ type: "text", text: bigTool }] } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Old reply" }] } } as any);
    sm.append({
      type: "branch_summary",
      summary: "headline: Retained milestone\n\n[synthesis] kept",
      details: { kind: "acm_graft", headline: "Retained milestone", target: "root", blocks: [{ kind: "synthesis", text: "kept" }] },
    } as any);
    const exclBash = sm.append({
      type: "message",
      message: { role: "bashExecution", command: "printf hi", output: "hi", excludeFromContext: true },
    } as any);
    sm.append({ type: "message", message: { role: "user", content: "Current ask" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-cur", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-cur", toolName: "read", content: [{ type: "text", text: "y".repeat(112_000) }] } } as any);

    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const { anchors } = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000, undefined, undefined, true);
    const bct = anchors.find((a) => a.slot === "before_current_turn");
    expect(bct?.entryId).toBe(exclBash.id);
    expect(bct?.droppedUserTurns).toBe(0);
    expect(bct?.crossedMilestones).toEqual([]);
    expect(bct?.shedToolTokens).toBeLessThan(35_000);
  });

  test("73. INC4 regression: mid-turn graft continuing with assistant toolCall still excludes the active user turn from droppedUserTurns", async () => {
    const sm = createFakeSession("sess-inc4-live");
    const bigTool = "x".repeat(120_000);
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    const aSetup = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ready" }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Historical user ask" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Historical done" }] } } as any);
    const uLive = sm.append({ type: "message", message: { role: "user", content: "Live in-progress ask" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }] } } as any);
    const tr1 = sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-1", toolName: "read", content: [{ type: "text", text: "step 1" }] } } as any);
    // Mid-turn graft anchored on tr1, resuming directly with assistant toolCall (no new user message)
    sm.append({
      type: "branch_summary",
      summary: "headline: Mid-turn checkpoint\n\n[synthesis] ongoing",
      details: { kind: "acm_graft", headline: "Mid-turn checkpoint", target: `L${sm.getEntries().length}`, blocks: [{ kind: "synthesis", text: "ongoing" }] },
    } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-2", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-2", toolName: "read", content: [{ type: "text", text: bigTool }] } } as any);

    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const { anchors } = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000, undefined, undefined, true);
    const early = anchors.find((a) => a.entryId === aSetup.id);
    expect(early?.droppedUserTurns).toBe(1); // only Historical user ask; uLive is current and excluded
    expect(uLive.id && tr1.id).toBeTruthy();
  });

  test("74. A5 regression: compacted segment starting with post-graft assistant continuation adopts earliest non-synthetic user preview", async () => {
    const sm = createFakeSession("sess-a5-asst-lead");
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    sm.append({
      type: "branch_summary",
      summary: "headline: Prior graft\n\n[synthesis] ok",
      details: { kind: "acm_graft", headline: "Prior graft", target: "root", blocks: [{ kind: "synthesis", text: "ok" }] },
    } as any);
    // Assistant continuation immediately after graft before first user turn
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Post-graft assistant continuation" }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Delegated task node:delegated-task:cb1 [completed]:\nDone" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ack callback" }] } } as any);
    for (let i = 1; i <= 8; i++) {
      sm.append({ type: "message", message: { role: "user", content: i === 1 ? "First human: lint options" : `Follow-up #${i}` } } as any);
      sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `tc-a5-${i}`, name: "read", arguments: {} }] } } as any);
      sm.append({ type: "message", message: { role: "toolResult", toolCallId: `tc-a5-${i}`, toolName: "read", content: [{ type: "text", text: "z".repeat(40_000) }] } } as any);
      sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Done #${i}` }] } } as any);
    }
    sm.append({ type: "message", message: { role: "user", content: "Latest ask" } } as any);

    const { buildTurnViewportWithDiagnostics } = await import("../src/telemetry.js");
    const vp = buildTurnViewportWithDiagnostics(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000);
    expect(vp.text).toBeTruthy();
    expect(vp.text!).toContain("First human: lint options");
    expect(vp.text!).not.toContain('"Post-graft assistant conti');
  });

  test("75. SC2 regression: milestone headline redacts recognized Bearer secret before clipping in safe anchors", async () => {
    const sm = createFakeSession("sess-sc2-redact");
    const secret = "Bearer abcdefghiJKLMNO123456";
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    sm.append({ type: "message", message: { role: "user", content: "Init" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ok" }] } } as any);
    sm.append({
      type: "branch_summary",
      summary: `headline: Service access check: ${secret}\n\n[synthesis] ok`,
      details: { kind: "acm_graft", headline: `Service access check: ${secret}`, target: "root", blocks: [{ kind: "synthesis", text: "ok" }] },
    } as any);
    sm.append({ type: "message", message: { role: "user", content: "Heavy work" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-sc2", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-sc2", toolName: "read", content: [{ type: "text", text: "x".repeat(120_000) }] } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Next" } } as any);

    const { buildTurnViewportWithDiagnostics } = await import("../src/telemetry.js");
    const { sanitizeMetricText } = await import("../src/metrics.js");
    const vp = buildTurnViewportWithDiagnostics(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000);
    expect(vp.text).toBeTruthy();
    const anchorSec = vp.text!.slice(vp.text!.indexOf("safe anchors"));
    expect(anchorSec).toContain("[REDACTED]");
    expect(anchorSec).not.toContain("abcdefghi");
    const recorded = sanitizeMetricText(vp.text!, 3072);
    expect(recorded).not.toContain("abcdefghi");
  });

  test("76. A6 regression: REF_NOT_CONTENT hint on archived branch honors archived branch-local context_edit visibility", () => {
    const sm = createFakeSession("sess-a6-archived-vis");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Root ask" } } as any);
    const aShared = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Shared reply" }] } } as any);
    // Archived branch redacts aShared via context_edit(null)
    const archEdit = sm.append({ type: "context_edit", targetId: aShared.id, replacement: null } as any);
    // Active branch forks from aShared so aShared is visible on active branch, hidden on archived branch
    sm.leafId = aShared.id;
    sm.append({ type: "message", message: { role: "user", content: "Active follow-up" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Active reply" }] } } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const l = (id: string) => `L${idx.lineById.get(id)}`;
    const res = prepareGraft(idx, sm.getBranch(), l(u1.id), "test", [{ range: [l(u1.id), l(archEdit.id)] }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("REF_NOT_CONTENT");
      expect(res.message).toContain(`prev ${l(u1.id)} (user)`);
      expect(res.message).not.toContain(l(aShared.id));
    }
  });

  test("77. INC5 regression: REF_NOT_CONTENT range endpoint hint skips excluded local bashExecution entries", () => {
    const sm = createFakeSession("sess-inc5-bash-hint");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Ask" } } as any);
    const a1 = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Reply" }] } } as any);
    const excl = sm.append({ type: "message", message: { role: "bashExecution", command: "printf hi", output: "hi", excludeFromContext: true } } as any);
    const lbl = sm.append({ type: "label", targetId: excl.id, label: "note" } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const l = (id: string) => `L${idx.lineById.get(id)}`;
    const res = prepareGraft(idx, sm.getBranch(), l(u1.id), "test", [{ range: [l(u1.id), l(lbl.id)] }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("REF_NOT_CONTENT");
      expect(res.message).toContain(`prev ${l(a1.id)} (assistant)`);
      expect(res.message).not.toContain(l(excl.id));
    }
  });

  test("78. R2 A3 regression: mid-turn graft dropping current prompt user or carrying old retained user still counts dropped prior user turns accurately", async () => {
    const sm = createFakeSession("sess-r2-a3-prompt-id");
    const bigTool = "x".repeat(120_000);
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    const uInit = sm.append({ type: "message", message: { role: "user", content: "Initial setup" } } as any);
    const aInit = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ready" }] } } as any);
    const uHist = sm.append({ type: "message", message: { role: "user", content: "Historical ask" } } as any);
    const aHist = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Hist done" }] } } as any);
    const uLive = sm.append({ type: "message", message: { role: "user", content: "Current prompt ask" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-a3-1", name: "read", arguments: {} }] } } as any);
    const tr1 = sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-a3-1", toolName: "read", content: [{ type: "text", text: "scan" }] } } as any);

    const { makeDurableRef } = await import("../src/coords.js");
    const { computeEligibleSafeAnchors } = await import("../src/telemetry.js");
    const preIdx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());

    sm.leafId = aHist.id;
    sm.append({
      type: "branch_summary",
      fromId: tr1.id,
      summary: "headline: Dropped current prompt\n\n[synthesis] continue",
      details: { kind: "acm_graft", headline: "Dropped current prompt", target: `L${preIdx.lineById.get(aHist.id)}`, blocks: [{ kind: "verbatim", ref: makeDurableRef(preIdx, uHist.id)! }] },
    } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-a3-2", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-a3-2", toolName: "read", content: [{ type: "text", text: bigTool }] } } as any);

    const rDrop = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000, { currentPromptUserId: uLive.id }, undefined, true);
    expect(rDrop.anchors.find((a) => a.entryId === aInit.id)?.droppedUserTurns).toBe(1);

    sm.leafId = tr1.id;
    sm.append({
      type: "branch_summary",
      fromId: tr1.id,
      summary: "headline: Carry old setup\n\n[synthesis] continue",
      details: { kind: "acm_graft", headline: "Carry old setup", target: `L${preIdx.lineById.get(tr1.id)}`, blocks: [{ kind: "verbatim", ref: makeDurableRef(preIdx, uInit.id)! }] },
    } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-a3-3", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-a3-3", toolName: "read", content: [{ type: "text", text: bigTool }] } } as any);

    const rOld = computeEligibleSafeAnchors(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000, { currentPromptUserId: uLive.id }, undefined, true);
    expect(rOld.anchors.find((a) => a.entryId === aInit.id)?.droppedUserTurns).toBe(1);
    expect(uLive.id).toBeTruthy();
  });

  test("79. R2 A6 regression: plain native branch_summary (without acm_graft details) redacts Bearer token before clipping in safe anchors", async () => {
    const sm = createFakeSession("sess-r2-a6-native-summary");
    const secret = "Bearer abcdefghiJKLMNO987654";
    sm.append({ type: "model_change", provider: "test", modelId: "m1" } as any);
    sm.append({ type: "message", message: { role: "user", content: "Setup" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ok" }] } } as any);
    sm.append({
      type: "branch_summary",
      summary: `Inventory access review note: ${secret} -- trailing details`,
    } as any);
    sm.append({ type: "message", message: { role: "user", content: "Work" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-a6", name: "read", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-a6", toolName: "read", content: [{ type: "text", text: "x".repeat(120_000) }] } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Next" } } as any);

    const { buildTurnViewportWithDiagnostics } = await import("../src/telemetry.js");
    const vp = buildTurnViewportWithDiagnostics(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000);
    expect(vp.text).toBeTruthy();
    const anchorSec = vp.text!.slice(vp.text!.indexOf("safe anchors"));
    expect(anchorSec).toContain("[REDACTED");
    expect(anchorSec).not.toContain("Bearer ab");
  });

  test("80. R2 A7 regression: REF_NOT_CONTENT hint on archived label skips node hidden by active-branch context_edit", () => {
    const sm = createFakeSession("sess-r2-a7-active-hidden");
    const u1 = sm.append({ type: "message", message: { role: "user", content: "Retry prompt" } } as any);
    const aFail = sm.append({ type: "message", message: { role: "assistant", stopReason: "error", content: [{ type: "text", text: "Transient error" }] } } as any);
    sm.append({ type: "context_edit", targetId: aFail.id, replacement: null } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Recovered reply" }] } } as any);
    const activeLeaf = sm.leafId!;
    sm.leafId = aFail.id;
    const lbl = sm.append({ type: "label", targetId: aFail.id, label: "failed-attempt" } as any);
    sm.leafId = activeLeaf;

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const l = (id: string) => `L${idx.lineById.get(id)}`;
    const res = prepareGraft(idx, sm.getBranch(), l(u1.id), "test", [{ ref: l(lbl.id) }]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("REF_NOT_CONTENT");
      expect(res.message).toContain(`prev ${l(u1.id)} (user)`);
      expect(res.message).not.toContain(l(aFail.id));
    }
  });

  test("Archive focus: citation metadata does not outrank comments or quotes", async () => {
    const { extractArchiveQueryTerms } = await import("../src/archive-hints.js");
    const row = { id: "assistant-quote-1", citation: { version: 1, text: "maple", comment: "orchid", messageId: "provider-thread-metadata" } };
    const prompt = `iris [${row.id}]\n\n<assistant_citations>\nThe following citations refer to earlier assistant responses.\n${JSON.stringify([row])}\n</assistant_citations>`;
    expect(extractArchiveQueryTerms(prompt).sort()).toEqual(["iris", "maple", "orchid"]);
    for (const mark of ["[image · image/png · omitted]", "[image 1/2 · L37 · image/png · omitted]"]) {
      expect(extractArchiveQueryTerms(`${prompt}\n${mark}`).sort()).toEqual(["iris", "maple", "orchid"]);
    }
    expect(extractArchiveQueryTerms("<assistant_citations>literal_markup</assistant_citations>")).toContain("literal_markup");
  });

  test("Contextual recall skips self-contained chatter before classification, not follow-ups", async () => {
    const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
    const sm = createFakeSession();
    sm.append({ type: "message", message: { role: "user", content: "Retry notes" } } as any);
    sm.branchWithSummary(null, "Folded");
    let calls = 0;
    const h = createHarness({ ambientJev: { enabled: false } });
    const ctx = { sessionManager: sm, modelRegistry: {
      findOfType: () => ({}),
      classify: async () => { calls++; throw new Error("stop at classifier"); },
    } };
    const ask = (prompt: string) => h.emit("before_agent_start", { messageType: "user", prompt, systemPrompt: "base", systemPromptOptions: { sections: {} } }, ctx);
    try {
      process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
      await ask("今天下班吃火锅，真开心\n<day_pulse_tick>上次测试结果？</day_pulse_tick>");
      await ask("Thanks, I love the new colors!");
      await ask("Thanks for the update!");
      await ask("请验证 7 × 8 = 56。");
      expect(calls).toBe(0);
      for (const prompt of ["请沿用上版配置。", "继续", "那上限是多少", "不是跑过了么", "票改交小林", "按原定的来", "试一下", "行", "Thanks, use the last version", "What was it?", "Retry the build", "[assistant-quote-1] 看这里\n\n<assistant_citations>..."]) {
        const before = calls;
        await ask(prompt);
        expect(calls).toBe(before + 1);
      }
      delete process.env.PI_ACM_CONTEXTUAL_RECALL;
      const before = calls;
      await ask("Thanks!");
      expect(calls).toBe(before + 1);
    } finally {
      if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
      else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
    }
  });

  test("Factual archive hints guard field values once, without changing evidence or other routes", async () => {
    const prompt = "What storage unit should I enter for S's battery temperature alarm threshold?";
    const reading = "S stores battery temperature readings in 0.1°C.";
    const shared = " The alarm threshold explicitly uses the same storage unit.";
    const run = async (source: string, recall: number, resume = 0, deadEnd = 0) => {
      const sm = createFakeSession();
      sm.append({ type: "message", message: { role: "user", content: source } } as any);
      sm.branchWithSummary(null, "Field notes");
      const reasons: Array<string | undefined> = [];
      const h = createHarness({ ambientJev: { enabled: false }, metrics: { enabled: true, sink: event => {
        if (event.event === "archive_hints_eval") reasons.push(event.belowReason);
      } } });
      const bool = (probability: number) => ({ type: "bool", probability });
      const ctx = { sessionManager: sm, model: { contextWindow: 128_000 }, modelRegistry: {
        findOfType: () => ({}),
        classify: async (_: unknown, req: any) => {
          const key = Object.keys(req.state.archived_branches)[0]!;
          return { stopReason: "stop", answers: {
            recalls_archived: bool(recall), resumes_archived: bool(resume), repeats_dead_end: bool(deadEnd),
            which_archived_branch: { type: "choice", choice: key, probabilities: { [key]: 1 } },
          } };
        },
      } };
      const start = await h.emit("before_agent_start", { messageType: "user", prompt, systemPrompt: "base", systemPromptOptions: { sections: {} } }, ctx);
      expect(JSON.stringify(start ?? {})).not.toContain("even provisionally");
      sm.append({ type: "message", message: { role: "user", content: prompt } } as any);
      const messages = [{ role: "user", content: prompt }];
      const out = await h.emit("context_with_system", { messages }, ctx);
      const read = await h.tools.get("acm_read")!.execute("r", { ref: "L2" }, undefined, undefined, ctx);
      expect(read.structuredContent.text).toBe(source);
      await h.emit("session_shutdown", {}, ctx);
      expect(reasons).toEqual([recall === 0.1 ? "intent" : undefined]);
      expect(messages[0]!.content).toBe(prompt);
      return out?.messages[0].content ?? prompt;
    };
    for (const source of [reading, reading + shared]) {
      const view = await run(source, 0.99);
      expect(view).toContain("archived branches:");
      expect(view).toContain("match the exact source, field and scope");
      expect(view).toContain("explicit shared rule");
      expect(view.split("do not propose a value, even provisionally")).toHaveLength(2);
    }
    for (const view of [await run(reading, 0.1), await run(reading, 0.9, 0.9), await run(reading, 0.9, 1), await run(reading, 0.9, 0, 1)]) {
      expect(view).not.toContain("even provisionally");
    }
    const sm = createFakeSession();
    sm.append({ type: "message", message: { role: "user", content: prompt } } as any);
    const hints = ["L3", "L5"].map(tip => ({ tip, label: "Fields", score: 0.9, factualRecall: true }));
    const view = buildTurnViewport(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 128_000, undefined, hints);
    expect(view?.split("even provisionally")).toHaveLength(2);
  });

  test("Contextual recall: a change shared only by departed branches is searchable once, with its own coordinate", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("shared-change");
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const root = user("Start");
    const change = user("摄影展门票改交小栩");
    user("查网关日志");
    sm.leafId = change.id;
    const tip = user("看冰箱型号");
    sm.leafId = root.id;
    user("之前说摄影展门票交给小尹");
    let cards = "";
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
      const branches = req.state.archived_branches;
      cards = JSON.stringify(branches);
      const key = Object.keys(branches).find(k => branches[k].excerpt?.includes("改交小栩")) ?? "current_only";
      return { stopReason: "stop", answers: { recalls_archived: { type: "bool", probability: 0.99 },
        which_archived_branch: { type: "choice", choice: key, probabilities: { [key]: 1 } } } };
    } } } as any;
    const run = async () => evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
      activeLeafId: sm.leafId, sessionId: sm.getSessionId(), config: DEFAULT_ARCHIVE_HINTS_CONFIG,
      contextualRecall: true, userPrompt: "摄影展门票给谁？" });
    expect((await run()).hints[0]?.refs).toEqual(["L3"]);
    expect(cards.match(/改交小栩/g)).toHaveLength(1);
    expect(cards).not.toContain("小尹");
    const active = sm.leafId;
    sm.leafId = tip.id;
    sm.append({ type: "context_edit", targetId: change.id, replacement: null } as any);
    sm.leafId = active;
    expect((await run()).hints).toEqual([]);
    expect(cards).not.toContain("小栩");
  });

  test("Contextual recall: retain relevant dialogue and abstention under pressure instead of task receipts", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("dense-recall");
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const root = user("Start");
    user("青禾的缩略图改为并发 6 个");
    user("读一下日志");
    user("Delegated task node:delegated-task:command%3Acallback [completed]: internal receipt");
    for (let i = 0; i < 45; i++) {
      sm.leafId = root.id;
      user(`${i} ${"背景资料".repeat(220)}`);
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "无关结论".repeat(280) }] } } as any);
    }
    sm.leafId = root.id;
    let packet: any;
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
      packet = req;
      const key = Object.keys(req.state.archived_branches).find(k => req.state.archived_branches[k].excerpt?.includes("并发 6 个")) ?? "current_only";
      return { stopReason: "stop", answers: { recalls_archived: { type: "bool", probability: 1 },
        which_archived_branch: { type: "choice", choice: key, probabilities: { [key]: 1 } } } };
    } } } as any;
    const result = await evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
      activeLeafId: sm.leafId, sessionId: sm.getSessionId(), config: DEFAULT_ARCHIVE_HINTS_CONFIG,
      contextualRecall: true, userPrompt: "青禾的缩略图现在可以并发几个？" });
    expect(result.hints[0]?.refs).toEqual(["L3"]);
    expect(JSON.stringify(packet)).not.toContain("internal receipt");
    expect(packet.questions.which_archived_branch.criteria.current_only).toBeDefined();
    expect(result.diagnostics.estJevTokens).toBeLessThanOrEqual(27_000);
    expect(result.diagnostics.wireStateChars).toBeLessThanOrEqual(72_000);
  });

  test("Contextual recall: trim long unrelated conclusions without losing a matching final answer or the current question", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("lean-context");
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const root = user("Start");
    for (let i = 0; i < 18; i++) {
      sm.leafId = root.id;
      user(`服务 ${i}`);
      const text = (i === 1 ? "摄影展门票改交小栩。" : "无关材料。") + "订单处理正常。".repeat(130);
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } } as any);
    }
    sm.leafId = root.id;
    const userPrompt = "摄影展门票交给谁？" + "额外说明".repeat(520);
    let packet: any;
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
      packet = req;
      return { stopReason: "stop", answers: {} };
    } } } as any;
    const { diagnostics } = await evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
      activeLeafId: sm.leafId, sessionId: sm.getSessionId(), config: DEFAULT_ARCHIVE_HINTS_CONFIG, contextualRecall: true, userPrompt });
    expect(packet.state.current_user_ask).toBe(userPrompt);
    expect(Object.keys(packet.state.archived_branches)).toHaveLength(18);
    expect(JSON.stringify(packet.state.archived_branches)).toContain("改交小栩");
    expect(diagnostics.estJevTokens).toBeLessThan(16_000);
  });

  test("Contextual recall: use the last visible turn, allow abstention and check ambiguous evidence", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("contextual-recall");
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const say = (text: string) => sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } } as any);
    const root = user("Start");
    const earlier = user("Earlier");
    say("The ferris wheel wrapper says happy arc.");
    say("The silverpine secret is hidden.");
    user("Finished?");
    const tip = say("Done.");
    sm.leafId = root.id;
    user("Other work");
    say("Different result.");
    sm.leafId = root.id;
    user("ferris\n<day_pulse_tick>silverpine</day_pulse_tick>");
    user("[T3 Code: the agent sent this message, not the user.]\nsilverpine");
    const hidden = user("silverpine");
    sm.append({ type: "context_edit", targetId: hidden.id, replacement: null } as any);
    const calls: any[] = [];
    let intent = 0.93, p = 0.81, match = 0.69, abstain = false, resume = false;
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any, opts: any) => {
      calls.push({ req, opts });
      const key = Object.keys(req.state.archived_branches ?? {}).find(k => req.state.archived_branches[k].excerpt?.includes("happy arc"))!;
      const yes = (probability: number) => ({ type: "bool", probability });
      return { stopReason: "stop", answers: req.questions.same ? { same: yes(match), needed: yes(0.91) } : {
        recalls_archived: yes(intent), resumes_archived: yes(resume ? 0.99 : 0),
        which_archived_branch: { type: "choice", choice: abstain ? "current_only" : key,
          probabilities: { [key]: abstain ? 0.01 : p, current_only: abstain ? 0.99 : 1 - p } },
      } };
    } } } as any;
    const run = async (reason?: string) => {
      calls.length = 0;
      const { hints, diagnostics } = await evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
        activeLeafId: sm.leafId, sessionId: sm.getSessionId(), config: DEFAULT_ARCHIVE_HINTS_CONFIG,
        contextualRecall: true, userPrompt: "What did it say?" });
      expect(diagnostics.belowReason).toBe(reason);
      expect(diagnostics.outcome).toBe(reason ? "below_threshold" : "hit");
      return hints;
    };
    expect(await run("evidence")).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(calls[0].req.questions.which_archived_branch.criteria.current_only).toBeDefined();
    expect(calls[1].req.state.evidence.passage).toContain("happy arc");
    expect(calls[1].req.state.evidence.last_exchange).toBe("Done.");
    expect(JSON.stringify(calls.map(c => c.req))).not.toContain("silverpine");
    expect(calls[1].opts.signal).toBe(calls[0].opts.signal);
    expect(calls[1].opts.timeoutMs).toBeLessThanOrEqual(calls[0].opts.timeoutMs);
    match = 0.7;
    const hints = await run();
    expect(hints).toHaveLength(1);
    const viewport = buildTurnViewportWithDiagnostics(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 200_000, undefined, hints);
    expect(viewport.text).toContain("(dialogue L3, L4)");
    expect(viewport.text).not.toContain("happy arc");
    abstain = true;
    expect(await run("current_only")).toEqual([]);
    expect(calls).toHaveLength(1);
    abstain = false;
    p = 0.99;
    expect(await run()).toEqual(hints);
    expect(calls).toHaveLength(1);
    intent = 0.64999;
    expect(await run("intent")).toEqual([]);
    expect(calls).toHaveLength(1);
    intent = 0.93;
    p = 0.69999;
    expect(await run("branch_score")).toEqual([]);
    expect(calls).toHaveLength(1);
    p = 0.6;
    expect(await run("branch_score")).toEqual([]);
    expect(calls).toHaveLength(1);
    resume = true;
    abstain = true;
    expect(await run("current_only")).toEqual([]);
    expect(calls).toHaveLength(1);
    abstain = false;
    const resumed = await run();
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.refs).toBeUndefined();
    expect(calls).toHaveLength(1);
    resume = false;
    p = 0.99;
    const active = sm.leafId;
    sm.leafId = tip.id;
    sm.append({ type: "context_edit", targetId: earlier.id, replacement: null } as any);
    sm.leafId = active;
    expect((await run()).find(h => h.refs)?.refs).toEqual(["L4"]);
  });
  test("Contextual recall: preserve Unicode boundaries in excerpts and choice descriptions", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const run = async (text: string, userPrompt: string) => {
      const sm = createFakeSession("unicode");
      const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
      const root = user("Start");
      user(text);
      user("下一件事");
      sm.leafId = root.id;
      user("继续");
      let request: any;
      const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
        request = req;
        return { stopReason: "stop", answers: {} };
      } } } as any;
      await evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
        sessionId: sm.getSessionId(), activeLeafId: sm.leafId, config: DEFAULT_ARCHIVE_HINTS_CONFIG,
        userPrompt, contextualRecall: true });
      return request;
    };
    // Cut the 388-unit window at a pair, then the 80-unit choice inside another pair.
    const request = await run("甲".repeat(128) + "🐉" + "乙".repeat(71) + "🐉" + "丙".repeat(90) + "青禾缩略图 🐉" + "丁".repeat(300), "青禾缩略图呢？");
    const wire = JSON.stringify(request);
    expect(wire).toContain("青禾缩略图 🐉");
    expect(request.questions.which_archived_branch.criteria["L4_下一件事"].endsWith("乙…")).toBe(true);
    expect(wire).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);

    // The only term starts exactly at the original center boundary.
    const centered = await run("甲".repeat(128) + "🐉" + "乙".repeat(128) + "青禾" + "丙".repeat(170) + "上限为六 🧭" + "丁".repeat(220), "青禾呢？");
    expect(centered.state.archived_branches["L4_下一件事"].excerpt).toContain("上限为六 🧭");
  });

  test("Contextual recall: retain short topic terms from the prior turn even when the prompt fills the budget", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("prior-topic");
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const say = (text: string) => sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } } as any);
    const root = user("Start");
    user("压测结束");
    say("青禾的缩略图任务最多并发 6 个。");
    user("楼道的灯修好了吗？");
    say("灯泡已经换掉了。");
    sm.leafId = root.id;
    user("先交接青禾缩略图队列，备注还有个空格。");
    const prompts: string[] = [];
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
      prompts.push(JSON.stringify(req.state.archived_branches));
      return { stopReason: "stop", answers: {} };
    } } } as any;
    for (const contextualRecall of [false, true]) {
      await evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
        sessionId: sm.getSessionId(), activeLeafId: sm.leafId, config: DEFAULT_ARCHIVE_HINTS_CONFIG,
        userPrompt: "交接备注里那个上限填几？", contextualRecall });
    }
    expect(prompts[0]).not.toContain("最多并发");
    expect(prompts[1]).toContain("最多并发 6 个");
  });

  test("Contextual recall: keep the current topic after an unrelated long prior turn", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("current-topic");
    const user = (content: string) => sm.append({ type: "message", message: { role: "user", content } } as any);
    const say = (text: string) => sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } } as any);
    const root = user("Start");
    user("周六多出来那张直接转给林舟吧。");
    say("收到。");
    user("排查完成了吗？");
    say("已完成。");
    sm.leafId = root.id;
    user("嗯，先喘口气，整理下桌面上明后天出门要带的东西。");
    let cards = "";
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
      cards = JSON.stringify(req.state.archived_branches);
      return { stopReason: "stop", answers: {} };
    } } } as any;
    await evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(), activeLeafId: sm.leafId, config: DEFAULT_ARCHIVE_HINTS_CONFIG,
      userPrompt: "明天出门别忘带票，对了多出来那张最后是给谁来着？", contextualRecall: true });
    expect(cards).toContain("转给林舟");
  });

  test("Contextual recall: a lone branch can be declined and a late check cannot emit a hint", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("lone-recall");
    const root = sm.append({ type: "message", message: { role: "user", content: "Start" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "North office: 7." }] } } as any);
    sm.branchWithSummary(root.id, "Next");
    let decline = true, aborted = false;
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any, opts: any) => {
      if (req.questions.same) return new Promise(resolve => opts.signal.addEventListener("abort", () => {
        aborted = true;
        resolve({ stopReason: "error" });
      }));
      const key = Object.keys(req.state.archived_branches)[0]!;
      return { stopReason: "stop", answers: { recalls_archived: { type: "bool", probability: 0.9 },
        which_archived_branch: { type: "choice", choice: decline ? "current_only" : key,
          probabilities: { [key]: decline ? 0.1 : 0.8, current_only: decline ? 0.9 : 0.2 } } } };
    } } } as any;
    const run = () => evaluateArchiveHintsWithDiagnostics({ ctx, allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(), activeLeafId: sm.leafId, userPrompt: "Which office?", contextualRecall: true,
      config: { ...DEFAULT_ARCHIVE_HINTS_CONFIG, timeoutMs: 50 } });
    expect((await run()).hints).toEqual([]);
    decline = false;
    const r = await run();
    expect(r.diagnostics.outcome).toBe("timeout");
    expect(r.hints).toEqual([]);
    expect(aborted).toBe(true);
  });
  test("Archive focus: a buried passage reaches both keyword and live classifier inputs", async () => {
    const { findArchiveKeywordMatches, evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("archive-focus");
    const root = sm.append({ type: "message", message: { role: "user", content: "Start" } } as any);
    const text = `gateway ${"noise ".repeat(300)}gateway rollback reason: failed probe. ${"noise ".repeat(500)}`;
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "gateway rollback reason: SECRET" }] } } as any);
    sm.append({ type: "context_edit", targetId: sm.leafId, replacement: null } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Finished." }] } } as any);
    sm.branchWithSummary(root.id, "new task");
    const args = [sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.leafId, "gateway rollback reason"] as const;
    expect(findArchiveKeywordMatches(...args).matches[0]?.snippet).toContain("failed probe");
    const states: string[] = [];
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: { state: unknown }) => {
      states.push(JSON.stringify(req.state));
      return { stopReason: "stop", answers: {} };
    } } } as any;
    const result = await evaluateArchiveHintsWithDiagnostics({ allEntries: args[0], activeBranch: args[1], sessionId: args[2],
      activeLeafId: args[3], userPrompt: args[4], config: { ...DEFAULT_ARCHIVE_HINTS_CONFIG, enabled: true }, ctx });
    expect(states).toHaveLength(1);
    expect(states[0]).toContain("failed probe");
    expect(states[0]).not.toContain("SECRET");
    expect(result.hints).toEqual([]);
  });
  test("Archive focus: attachments keep quote attribution without leaking labels or matching markup", async () => {
    const { buildArchiveCandidates, findArchiveKeywordMatches } = await import("../src/archive-hints.js");
    const sm = createFakeSession("citation-attachment");
    const root = sm.append({ type: "message", message: { role: "user", content: "Start" } } as any);
    const row = { id: "assistant-quote-1", citation: { version: 1, messageId: "transportnonce", comment: "Note", text: "privatequote " + "filler ".repeat(200) + "silverleaf resistance 219 megohms" } };
    const text = `Save [${row.id}]\n\n<assistant_citations>\nThe following citations refer to earlier assistant responses.\n${JSON.stringify([row])}\n</assistant_citations>`;
    sm.append({ type: "message", message: { role: "user", content: [{ type: "text", text }, { type: "image", data: "AA==", mimeType: "image/png" }] } } as any);
    sm.branchWithSummary(root.id, "next");
    const args = [sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.leafId] as const;
    const card = buildArchiveCandidates(...args).candidates[0]!;
    expect(card.userAsk).toContain("[quoted assistant: privatequote");
    expect(card.displayLabel).not.toContain("privatequote");
    expect(findArchiveKeywordMatches(...args, "assistant quoted transportnonce").matches).toHaveLength(0);
    expect(findArchiveKeywordMatches(...args, "silverleaf resistance").matches[0]?.snippet).toMatch(/quoted assistant:.*219 megohms/);
  });

  test("Archive focus: a repeated last question does not crowd out edited evidence", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("archived-edited-answer");
    const root = sm.append({ type: "message", message: { role: "user", content: "Start" } } as any);
    const question = "Citrine socket lease";
    const old = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "REPLACED" }] } } as any);
    sm.append({ type: "context_edit", targetId: old.id, replacement: { content: [{ type: "text", text: question + ": retry after confirmation" }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: question } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Later." }] } } as any);
    sm.branchWithSummary(root.id, "new task");
    let state = "";
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: { state: unknown }) => {
      state = JSON.stringify(req.state);
      return { stopReason: "stop", answers: {} };
    } } } as any;
    await evaluateArchiveHintsWithDiagnostics({ allEntries: sm.getEntries(), activeBranch: sm.getBranch(), sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId, userPrompt: question, config: DEFAULT_ARCHIVE_HINTS_CONFIG, ctx });
    expect(state).toContain("retry after confirmation");
    expect(state).not.toContain("REPLACED");
  });
  test("Archive focus: choose a qualifying answer over a two-word decoy and a long repeated ask", async () => {
    const { evaluateArchiveHintsWithDiagnostics, DEFAULT_ARCHIVE_HINTS_CONFIG } = await import("../src/archive-hints.js");
    const sm = createFakeSession("mixed-answer");
    const root = sm.append({ type: "message", message: { role: "user", content: "Start" } } as any);
    const question = "scheduler watchdog api job lag";
    const text = `scheduler watchdog ${"noise ".repeat(180)}api job lag: slow queue`;
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: question + " filler".repeat(110) } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Filed." }] } } as any);
    sm.branchWithSummary(root.id, "next");
    let excerpt = "";
    const ctx = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
      excerpt = Object.values<any>(req.state.archived_branches)[0].excerpt;
      return { stopReason: "stop", answers: {} };
    } } } as any;
    await evaluateArchiveHintsWithDiagnostics({ allEntries: sm.getEntries(), activeBranch: sm.getBranch(), sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId, userPrompt: question, config: DEFAULT_ARCHIVE_HINTS_CONFIG, ctx });
    expect(excerpt).toContain("slow queue");
  });
  test("81. Archive hints shadow: opt-in config resolution, CJK/Latin term extraction, redaction-safe keyword recall, and content-free 2-question scoring", async () => {
    const {
      ARCHIVE_HINTS_SHADOW_PROMPT_VERSION,
      evaluateArchiveHintsShadow,
      extractArchiveQueryTerms,
      findArchiveKeywordMatches,
      resolveArchiveHintsShadowConfig,
    } = await import("../src/archive-hints.js");

    // 1. Default OFF; env opt-in works; explicit false always overrides env
    expect(resolveArchiveHintsShadowConfig(undefined, {}).enabled).toBe(false);
    expect(resolveArchiveHintsShadowConfig(undefined, { PI_ACM_ARCHIVE_SHADOW: "1", PI_ACM_ARCHIVE_SHADOW_MODEL: "azure-decision-1", PI_ACM_ARCHIVE_SHADOW_THRESHOLD: "0.75" })).toMatchObject({
      enabled: true,
      provider: "typesafe",
      model: "azure-decision-1",
      threshold: 0.75,
    });
    expect(resolveArchiveHintsShadowConfig({ enabled: false }, { PI_ACM_ARCHIVE_SHADOW: "1" }).enabled).toBe(false);

    // 2. Term extraction splits Chinese particles and drops stopwords
    expect(extractArchiveQueryTerms("吕芳呢？")).toEqual(["吕芳"]);
    expect(extractArchiveQueryTerms("我们上午说的吕芳，当时说了什么？")).toContain("吕芳");
    expect(extractArchiveQueryTerms("继续")).toEqual([]);
    expect(extractArchiveQueryTerms("HTTP credit_balance_exhausted")).toContain("credit_balance_exhausted");

    // 3. Redaction-safe keyword recall: matches archived non-redacted node, ignores active branch and branch-local hidden/redacted nodes
    const sm = createFakeSession("sess-shadow-recall");
    const rootU = sm.append({ type: "message", message: { role: "user", content: "Start session" } } as any);
    sm.append({ type: "message", message: { role: "user", content: "Play Ming Dynasty scene" } } as any);
    const archA = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "吕芳回主子：小阁老把路由切回 AWS 了。" }] } } as any);
    const secretA = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "SECRET_NEEDLE_XYZ Bearer sk-secret-1234567890123456" }] } } as any);
    sm.append({ type: "context_edit", targetId: secretA.id, replacement: null } as any);
    // Graft back to rootU so archU/archA/secretA are archived-only
    sm.branchWithSummary(rootU.id, "headline: AWS task\n\n[synthesis] Continuing AWS work.", { kind: "acm_graft", headline: "AWS task", blocks: [{ kind: "synthesis", text: "Continuing AWS work." }] });
    sm.append({ type: "message", message: { role: "user", content: "Active branch check" } } as any);

    const hitRes = findArchiveKeywordMatches(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.leafId, "吕芳呢？", 1);
    expect(hitRes.matches).toHaveLength(1);
    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    expect(hitRes.matches[0]!.ref).toBe(`L${idx.lineById.get(archA.id)}`);
    expect(hitRes.matches[0]!.snippet).toContain("吕芳");

    // Redacted entry must NEVER match
    const redactedRes = findArchiveKeywordMatches(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.leafId, "SECRET_NEEDLE_XYZ", 1);
    expect(redactedRes.matches).toHaveLength(0);

    // 4. 2-question evaluator: clones same-provider typesafe-system-one model when shadow model isn't registered separately, gates on min(link, extra) >= threshold
    const seenModels: string[] = [];
    const seenStates: unknown[] = [];
    const fakeCtx = {
      modelRegistry: {
        findOfType(_type: string, provider: string, id: string) {
          if (provider === "typesafe" && id === "jev-latest") {
            return { provider: "typesafe", id: "jev-latest", name: "jev-latest", api: "typesafe-system-one" };
          }
          return undefined;
        },
        getModelsOfType(_type: string, provider?: string) {
          return provider === "typesafe" ? [{ provider: "typesafe", id: "jev-latest", name: "jev-latest", api: "typesafe-system-one" }] : [];
        },
        async classify(model: { id: string }, req: { state: unknown }) {
          seenModels.push(model.id);
          seenStates.push(req.state);
          return {
            stopReason: "stop",
            answers: {
              link: { type: "bool", probability: 0.91 },
              extra: { type: "bool", probability: 0.84 },
            },
          };
        },
      },
    } as any;

    const scored = await evaluateArchiveHintsShadow({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId,
      userPrompt: "吕芳呢？",
      ctx: fakeCtx,
      config: resolveArchiveHintsShadowConfig({ enabled: true, model: "azure-decision-1", threshold: 0.7 }),
    });
    expect(seenModels).toEqual(["azure-decision-1"]);
    expect(scored.promptVersion).toBe(ARCHIVE_HINTS_SHADOW_PROMPT_VERSION);
    expect(scored.outcome).toBe("would_hit");
    expect(scored.scores).toEqual({ link: 0.91, extra: 0.84 });
    expect(scored.gateScore).toBe(0.84);
    expect(scored.wouldSelectRefs).toHaveLength(1);
    // Strict content-free check on result object
    expect(JSON.stringify(scored)).not.toContain("吕芳");
    expect(JSON.stringify(scored)).not.toContain("小阁老");

    // 5. Stopword-only prompt skips classifier completely
    const noMatch = await evaluateArchiveHintsShadow({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId,
      userPrompt: "继续",
      ctx: fakeCtx,
      config: resolveArchiveHintsShadowConfig({ enabled: true }),
    });
    expect(noMatch.outcome).toBe("no_keyword_match");
    expect(seenModels).toHaveLength(1);

    // 6. Malformed classifier response yields bad_response (never silently 0)
    const badCtx = {
      modelRegistry: {
        findOfType: fakeCtx.modelRegistry.findOfType,
        getModelsOfType: fakeCtx.modelRegistry.getModelsOfType,
        async classify() {
          return { stopReason: "stop", answers: { link: { type: "bool", probability: 0.9 } } };
        },
      },
    } as any;
    const badRes = await evaluateArchiveHintsShadow({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId,
      userPrompt: "吕芳呢？",
      ctx: badCtx,
      config: resolveArchiveHintsShadowConfig({ enabled: true }),
    });
    expect(badRes.outcome).toBe("bad_response");
  });

  test("82. R1 A1/INC1/INC3/INC5/INC6/SC2 regressions: literal env=1, disabled evaluator guard, unrounded threshold, replaced graft-only recall, composite CJK stopwords, and packed wouldSelectRefs", async () => {
    const {
      evaluateArchiveHintsShadow,
      extractArchiveQueryTerms,
      findArchiveKeywordMatches,
      resolveArchiveHintsShadowConfig,
    } = await import("../src/archive-hints.js");

    // A1: only literal "1" enables via env; "true" stays disabled
    expect(resolveArchiveHintsShadowConfig(undefined, { PI_ACM_ARCHIVE_SHADOW: "true" }).enabled).toBe(false);
    expect(resolveArchiveHintsShadowConfig(undefined, { PI_ACM_ARCHIVE_SHADOW: "1" }).enabled).toBe(true);

    // INC6: CJK piece fully covered by existing stopwords is dropped; piece with real topic word stays
    expect(extractArchiveQueryTerms("继续一下")).toEqual([]);
    expect(extractArchiveQueryTerms("吕芳一下")).toEqual(["吕芳一下"]);

    // INC5: replaced graft-only assistant & staging receipt become searchable; unreplaced ones stay excluded
    const sm = createFakeSession("sess-r1-inc5");
    const u0 = sm.append({ type: "message", message: { role: "user", content: "Base topic" } } as any);
    const aGraft = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g1", name: "acm_graft", arguments: { to: "root", headline: "h", payload: "p" } }] },
    } as any);
    const trGraft = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-g1", toolName: "acm_graft", content: [{ type: "text", text: "Graft staged -> root" }], details: { ok: true } },
    } as any);
    sm.append({ type: "context_edit", targetId: aGraft.id, replacement: { content: [{ type: "text", text: "RedactedCallNoteTag handoff note" }] } } as any);
    sm.append({ type: "context_edit", targetId: trGraft.id, replacement: { content: [{ type: "text", text: "ReceiptNoteOnlyTag handoff note" }] } } as any);
    sm.branchWithSummary(u0.id, "headline: pivot\n\n[synthesis] pivot", { kind: "acm_graft", headline: "pivot", blocks: [{ kind: "synthesis", text: "pivot" }] });
    sm.append({ type: "message", message: { role: "user", content: "Active turn" } } as any);

    expect(findArchiveKeywordMatches(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.leafId, "RedactedCallNoteTag", 1).matches).toHaveLength(1);
    expect(findArchiveKeywordMatches(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.leafId, "ReceiptNoteOnlyTag", 1).matches).toHaveLength(1);

    // INC1: public evaluator honors enabled: false without calling classify
    let calls = 0;
    const mockCtx = (link: number, extra: number) => ({
      modelRegistry: {
        findOfType(_t: string, p: string, id: string) {
          return p === "typesafe" && id === "jev-latest" ? { provider: "typesafe", id: "jev-latest", api: "typesafe-system-one" } : undefined;
        },
        getModelsOfType(_t: string, p?: string) {
          return p === "typesafe" ? [{ provider: "typesafe", id: "jev-latest", api: "typesafe-system-one" }] : [];
        },
        async classify() {
          calls++;
          return { stopReason: "stop", answers: { link: { type: "bool", probability: link }, extra: { type: "bool", probability: extra } } };
        },
      },
    }) as any;
    const disabledRes = await evaluateArchiveHintsShadow({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId,
      userPrompt: "RedactedCallNoteTag",
      ctx: mockCtx(0.95, 0.95),
      config: resolveArchiveHintsShadowConfig({ enabled: false }),
    });
    expect(disabledRes.outcome).toBe("skipped_disabled");
    expect(calls).toBe(0);

    // INC3: raw unrounded probability 0.69996 < 0.7 stays below_threshold; exact 0.7 hits
    const edgeLow = await evaluateArchiveHintsShadow({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId,
      userPrompt: "RedactedCallNoteTag",
      ctx: mockCtx(0.93, 0.69996),
      config: resolveArchiveHintsShadowConfig({ enabled: true, threshold: 0.7 }),
    });
    expect(edgeLow.outcome).toBe("below_threshold");
    expect(edgeLow.wouldSelectRefs).toEqual([]);
    const edgeEq = await evaluateArchiveHintsShadow({
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      sessionId: sm.getSessionId(),
      activeLeafId: sm.leafId,
      userPrompt: "RedactedCallNoteTag",
      ctx: mockCtx(0.93, 0.7),
      config: resolveArchiveHintsShadowConfig({ enabled: true, threshold: 0.7 }),
    });
    expect(edgeEq.outcome).toBe("would_hit");
    expect(edgeEq.wouldSelectRefs).toHaveLength(1);

    // SC2: when maxSnippets=3 and 3 long archived branches match, only snippets actually packed into `past` appear in wouldSelectRefs
    const smPack = createFakeSession("sess-r1-sc2");
    const pRoot = smPack.append({ type: "message", message: { role: "user", content: "Root" } } as any);
    for (const tag of ["BranchOne", "BranchTwo", "BranchThree"]) {
      smPack.leafId = pRoot.id;
      smPack.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `PackNeedle ${tag} ` + "x".repeat(950) }] } } as any);
    }
    smPack.leafId = pRoot.id;
    smPack.append({ type: "message", message: { role: "user", content: "Active leaf" } } as any);
    let sentPast = "";
    const packCtx = {
      modelRegistry: {
        findOfType(_t: string, p: string, id: string) {
          return p === "typesafe" && id === "jev-latest" ? { provider: "typesafe", id: "jev-latest", api: "typesafe-system-one" } : undefined;
        },
        getModelsOfType(_t: string, p?: string) {
          return p === "typesafe" ? [{ provider: "typesafe", id: "jev-latest", api: "typesafe-system-one" }] : [];
        },
        async classify(_m: unknown, req: { state: { past?: string } }) {
          sentPast = req.state.past ?? "";
          return { stopReason: "stop", answers: { link: { type: "bool", probability: 0.93 }, extra: { type: "bool", probability: 0.93 } } };
        },
      },
    } as any;
    const packRes = await evaluateArchiveHintsShadow({
      allEntries: smPack.getEntries(),
      activeBranch: smPack.getBranch(),
      sessionId: smPack.getSessionId(),
      activeLeafId: smPack.leafId,
      userPrompt: "PackNeedle",
      ctx: packCtx,
      config: resolveArchiveHintsShadowConfig({ enabled: true, maxSnippets: 3, threshold: 0.7 }),
    });
    expect(packRes.outcome).toBe("would_hit");
    expect(packRes.wouldSelectRefs.length).toBeLessThan(3);
    expect(sentPast).not.toContain("BranchOne");
    expect(packRes.wouldSelectRefs.length).toBe(2);
  });

  test("83. R2 A4 regression: stopword coverage runs before CJK particle splitting so 问题 in 这个问题继续一下 is not split into fragments", async () => {
    const { extractArchiveQueryTerms } = await import("../src/archive-hints.js");
    expect(extractArchiveQueryTerms("这个问题继续一下")).toEqual([]);
    expect(extractArchiveQueryTerms("我们的问题继续一下呢")).toEqual([]);
    expect(extractArchiveQueryTerms("吕芳一下")).toEqual(["吕芳一下"]);
  });

  test("uncapped acm_path and acm_search return full results without limit, obey physical byte wall, and bound fallback text only", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-uncapped");
    for (let i = 1; i <= 140; i++) {
      sm.append({ type: "message", message: { role: "user", content: `needle-item-${i} ${"x".repeat(420)}`, timestamp: 1000 + i } } as any);
    }
    const ctx = { sessionManager: sm };

    const pathRes = await h.tools.get("acm_path")!.execute("u-uncapped-path", {}, undefined, undefined, ctx);
    expect(pathRes.structuredContent.nodes).toHaveLength(140);
    expect(pathRes.structuredContent.truncated).toBe(false);
    expect(pathRes.structuredContent.nextOffset).toBeUndefined();

    const turnsRes = await h.tools.get("acm_path")!.execute("u-uncapped-turns", { view: "turns" }, undefined, undefined, ctx);
    expect(turnsRes.structuredContent.turns).toHaveLength(140);
    expect(turnsRes.structuredContent.truncated).toBe(false);

    const searchRes = await h.tools.get("acm_search")!.execute("u-uncapped-search", { pattern: "needle-item-" }, undefined, undefined, ctx);
    expect(searchRes.structuredContent.count).toBe(140);
    expect(searchRes.structuredContent.matches).toHaveLength(140);
    expect(searchRes.structuredContent.truncated).toBe(false);

    // Fallback text is bounded for direct/bare-Pi callers while structuredContent stays full
    const fullTextPath = await h.tools.get("acm_path")!.execute("u-fulltext-path", { includeText: true }, undefined, undefined, ctx);
    expect(fullTextPath.structuredContent.nodes).toHaveLength(140);
    expect(fullTextPath.structuredContent.truncated).toBe(false);
    expect(fullTextPath.content[0].text.length).toBeLessThanOrEqual(48_000);
    expect(fullTextPath.content[0].text).toContain("truncated");

    // Physical byte ceiling stops cleanly and provides nextOffset for path
    const entries = sm.getEntries();
    const branch = sm.getBranch();
    const index = buildSessionIndex(entries, sm.getSessionId(), branch);
    const walledPath = buildPathPayload(index, branch, {}, 1_200);
    expect("error" in walledPath).toBe(false);
    if (!("error" in walledPath) && walledPath.view === "nodes") {
      expect(walledPath.truncated).toBe(true);
      expect(walledPath.nodes.length).toBeGreaterThan(0);
      expect(walledPath.nodes.length).toBeLessThan(140);
      expect(walledPath.nextOffset).toBe(1 + walledPath.nodes.length);
    }
    const walledSearch = buildSearchPayload(index, branch, { pattern: "needle-item-" }, undefined, 1_200);
    expect("error" in walledSearch).toBe(false);
    if (!("error" in walledSearch)) {
      expect(walledSearch.truncated).toBe(true);
      expect(walledSearch.matches.length).toBeGreaterThan(0);
      expect(walledSearch.matches.length).toBeLessThan(140);
    }
  });

  test("R1 A1: acm_path rejects oversize first item and counts exact JSON envelope bytes", () => {
    const sm = createFakeSession("sess-r1-a1");
    sm.append({ type: "message", message: { role: "user", content: "tiny-head", timestamp: 1001 } } as any);
    sm.append({ type: "message", message: { role: "user", content: "BIG_" + "a".repeat(2000), timestamp: 1002 } } as any);
    const branch = sm.getBranch();
    const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), branch);

    // Oversize item at page start must return explicit size error instead of overflowing
    const errRes = buildPathPayload(index, branch, { offset: 2, includeText: true }, 1000);
    expect("error" in errRes).toBe(true);

    // Exact boundary: both items fit when budget equals full serialized UTF-8 byte length
    const full = buildPathPayload(index, branch, { includeText: true }, 100_000);
    expect("error" in full).toBe(false);
    const exactBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    const exactFit = buildPathPayload(index, branch, { includeText: true }, exactBytes);
    expect("error" in exactFit).toBe(false);
    if (!("error" in exactFit) && exactFit.view === "nodes") {
      expect(exactFit.truncated).toBe(false);
      expect(exactFit.nodes).toHaveLength(2);
    }
    const oneShort = buildPathPayload(index, branch, { includeText: true }, exactBytes - 1);
    expect("error" in oneShort).toBe(false);
    if (!("error" in oneShort) && oneShort.view === "nodes") {
      expect(oneShort.truncated).toBe(true);
      expect(oneShort.nodes).toHaveLength(1);
      expect(oneShort.nextOffset).toBe(2);
      expect(Buffer.byteLength(JSON.stringify(oneShort), "utf8")).toBeLessThanOrEqual(exactBytes - 1);
    }
  });

  test("R1 A2: acm_search admits maximal ordered prefix within exact UTF-8 payload ceiling and rejects oversize envelope", () => {
    const sm = createFakeSession("sess-r1-a2");
    for (let i = 1; i <= 5; i++) {
      sm.append({ type: "message", message: { role: "user", content: `searchHitItem-${i} ${"库".repeat(40)}`, timestamp: 1000 + i } } as any);
    }
    const branch = sm.getBranch();
    const index = buildSessionIndex(sm.getEntries(), sm.getSessionId(), branch);
    const full = buildSearchPayload(index, branch, { pattern: "searchHitItem-" }, undefined, 100_000);
    expect("error" in full).toBe(false);
    if (!("error" in full)) {
      const exactBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
      const exactFit = buildSearchPayload(index, branch, { pattern: "searchHitItem-" }, undefined, exactBytes);
      expect("error" in exactFit).toBe(false);
      if (!("error" in exactFit)) {
        expect(exactFit.count).toBe(5);
        expect(exactFit.truncated).toBe(false);
        expect(Buffer.byteLength(JSON.stringify(exactFit), "utf8")).toBeLessThanOrEqual(exactBytes);
      }
      const oneLess = buildSearchPayload(index, branch, { pattern: "searchHitItem-" }, undefined, exactBytes - 1);
      expect("error" in oneLess).toBe(false);
      if (!("error" in oneLess)) {
        expect(oneLess.count).toBe(4);
        expect(oneLess.truncated).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(oneLess), "utf8")).toBeLessThanOrEqual(exactBytes - 1);
      }
    }
    const tooBigPattern = buildSearchPayload(index, branch, { pattern: "p".repeat(500) }, undefined, 200);
    expect("error" in tooBigPattern).toBe(true);
  });

  test("R1 A3: bare-Pi fallback text stays <= 48,000 chars inclusive of truncation note for both acm_path and acm_search", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-r1-a3");
    for (let i = 1; i <= 180; i++) {
      sm.append({ type: "message", message: { role: "user", content: `fallbackNeedle-${i} ${"z".repeat(400)}`, timestamp: 1000 + i } } as any);
    }
    const ctx = { sessionManager: sm };
    const pRes = await h.tools.get("acm_path")!.execute("u-r1-a3-p", { includeText: true }, undefined, undefined, ctx);
    expect(pRes.content[0].text.length).toBeLessThanOrEqual(48_000);
    expect(pRes.content[0].text).toContain("truncated");
    expect(pRes.structuredContent.nodes).toHaveLength(180);
    expect(pRes.structuredContent.truncated).toBe(false);

    const sRes = await h.tools.get("acm_search")!.execute("u-r1-a3-s", { pattern: "fallbackNeedle-" }, undefined, undefined, ctx);
    expect(sRes.content[0].text.length).toBeLessThanOrEqual(48_000);
    expect(sRes.content[0].text).toContain("truncated");
    expect(sRes.structuredContent.count).toBe(180);
    expect(sRes.structuredContent.truncated).toBe(false);
  });

  test("R1 A4: truncated acm_path dialogue receipt still excludes hidden or replaced sources from archive candidates", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-r1-a4");
    const secretEntry = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "OldFalconMemo " + "a".repeat(25_000) }], timestamp: 1001 },
    } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "RavenLedger " + "b".repeat(26_000) }], timestamp: 1002 },
    } as any);
    const ctx = { sessionManager: sm };
    const pathRes = await h.tools.get("acm_path")!.execute("u-r1-a4", { view: "dialogue", includeText: true }, undefined, undefined, ctx);
    expect(pathRes.content[0].text.length).toBeLessThanOrEqual(48_000);
    expect(() => JSON.parse(pathRes.content[0].text)).toThrow();
    expect(pathRes.details.dialogueSourceIds).toContain(secretEntry.id);

    // Persist truncated toolResult on departed branch, then hide secretEntry and branch to root
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "u-r1-a4", toolName: "acm_path", content: pathRes.content, details: pathRes.details, isError: false, timestamp: 1003 },
    } as any);
    sm.appendContextEdit(secretEntry.id, null);
    sm.branchWithSummary(null, "moved on", { kind: "acm_graft", version: 1, target: "root", origin: { id: secretEntry.id, line: 2 }, blocks: [], headline: "departed" });
    sm.append({ type: "message", message: { role: "user", content: "OldFalconMemo RavenLedger", timestamp: 1005 } } as any);

    const cands = buildArchiveCandidates(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.getLeafId());
    expect(JSON.stringify(cands.candidates)).not.toContain("OldFalconMemo");
  });

  test("R1 SC2: archived acm_search receipt is excluded once any recorded excerpt source is hidden", async () => {
    const h = createHarness();
    const sm = createFakeSession("sess-r1-sc2");
    const secret = sm.append({
      type: "message",
      message: { role: "user", content: `PRIVATE_CASE_9912 ${"x".repeat(90)} internal approval case`, timestamp: 1001 },
    } as any);
    const ctx = { sessionManager: sm };
    const first = await h.tools.get("acm_search")!.execute("u-sc2", { pattern: "internal approval case" }, undefined, undefined, ctx);
    expect(first.details.searchSourceIds).toContain(secret.id);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "u-sc2", toolName: "acm_search", content: first.content, details: first.details, isError: false, timestamp: 1002 },
    } as any);

    // Graft away first without hiding: sibling check confirms archived receipt is still searchable
    const tipBeforeHide = sm.leafId!;
    sm.branchWithSummary(null, "new branch", { kind: "acm_graft", version: 1, target: "root", origin: { id: tipBeforeHide, line: 3 }, blocks: [], headline: "old" });
    const visibleArchive = await h.tools.get("acm_search")!.execute("u-sc2-vis", { scope: "archive", role: "toolResult", pattern: "internal approval case" }, undefined, undefined, ctx);
    expect(visibleArchive.structuredContent.count).toBe(1);

    // Now hide the source: archived receipt referencing secret.id must be excluded
    sm.appendContextEdit(secret.id, null);
    const afterHide = await h.tools.get("acm_search")!.execute("u-sc2-hide", { scope: "archive", role: "toolResult", pattern: "internal approval case" }, undefined, undefined, ctx);
    expect(afterHide.structuredContent.count).toBe(0);
    expect(JSON.stringify(afterHide.structuredContent)).not.toContain("PRIVATE_CASE_9912");
  });

  test("R2 A2: acm_search allows exact 16 MiB empty truncated=true response when a hit exists, and errors when 0 hits", () => {
    const sm = createFakeSession("sess-r2-a2");
    const targetPattern = "P".repeat(200);
    sm.append({ type: "message", message: { role: "user", content: `contains ${targetPattern} here`, timestamp: 1001 } } as any);
    const index = buildSessionIndex(sm.getEntries(), sm.getSessionId());
    const exactEmptyTrueBytes = Buffer.byteLength(
      JSON.stringify({ pattern: targetPattern, scope: "all", count: 0, truncated: true, matches: [] }),
      "utf8",
    );
    const withHit = buildSearchPayload(index, sm.getBranch(), { pattern: targetPattern, literal: true }, undefined, exactEmptyTrueBytes) as any;
    expect(withHit.error).toBeUndefined();
    expect(withHit).toEqual({ pattern: targetPattern, scope: "all", count: 0, truncated: true, matches: [] });
    expect(Buffer.byteLength(JSON.stringify(withHit), "utf8")).toBe(exactEmptyTrueBytes);

    // Sibling check: removing the only matching entry makes empty false exceed ceiling -> error
    const smEmpty = createFakeSession("sess-r2-a2-empty");
    smEmpty.append({ type: "message", message: { role: "user", content: "unrelated text", timestamp: 1001 } } as any);
    const idxEmpty = buildSessionIndex(smEmpty.getEntries(), smEmpty.getSessionId());
    const noHit = buildSearchPayload(idxEmpty, smEmpty.getBranch(), { pattern: targetPattern, literal: true }, undefined, exactEmptyTrueBytes) as any;
    expect(noHit.error).toContain("physical payload ceiling");
  });
});
