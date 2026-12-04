import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { createPiCodemodeExtension } from "../../pi-codemode/src/index.ts";
import {
  ACM_CODEMODE_TOOL_ADAPTERS,
  buildLabelMaps,
  buildPreservedStack,
  createAcmExtension,
  normalizeAcmContext,
  renderTimelineView,
  resolveTarget,
} from "../src/index.ts";

async function runSession(opts: {
  extensionFactories: ExtensionFactory[];
  turns: string[];
  responses: Array<(ctx: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>>;
  onSession?: (session: Awaited<ReturnType<typeof createAgentSession>>["session"], sm: SessionManager) => Promise<void> | void;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-context-v4-"));
  const agentDir = join(cwd, "agent");
  writeFileSync(join(cwd, "noise.txt"), "RED_HERRING_LINE\n".repeat(300), "utf8");
  const seenContexts: TranscriptContext[] = [];
  let capturedSystemPrompt = "";
  const spyExt: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", (ev) => { capturedSystemPrompt = ev.systemPrompt; });
  };
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 200_000 }] });
  faux.setResponses(
    opts.responses.map((fn) => (ctx: TranscriptContext) => {
      seenContexts.push(ctx);
      return fn(ctx);
    }),
  );

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [...opts.extensionFactories, spyExt],
  });
  await resourceLoader.reload();

  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
  modelRuntime.registerNativeProvider(faux.provider);
  (modelRuntime as unknown as { hasConfiguredAuth: () => boolean }).hasConfiguredAuth = () => true;
  const sm = SessionManager.inMemory(join(cwd, "session.jsonl"));
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: faux.models[0]!,
    modelRuntime,
    sessionManager: sm,
    settingsManager,
    resourceLoader,
  });

  try {
    if (opts.onSession) {
      await opts.onSession(session, sm);
    } else {
      for (const turn of opts.turns) {
        await session.prompt(turn);
        await session.waitForIdle();
      }
    }
    const activeTools = session.agent.state.tools.map((t) => ({ name: t.name, description: t.description }));
    return { seenContexts, activeTools, capturedSystemPrompt, branch: sm.getBranch(), entries: sm.getEntries(), sm };
  } finally {
    session.dispose();
    (faux as { unregister?: () => void }).unregister?.();
    rmSync(cwd, { recursive: true, force: true });
  }
}

function makeCmExt(): ExtensionFactory {
  return createPiCodemodeExtension({
    settings: {
      codemode: {
        snapshots: "off",
        toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS],
      },
    },
  }) as unknown as ExtensionFactory;
}

test("normalizeAcmContext enforces strict adjacent toolCall<->toolResult batches (B1/A1 regression)", () => {
  const mkAsst = (id: string, ts: number) => ({
    role: "assistant" as const,
    content: [
      { type: "text" as const, text: "working" },
      { type: "toolCall" as const, id, name: "read", arguments: {} },
    ],
    api: "faux" as const,
    provider: "faux",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse" as const,
    timestamp: ts,
  });
  const mkRes = (id: string, ts: number) => ({
    role: "toolResult" as const,
    toolCallId: id,
    toolName: "read",
    content: [{ type: "text" as const, text: `res-${id}` }],
    isError: false,
    timestamp: ts,
  });

  // Case 1: result before call + intervening user message between call and result
  const repaired = normalizeAcmContext(
    [
      { role: "system", content: "drop" } as never,
      mkRes("early", 1),
      { role: "user", content: "u1", timestamp: 2 },
      mkAsst("early", 3),
      mkAsst("split", 4),
      { role: "user", content: "intervening", timestamp: 5 },
      mkRes("split", 6),
      mkAsst("good", 7),
      mkRes("good", 8),
      mkRes("good", 9),
    ],
    [],
  );
  // Early and split calls have no immediately adjacent toolResult so their toolCalls are stripped (text kept); only "good" stays paired once
  expect(repaired.map((m) => m.role)).toEqual(["user", "assistant", "assistant", "user", "assistant", "toolResult"]);
  const goodAsst = repaired[4]!;
  expect(goodAsst.role === "assistant" && Array.isArray(goodAsst.content) ? goodAsst.content.filter((b) => b.type === "toolCall").length : 0).toBe(1);
  const splitAsst = repaired[2]!;
  expect(splitAsst.role === "assistant" && Array.isArray(splitAsst.content) ? splitAsst.content.filter((b) => b.type === "toolCall").length : 0).toBe(0);
});

