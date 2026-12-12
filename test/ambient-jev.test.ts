import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  AmbientJevCoordinator,
  buildArchiveCandidates,
  buildSessionIndex,
  buildTurnViewportWithDiagnostics,
  createAcmExtension,
  evaluateMidTurnViewportWithDiagnostics,
  prepareGraft,
} from "../src/index.js";

function createFakeSession(sessionId = "sess-ambient", persisted = false) {
  const entries: SessionEntry[] = [];
  let leafId: string | null = null;
  let seq = 0;

  const append = (partial: Omit<SessionEntry, "id" | "parentId" | "timestamp">): SessionEntry => {
    const entry = {
      ...partial,
      id: `e${++seq}`,
      parentId: leafId,
      timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    } as SessionEntry;
    entries.push(entry);
    leafId = entry.id;
    return entry;
  };

  const getBranch = (fromId?: string | null): SessionEntry[] => {
    const startId = fromId === undefined ? leafId : fromId;
    if (!startId) return [];
    const byId = new Map(entries.map((e) => [e.id, e]));
    const path: SessionEntry[] = [];
    let cur = byId.get(startId);
    while (cur) {
      path.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    path.reverse();
    return path;
  };

  const branchWithSummary = (
    branchFromId: string | null,
    summary: string,
    details?: Record<string, unknown>,
    fromHook?: boolean,
  ): string => {
    const entry = {
      type: "branch_summary",
      id: `e${++seq}`,
      parentId: branchFromId,
      fromId: leafId ?? "root",
      summary,
      ...(details ? { details } : {}),
      ...(fromHook ? { fromHook } : {}),
      timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    } as unknown as SessionEntry;
    entries.push(entry);
    leafId = entry.id;
    return entry.id;
  };

  return {
    entries,
    get leafId() {
      return leafId;
    },
    set leafId(id: string | null) {
      leafId = id;
    },
    append,
    getSessionId: () => sessionId,
    getEntries: () => entries,
    getBranch,
    getLeafId: () => leafId,
    isPersisted: () => persisted,
    branchWithSummary,
  };
}

function createHarness(opts?: Parameters<typeof createAcmExtension>[0]) {
  const tools = new Map<string, any>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi: any = {
    registerTool: (tool: any) => tools.set(tool.name, tool),
    on: (ev: string, fn: any) => {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
    },
  };
  createAcmExtension(opts)(pi);
  return {
    tools,
    emit: async (ev: string, event: any, ctx: any) => {
      let last: any;
      for (const fn of handlers.get(ev) ?? []) {
        last = await fn(event, ctx);
      }
      return last;
    },
  };
}

function padText(prefix: string, chars: number): string {
  const unit = `${prefix} data block for token weight calibration. `;
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

describe("ambient Jev, safe anchors, graft preflight & departed-branch indexing", () => {
  test("1. before_current_turn anchors linearly on branch_summary (including synthesis-only) and skips redacted summary", () => {
    const sm = createFakeSession("sess-bct-linear");
    const setup = sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    sm.append({ type: "message", message: { role: "user", content: "Phase 1 ask" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Phase 1 done" }] } } as any);

    // Synthesis-only graft (no carried user ref) onto setup
    const s1 = sm.branchWithSummary(
      setup.id,
      "Phase 1 summary",
      {
        kind: "acm_graft",
        version: 1,
        headline: "Phase 1",
        preserveVm: false,
        target: "root",
        targetId: setup.id,
        origin: null,
        blocks: [{ kind: "synthesis", text: "Phase 1 done." }],
      },
      true,
    );
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Phase 2 tool loop" }] } } as any);

    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const prep1 = prepareGraft(idx1, sm.getBranch(), "before_current_turn", "Phase 2", "Phase 2 done");
    expect(prep1.ok).toBe(true);
    if (prep1.ok) {
      expect(prep1.prepared.targetId).toBe(s1);
      expect(prep1.prepared.targetDisplay).toBe(`L${idx1.lineById.get(s1)!}`);
    }

    // If s1 is redacted via context_edit(null), before_current_turn falls back cleanly to setup ("root")
    sm.append({ type: "context_edit", targetId: s1, replacement: null } as any);
    const idx2 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const prep2 = prepareGraft(idx2, sm.getBranch(), "before_current_turn", "Phase 2b", "Carry");
    expect(prep2.ok).toBe(true);
    if (prep2.ok) {
      expect(prep2.prepared.targetId).toBe(setup.id);
      expect(prep2.prepared.targetDisplay).toBe("root");
    }
  });

  test("2. <acm_view> renders role-labeled safe anchors, open/deferred reminders, pins open coordinates against folding, and applies Slot 2 hysteresis", () => {
    const sm = createFakeSession("sess-anchors-view");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);

    const userIds: string[] = [];
    const asstEndIds: string[] = [];
    // Build 9 turns with tool traffic (~15k-20k tokens each) so compactSegments must fold and anchors exceed minShedTokens
    for (let i = 1; i <= 9; i++) {
      const u = sm.append({
        type: "message",
        message: { role: "user", content: i === 2 ? "全切 root 这个机制后面单独讨论" : `Turn ${i} task prompt` },
      } as any);
      userIds.push(u.id);
      sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: `tc-${i}`, name: "read", arguments: { path: `f${i}.ts` } }] },
      } as any);
      sm.append({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: `tc-${i}`,
          toolName: "read",
          content: [{ type: "text", text: padText(`t${i}`, 60_000) }],
        },
      } as any);
      const a = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "text", text: `Completed turn ${i}` }] },
      } as any);
      asstEndIds.push(a.id);
    }
    // Current ask (turn 10)
    sm.append({ type: "message", message: { role: "user", content: "Turn 10 current ask" } } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u2Line = idx.lineById.get(userIds[1]!)!;
    const a4Line = idx.lineById.get(asstEndIds[3]!)!;
    const a5Line = idx.lineById.get(asstEndIds[4]!)!;

    const turnTags = new Map<string, any>([
      [userIds[3]!, { outcome: "completed" }],
      [userIds[4]!, { pivotsFromPrev: true, outcome: "completed" }],
      [userIds[5]!, { outcome: "dead_end" }],
    ]);
    const openItems = [
      { entryId: userIds[1]!, ref: `L${u2Line}`, line: u2Line, kind: "deferred" as const, preview: "全切 root 这个机制后面单独讨论" },
    ];

    const view1 = buildTurnViewportWithDiagnostics(
      sm.getBranch(),
      sm.getEntries(),
      sm.getSessionId(),
      250_000,
      undefined,
      undefined,
      undefined,
      { turnTags, openItems, priorSlot2EntryId: null },
    );
    expect(view1.text).toBeTruthy();
    expect(view1.diagnostics.decision).toBe("injected_expanded");
    expect(view1.text!).toContain("open/deferred:");
    expect(view1.text!).toContain(`L${u2Line} [deferred]`);
    expect(view1.text!).toContain("safe anchors (prefix KV-cached):");
    // At a fresh user-turn boundary (0k shed on current turn), before_current_turn is correctly omitted
    expect(view1.text!).not.toContain("before_current_turn");
    // Open turn L-coordinate must stay visible (not swallowed into a merged bucket)
    expect(view1.text!).toContain(`L${u2Line}..`);
    // Slot 2 must pick a clean phase boundary that preserves open item L(u2) (after turn 2)
    expect(view1.diagnostics.slot2EntryId).toBe(asstEndIds[3]!);
    expect(view1.text!).toContain(`L${a4Line}`);

    // Anti-flapping hysteresis: if priorSlot2EntryId was a5 (score within 1 of best a4), keep a5
    const view2 = buildTurnViewportWithDiagnostics(
      sm.getBranch(),
      sm.getEntries(),
      sm.getSessionId(),
      250_000,
      undefined,
      undefined,
      undefined,
      { turnTags, openItems, priorSlot2EntryId: asstEndIds[4]! },
    );
    expect(view2.diagnostics.slot2EntryId).toBe(asstEndIds[4]!);
    expect(view2.text!).toContain(`L${a5Line}`);

    // Also verify mid-turn expanded viewport renders open/deferred + safe anchors
    for (let s = 1; s <= 4; s++) {
      sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: `tc-m-${s}`, name: "read", arguments: { path: `m${s}.ts` } }] },
      } as any);
      sm.append({
        type: "message",
        message: { role: "toolResult", toolCallId: `tc-m-${s}`, toolName: "read", content: [{ type: "text", text: padText(`m${s}`, 30_000) }] },
      } as any);
    }
    const midRes = evaluateMidTurnViewportWithDiagnostics(
      sm.getBranch(),
      sm.getEntries(),
      sm.getSessionId(),
      250_000,
      undefined,
      undefined,
      undefined,
      { turnTags, openItems, priorSlot2EntryId: null },
    );
    expect(midRes.result?.text).toBeTruthy();
    expect(midRes.result!.text).toContain("open/deferred:");
    expect(midRes.result!.text).toContain("safe anchors (prefix KV-cached):");
    expect(midRes.result!.text).toContain("before_current_turn");
  });

  test("3. Call Site A: ambient turn tagging creates & resolves openLedger, skips aborted/synthetic turns, and invalidates on context_edit(null)", async () => {
    const sm = createFakeSession("sess-site-a");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    const u1 = sm.append({ type: "message", message: { role: "user", content: "先只读分析；全切 root 后面单独讨论。" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的，已列出只读分析。" }] } } as any);

    const calls: any[] = [];
    const mockCtx: any = {
      sessionManager: sm,
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          calls.push(req);
          if (calls.length === 1) {
            return {
              stopReason: "stop",
              answers: {
                turn_outcome: { type: "choice", choice: "partial_ongoing", probabilities: { partial_ongoing: 0.72 } },
                defers_future_topic: { type: "bool", probability: 0.96 },
                leaves_unaddressed_ask: { type: "bool", probability: 0.2 },
                sets_standing_constraint: { type: "bool", probability: 0.91 },
              },
            };
          }
          // Turn 2 resolves ONLY L3_deferred, keeping L3_constraint active (A4 per-kind obligation tracking)
          const deferKey = Object.keys(req.questions).find((k) => k.endsWith("_deferred"))!;
          const constraintKey = Object.keys(req.questions).find((k) => k.endsWith("_constraint"))!;
          return {
            stopReason: "stop",
            answers: {
              pivots_from_prev_turn: { type: "bool", probability: 0.1 },
              turn_outcome: { type: "choice", choice: "completed", probabilities: { completed: 0.91 } },
              defers_future_topic: { type: "bool", probability: 0.05 },
              leaves_unaddressed_ask: { type: "bool", probability: 0.05 },
              sets_standing_constraint: { type: "bool", probability: 0.05 },
              [deferKey]: { type: "bool", probability: 0.88 },
              [constraintKey]: { type: "bool", probability: 0.1 },
            },
          };
        },
      },
    };

    const coord = new AmbientJevCoordinator({ cacheDir: null });
    coord.scheduleTurnTagging({
      smKey: sm,
      sm,
      ctx: mockCtx,
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
    });
    await coord.waitForIdle(sm);
    expect(calls).toHaveLength(1);

    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const open1 = coord.computeActiveOpenItems(sm, sm.getSessionId(), false, idx1, sm.getBranch());
    expect(open1.map((i) => i.kind).sort()).toEqual(["constraint", "deferred"]);
    expect(open1.every((i) => i.entryId === u1.id)).toBe(true);

    // Synthetic user turn (delegated callback) must NOT trigger tagging
    sm.append({ type: "message", message: { role: "user", content: "Delegated task node:delegated-task:abc [completed]: done" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Received callback." }] } } as any);
    coord.scheduleTurnTagging({
      smKey: sm,
      sm,
      ctx: mockCtx,
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
    });
    await coord.waitForIdle(sm);
    // u1 was already cached, synthetic turn was skipped -> still 1 call
    expect(calls).toHaveLength(1);

    // Human turn 2 resolves u1's deferred topic but leaves the standing constraint active
    sm.append({ type: "message", message: { role: "user", content: "现在把全切 root 的方案敲定吧" } } as any);
    sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "已敲定块 1 + 块 2 方案。" }] } } as any);
    coord.scheduleTurnTagging({
      smKey: sm,
      sm,
      ctx: mockCtx,
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
    });
    await coord.waitForIdle(sm);
    expect(calls).toHaveLength(2);
    expect(Object.keys(calls[1].state.open_items)).toHaveLength(2);

    const idx2 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const open2 = coord.computeActiveOpenItems(sm, sm.getSessionId(), false, idx2, sm.getBranch());
    expect(open2).toHaveLength(1);
    expect(open2[0]!.entryId).toBe(u1.id);
    expect(open2[0]!.kind).toBe("constraint");

    // Redaction invalidation: hiding u1 prevents it from appearing on any branch even before resolution
    sm.append({ type: "context_edit", targetId: u1.id, replacement: null } as any);
    const idx3 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    expect(coord.computeActiveOpenItems(sm, sm.getSessionId(), false, idx3, sm.getBranch().slice(0, 3))).toHaveLength(0);
  });

  test("4. Call Site B: acm_graft preflight enforces DROPPED_OPEN_USER_THREAD, PREFER_SAFE_ANCHOR (+ forceRoot), 0ms fast_pass, HARD REDLINE bypass, and fail-open", async () => {
    const h = createHarness({ ambientJev: { cacheDir: null } });
    const sm = createFakeSession("sess-site-b");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    const u1 = sm.append({ type: "message", message: { role: "user", content: "全切 root 后面单独讨论，先改 4 项" } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-big1", name: "read", arguments: {} }] },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-big1", toolName: "read", content: [{ type: "text", text: padText("t1", 100_000) }] },
    } as any);
    const a1 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "方案已列好" }] } } as any);
    const u2 = sm.append({ type: "message", message: { role: "user", content: "可以 四个都做" } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-big2", name: "read", arguments: {} }] },
    } as any);
    sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-big2", toolName: "read", content: [{ type: "text", text: padText("t2", 140_000) }] },
    } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u1Line = `L${idx.lineById.get(u1.id)!}`;
    const a1Line = `L${idx.lineById.get(a1.id)!}`;

    let mode: "drop_open" | "prefer_anchor" | "pivot" | "throw" = "drop_open";
    let classifyCalls = 0;
    let lastState: any = null;
    const makeCtx = (contextWindow = 400_000): any => ({
      sessionManager: sm,
      model: { contextWindow },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          classifyCalls++;
          lastState = req.state;
          if (mode === "throw") throw new Error("jev offline");
          if (mode === "drop_open") {
            return {
              stopReason: "stop",
              answers: {
                dropped_has_open_obligation: { type: "bool", probability: 0.94 },
                payload_covers_dropped: { type: "bool", probability: 0.15 },
                continues_anchor_thread: { type: "bool", probability: 0.96 },
              },
            };
          }
          if (mode === "prefer_anchor") {
            return {
              stopReason: "stop",
              answers: {
                dropped_has_open_obligation: { type: "bool", probability: 0.2 },
                payload_covers_dropped: { type: "bool", probability: 0.9 },
                continues_anchor_thread: { type: "bool", probability: 0.92 },
              },
            };
          }
          return {
            stopReason: "stop",
            answers: {
              dropped_has_open_obligation: { type: "bool", probability: 0.1 },
              payload_covers_dropped: { type: "bool", probability: 0.95 },
              continues_anchor_thread: { type: "bool", probability: 0.08 },
            },
          };
        },
      },
    });

    const graftTool = h.tools.get("acm_graft")!;
    const runGraftAttempt = async (callId: string, args: any, contextWindow = 400_000) => {
      const b = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "acm_graft", arguments: args }] },
      } as any);
      const res = await graftTool.execute(callId, args, undefined, undefined, makeCtx(contextWindow));
      // Remove staged graft if it passed so next sub-case starts clean
      sm.entries.pop();
      sm.leafId = b.parentId;
      await h.emit("agent_settled", { aborted: true }, makeCtx(contextWindow));
      return res;
    };

    // A. Drops u1 open thread -> blocked with DROPPED_OPEN_USER_THREAD; verify graft_headline NOT leaked into state
    mode = "drop_open";
    const rDrop = await runGraftAttempt("tc-g1", {
      to: "root",
      headline: "Finished 4 items",
      payload: [{ ref: "current_user" }, { text: "4 items done." }],
    });
    expect(rDrop.isError).toBe(true);
    expect(rDrop.details.code).toBe("DROPPED_OPEN_USER_THREAD");
    expect(rDrop.content[0].text).toContain(u1Line);
    expect(lastState.graft_headline).toBeUndefined();

    // B. Same-thread root graft with open thread preserved -> blocked with PREFER_SAFE_ANCHOR recommending a1
    mode = "prefer_anchor";
    const rAnchor = await runGraftAttempt("tc-g2", {
      to: "root",
      headline: "Finished 4 items",
      payload: [{ ref: u1Line }, { ref: "current_user" }, { text: "4 items done, next review." }],
    });
    expect(rAnchor.isError).toBe(true);
    expect(rAnchor.details.code).toBe("PREFER_SAFE_ANCHOR");
    expect(rAnchor.content[0].text).toContain(a1Line);
    expect(rAnchor.content[0].text).toContain("forceRoot: true");

    // C. Same-thread root graft with forceRoot: true -> allowed (and 0ms fast_pass when u1 + u2 both carried verbatim!)
    const callsBeforeForce = classifyCalls;
    const rForce = await runGraftAttempt("tc-g3", {
      to: "root",
      headline: "Finished 4 items",
      payload: [{ ref: u1Line }, { ref: "current_user" }, { text: "4 items done." }],
      forceRoot: true,
    });
    expect(rForce.isError).toBeFalsy();
    expect(classifyCalls).toBe(callsBeforeForce); // 0ms fast-pass!

    // D. Grafting onto safe anchor a1 carrying current_user -> 0ms fast-pass (zero dropped user turns, zero Jev calls!)
    const callsBeforeSafe = classifyCalls;
    const rSafe = await runGraftAttempt("tc-g4", {
      to: a1Line,
      headline: "4 items impl",
      payload: [{ ref: "current_user" }, { text: "4 items done." }],
    });
    expect(rSafe.isError).toBeFalsy();
    expect(classifyCalls).toBe(callsBeforeSafe);

    // E. Topic pivot to root (continues_anchor_thread = 0.08) -> allowed
    mode = "pivot";
    const rPivot = await runGraftAttempt("tc-g5", {
      to: "root",
      headline: "Closed pi-context",
      payload: [{ ref: u1Line }, { ref: "current_user" }, { text: "Switching to unrelated webank-radar bug." }],
    });
    expect(rPivot.isError).toBeFalsy();

    // F. HARD REDLINE safety valve: contextWindow = 60_000 (branch ~60k+ >= 84% redline) -> bypasses Jev & allows root immediately!
    mode = "drop_open";
    const callsBeforeRedline = classifyCalls;
    const rRedline = await runGraftAttempt(
      "tc-g6",
      { to: "root", headline: "Emergency", payload: "Emergency shed" },
      60_000,
    );
    expect(rRedline.isError).toBeFalsy();
    expect(classifyCalls).toBe(callsBeforeRedline);

    // G. Classifier throws -> fail-open (allows graft)
    mode = "throw";
    const rFailOpen = await runGraftAttempt("tc-g7", {
      to: "root",
      headline: "Offline test",
      payload: "Carry",
    });
    expect(rFailOpen.isError).toBeFalsy();
    expect(u2.id).toBeTruthy();
  });

  test("5. Call Site C: departed-branch background indexing feeds acm_tree and archive-hints wire cards (full & compact) and respects redaction", async () => {
    const h = createHarness({ ambientJev: { cacheDir: null } });
    const sm = createFakeSession("sess-site-c");
    const setup = sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    sm.append({ type: "message", message: { role: "user", content: "试试用 appendCustomEntry 存标签" } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "实测 appendCustomEntry 会改写 leafId 导致报错，方案已放弃。" }] },
    } as any);
    const gBatch = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-gc", name: "acm_graft", arguments: {} }] },
    } as any);

    const mockCtx: any = {
      sessionManager: sm,
      model: { contextWindow: 200_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          if (req.questions.branch_status) {
            return {
              stopReason: "stop",
              answers: {
                branch_status: { type: "choice", choice: "dead_end_failed", probabilities: { dead_end_failed: 0.91 } },
                has_uncarried_open_ask: { type: "bool", probability: 0.82 },
                has_unfinished_ask: { type: "bool", probability: 0.82 },
              },
            };
          }
          // archive-hints call
          return {
            stopReason: "stop",
            answers: {
              resumes_archived: { type: "bool", probability: 0.1 },
              recalls_archived: { type: "bool", probability: 0.1 },
              repeats_dead_end: { type: "bool", probability: 0.92 },
            },
          };
        },
      },
    };

    const stageRes = await h.tools.get("acm_graft")!.execute(
      "tc-gc",
      { to: "root", headline: "appendCustomEntry dead end", payload: "Use sidecar JSON instead.", forceRoot: true },
      undefined,
      undefined,
      mockCtx,
    );
    expect(stageRes.isError).toBeFalsy();
    const gTr = sm.append({
      type: "message",
      message: { role: "toolResult", toolCallId: "tc-gc", toolName: "acm_graft", content: [{ type: "text", text: "Graft staged" }] },
    } as any);
    await h.emit(
      "turn_end",
      { outcome: "completed", messageEntryId: gBatch.id, toolResults: [{ isError: false }] },
      mockCtx,
    );

    // Wait a tick for fire-and-forget Call Site C to complete
    await new Promise((r) => setTimeout(r, 30));

    // Verify acm_tree surfaces status & hasOpenAsk on the departed branch
    const treeRes = await h.tools.get("acm_tree")!.execute("tc-tree", {}, undefined, undefined, mockCtx);
    const archivedBranch = treeRes.structuredContent.branches.find((b: any) => !b.active);
    expect(archivedBranch).toBeTruthy();
    expect(archivedBranch.status).toBe("dead_end_failed");
    expect(archivedBranch.hasOpenAsk).toBe(true);

    // Verify archive-hints receives status & has_open_ask on the wire card
    let capturedArchiveState: any = null;
    const captureCtx: any = {
      ...mockCtx,
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          capturedArchiveState = req.state;
          return {
            stopReason: "stop",
            answers: {
              resumes_archived: { type: "bool", probability: 0.1 },
              recalls_archived: { type: "bool", probability: 0.1 },
              repeats_dead_end: { type: "bool", probability: 0.91 },
            },
          };
        },
      },
    };
    await h.emit(
      "before_agent_start",
      {
        messageType: "user",
        prompt: "要不还是试试 appendCustomEntry 存进 jsonl？",
        systemPrompt: "base",
        systemPromptOptions: { sections: {} },
      },
      captureCtx,
    );
    expect(capturedArchiveState).toBeTruthy();
    const cards = Object.values<any>(capturedArchiveState.archived_branches);
    expect(cards).toHaveLength(1);
    expect(cards[0].status).toBe("dead_end_failed");
    expect(cards[0].has_open_ask).toBe(true);

    // Verify /tree switch away from a non-ancestor tip also triggers departed-branch indexing
    const prevLeaf = sm.getLeafId();
    sm.leafId = setup.id;
    sm.append({ type: "message", message: { role: "user", content: "Branch 2 unfinished work" } } as any);
    const b2Asst = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Halfway done" }] } } as any);
    sm.leafId = prevLeaf;
    await h.emit("session_tree", { oldLeafId: b2Asst.id, newLeafId: prevLeaf }, mockCtx);
    await new Promise((r) => setTimeout(r, 30));

    const treeRes2 = await h.tools.get("acm_tree")!.execute("tc-tree-2", {}, undefined, undefined, mockCtx);
    const idxNow = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const b2TipRef = `L${idxNow.lineById.get(b2Asst.id)!}`;
    const b2Entry = treeRes2.structuredContent.branches.find((b: any) => b.tip === b2TipRef);
    expect(b2Entry?.status).toBe("dead_end_failed");

    // Verify standalone buildArchiveCandidates + evaluateArchiveHintsWithDiagnostics respect departedBranchMeta
    const metaMap = new Map([[gTr.id, { status: "paused_unfinished" as const, hasOpenAsk: true }]]);
    const cands = buildArchiveCandidates(sm.getEntries(), sm.getBranch(), sm.getSessionId(), sm.getLeafId(), 60, metaMap);
    const matchedCand = cands.candidates.find((c) => c.tip === `L${idxNow.lineById.get(gTr.id)!}`);
    expect(matchedCand?.status).toBe("paused_unfinished");
    expect(matchedCand?.hasOpenAsk).toBe(true);
  });

  test("6. Sidecar JSON cache persists and hydrates across coordinator restarts without mutating .jsonl and degrades on corrupt files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "acm-ambient-test-"));
    try {
      const sm = createFakeSession("sess-sidecar-persist", true);
      sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
      const u1 = sm.append({ type: "message", message: { role: "user", content: "这个优化我们后面单独讨论" } } as any);
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "收到，记下了。" }] } } as any);

      const mockCtx: any = {
        sessionManager: sm,
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async () => ({
            stopReason: "stop",
            answers: {
              turn_outcome: { type: "choice", choice: "completed", probabilities: { completed: 0.85 } },
              defers_future_topic: { type: "bool", probability: 0.95 },
              leaves_unaddressed_ask: { type: "bool", probability: 0.1 },
              sets_standing_constraint: { type: "bool", probability: 0.1 },
            },
          }),
        },
      };

      const entriesBefore = sm.getEntries().length;
      const coord1 = new AmbientJevCoordinator({ cacheDir: dir });
      coord1.scheduleTurnTagging({
        smKey: sm,
        sm,
        ctx: mockCtx,
        sessionId: sm.getSessionId(),
        persisted: true,
        allEntries: sm.getEntries(),
        activeBranch: sm.getBranch(),
      });
      await coord1.waitForIdle(sm);
      await coord1.shutdown(sm);

      // Zero .jsonl mutation
      expect(sm.getEntries().length).toBe(entriesBefore);

      // Fresh coordinator hydrates turn tags from sidecar JSON
      const coord2 = new AmbientJevCoordinator({ cacheDir: dir });
      await coord2.hydrateIfPersisted(sm, sm.getSessionId(), true);
      const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
      const open = coord2.computeActiveOpenItems(sm, sm.getSessionId(), true, idx, sm.getBranch());
      expect(open).toHaveLength(1);
      expect(open[0]!.entryId).toBe(u1.id);

      // Corrupt sidecar file degrades cleanly to empty without throwing
      await writeFile(join(dir, "sess-corrupt.json"), "{broken json", "utf8");
      const smBad = createFakeSession("sess-corrupt", true);
      const coord3 = new AmbientJevCoordinator({ cacheDir: dir });
      await coord3.hydrateIfPersisted(smBad, smBad.getSessionId(), true);
      const idxBad = buildSessionIndex(smBad.getEntries(), smBad.getSessionId(), smBad.getBranch());
      expect(coord3.computeActiveOpenItems(smBad, smBad.getSessionId(), true, idxBad, smBad.getBranch())).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("8. Call Site B preflight enriches dropped_user_turns with reply/next_user_turn, resolves carried-node replies on origin branch, and avoids blind multi-item fallback below 0.70", async () => {
    const h = createHarness({ ambientJev: { cacheDir: null } });
    const sm = createFakeSession("sess-preflight-enrich");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    // Greeting anchor so we can graft to it cleanly
    const u0 = sm.append({ type: "message", message: { role: "user", content: "你好" } } as any);
    const a0 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "你好呀" }] } } as any);

    // Turn 1: wrong premise (later superseded by Turn 2) — also test origin-branch reply lookup after a branch_summary carries u1
    const u1 = sm.append({ type: "message", message: { role: "user", content: "检查 HMR 是否重跑 scan.ts" } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "已核实：HMR 不会重跑 scan.ts，猜想不成立。" }] },
    } as any);
    // Aborted assistant turn must be ignored when extracting reply
    sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "aborted", content: [{ type: "text", text: "ABORTED_NOISE" }] },
    } as any);

    // Create a branch_summary carrying u1 verbatim onto a0, simulating a carried historical user node from a prior branch
    const u1Idx0 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u1LineNum = u1Idx0.lineById.get(u1.id)!;
    sm.branchWithSummary(a0.id, "Carried u1", {
      kind: "acm_graft",
      headline: "Prior branch",
      blocks: [
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: u1.id, line: u1LineNum } },
        { kind: "synthesis", text: "Continuing after prior branch." },
      ],
    });

    // Turn 2 on active branch retracts Turn 1 and asks for full-reload list (completed)
    const u2 = sm.append({ type: "message", message: { role: "user", content: "行，那个猜想整个都错了，改查 full-reload 清单" } } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "full-reload 完整触发条件清单已梳理完毕。" }] },
    } as any);
    // Current user turn
    sm.append({ type: "message", message: { role: "user", content: "现在继续核查生产构建隔离" } } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const a0Ref = `L${idx.lineById.get(a0.id)!}`;
    const u1Ref = `L${idx.lineById.get(u1.id)!}`;
    const u2Ref = `L${idx.lineById.get(u2.id)!}`;

    let lastState: any = null;
    let missedScores: Record<string, number> = {};
    const makeCtx = (): any => ({
      sessionManager: sm,
      model: { contextWindow: 400_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          lastState = req.state;
          const answers: Record<string, any> = {
            dropped_has_open_obligation: { type: "bool", probability: 0.80 },
            payload_covers_dropped: { type: "bool", probability: 0.25 },
            continues_anchor_thread: { type: "bool", probability: 0.90 },
          };
          for (const [k, p] of Object.entries(missedScores)) {
            answers[k] = { type: "bool", probability: p };
          }
          return { stopReason: "stop", answers };
        },
      },
    });

    const graftTool = h.tools.get("acm_graft")!;
    const runAttempt = async (callId: string, to: string) => {
      const args = { to, headline: "Prior audits", payload: [{ ref: "current_user" }, { text: "Proceeding to build audit." }] };
      const b = sm.append({
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: callId, name: "acm_graft", arguments: args }] },
      } as any);
      const res = await graftTool.execute(callId, args, undefined, undefined, makeCtx());
      sm.entries.pop();
      sm.leafId = b.parentId;
      await h.emit("agent_settled", { aborted: true }, makeCtx());
      return res;
    };

    // Case A: Multi-item aggregate OR bias (open=0.80, cov=0.25) but EVERY per-item missed_* < 0.70 (including borderline 0.69) -> MUST allow (no blind fallback)
    missedScores = { [`missed_${u1Ref}`]: 0.42, [`missed_${u2Ref}`]: 0.69 };
    const rAllow = await runAttempt("tc-allow", a0Ref);
    expect(rAllow.isError).toBeFalsy();

    // Verify enriched dropped_user_turns state structure (both origin-branch carried u1 and active-branch u2)
    const dropped = lastState.dropped_user_turns;
    expect(typeof dropped[u1Ref]).toBe("object");
    expect(dropped[u1Ref].user).toContain("检查 HMR 是否重跑 scan.ts");
    expect(dropped[u1Ref].assistant_reply_end).toContain("猜想不成立");
    expect(dropped[u1Ref].assistant_reply_end).not.toContain("ABORTED_NOISE");
    expect(dropped[u1Ref].next_user_turn).toContain(`${u2Ref}:`);
    expect(dropped[u1Ref].next_user_turn).toContain("猜想整个都错了");

    expect(typeof dropped[u2Ref]).toBe("object");
    expect(dropped[u2Ref].user).toContain("改查 full-reload 清单");
    expect(dropped[u2Ref].assistant_reply_end).toContain("清单已梳理完毕");
    expect(dropped[u2Ref].next_user_turn).toContain("现在继续核查生产构建隔离");

    // Case B: One item crosses MISSED_ITEM_THRESHOLD (0.76 >= 0.70) -> blocks and cites ONLY that item
    missedScores = { [`missed_${u1Ref}`]: 0.30, [`missed_${u2Ref}`]: 0.76 };
    const rBlock = await runAttempt("tc-block", a0Ref);
    expect(rBlock.isError).toBe(true);
    expect(rBlock.details.code).toBe("DROPPED_OPEN_USER_THREAD");
    expect(rBlock.content[0].text).toContain(u2Ref);
    expect(rBlock.content[0].text).not.toContain(u1Ref);

    // unused u0 reference guard
    expect(u0.id).toBeTruthy();
  });

});
