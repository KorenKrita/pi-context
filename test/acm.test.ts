import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  ACM_CODEMODE_TOOL_ADAPTERS,
  ACM_CORE_MARKER,
  ACM_TELEMETRY_CUSTOM_TYPE,
  buildSessionIndex,
  createAcmExtension,
  evaluateTelemetryPulse,
  isSafeGraftTarget,
  prepareGraft,
  projectAcmContext,
  resolveSetupRootId,
  type AcmGraftDetails,
} from "../src/index.js";

interface FakeSession {
  sessionId: string;
  entries: SessionEntry[];
  leafId: string | null;
  append(entry: Omit<SessionEntry, "id" | "parentId" | "timestamp"> & { id?: string }): SessionEntry;
  getSessionId(): string;
  getEntries(): SessionEntry[];
  getBranch(leafId?: string): SessionEntry[];
  getLeafId(): string | null;
  branchWithSummary(branchFromId: string | null, summary: string, details?: Record<string, unknown>, fromHook?: boolean): string;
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
  };
}

function createHarness(opts?: Parameters<typeof createAcmExtension>[0]) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const sentMessages: Array<{ msg: any; opts: any }> = [];
  const pi: any = {
    registerTool: (def: any) => tools.set(def.name, def),
    on: (ev: string, fn: any) => {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
    sendMessage: (msg: any, sendOpts: any) => sentMessages.push({ msg, opts: sendOpts }),
  };
  createAcmExtension(opts)(pi);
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

describe("pi-context (ACM v2 time-tree primitives)", () => {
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

    const unsafePrep = prepareGraft(idx, sm.getBranch(), "L5", "try grafting mid-tool");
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
    const badHidden = await h.tools.get("acm_graft").execute(
      "tc-graft",
      { to: "root", payload: [{ ref: "L5" }] },
      undefined,
      undefined,
      ctx,
    );
    expect(badHidden.isError).toBe(true);
    expect(badHidden.details.code).toBe("REF_NOT_FOUND");

    // Staging valid ordered mixed payload: verbatim L3 (with image) -> synthesis citing L4
    const staged = await h.tools.get("acm_graft").execute(
      "tc-graft",
      {
        to: "root",
        payload: [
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
    expect(details.preserveVm).toBe(true);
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
    expect(customMsg.content[0].text).toContain("never fresh execution authorization");
    expect(customMsg.content[1].text).toContain("[historical verbatim · L3 · user]");
    expect(customMsg.content[1].text).toContain("Original spec with screenshot");
    expect(customMsg.content[2]).toEqual({ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(customMsg.content[3].text).toContain("[synthesis · refs L4]");
    expect(customMsg.content[3].text).toContain("implementation not yet authorized");

    // Simulate /fork into a different sessionId where L3 does not exist -> explicit [missing ref], never wrong-line guess!
    const forkedProjected = projectAcmContext(
      [{ role: "branchSummary", summary: bs.summary, fromId: bs.fromId, timestamp: new Date(bs.timestamp).getTime() } as any],
      newBranch,
      sm.getEntries(),
      "sess-forked-other",
    );
    const forkedCustom = forkedProjected[0] as any;
    expect(forkedCustom.content[1].text).toContain("[missing ref · L3");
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
    const bigRes = await h.tools.get("acm_graft").execute(
      "tc-a",
      { to: "root", payload: "x".repeat(4000) },
      undefined,
      undefined,
      ctx,
    );
    expect(bigRes.isError).toBe(true);
    expect(bigRes.details.code).toBe("BUDGET_EXCEEDED");

    // Stage valid graft, then abort turn_end -> must NOT commit
    await h.tools.get("acm_graft").execute("tc-a", { to: "root", payload: "side quest" }, undefined, undefined, ctx);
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
    await h.tools.get("acm_graft").execute("tc-go", { to: "root", payload: "Side branch to check X" }, undefined, undefined, {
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
    const treeRes = await h.tools.get("acm_tree").execute("tc-tree", {}, undefined, undefined, { sessionManager: sm });
    expect(treeRes.structuredContent.branchCount).toBe(2);
    expect(treeRes.structuredContent.branches.some((b: any) => b.tip === "L7" && !b.active)).toBe(true);

    // Leap FORWARD to suspended main line L3 (before the departure) with side finding!
    const aBack = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-back", name: "acm_graft", arguments: {} }] },
    } as any);
    await h.tools.get("acm_graft").execute("tc-back", { to: "L3", payload: "Side branch proved X=true" }, undefined, undefined, {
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
    const pRes = await h.tools.get("acm_path").execute("tp", {}, undefined, undefined, { sessionManager: sm });
    expect(pRes.structuredContent.items.map((i: any) => i.ref)).toEqual(["L2", "L3"]);
    expect(pRes.structuredContent.items[1].pages).toEqual(["@p3"]);
    expect(pRes.structuredContent.items[1].effects.writes).toEqual([{ path: "bill.ts", op: "write" }]);

    // Graft to root so L3 becomes archived
    const a1 = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tg", name: "acm_graft", arguments: {} }] },
    } as any);
    await h.tools.get("acm_graft").execute("tg", { to: "root", payload: [{ text: "Billing checked", refs: ["L3"] }] }, undefined, undefined, {
      sessionManager: sm,
      model: { contextWindow: 100_000 },
    });
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tg", toolName: "acm_graft", content: [{ type: "text", text: "ok" }] } } as any);
    await h.emit("turn_end", { type: "turn_end", messageEntryId: a1.id, toolResults: [{ isError: false }], outcome: "completed" }, { sessionManager: sm });

    // New branch's acm_path exposes structured prior graft blocks & handedOffPageIds
    const pAfter = await h.tools.get("acm_path").execute("tp2", {}, undefined, undefined, { sessionManager: sm });
    expect(pAfter.structuredContent.items[0].graft.blocks).toEqual([{ text: "Billing checked", refs: ["L3"] }]);
    expect(pAfter.structuredContent.items[0].pages).toEqual(["@p3"]);

    // acm_search finds archived L3, never finds redacted L4
    const sArch = await h.tools.get("acm_search").execute("ts1", { query: "ARCHIVED_NEEDLE_\\d+", regex: true, scope: "archive" }, undefined, undefined, { sessionManager: sm });
    expect(sArch.structuredContent.count).toBe(1);
    expect(sArch.structuredContent.hits[0].ref).toBe("L3");
    expect(sArch.structuredContent.hits[0].onActivePath).toBe(false);

    const sRed = await h.tools.get("acm_search").execute("ts2", { query: "REDACTED_TOKEN", scope: "all" }, undefined, undefined, { sessionManager: sm });
    expect(sRed.structuredContent.count).toBe(0);

    // acm_read reads L3 verbatim & refuses redacted L4
    const rOk = await h.tools.get("acm_read").execute("tr1", { ref: "L3", offset: 1, limit: 1 }, undefined, undefined, { sessionManager: sm });
    expect(rOk.structuredContent.text).toBe("ARCHIVED_NEEDLE_99");
    expect(rOk.structuredContent.truncated).toBe(true);
    const rBad = await h.tools.get("acm_read").execute("tr2", { ref: "L4" }, undefined, undefined, { sessionManager: sm });
    expect(rBad.isError).toBe(true);
  });

  test("5. Sparse objective telemetry stays silent below step, emits role breakdown on growth, resets after graft, and fires single 88% redline", async () => {
    const sm = createFakeSession("sess-tel");
    // 100k window -> step = min(150k, max(20k, 15k)) = 20k, redline = 88k
    sm.append({ type: "message", message: { role: "user", content: "u".repeat(4000) } } as any); // 1k
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "a".repeat(8000) }] } } as any); // 2k
    expect(evaluateTelemetryPulse(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000)).toBeNull();

    // Grow by 20k tool output -> triggers pulse
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "t1", toolName: "codemode", content: [{ type: "text", text: "t".repeat(80_000) }] } } as any); // 20k
    const p1 = evaluateTelemetryPulse(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000);
    expect(p1).not.toBeNull();
    expect(p1!.details.redline).toBe(false);
    expect(p1!.text).toContain("[context: 23k / 100k (23%)");
    expect(p1!.text).toContain("tool 87%");

    // Persist pulse -> next evaluation without growth stays silent
    sm.append({ type: "custom_message", customType: ACM_TELEMETRY_CUSTOM_TYPE, content: p1!.text, display: false, details: p1!.details } as any);
    expect(evaluateTelemetryPulse(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000)).toBeNull();

    // Push past 88% redline -> emits redline once, then stays silent until graft
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "t2", toolName: "codemode", content: [{ type: "text", text: "t".repeat(280_000) }] } } as any); // +70k -> 93k
    const pRed = evaluateTelemetryPulse(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000);
    expect(pRed).not.toBeNull();
    expect(pRed!.details.redline).toBe(true);
    expect(pRed!.text).toContain("approaching model context limit");
    sm.append({ type: "custom_message", customType: ACM_TELEMETRY_CUSTOM_TYPE, content: pRed!.text, display: false, details: pRed!.details } as any);
    expect(evaluateTelemetryPulse(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000)).toBeNull();

    // Verify before_agent_start injects English <acm> Dao once
    const h = createHarness();
    const ev = { systemPrompt: "base", systemPromptOptions: { sections: {} as Record<string, string> } };
    await h.emit("before_agent_start", ev, { sessionManager: sm });
    expect(ev.systemPromptOptions.sections.acm_core).toContain(ACM_CORE_MARKER);
    expect(ev.systemPromptOptions.sections.acm_core).toContain("acm.graft");
  });

  test("6. End-to-end integration with pi-codemode thin toolAdapters: same-cell acm.path()+acm.graft(), VM heap stays alive, @pN stays readable, /tree still resets VM", async () => {
    const { createPiCodemodeExtension } = await import("../../pi-codemode/src/index.js");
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
          { type: "turn_end", messageEntryId: asst.id, toolResultEntryIds: [tr.id], toolResults: [{ isError: Boolean(res.isError) }], outcome: "completed" },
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

      // Turn 2: in a SINGLE cell, locate L3 via acm.path() and graft onto root with [{ ref }, { text }]!
      const t2 = await runCodemodeTurn(
        "c2",
        `const p = await acm.path({ role: "user" });
         const req = p.items.find((i) => i.preview.includes("REQ-42"));
         if (!req) throw new Error("missing req");
         await acm.graft("root", [{ ref: req.ref }, { text: "Loaded myData and @p1", refs: [req.ref] }]);`,
      );
      expect(t2.isError).toBe(false);
      expect(t2.content[0].text).toContain("Graft staged -> root");

      // Branch is now [model_change(L2), branch_summary]
      expect(sm.getBranch().map((e) => e.type)).toEqual(["model_change", "branch_summary"]);

      // Turn 3: VM variable `myData` is STILL ALIVE and `@p1` is STILL READABLE across the graft!
      const t3 = await runCodemodeTurn(
        "c3",
        `const paged = await page("p1", { json: true });
         return { ans: myData.answer, big: paged.json.big };`,
      );
      expect(t3.isError).toBe(false);
      expect(JSON.parse(t3.content[0].text)).toEqual({ ans: 42, big: "HELLO_PAGE_42" });

      // Manual /tree (`session_tree`) STILL disposes VM as expected
      for (const fn of handlers.get("session_tree") ?? []) {
        await fn({}, makeCtx());
      }
      const t4 = await runCodemodeTurn("c4", `return typeof myData;`);
      expect(t4.isError).toBe(false);
      expect(t4.content[0].text).toBe("undefined");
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
    const redlinePulse = evaluateTelemetryPulse(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 100_000);
    expect(redlinePulse?.details.redline).toBe(true);

    // Graft verbatim multiId onto root (large window so budget passes)
    const ctx = { sessionManager: sm, model: { contextWindow: 1_000_000 } };
    const staged = await pi.tools.get("acm_graft")!.execute("tc-g", { to: "root", payload: [{ ref: "L2" }] }, undefined, undefined, ctx);
    expect(staged.isError).toBeFalsy();
    // Second graft in same batch is rejected rather than silently overwriting
    const dup = await pi.tools.get("acm_graft")!.execute("tc-g", { to: "root", payload: "dup" }, undefined, undefined, ctx);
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
      "TXT:A",
      "IMG:IMG_A",
      "TXT:B",
      "IMG:IMG_B",
    ]);

    // Hide source multiId on its branch via context_edit(null): summary must NOT leak SECRET_CAPTION_A via acm_search
    sm.branch(multiId);
    sm.appendContextEdit(multiId, null);
    const searchRes = await pi.tools.get("acm_search")!.execute("tc-s", { query: "SECRET_CAPTION_A" }, undefined, undefined, ctx);
    expect((searchRes.details as { count: number }).count).toBe(0);

    // Compaction boundary: entries before firstKeptEntryId do not trigger false telemetry redline
    const sm2 = SessionManager.inMemory("/tmp");
    sm2.appendMessage({ role: "user", content: "A".repeat(400_000), timestamp: 1 });
    const keptId = sm2.appendMessage({ role: "user", content: "fresh", timestamp: 2 });
    sm2.appendCompaction("short summary", keptId, 100_000);
    const afterCompPulse = evaluateTelemetryPulse(sm2.getBranch(), sm2.getEntries(), sm2.getSessionId(), 100_000);
    expect(afterCompPulse).toBeNull();
  });
});