test("resolveTarget snaps ID/label/quote past toolCall batch even with interleaved metadata, and reads custom_message (B3/A5/B4/B12)", () => {
  const sm = SessionManager.inMemory("/tmp/snap-test.jsonl");
  sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
  const asstId = sm.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: { description: "Run check alpha" } }],
    api: "faux",
    provider: "faux",
    model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: 2,
  });
  sm.appendCustomEntry("token-stats", { tokens: 10 }); // interleaved non-message metadata!
  const resId = sm.appendMessage({
    role: "toolResult",
    toolCallId: "c1",
    toolName: "codemode",
    content: [{ type: "text", text: "ok" }],
    isError: false,
    timestamp: 3,
  });
  const cmId = sm.appendCustomMessageEntry("pi-codemode:job-done", "Build task completed in 21 seconds", true);
  sm.appendLabelChange(asstId, "step-1");
  sm.appendMessage({ role: "user", content: "next", timestamp: 4 });

  const entries = sm.getEntries();
  const branch = sm.getBranch();
  const tree = sm.getTree();
  const labels = buildLabelMaps(entries);

  // All 3 addressing modes (quote, ID, label) hitting toolCall assistant snap past custom metadata to resId!
  const byQuote = resolveTarget({ entries, branch, tree, labelMaps: labels, targetRaw: "Run check alpha" });
  const byId = resolveTarget({ entries, branch, tree, labelMaps: labels, targetRaw: asstId });
  const byLabel = resolveTarget({ entries, branch, tree, labelMaps: labels, targetRaw: "step-1" });
  expect(byQuote.ok && byQuote.targetId).toBe(resId);
  expect(byId.ok && byId.targetId).toBe(resId);
  expect(byLabel.ok && byLabel.targetId).toBe(resId);

  // custom_message is both quote-addressable and readable in timeline view=node!
  const byCustomQuote = resolveTarget({ entries, branch, tree, labelMaps: labels, targetRaw: "Build task completed" });
  expect(byCustomQuote.ok && byCustomQuote.targetId).toBe(cmId);
  const nodeView = renderTimelineView(branch, entries, tree, labels, sm.getLeafId(), { view: "node", target: cmId });
  expect(nodeView.text).toContain("Build task completed in 21 seconds");
});

test("codemode-wrapped acm_timeline repeated search has zero self-pollution (B11/A11 regression)", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Remember token UNIQUE_NEEDLE_7741 and search for it twice."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_timeline({ view: "search", query: "UNIQUE_NEEDLE_7741" });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_timeline({ view: "search", query: "UNIQUE_NEEDLE_7741" });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Searched twice."),
    ],
  });

  const secondSearchRes = JSON.stringify(res.seenContexts[2]!.messages[res.seenContexts[2]!.messages.length - 1]);
  expect(secondSearchRes).toContain("Matches (1,");
  expect(secondSearchRes).not.toContain("Matches (2,");
});

test("explicit backupCurrentHeadAs collision is rejected cleanly instead of silently dropping return ticket (B8/A3 regression)", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Turn 1.", "Turn 2."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_travel({ target: "turn", backupCurrentHeadAs: "dup-ticket", summary: "First fold." });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Turn 1 done."),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_travel({ target: "turn", backupCurrentHeadAs: "dup-ticket", summary: "Second fold reusing name." });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Turn 2 saw collision error."),
    ],
  });

  const collisionReceipt = JSON.stringify(res.seenContexts[3]!.messages);
  expect(collisionReceipt).toContain("already used by another timeline");
  // Only 1 branch_summary committed (the colliding second travel was cleanly refused!)
  expect(res.entries.filter((e) => e.type === "branch_summary").length).toBe(1);
});

test("buildPreservedStack removes exact restored timeline on 'back' even after native /tree nav and ignores deferredFold (B10/A7)", () => {
  const sm = SessionManager.inMemory("/tmp/stack-test.jsonl");
  const u1 = sm.appendMessage({ role: "user", content: "u1", timestamp: 1 });
  const a1 = sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "A" }], api: "faux", provider: "faux", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 });
  sm.appendLabelChange(a1, "ticket-A");
  sm.branchWithSummary(u1, "<!-- PI-CONTEXT:ACM-IDEAL-CONTINUATION:v1 -->\nfold A", { kind: "acm_travel", targetMode: "turn", backupCurrentHeadAs: "ticket-A" }, true);
  const b1 = sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "B" }], api: "faux", provider: "faux", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 3 });
  sm.appendLabelChange(b1, "ticket-B");
  sm.branchWithSummary(u1, "<!-- PI-CONTEXT:ACM-IDEAL-CONTINUATION:v1 -->\nfold B", { kind: "acm_travel", targetMode: "turn", backupCurrentHeadAs: "ticket-B" }, true);
  // Simulate native navigate to B, then back-restore to A
  sm.branch(b1);
  sm.branchWithSummary(a1, "<!-- PI-CONTEXT:ACM-IDEAL-CONTINUATION:v1 -->\nback to A", { kind: "acm_travel", targetMode: "back", target: "ticket-A", targetId: a1, backupCurrentHeadAs: "ticket-B" }, true);
  // Also simulate a deferredFold (acm_fold_after) which must NOT clobber the back stack
  const c1 = sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "C" }], api: "faux", provider: "faux", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 4 });
  sm.appendLabelChange(c1, "routine-deferred");
  sm.branchWithSummary(u1, "<!-- PI-CONTEXT:ACM-IDEAL-CONTINUATION:v1 -->\nroutine", { kind: "acm_travel", targetMode: "turn", deferredFold: true, backupCurrentHeadAs: "routine-deferred" }, true);

  const entries = sm.getEntries();
  const labels = buildLabelMaps(entries);
  const activeIds = new Set(sm.getBranch().map((e) => e.id));
  const stack = buildPreservedStack(entries, labels, activeIds);
  // ticket-A was consumed by back, routine-deferred was skipped, ticket-B remains intact!
  expect(stack.map((x) => x.name)).toEqual(["ticket-B"]);
});

