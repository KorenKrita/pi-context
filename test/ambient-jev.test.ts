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

  test("<acm_view> keeps folded turn labels valid when an emoji crosses the limit", () => {
    const sm = createFakeSession("fold-unicode");
    const prefix = "x".repeat(25);
    for (let i = 0; i < 10; i++) {
      sm.append({ type: "message", message: { role: "user", content: `${prefix}🐉 turn ${i}` } } as any);
      if (i === 9) {
        sm.append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] } } as any);
        sm.append({ type: "message", message: { role: "toolResult", toolCallId: "a", toolName: "read", content: [{ type: "text", text: padText("log", 300_000) }] } } as any);
      }
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } } as any);
    }
    sm.append({ type: "message", message: { role: "user", content: "Next?" } } as any);
    const view = buildTurnViewportWithDiagnostics(sm.getBranch(), sm.getEntries(), sm.getSessionId(), 128_000);
    expect(view.text).toContain(`${prefix} (+`);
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

  async function resolutionFixture(stopReason: "stop" | "length" = "stop", withMetadata = false, resolves = true, tools?: "ok" | "missing" | "mismatch" | "failed") {
    const sm = createFakeSession();
    const coord = new AmbientJevCoordinator({ cacheDir: null });
    const index = () => buildSessionIndex(sm.entries, sm.getSessionId(), sm.getBranch());
    const open = () => coord.computeActiveOpenItems(sm, sm.getSessionId(), false, index(), sm.getBranch()).map(i => i.kind).sort();
    const message = (role: string, content: unknown) => sm.append({ type: "message", message: { role, content } } as any);
    const reply = (text: string) => message("assistant", [{ type: "text", text }]);
    const tag = async (first: boolean) => {
      const ctx: any = { sessionManager: sm, modelRegistry: {
        findOfType: () => ({}),
        classify: async () => ({ stopReason: "stop", answers: {
          defers_future_topic: { type: "bool", probability: 0.98 },
          sets_standing_constraint: { type: "bool", probability: first ? 0.98 : 0 },
          leaves_unaddressed_ask: { type: "bool", probability: first ? 0.98 : 0 },
          resolve_L2_constraint: { type: "bool", probability: withMetadata ? 0 : 0.98 },
          resolve_L2_deferred: { type: "bool", probability: resolves ? 0.98 : 0 },
        } }),
      } };
      coord.scheduleTurnTagging({ smKey: sm, sm, ctx, sessionId: sm.getSessionId(), persisted: false,
        allEntries: sm.entries, activeBranch: sm.getBranch() });
      await coord.waitForIdle(sm);
    };
    message("user", "Confirm the port later. Keep the server read-only."); // L2
    const anchor = reply("I'll wait."); // L3
    await tag(true);
    expect(open()).toEqual(["constraint", "deferred", "unaddressed"]);
    const answer = message("user", [{ type: "text", text: "Port 9001, confirmed. Discuss the theme later." },
      ...["YQ==", "Yg==", "Yw==", "ZA=="].map(data => ({ type: "image", mimeType: "image/png", data }))]); // L4
    if (withMetadata) sm.append({ type: "custom_message", customType: "hint", content: "metadata", display: false } as any);
    if (tools) {
      sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [
        { type: "text", text: "Checking the port now." }, { type: "toolCall", id: "lookup", name: "read", arguments: {} },
      ] } } as any);
      if (tools !== "missing") sm.append({ type: "message", message: {
        role: "toolResult", toolCallId: tools === "mismatch" ? "other" : "lookup", toolName: "read",
        isError: tools === "failed", content: [{ type: "text", text: "port check" }],
      } } as any);
    }
    const done = sm.append({ type: "message", message: { role: "assistant", stopReason,
      content: [{ type: "thinking", thinking: "private reasoning" }, { type: "text", text: "Port 9001 recorded." }] } } as any);
    if (withMetadata) sm.append({ type: "custom", customType: "counter", data: { count: 1 } } as any);
    await tag(false);
    const old = sm.entries[0]!.id;
    expect(coord.computeActiveOpenItems(sm, sm.getSessionId(), false, index(), sm.getBranch()).map(i => i.entryId))
      .toEqual(withMetadata || !resolves ? [old, old, answer.id] : [old, answer.id]);
    const quoted = [{ ref: "L4", images: [2] }, { refs: [`L${index().lineById.get(done.id)}`], view: "dialogue" as const }];
    const carry = (payload: Parameters<typeof prepareGraft>[4]) => {
      const res = prepareGraft(index(), sm.getBranch(), "L3", "handoff", payload);
      if (!res.ok) throw Error(res.message);
      return sm.branchWithSummary(anchor.id, "handoff", { kind: "acm_graft", blocks: res.prepared.blocks });
    };
    return { sm, coord, index, answer, anchor, done, message, reply, open, carry, quoted };
  }

  test("carried resolution: a complete tool batch may be omitted, never substitute progress for the final answer", async () => {
    const { sm, done, carry, open, quoted, index, coord, answer } = await resolutionFixture("stop", false, true, "ok");
    const tags = coord.getViewportAmbientContext(sm, sm.getSessionId(), false, index(), sm.getBranch(), "root").turnTags;
    const record = tags?.get(answer.id) as import("../src/ambient-jev.js").TurnTagRecord;
    expect(record.sourceEntryIds).toEqual(sm.entries.slice(2).map(e => e.id));
    const original = JSON.stringify(record);
    carry([{ ref: "L4" }, { refs: ["L5"], view: "dialogue" }]);
    expect(open()).toContain("deferred");
    sm.leafId = done.id;
    carry(quoted);
    expect(open()).toEqual(["constraint", "unaddressed"]);
    expect(JSON.stringify(record)).toBe(original);
    expect(coord.getViewportAmbientContext(sm, sm.getSessionId(), false, index(), sm.getBranch(), "root").turnTags?.has(answer.id)).toBe(false);
    for (const id of record.sourceEntryIds!.slice(1, -1)) {
      sm.leafId = done.id;
      sm.append({ type: "context_edit", targetId: id, replacement: null } as any);
      carry(quoted);
      expect(open()).toContain("deferred");
    }
  });

  test("carried resolution: missing, unrelated or failed tool results do not prove completion", async () => {
    for (const tools of ["missing", "mismatch", "failed"] as const) {
      const { carry, quoted, open } = await resolutionFixture("stop", false, true, tools);
      carry(quoted);
      expect(open()).toContain("deferred");
    }
  });

  test("carried resolution: four source nodes, no outcome, one selected image and a dialogue reply", async () => {
    const { sm, index, answer, open, carry, quoted, coord } = await resolutionFixture("stop", true);
    const tags = coord.getViewportAmbientContext(sm, sm.getSessionId(), false, index(), sm.getBranch(), "root").turnTags;
    const record = tags?.get(answer.id) as import("../src/ambient-jev.js").TurnTagRecord;
    expect(record.sourceEntryIds).toEqual(sm.entries.slice(2).map(e => e.id));
    expect(record.resolvedItemKeys).toEqual([`${sm.entries[0]!.id}:deferred`]);
    expect(record.outcome).toBeUndefined();
    expect(record.defersFutureTopic).toBe(true);
    expect(sm.entries.slice(2).map(e => e.type)).toEqual(["message", "custom_message", "message", "custom"]);
    carry(quoted);
    const { buildProjectedContent } = await import("../src/graft.js");
    const projection = buildProjectedContent((sm.getBranch().at(-1) as any).details, index());
    expect(projection.filter(p => p.type === "image").map(p => p.data)).toEqual(["Yg=="]);
    const rendered = JSON.stringify(projection);
    expect(rendered).toContain("Port 9001, confirmed");
    expect(rendered).toContain("historical dialogue · L6 · assistant");
    expect(rendered).toContain("Port 9001 recorded.");
    expect(rendered).not.toContain("private reasoning");
    expect(open()).toEqual(["constraint", "unaddressed"]);
    expect(coord.getViewportAmbientContext(sm, sm.getSessionId(), false, index(), sm.getBranch(), "root").turnTags?.has(answer.id)).toBe(false);
  });

  test("carried resolution: selected user images and dialogue reply preserve only the settled task", async () => {
    const { sm, index, answer, anchor, done, message, reply, open, carry, quoted } = await resolutionFixture();
    const pending = ["constraint", "deferred", "unaddressed"];
    const settled = ["constraint", "unaddressed"];
    for (const part of [quoted.slice(0, 1), quoted.slice(1), [{ text: "done", refs: ["L4", "L5"] }]]) {
      sm.leafId = done.id;
      carry(part);
      expect(open()).toEqual(pending);
    }
    sm.leafId = anchor.id;
    message("user", "Unrelated branch");
    const other = reply("Unrelated reply.");
    carry(quoted); // A sibling can quote both nodes without inheriting the resolution.
    expect(open()).toEqual(pending);
    sm.leafId = done.id;
    const first = carry(quoted);
    const { buildProjectedContent } = await import("../src/graft.js");
    const details = (sm.getBranch().at(-1) as any).details;
    const projected = JSON.stringify(buildProjectedContent(details, index()));
    expect(projected).toContain("Yg==");
    expect(projected).not.toContain("YQ==");
    expect(projected).toContain("historical dialogue · L5 · assistant");
    expect(open()).toEqual(settled);
    const nested = carry([{ ref: `L${index().lineById.get(first)}` }]);
    expect(open()).toEqual(settled);
    sm.leafId = other.id;
    carry([{ ref: `L${index().lineById.get(first)}` }]);
    expect(open()).toEqual(pending);
    for (const targetId of [answer.id, done.id, first]) {
      for (const replacement of [null, { content: "different" }]) {
        sm.leafId = nested;
        sm.append({ type: "context_edit", targetId, replacement } as any);
        expect(open()).toEqual(pending);
      }
    }
  });

  test("carried resolution: a partial lineage, foreign reply, or truncated response never settles a task", async () => {
    const { sm, anchor, answer, done, reply, open, carry, quoted } = await resolutionFixture();
    sm.leafId = answer.id;
    expect(open()).toContain("deferred");
    reply("Another branch's answer");
    carry(quoted);
    expect(open()).toContain("deferred");
    sm.leafId = done.id;
    carry([{ ref: "L4" }, { refs: ["L6"], view: "dialogue" }]);
    expect(open()).toContain("deferred");
    sm.leafId = done.id;
    sm.branchWithSummary(anchor.id, "foreign", { kind: "acm_graft", blocks: [
      { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: answer.id, line: 4 } },
      { kind: "verbatim", ref: { sessionId: "another", entryId: done.id, line: 5 } },
    ] });
    expect(open()).toContain("deferred");
    const unresolved = await resolutionFixture("stop", false, false);
    unresolved.carry(unresolved.quoted);
    expect(unresolved.open()).toContain("deferred");
    const partial = await resolutionFixture("length");
    partial.carry(partial.quoted);
    expect(partial.open()).toContain("deferred");
  });

  test("carried resolution: changed source obligation, split summaries and missing evidence do not clear an item", async () => {
    const { sm, coord, index, answer, done, anchor, open, carry, quoted } = await resolutionFixture();
    const one = carry(quoted.slice(0, 1));
    sm.leafId = done.id;
    const two = carry(quoted.slice(1));
    carry([one, two].map(id => ({ ref: `L${index().lineById.get(id)}` })));
    expect(open()).toContain("deferred");
    sm.leafId = done.id;
    sm.append({ type: "context_edit", targetId: sm.entries[0]!.id, replacement: { content: "a different obligation" } } as any);
    carry(quoted);
    expect(open()).toContain("deferred");
    sm.leafId = done.id;
    carry(quoted);
    const pruned = sm.entries.filter(e => e.id !== done.id);
    const partialIndex = buildSessionIndex(pruned, sm.getSessionId(), sm.getBranch());
    expect(partialIndex.byId.has(answer.id)).toBe(true);
    expect(partialIndex.byId.has(anchor.id)).toBe(true);
    expect(coord.computeActiveOpenItems(sm, sm.getSessionId(), false, partialIndex, sm.getBranch()).map(i => i.kind)).toContain("deferred");
  });

  test("carried resolution: a superseded answer is not proof even when the old quote is complete", async () => {
    const { reply, carry, open, quoted } = await resolutionFixture();
    reply("Correction: port is still unknown.");
    carry(quoted);
    expect(open()).toContain("deferred");
  });

  test("carried resolution: competing terminal replies conflict, a later user turn does not", async () => {
    const { sm, answer, done, message, reply, carry, open, quoted } = await resolutionFixture();
    sm.leafId = answer.id;
    reply("Port is still unknown."); // L6: sibling reply to the same user
    sm.leafId = done.id;
    message("user", "Move this discussion to the next handoff.");
    const tip = reply("Sure.");
    carry([...quoted, { refs: ["L6"], view: "dialogue" }]);
    expect(open()).toContain("deferred");
    sm.leafId = tip.id;
    carry([...quoted, { refs: ["L8"], view: "dialogue" }]);
    expect(open()).not.toContain("deferred");
  });

  test("carried resolution: editing the opening task on an intermediate handoff invalidates proof", async () => {
    const { sm, carry, quoted, index, open } = await resolutionFixture();
    const nested = carry(quoted);
    sm.append({ type: "context_edit", targetId: sm.entries[0]!.id, replacement: { content: "New port request" } } as any);
    carry([{ ref: `L${index().lineById.get(nested)}` }]);
    expect(open()).toContain("deferred");
  });

  test("playful intent: tag questions distinguish fictional banter from genuine requests in a joke", async () => {
    const sm = createFakeSession();
    const coord = new AmbientJevCoordinator({ cacheDir: null });
    const calls: any[] = [];
    const ctx: any = { modelRegistry: { findOfType: () => ({}), classify: async (_: unknown, req: any) => {
      calls.push(req);
      return { stopReason: "stop", answers: {
        defers_future_topic: { type: "bool", probability: [prompts[1], prompts[3]].includes(req.state.turn_user_ask) ? 0.98 : 0.01 },
      } };
    } } };
    const prompts = ["等月亮下班了让它帮服务器请个假，哈哈。", "哈哈，玩笑归玩笑，晚点请帮我检查服务器超时。",
      "哈哈，等 CPU 学会摸鱼了，让它明天自己开个 PR 给风扇放假吧。",
      "哈哈，风扇又要起飞了，明天请帮我核对 CPU 温度和风扇转速。"];
    for (const content of prompts) {
      sm.append({ type: "message", message: { role: "user", content } } as any);
      sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "明白。" }] } } as any);
      coord.scheduleTurnTagging({ smKey: sm, sm, ctx, sessionId: sm.getSessionId(), persisted: false,
        allEntries: sm.entries, activeBranch: sm.getBranch() });
      await coord.waitForIdle(sm);
    }
    expect(calls.map(c => c.state.turn_user_ask)).toEqual(prompts);
    const index = buildSessionIndex(sm.entries, sm.getSessionId(), sm.getBranch());
    const items = coord.computeActiveOpenItems(sm, sm.getSessionId(), false, index, sm.getBranch());
    expect(items.map(i => i.preview)).toEqual([prompts[1], prompts[3]]);
    for (const { questions } of calls) {
      expect(questions.defers_future_topic.criteria.false).toContain("CPU");
      for (const key of ["defers_future_topic", "leaves_unaddressed_ask"]) {
        expect(questions[key].criteria.false).toMatch(/banter|fictional/i);
        expect(questions[key].criteria.true).toMatch(/playful|humor/i);
      }
    }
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

  test("settled turn ownership does not re-expand shared graft prefixes", async () => {
    const sm = createFakeSession();
    const user = sm.append({ type: "message", message: { role: "user", content: "Continue this request" } } as any);
    let anchor = user.id;
    let reads = 0;
    const depth = 10;
    for (let i = 0; i < depth; i++) {
      sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [] } } as any);
      const source = sm.getLeafId();
      anchor = sm.branchWithSummary(anchor, "Continue", { kind: "acm_graft", blocks: [] });
      Object.defineProperty(sm.entries.at(-1)!, "fromId", {
        get() {
          reads++;
          return source;
        },
      });
    }
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: "Done" } } as any);
    let tagged: string | undefined;
    const coord = new AmbientJevCoordinator({ cacheDir: null }, (_ctx, _sm, event) => { tagged = event.targetEntryId; });
    coord.scheduleTurnTagging({
      smKey: sm, sm, ctx: {} as any, sessionId: sm.getSessionId(), persisted: false,
      allEntries: sm.getEntries(), activeBranch: sm.getBranch(),
    });
    await coord.waitForIdle(sm);
    expect(tagged).toBe(user.id);
    // Both initial selection and background refresh can inspect each continuation's source chain.
    expect(reads).toBeLessThan(4 * depth * depth);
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

  test("8. Call Site B preflight enriches dropped_user_turns with reply/next_user_turn, resolves carried-node replies on origin branch, and avoids blind multi-item fallback below threshold", async () => {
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

    // Case A: Multi-item aggregate OR bias (open=0.80, cov=0.25) but EVERY per-item missed_* < 0.78 (including borderline 0.77) -> MUST allow (no blind fallback)
    missedScores = { [`missed_${u1Ref}`]: 0.42, [`missed_${u2Ref}`]: 0.77 };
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

    // Case B: One item crosses MISSED_ITEM_THRESHOLD (0.82 >= 0.78) -> blocks and cites ONLY that item
    missedScores = { [`missed_${u1Ref}`]: 0.30, [`missed_${u2Ref}`]: 0.82 };
    const rBlock = await runAttempt("tc-block", a0Ref);
    expect(rBlock.isError).toBe(true);
    expect(rBlock.details.code).toBe("DROPPED_OPEN_USER_THREAD");
    expect(rBlock.content[0].text).toContain(u2Ref);
    expect(rBlock.content[0].text).not.toContain(u1Ref);

    // unused u0 reference guard
    expect(u0.id).toBeTruthy();
  });

  test("9. Call Site B preflight resolves final turn reply across same-turn synthesis_only mid-turn graft without bleeding across next user turn", async () => {
    const h = createHarness({ ambientJev: { cacheDir: null } });
    const sm = createFakeSession("sess-midturn-cont");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    sm.append({ type: "message", message: { role: "user", content: "约束：只做只读审查" } } as any);
    const a0 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "收到，只读审查。" }] } } as any);

    // Turn 1 (E14-like): user prompt u1, first graft s1 carries u1 verbatim onto a0,
    // then mid-turn synthesis_only graft s2 onto s1 omits verbatim ref, followed by final reply a1.
    const u1 = sm.append({ type: "message", message: { role: "user", content: "完整细读这 21 个单测文件并输出最终回归清单" } } as any);
    const g1Batch = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-g1", name: "acm_graft", arguments: {} }] },
    } as any);
    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u1Line = idx1.lineById.get(u1.id)!;
    const s1 = sm.branchWithSummary(a0.id, "Shed prior audit before 21-spec audit", {
      kind: "acm_graft",
      headline: "Start 21-spec audit",
      blocks: [
        { kind: "synthesis", text: "Starting 21-spec read-only audit." },
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: u1.id, line: u1Line } },
      ],
    });
    sm.append({
      type: "custom_message",
      customType: "acm:post_barrier",
      content: "[Post-barrier acm.graft output]\n21 files counted",
    } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-g2", name: "acm_graft", arguments: {} }] },
    } as any);
    // Mid-turn synthesis_only continuation anchored on s1 (omits verbatim ref to u1)
    sm.branchWithSummary(s1, "Read 9/21 specs; continuing remaining 12/21", {
      kind: "acm_graft",
      headline: "Read 9/21 specs",
      blocks: [{ kind: "synthesis", text: "Completed 9/21 specs; continuing remaining 12/21." }],
    });
    sm.append({
      type: "custom_message",
      customType: "acm:post_barrier",
      content: "[Post-barrier acm.graft output]\nreading remaining specs",
    } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "已完成全部 21 个单测文件通读，5 条高价值回归清单已交付。" }] },
    } as any);

    // Next user turn (E15-like) requests grafting back to a0
    sm.append({ type: "message", message: { role: "user", content: "最后把剩余中间件文件也通读一遍" } } as any);

    const idx = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const a0Ref = `L${idx.lineById.get(a0.id)!}`;
    const u1Ref = `L${idx.lineById.get(u1.id)!}`;

    let capturedState: any = null;
    const ctx: any = {
      sessionManager: sm,
      model: { contextWindow: 400_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          capturedState = req.state;
          return {
            stopReason: "stop",
            answers: {
              dropped_has_open_obligation: { type: "bool", probability: 0.20 },
              payload_covers_dropped: { type: "bool", probability: 0.85 },
            },
          };
        },
      },
    };

    const args = { to: a0Ref, headline: "Shed completed 21-spec audit", payload: [{ ref: "current_user" }, { text: "Starting middleware audit." }] };
    sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-e15", name: "acm_graft", arguments: args }] },
    } as any);
    const res = await h.tools.get("acm_graft")!.execute("tc-e15", args, undefined, undefined, ctx);
    expect(res.isError).toBeFalsy();
    expect(capturedState?.dropped_user_turns?.[u1Ref]?.assistant_reply_end).toContain("已完成全部 21 个单测文件通读");
    expect(g1Batch.id).toBeTruthy();
  });

  test("10. Call Site A tags grafted human turns (across post-barrier custom_message), enables 0ms fast_pass on next graft, surfaces constraints, and invalidates on context_edit", async () => {
    const h = createHarness({ ambientJev: { cacheDir: null } });
    const sm = createFakeSession("sess-grafted-turn-tag");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    sm.append({ type: "message", message: { role: "user", content: "先看下项目结构" } } as any);
    const a0 = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "结构已看清。" }] } } as any);
    sm.append({ type: "message", message: { role: "user", content: "上一轮重型排查" } } as any);
    const prevLeaf = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "排查完成。" }] } } as any);

    let turnTagCalls = 0;
    let preflightCalls = 0;
    let tagAsConstraint = false;
    const makeCtx = (): any => ({
      sessionManager: sm,
      model: { contextWindow: 400_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          if (req.questions.turn_outcome) {
            turnTagCalls++;
            return {
              stopReason: "stop",
              answers: {
                pivots_from_prev_turn: { type: "bool", probability: 0.2 },
                turn_outcome: { type: "choice", choice: "completed", probabilities: { completed: 0.94 } },
                defers_future_topic: { type: "bool", probability: 0.05 },
                leaves_unaddressed_ask: { type: "bool", probability: 0.05 },
                sets_standing_constraint: { type: "bool", probability: tagAsConstraint ? 0.91 : 0.05 },
              },
            };
          }
          if (req.questions.dropped_has_open_obligation) {
            preflightCalls++;
            return {
              stopReason: "stop",
              answers: {
                dropped_has_open_obligation: { type: "bool", probability: 0.1 },
                payload_covers_dropped: { type: "bool", probability: 0.9 },
              },
            };
          }
          return { stopReason: "stop", answers: {} };
        },
      },
    });

    // Simulate real Pi host lifecycle: before_agent_start fires with leaf at prevLeaf, then uGrafted appends,
    // then turn grafts back to a0 carrying uGrafted + post_barrier custom_message + final reply.
    const ctx = makeCtx();
    await h.emit(
      "before_agent_start",
      { messageType: "user", prompt: "做一下中间件审计，后面别改 public 类型", systemPrompt: "", systemPromptOptions: {} },
      ctx,
    );
    const uGrafted = sm.append({ type: "message", message: { role: "user", content: "做一下中间件审计，后面别改 public 类型" } } as any);
    const idxBefore = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const uGraftedLine = idxBefore.lineById.get(uGrafted.id)!;
    sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-g", name: "acm_graft", arguments: {} }] },
    } as any);
    sm.branchWithSummary(a0.id, "Shed prior heavy audit", {
      kind: "acm_graft",
      headline: "Start middleware audit",
      blocks: [
        { kind: "synthesis", text: "Prior work done." },
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: uGrafted.id, line: uGraftedLine } },
      ],
    });
    sm.append({
      type: "custom_message",
      customType: "acm:post_barrier",
      content: "[Post-barrier acm.graft output]\nmiddleware files listed",
    } as any);
    sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "中间件审计全部完成，未发现旁路。" }] },
    } as any);

    // Turn settles -> Call Site A MUST tag uGrafted despite it being carried inside branch_summary!
    await h.emit("agent_settled", { aborted: false }, ctx);
    await new Promise((r) => setTimeout(r, 40));
    expect(turnTagCalls).toBe(1);

    // Next turn grafts back to a0 -> since uGrafted was tagged settled (non-open) and its live sources are on branch,
    // preflight MUST hit 0ms fast_pass without invoking Jev!
    sm.append({ type: "message", message: { role: "user", content: "现在看下 create-vite" } } as any);
    const idxAfter = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const a0Ref = `L${idxAfter.lineById.get(a0.id)!}`;
    const args = { to: a0Ref, headline: "Shed middleware audit", payload: [{ ref: "current_user" }, { text: "Reading create-vite." }] };
    const bCall = sm.append({
      type: "message",
      message: { role: "assistant", content: [{ type: "toolCall", id: "tc-next", name: "acm_graft", arguments: args }] },
    } as any);
    const graftRes = await h.tools.get("acm_graft")!.execute("tc-next", args, undefined, undefined, ctx);
    expect(graftRes.isError).toBeFalsy();
    expect(preflightCalls).toBe(0);

    // Cleanup staged graft and test constraint surfacing + redaction invalidation on a grafted turn
    sm.entries.pop();
    sm.leafId = bCall.parentId;
    await h.emit("agent_settled", { aborted: true }, ctx);

    tagAsConstraint = true;
    // Edit uGrafted text via context_edit replacement -> invalidates prior clean tag fingerprint and forces re-tag
    sm.append({
      type: "context_edit",
      targetId: uGrafted.id,
      replacement: "做一下中间件审计，绝对不要修改 public 类型",
    } as any);
    // Re-tag via coordinator to verify constraint surfacing and context_edit(null) redaction on a grafted turn
    const coord = new AmbientJevCoordinator({ cacheDir: null });
    coord.scheduleTurnTagging({
      smKey: sm as object,
      sm,
      ctx,
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
      skipCurrentOpenTurn: true,
    });
    await new Promise((r) => setTimeout(r, 40));
    const idxReplaced = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const openBeforeHide = coord.computeActiveOpenItems(sm as object, sm.getSessionId(), false, idxReplaced, sm.getBranch());
    expect(openBeforeHide.some((i) => i.entryId === uGrafted.id && i.kind === "constraint")).toBe(true);

    // Hide uGrafted via context_edit(null) -> open item must vanish immediately
    sm.append({ type: "context_edit", targetId: uGrafted.id, replacement: null } as any);
    const idxHidden = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const openAfterHide = coord.computeActiveOpenItems(sm as object, sm.getSessionId(), false, idxHidden, sm.getBranch());
    expect(openAfterHide.some((i) => i.entryId === uGrafted.id)).toBe(false);
    expect(prevLeaf.id).toBeTruthy();
  });

  test("11. Call Site C departed-branch indexing ignores recovered pre-conclusion errors and carried next-turn user prompts while retaining unrecovered dead-end errors", async () => {
    const coord = new AmbientJevCoordinator({ cacheDir: null });
    const sm = createFakeSession("sess-departed-clean");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    sm.append({ type: "message", message: { role: "user", content: "锚点" } } as any);
    const anchor = sm.append({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的" }] } } as any);

    // Case A: Completed grafted turn with an early recovered tool error + trailing next-turn user prompt carried forward by graft + preflight rejection error
    const uDone = sm.append({ type: "message", message: { role: "user", content: "实现 transformStats 并跑通单测" } } as any);
    const idx0 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const uDoneLine = idx0.lineById.get(uDone.id)!;
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-init", name: "acm_graft", arguments: {} }] } } as any);
    sm.branchWithSummary(anchor.id, "Start transformStats", {
      kind: "acm_graft",
      headline: "Start transformStats",
      blocks: [{ kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: uDone.id, line: uDoneLine } }],
    });
    // Early tool error later recovered by a subsequent successful tool call
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-err1", name: "codemode", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-err1", toolName: "codemode", isError: true, content: [{ type: "text", text: "ERR_MODULE_NOT_FOUND before build" }] } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-fix1", name: "codemode", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-fix1", toolName: "codemode", isError: false, content: [{ type: "text", text: "build & tests passed" }] } } as any);
    // Final settled conclusion after fixing the error
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "transformStats 已全部实现并通过全部单测与 lint。" }] } } as any);
    // Next turn arrives, triggers preflight rejection error, then succeeds on graft carrying uNext
    const uNext = sm.append({ type: "message", message: { role: "user", content: "顺手帮我看下 optimizer/scan.ts" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-rej", name: "acm_graft", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-rej", toolName: "acm_graft", isError: true, content: [{ type: "text", text: "acm_graft refused (DROPPED_OPEN_USER_THREAD)" }] } } as any);
    const tipA = sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-ok", name: "acm_graft", arguments: {} }] } } as any);

    const idxA = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const uNextRef = `L${idxA.lineById.get(uNext.id)!}`;

    let capturedA: any = null;
    const makeCtx = (onState: (s: any) => void): any => ({
      sessionManager: sm,
      model: { contextWindow: 200_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          onState(req.state);
          return {
            stopReason: "stop",
            answers: {
              branch_status: { type: "choice", choice: "completed", probabilities: { completed: 0.92 } },
              has_uncarried_open_ask: { type: "bool", probability: 0.05 },
              has_unfinished_ask: { type: "bool", probability: 0.05 },
            },
          };
        },
      },
    });

    coord.scheduleDepartedBranchIndexing({
      smKey: sm as object,
      sm,
      ctx: makeCtx((s) => { capturedA = s; }),
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      departedTipId: tipA.id,
      forkAncestorId: anchor.id,
      headline: "Completed transformStats",
      graftCarriedSummary: "Starting optimizer scan",
      graftCarriedUserRefs: [{ ref: uNextRef, preview: "顺手帮我看下 optimizer/scan.ts" }],
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(capturedA).toBeTruthy();
    expect(capturedA.errors).toBeUndefined();
    expect(capturedA.user_asks).toEqual(["实现 transformStats 并跑通单测"]);
    expect(capturedA.last_conclusion).toContain("已全部实现并通过全部单测");

    // Case B: Unrecovered dead-end branch with no settled reply MUST still forward its errors
    sm.leafId = anchor.id;
    sm.append({ type: "message", message: { role: "user", content: "试试方案 X" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-dead", name: "codemode", arguments: {} }] } } as any);
    const tipB = sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-dead", toolName: "codemode", isError: true, content: [{ type: "text", text: "FATAL_BUILD_FAILURE" }] } } as any);

    let capturedB: any = null;
    coord.scheduleDepartedBranchIndexing({
      smKey: sm as object,
      sm,
      ctx: makeCtx((s) => { capturedB = s; }),
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      departedTipId: tipB.id,
      forkAncestorId: anchor.id,
      headline: "Abandoned approach X",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(capturedB?.errors?.[0]).toContain("FATAL_BUILD_FAILURE");
  });

  test("12. Call Site A clears recovered tool errors & widens reply budget; Call Site B recovers chained-graft replies, trusts settled carried tags, and enforces 0.80 preflight threshold", async () => {
    const sm = createFakeSession("sess-jev-hardening");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    const u0 = sm.append({ type: "message", message: { role: "user", content: "你好" } } as any);
    const a0 = sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "你好呀" }] } } as any);

    // Turn 1: transient tool error recovered by subsequent non-graft tool success, with a 2,400-char reply
    const u1 = sm.append({ type: "message", message: { role: "user", content: "请完整实现 CSS HMR 诊断并跑通四项检查" } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-err", name: "codemode", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-err", toolName: "codemode", isError: true, content: [{ type: "text", text: "EDIT_NO_MATCH" }] } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "tc-ok", name: "codemode", arguments: {} }] } } as any);
    sm.append({ type: "message", message: { role: "toolResult", toolCallId: "tc-ok", toolName: "codemode", isError: false, content: [{ type: "text", text: "all 4 checks green" }] } } as any);
    const longMiddle = "MIDDLE_MARKER_SECTION_2 " + "detail ".repeat(220);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: `HEAD_START ${longMiddle} TAIL_END_ALL_GREEN` }],
      },
    } as any);

    const coord = new AmbientJevCoordinator({ enabled: true, cacheDir: null });
    let capturedTagState: any = null;
    const makeCtx = (classifyImpl: (req: any) => any): any => ({
      sessionManager: sm,
      model: { contextWindow: 400_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => ({ stopReason: "stop", answers: classifyImpl(req) }),
      },
    });

    // Tag Turn 1 via Call Site A: recovered error must clear to 0 unresolved errors, and 2.4k reply stays unclipped
    coord.scheduleTurnTagging({
      smKey: sm as object,
      sm,
      ctx: makeCtx((req) => {
        capturedTagState = req.state;
        return {
          pivots_from_prev_turn: { type: "bool", probability: 0.2 },
          turn_outcome: { type: "choice", choice: "completed", probabilities: { completed: 0.95, partial_ongoing: 0.03, dead_end: 0.01, chat_or_ack: 0.01 } },
          defers_future_topic: { type: "bool", probability: 0.05 },
          leaves_unaddressed_ask: { type: "bool", probability: 0.1 },
          sets_standing_constraint: { type: "bool", probability: 0.1 },
        };
      }),
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
    });
    await coord.waitForIdle(sm as object);

    expect(capturedTagState.turn_effects).toContain("0 unresolved errors");
    expect(capturedTagState.turn_assistant_reply).toContain("MIDDLE_MARKER_SECTION_2");
    expect(capturedTagState.turn_assistant_reply).toContain("TAIL_END_ALL_GREEN");

    // Chained grafts: s1 carries u1 onto a0; then Turn 2 (u2) runs on s1, produces reply r2, and s2 re-anchors on s1 (departing r2)!
    const idx1 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u1Line = idx1.lineById.get(u1.id)!;
    const s1Id = sm.branchWithSummary(a0.id, "Carried u1", {
      kind: "acm_graft",
      headline: "Turn 1 carried",
      blocks: [
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: u1.id, line: u1Line } },
        { kind: "synthesis", text: "Completed CSS HMR diagnostics." },
      ],
    });
    const u2 = sm.append({ type: "message", message: { role: "user", content: "审查 8 个核心文件并修掉问题" } } as any);
    const idx2 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u2Line = idx2.lineById.get(u2.id)!;
    const s2Id = sm.branchWithSummary(s1Id, "Carried u2", {
      kind: "acm_graft",
      headline: "Start u2",
      blocks: [
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: u2.id, line: u2Line } },
        { kind: "synthesis", text: "Starting 8-file audit." },
      ],
    });
    sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "SETTLED_REPLY_FOR_U2_AUDIT" }] },
    } as any);
    // Turn 3 re-anchors onto s2 (departing SETTLED_REPLY_FOR_U2_AUDIT onto s3.fromId!)
    const u3 = sm.append({ type: "message", message: { role: "user", content: "继续审查 SSR 单测" } } as any);
    const idx3 = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const u3Line = idx3.lineById.get(u3.id)!;
    sm.branchWithSummary(s2Id, "Carried u3", {
      kind: "acm_graft",
      headline: "Start u3 after u2 completed",
      blocks: [
        { kind: "verbatim", ref: { sessionId: sm.getSessionId(), entryId: u3.id, line: u3Line } },
        { kind: "synthesis", text: "Completed u2 audit; starting u3." },
      ],
    });

    // Now preflight a graft back to a0:
    // - u1 is graft-carried and already cleanly tagged completed -> MUST be skipped from candidates!
    // - u2 is untagged and its reply lives on s3.fromId -> MUST recover SETTLED_REPLY_FOR_U2_AUDIT (not "(no assistant reply yet)")!
    // - Borderline 0.77 (< 0.80) MUST allow; 0.85 (>= 0.80) MUST block!
    const idxNow = buildSessionIndex(sm.getEntries(), sm.getSessionId(), sm.getBranch());
    const a0Ref = `L${idxNow.lineById.get(a0.id)!}`;
    const u1Ref = `L${idxNow.lineById.get(u1.id)!}`;
    const u2Ref = `L${idxNow.lineById.get(u2.id)!}`;
    const prep = prepareGraft(idxNow, sm.getBranch(), a0Ref, "Trim to a0", [{ ref: "current_user" }, { text: "Proceeding with SSR audit." }]);
    expect(prep.ok).toBe(true);
    if (!prep.ok) throw new Error(prep.message);

    let preflightState: any = null;
    const resBorderline = await coord.evaluateGraftPreflight({
      smKey: sm as object,
      ctx: makeCtx((req) => {
        preflightState = req.state;
        return {
          dropped_has_open_obligation: { type: "bool", probability: 0.77 },
          payload_covers_dropped: { type: "bool", probability: 0.15 },
        };
      }),
      sessionId: sm.getSessionId(),
      persisted: false,
      index: idxNow,
      activeBranch: sm.getBranch(),
      prepared: prep.prepared,
      targetKind: "ancestor",
      forceRoot: false,
      pastRedline: false,
      eligibleAnchors: [],
      disableTelemetry: false,
    });
    expect(resBorderline.allowed).toBe(true);
    expect(preflightState.dropped_user_turns[u1Ref]).toBeUndefined();
    expect(preflightState.dropped_user_turns[u2Ref]?.assistant_reply_end).toContain("SETTLED_REPLY_FOR_U2_AUDIT");

    const resHardBlock = await coord.evaluateGraftPreflight({
      smKey: sm as object,
      ctx: makeCtx(() => ({
        dropped_has_open_obligation: { type: "bool", probability: 0.85 },
        payload_covers_dropped: { type: "bool", probability: 0.15 },
      })),
      sessionId: sm.getSessionId(),
      persisted: false,
      index: idxNow,
      activeBranch: sm.getBranch(),
      prepared: prep.prepared,
      targetKind: "ancestor",
      forceRoot: false,
      pastRedline: false,
      eligibleAnchors: [],
      disableTelemetry: false,
    });
    expect(resHardBlock.allowed).toBe(false);
    expect(resHardBlock.code).toBe("DROPPED_OPEN_USER_THREAD");

    expect(u0.id).toBeTruthy();
  });

  test("13. Adaptive budget ladder preserves <skill> tail constraints and steps down oversized Call Site C payloads under 27k tokens", async () => {
    const sm = createFakeSession("sess-adaptive-ladder");
    const coord = new AmbientJevCoordinator({ enabled: true, timeoutMs: 3000 });
    const makeCtx = (fn: (req: { state: any; questions: any }) => Record<string, any>): any => ({
      model: { contextWindow: 400_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: { state: any; questions: any }) => ({
          stopReason: "stop",
          model: "jev-latest",
          answers: fn(req),
        }),
      },
    });

    // 1. Long <skill> user prompt (14k chars) with standing rule at tail + 9k assistant reply
    const skillPrompt = `<skill name="demo">${"SKILL_BODY_".repeat(1200)}</skill>\nTAIL_STANDING_RULE_NEVER_PUSH`;
    const longReply = `OPENING_REPORT ${"MIDDLE_DETAIL_".repeat(600)} CLOSING_VERDICT`;
    sm.append({ type: "message", message: { role: "user", content: skillPrompt } } as any);
    sm.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: longReply }] } } as any);

    let capturedTagState: any = null;
    coord.scheduleTurnTagging({
      smKey: sm as object,
      sm,
      ctx: makeCtx((req) => {
        capturedTagState = req.state;
        return {
          turn_outcome: { type: "choice", choice: "completed", probabilities: { completed: 0.95 }, confidence: 0.95 },
          defers_future_topic: { type: "bool", probability: 0.05 },
          leaves_unaddressed_ask: { type: "bool", probability: 0.05 },
          sets_standing_constraint: { type: "bool", probability: 0.96 },
        };
      }),
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      activeBranch: sm.getBranch(),
    });
    await coord.waitForIdle(sm as object);
    expect(capturedTagState).not.toBeNull();
    expect(capturedTagState.turn_user_ask).toContain("TAIL_STANDING_RULE_NEVER_PUSH");
    expect(capturedTagState.turn_assistant_reply).toContain("OPENING_REPORT");
    expect(capturedTagState.turn_assistant_reply).toContain("MIDDLE_DETAIL_");
    expect(capturedTagState.turn_assistant_reply).toContain("CLOSING_VERDICT");

    // 2. Oversized Call Site C: 10 heavy CJK dropped turns + 10k synthesis would overflow 27k at T2/T1
    //    and MUST step down cleanly rather than bailing out with preflight_exceeded_token_budget.
    const smBig = createFakeSession("sess-preflight-stepdown");
    const rootU = smBig.append({ type: "message", message: { role: "user", content: "Root topic" } } as any);
    const rootA = smBig.append({ type: "message", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Root done" }] } } as any);
    for (let i = 0; i < 10; i++) {
      smBig.append({
        type: "message",
        message: { role: "user", content: `第${i + 1}轮请求：${"检查长配置和边界细节。".repeat(160)}` },
      } as any);
      smBig.append({
        type: "message",
        message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `第${i + 1}轮结论：${"逐项核对源码与单测全部通过。".repeat(380)}` }] },
      } as any);
    }
    const idxBig = buildSessionIndex(smBig.getEntries(), smBig.getSessionId(), smBig.getBranch());
    const rootARef = `L${idxBig.lineById.get(rootA.id)!}`;
    const bigSynth = `长交接摘要：${"已完成全部前序子任务并核对无遗漏。".repeat(450)}`;
    const prepBig = prepareGraft(idxBig, smBig.getBranch(), rootARef, "Step-down test", [{ text: bigSynth }]);
    expect(prepBig.ok).toBe(true);
    if (!prepBig.ok) throw new Error(prepBig.message);

    let preflightCalled = false;
    const preBig = await coord.evaluateGraftPreflight({
      smKey: smBig as object,
      ctx: makeCtx((req) => {
        preflightCalled = true;
        expect(JSON.stringify(req.state).length).toBeLessThanOrEqual(72_000);
        return {
          dropped_has_open_obligation: { type: "bool", probability: 0.1 },
          payload_covers_dropped: { type: "bool", probability: 0.9 },
        };
      }),
      sessionId: smBig.getSessionId(),
      persisted: false,
      index: idxBig,
      activeBranch: smBig.getBranch(),
      prepared: prepBig.prepared,
      targetKind: "ancestor",
      forceRoot: false,
      pastRedline: false,
      eligibleAnchors: [],
      disableTelemetry: false,
    });
    expect(preflightCalled).toBe(true);
    expect(preBig.allowed).toBe(true);
    expect(preBig.diagnostics.outcome).toBe("allowed");
    expect(preBig.diagnostics.estJevTokens!).toBeLessThanOrEqual(27_000);
    expect(rootU.id).toBeTruthy();
  });

  test("R2 INC1 & INC2: hidden auto-retry entry in carried sourceEntryIds still fast-passes, and redacted terminal reply anchor blocks subsequent custom run bleed across re-anchor recursion", async () => {
    const coord = new AmbientJevCoordinator({ enabled: true, cacheDir: null });
    const makeCtx = (fn: (req: { state: any; questions: any }) => Record<string, any>): any => ({
      model: { contextWindow: 400_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: { state: any; questions: any }) => ({
          stopReason: "stop",
          model: "jev-latest",
          answers: fn(req),
        }),
      },
    });

    // INC1: hidden auto-retry failed assistant entry stays in editFingerprint but does not block carried source verification
    const sm1 = createFakeSession("sess-r2-inc1");
    const u1 = sm1.append({ type: "message", message: { role: "user", content: "Generate migration script." } } as any);
    const a1Fail = sm1.append({
      type: "message",
      message: { role: "assistant", stopReason: "error", content: [{ type: "text", text: "stream interrupted" }] },
    } as any);
    sm1.append({ type: "context_edit", targetId: a1Fail.id, replacement: null } as any);
    const a1Ok = sm1.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Migration script completed." }] },
    } as any);

    coord.scheduleTurnTagging({
      smKey: sm1 as object,
      sm: sm1,
      ctx: makeCtx(() => ({
        turn_outcome: { type: "choice", choice: "completed", probabilities: { completed: 0.96, partial_ongoing: 0.02, failed_or_blocked: 0.01, chat_or_ack: 0.01 }, confidence: 0.96 },
        pivots_from_prev: { type: "bool", probability: 0.05 },
        opens_unresolved_ask: { type: "bool", probability: 0.02 },
        opens_deferred_topic: { type: "bool", probability: 0.02 },
        opens_standing_constraint: { type: "bool", probability: 0.02 },
      })),
      sessionId: sm1.getSessionId(),
      persisted: false,
      allEntries: sm1.getEntries(),
      activeBranch: sm1.getBranch(),
    });
    await coord.waitForIdle(sm1 as object);

    // Graft to root carrying u1 verbatim (fromId = a1Ok.id), then switch topic dropping u1 -> must fast_pass
    const idxBeforeCarry = buildSessionIndex(sm1.getEntries(), sm1.getSessionId(), sm1.getBranch());
    const u1Ref = `L${idxBeforeCarry.lineById.get(u1.id)!}`;
    sm1.branchWithSummary(null, "Carried u1", {
      kind: "acm_graft",
      version: 1,
      headline: "carry-u1",
      blocks: [{ kind: "verbatim", ref: { sessionId: sm1.getSessionId(), entryId: u1.id, line: idxBeforeCarry.lineById.get(u1.id)! } }],
      origin: { sessionId: sm1.getSessionId(), entryId: a1Ok.id, line: idxBeforeCarry.lineById.get(a1Ok.id)! },
    });
    sm1.append({ type: "message", message: { role: "user", content: "Switch to completely unrelated topic." } } as any);

    const idxInc1 = buildSessionIndex(sm1.getEntries(), sm1.getSessionId(), sm1.getBranch());
    const prepInc1 = prepareGraft(idxInc1, sm1.getBranch(), "root", "unrelated", [{ ref: "current_user" }, { text: "Start fresh." }]);
    expect(prepInc1.ok).toBe(true);
    if (!prepInc1.ok) throw new Error(prepInc1.message);

    let inc1Called = false;
    const preInc1 = await coord.evaluateGraftPreflight({
      smKey: sm1 as object,
      ctx: makeCtx(() => {
        inc1Called = true;
        return { dropped_has_open_obligation: { type: "bool", probability: 0.9 }, payload_covers_dropped: { type: "bool", probability: 0.1 } };
      }),
      sessionId: sm1.getSessionId(),
      persisted: false,
      index: idxInc1,
      activeBranch: sm1.getBranch(),
      prepared: prepInc1.prepared,
      targetKind: "root",
      forceRoot: true,
      pastRedline: false,
      eligibleAnchors: [],
      disableTelemetry: false,
    });
    expect(inc1Called).toBe(false);
    expect(preInc1.allowed).toBe(true);
    expect(preInc1.diagnostics.outcome).toBe("fast_pass");
    expect(u1Ref).toBeTruthy();

    // INC2: legacy session (no acm_custom_run_start marker) where an independent custom_message ran after a human
    // terminal reply, a later graft re-anchored on that terminal reply, and the terminal reply was subsequently redacted
    const sm2 = createFakeSession("sess-r2-inc2");
    const u2 = sm2.append({ type: "message", message: { role: "user", content: "Deploy checklist status?" } } as any);
    const a2Term = sm2.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "HUMAN_TERMINAL_AT_ANCHOR" }] },
    } as any);
    sm2.append({
      type: "custom_message",
      customType: "nightly_job",
      content: "Nightly audit tick",
      display: false,
    } as any);
    const a2Bg = sm2.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "UNRELATED_NIGHTLY_AFTER_HUMAN_STOP" }] },
    } as any);

    // Re-anchor graft on a2Term (parentId = a2Term.id, fromId = a2Bg.id), then redact a2Term
    sm2.branchWithSummary(a2Term.id, "Re-anchored on terminal reply", {
      kind: "acm_graft",
      version: 1,
      headline: "reanchor-terminal",
      blocks: [{ kind: "synthesis", text: "Continue cleanly." }],
      origin: { sessionId: sm2.getSessionId(), entryId: a2Bg.id, line: 5 },
    });
    sm2.append({ type: "context_edit", targetId: a2Term.id, replacement: null } as any);
    sm2.append({ type: "message", message: { role: "user", content: "Drop old checklist turn." } } as any);

    const idxInc2 = buildSessionIndex(sm2.getEntries(), sm2.getSessionId(), sm2.getBranch());
    const u2Ref = `L${idxInc2.lineById.get(u2.id)!}`;
    const prepInc2 = prepareGraft(idxInc2, sm2.getBranch(), "root", "drop-u2", [{ text: "New task." }]);
    expect(prepInc2.ok).toBe(true);
    if (!prepInc2.ok) throw new Error(prepInc2.message);

    let capturedReplyEnd: string | undefined;
    await coord.evaluateGraftPreflight({
      smKey: sm2 as object,
      ctx: makeCtx((req) => {
        const dropped = (req.state as { dropped_user_turns?: Record<string, { assistant_reply_end?: string }> }).dropped_user_turns;
        capturedReplyEnd = dropped?.[u2Ref]?.assistant_reply_end;
        return { dropped_has_open_obligation: { type: "bool", probability: 0.1 }, payload_covers_dropped: { type: "bool", probability: 0.9 } };
      }),
      sessionId: sm2.getSessionId(),
      persisted: false,
      index: idxInc2,
      activeBranch: sm2.getBranch(),
      prepared: prepInc2.prepared,
      targetKind: "root",
      forceRoot: true,
      pastRedline: false,
      eligibleAnchors: [],
      disableTelemetry: false,
    });
    expect(capturedReplyEnd).toBe("(no assistant reply yet)");
  });

  test("Call Site C departed-branch indexing retains unresolved errors after unrelated tool successes and clears only exact subsequent retries", async () => {
    const coord = new AmbientJevCoordinator({ cacheDir: null });
    const sm = createFakeSession("sess-departed-unrelated-read");
    sm.append({ type: "model_change", provider: "p", modelId: "m" } as any);
    sm.append({ type: "message", message: { role: "user", content: "Anchor turn" } } as any);
    const anchor = sm.append({
      type: "message",
      message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Ready." }] },
    } as any);

    const makeCtx = (onState: (s: any) => void): any => ({
      sessionManager: sm,
      model: { contextWindow: 200_000 },
      modelRegistry: {
        findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
        classify: async (_m: any, req: any) => {
          onState(req.state);
          return {
            stopReason: "stop",
            answers: {
              branch_status: { type: "choice", choice: "dead_end", probabilities: { dead_end: 0.9 } },
              has_uncarried_open_ask: { type: "bool", probability: 0.8 },
              has_unfinished_ask: { type: "bool", probability: 0.8 },
            },
          };
        },
      },
    });

    // Case 1 (G3-1): ENOENT on release-manifest.txt followed by an unrelated successful read(README.md) must retain the ENOENT.
    sm.append({ type: "message", message: { role: "user", content: "Read the release manifest and verify its checksums." } } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-manifest-miss", name: "read", arguments: { path: "release-manifest.txt" } }],
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-manifest-miss",
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "ENOENT: no such file or directory, access 'release-manifest.txt'" }],
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-readme-ok", name: "read", arguments: { path: "README.md" } }],
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-readme-ok",
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: "Release notes only, no checksums." }],
      },
    } as any);
    const tipUnrelated = sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "I could not verify the checksums: the release manifest is missing." }],
      },
    } as any);

    let capturedUnrelated: any = null;
    coord.scheduleDepartedBranchIndexing({
      smKey: sm as object,
      sm,
      ctx: makeCtx((s) => { capturedUnrelated = s; }),
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      departedTipId: tipUnrelated.id,
      forkAncestorId: anchor.id,
      headline: "Manifest check failed",
    });
    await coord.waitForIdle(sm as object);

    expect(capturedUnrelated?.errors).toHaveLength(1);
    expect(capturedUnrelated?.errors?.[0]).toContain("release-manifest.txt");

    // Case 2: Selective exact retry clears only the retried op, while same-batch siblings and unretried errors stay.
    sm.leafId = anchor.id;
    sm.append({ type: "message", message: { role: "user", content: "Load config and required note." } } as any);
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "tc-note-err", name: "read", arguments: { path: "required-note.txt" } },
          { type: "toolCall", id: "tc-cfg-err", name: "read", arguments: { path: "config.json" } },
          { type: "toolCall", id: "tc-same-batch-dup", name: "read", arguments: { path: "required-note.txt" } },
        ],
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-note-err",
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "ENOENT: required-note.txt" }],
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-cfg-err",
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "EACCES: config.json" }],
      },
    } as any);
    // Same-batch success must NOT clear tc-note-err
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-same-batch-dup",
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: "stale sibling" }],
      },
    } as any);
    // Subsequent-batch exact retry of config.json clears only config.json
    sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "tc-cfg-ok", name: "read", arguments: { path: "config.json" } }],
      },
    } as any);
    sm.append({
      type: "message",
      message: {
        role: "toolResult",
        toolCallId: "tc-cfg-ok",
        toolName: "read",
        isError: false,
        content: [{ type: "text", text: '{"ok":true}' }],
      },
    } as any);
    const tipSelective = sm.append({
      type: "message",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: "Loaded config.json, but required-note.txt is still missing." }],
      },
    } as any);

    let capturedSelective: any = null;
    coord.scheduleDepartedBranchIndexing({
      smKey: sm as object,
      sm,
      ctx: makeCtx((s) => { capturedSelective = s; }),
      sessionId: sm.getSessionId(),
      persisted: false,
      allEntries: sm.getEntries(),
      departedTipId: tipSelective.id,
      forkAncestorId: anchor.id,
      headline: "Selective retry",
    });
    await coord.waitForIdle(sm as object);

    expect(capturedSelective?.errors).toHaveLength(1);
    expect(capturedSelective?.errors?.[0]).toContain("required-note.txt");
  });

});