test("Move 37 acm_fold_after defaults target='turn', commits past trailing metadata, and disarms on error or steer (A8/INC2/A9/B6)", async () => {
  // 1) Omitting target defaults to "turn" and survives trailing metadata
  const metadataWriter: ExtensionFactory = (pi) => {
    pi.on("agent_end", (_ev, ctx) => {
      const sm = ctx.sessionManager as unknown as { appendCustomEntry?: (t: string, d: unknown) => void; appendSessionInfo?: (n: string) => void };
      sm.appendCustomEntry?.("token-stats", { tokens: 123 });
      sm.appendSessionInfo?.("Auto-named");
    });
  };
  const res1 = await runSession({
    extensionFactories: [metadataWriter, createAcmExtension(), makeCmExt()],
    turns: ["Inspect noise and omit target in acm_fold_after.", "Next turn."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `const t = await read("noise.txt");\nawait acm_fold_after({ summary: "Default target=turn worked." });\nreturn { len: t.length };`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Final reply kept."),
      () => fauxAssistantMessage("Turn 2 sees folded summary."),
    ],
  });
  const t2Json = JSON.stringify(res1.seenContexts[2]!.messages);
  expect(t2Json).toContain("Default target=turn worked.");
  expect(t2Json).toContain("Final reply kept.");
  expect(t2Json).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");

  // 2) Same-cell error after arming disarms acm_fold_after (A9)
  const resErr = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Arm then throw inside same cell.", "Check turn 2."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `await acm_fold_after({ summary: "STALE_PRE_ERROR_SUMMARY" });\nawait read("does-not-exist-404.txt");`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Recovered from error."),
      () => fauxAssistantMessage("Turn 2."),
    ],
  });
  expect(resErr.entries.some((e) => e.type === "branch_summary")).toBe(false);
  expect(JSON.stringify(resErr.seenContexts[2]!.messages)).not.toContain("[ACM CONTINUATION]");
  expect(JSON.stringify(resErr.seenContexts[2]!.messages)).toContain("File not found: does-not-exist-404.txt");

  // 3) Queued follow-up user message after arming disarms acm_fold_after so new user constraint isn't folded away (B6)
  const resFollow = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: [],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `await acm_fold_after({ summary: "STALE_BEFORE_FOLLOWUP" }); return "ok";` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("First answer."),
      () => fauxAssistantMessage("Revised answer honoring NEW_SPOKEN_RULE_55."),
      () => fauxAssistantMessage("Turn 2 confirmed."),
    ],
    async onSession(session) {
      await session.followUp("NEW_SPOKEN_RULE_55: also keep this constraint.");
      await session.prompt("Start work.");
      await session.waitForIdle();
      await session.prompt("Confirm rule survived.");
      await session.waitForIdle();
    },
  });
  expect(resFollow.entries.some((e) => e.type === "branch_summary")).toBe(false);
  expect(JSON.stringify(resFollow.seenContexts[3]!.messages)).toContain("NEW_SPOKEN_RULE_55");
});

test("purple-line target='back' pops suspended timeline with grafted insight & supports optional summary", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Fix bug-1, suspend for side check, leap back via target='back'."],
    responses: [
      () => fauxAssistantMessage([
        { type: "text", text: "Deep bug-1 context: BUG1_MEMORY_42." },
        fauxToolCall("codemode", { description: "Analyze bug-1", code: `return { bug1: "almost-done" };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_travel({ target: "turn", summary: "Suspended bug-1 for side check." });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { description: "Noisy side scan", code: `const t = await read("noise.txt"); return { side: "SIDE_NOISE_999", len: t.length };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_travel({ target: "back", summary: "Side finding: handle feat-xx." });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Completed bug-1."),
    ],
  });

  const restored = JSON.stringify(res.seenContexts[4]!.messages);
  expect(restored).toContain("BUG1_MEMORY_42");
  expect(restored).toContain("handle feat-xx");
  expect(restored).toContain("Arrived at a preserved timeline with new insight grafted below");
  expect(restored).not.toContain("SIDE_NOISE_999");
});

test("commitFold restores origin leafId & rolls back label when branchWithSummary fails (B9/INC1 regression)", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension()],
    turns: [],
    responses: [
      () => fauxAssistantMessage([fauxToolCall("acm_travel", { target: "turn", backupCurrentHeadAs: "rolled-back", summary: "Will fail." })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Continued on original branch."),
    ],
    async onSession(session, sm) {
      const origBws = sm.branchWithSummary.bind(sm);
      let injected = false;
      (sm as unknown as { branchWithSummary: typeof origBws }).branchWithSummary = (id, summary, details, fromHook) => {
        if (!injected) {
          injected = true;
          // Simulate Pi 1.6 switching leafId to targetId before write failure!
          sm.branch(id);
          throw new Error("INJECTED_DISK_FAIL");
        }
        return origBws(id, summary, details, fromHook);
      };
      await session.prompt("Test failed travel rollback.");
      await session.waitForIdle();
    },
  });

  const labels = buildLabelMaps(res.entries);
  expect(labels.labelToEntryId.has("rolled-back")).toBe(false);
  expect(res.entries.filter((e) => e.type === "branch_summary").length).toBe(0);
  // Active branch stayed on original assistant turn rather than being stranded at targetId
  expect(JSON.stringify(res.seenContexts[1]!.messages)).toContain("INJECTED_DISK_FAIL");
});

test("Round-2 regressions: mixed codemode search (B6), off-path sibling snap (B4), custom_message batch split (B2), and compaction firstKept window (INC1)", async () => {
  // B6: mixed codemode cell [read, acm_timeline] returning timeline text + file evidence must remain searchable
  const mixedRes = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Run mixed read+timeline cell, then search for file evidence."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `const tl = await acm_timeline({ view: "active", limit: 3 });\nconst txt = await read("noise.txt");\nreturn String(tl) + "\\nFILE_EVIDENCE_8812: " + txt.slice(0, 20);`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_timeline({ view: "search", query: "FILE_EVIDENCE_8812" });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Found mixed cell."),
    ],
  });
  expect(JSON.stringify(mixedRes.seenContexts[2]!.messages)).toContain("Matches (1,");

  // B2 + B4 + INC1 on SessionManager
  const sm = SessionManager.inMemory("/tmp/r2-tree-test.jsonl");
  const u0 = sm.appendMessage({ role: "user", content: "Kept before compaction", timestamp: 1 });
  sm.appendCompaction("comp summary", u0, 100);
  const asstSplit = sm.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "split-1", name: "read", arguments: {} }],
    api: "faux", provider: "faux", model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse", timestamp: 2,
  });
  sm.appendCustomMessageEntry("notice", "Split notice", true);
  sm.appendMessage({ role: "toolResult", toolCallId: "split-1", toolName: "read", content: [{ type: "text", text: "late" }], isError: false, timestamp: 3 });
  // B2: custom_message between call and result makes snap reject as unsafe_target_boundary
  const splitRes = resolveTarget({ entries: sm.getEntries(), branch: sm.getBranch(), tree: sm.getTree(), labelMaps: buildLabelMaps(sm.getEntries()), targetRaw: asstSplit });
  expect(splitRes.ok).toBe(false);
  // INC1: active timeline includes u0 (firstKeptEntryId before compaction)
  const activeView = renderTimelineView(sm.getBranch(), sm.getEntries(), sm.getTree(), buildLabelMaps(sm.getEntries()), sm.getLeafId(), { view: "active" });
  expect(activeView.text).toContain("Kept before compaction");

  // B4: off-path assistant with a sibling metadata branch + a closed toolResult branch snaps cleanly
  const asstOff = sm.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "off-1", name: "read", arguments: {} }],
    api: "faux", provider: "faux", model: "m",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse", timestamp: 4,
  });
  sm.appendLabelChange(asstOff, "dead-sibling-label"); // sibling branch 1 (no toolResult)
  sm.branch(asstOff);
  sm.appendLabelChange(asstOff, "good-branch-label"); // sibling branch 2 (leads to toolResult)
  const offResId = sm.appendMessage({ role: "toolResult", toolCallId: "off-1", toolName: "read", content: [{ type: "text", text: "done" }], isError: false, timestamp: 5 });
  sm.branch(u0); // move active leaf off-path
  const offSnap = resolveTarget({ entries: sm.getEntries(), branch: sm.getBranch(), tree: sm.getTree(), labelMaps: buildLabelMaps(sm.getEntries()), targetRaw: asstOff });
  expect(offSnap.ok && offSnap.targetId).toBe(offResId);
});