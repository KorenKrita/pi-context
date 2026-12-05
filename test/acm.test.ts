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
import { createPiCurateExtension } from "../../pi-curate/src/index.ts";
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

test("normalizeAcmContext drops orphaned and duplicate toolCall/toolResult entries", () => {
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

  const repaired = normalizeAcmContext(
    [
      mkRes("orphan-res", 1),
      { role: "user", content: "u1", timestamp: 2 },
      mkAsst("orphan-call", 3),
      mkAsst("good", 4),
      mkRes("good", 5),
      mkRes("good", 6),
    ],
    [],
  );
  expect(repaired.map((m) => m.role)).toEqual(["user", "assistant", "assistant", "toolResult"]);
  const orphanAsst = repaired[1]!;
  expect(orphanAsst.role === "assistant" && Array.isArray(orphanAsst.content) ? orphanAsst.content.filter((b) => b.type === "toolCall").length : 0).toBe(0);
  const goodAsst = repaired[2]!;
  expect(goodAsst.role === "assistant" && Array.isArray(goodAsst.content) ? goodAsst.content.filter((b) => b.type === "toolCall").length : 0).toBe(1);
});

test("resolveTarget snaps quote past toolCall batch with interleaved metadata and reads custom_message", () => {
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

test("mixed codemode cell [read, acm_timeline] remains searchable while pure acm_timeline cells are skipped", async () => {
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
});

test("acm_fold_after rejects colliding backupCurrentHeadAs at arm time instead of failing silently", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Create ticket dup-ticket.", "Try to arm fold_after with colliding dup-ticket."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_travel({ target: "turn", summary: "First fold.", backupCurrentHeadAs: "dup-ticket" });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Turn 1 done."),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_fold_after({ summary: "Should fail at arm.", backupCurrentHeadAs: "dup-ticket" });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Turn 2 done."),
    ],
  });
  const armContext = JSON.stringify(res.seenContexts[3]!.messages);
  expect(armContext).toContain("already used by another timeline");
  expect(armContext).not.toContain("Armed post-reply fold");
});

test("renderTimelineView active window includes compaction firstKeptEntryId entries", () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: "user", content: "OLD_BEFORE_KEEP", timestamp: 1 });
  const keepId = sm.appendMessage({ role: "user", content: "KEPT_CONSTRAINT_77", timestamp: 2 });
  sm.appendMessage({ role: "assistant", content: [{ type: "text", text: "KEPT_REPLY_77" }], api: "x", provider: "x", model: "x", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 3 });
  sm.appendCompaction("Native compact summary", keepId, 100);
  sm.appendMessage({ role: "user", content: "AFTER_COMPACTION", timestamp: 4 });

  const entries = sm.getEntries();
  const out = renderTimelineView(sm.getBranch(), entries, sm.getTree(), buildLabelMaps(entries), sm.getLeafId(), { view: "active" }).text;
  expect(out).toContain("KEPT_CONSTRAINT_77");
  expect(out).toContain("KEPT_REPLY_77");
  expect(out).toContain("AFTER_COMPACTION");
  expect(out).not.toContain("OLD_BEFORE_KEEP");
});

test("resolveTarget snaps completed tool batches for id/label targets while keeping unclosed ones reachable", () => {
  const sm = SessionManager.inMemory();
  sm.appendMessage({ role: "user", content: "Run two tools", timestamp: 1 });
  const asstId = sm.appendMessage({
    role: "assistant",
    content: [
      { type: "toolCall", id: "tc1", name: "read", arguments: { path: "a" } },
      { type: "toolCall", id: "tc2", name: "read", arguments: { path: "b" } },
    ],
    api: "x", provider: "x", model: "x",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse", timestamp: 2,
  });
  sm.appendLabelChange(asstId, "batch-step");
  sm.appendMessage({ role: "toolResult", toolCallId: "tc1", toolName: "read", content: [{ type: "text", text: "RES1" }], isError: false, timestamp: 3 });
  const res2Id = sm.appendMessage({ role: "toolResult", toolCallId: "tc2", toolName: "read", content: [{ type: "text", text: "RES2" }], isError: false, timestamp: 4 });
  sm.appendMessage({ role: "user", content: "Next turn", timestamp: 5 });

  const entries = sm.getEntries();
  const branch = sm.getBranch();
  const tree = sm.getTree();
  const labelMaps = buildLabelMaps(entries);
  const byId = resolveTarget({ entries, branch, tree, labelMaps, targetRaw: asstId });
  const byLabel = resolveTarget({ entries, branch, tree, labelMaps, targetRaw: "batch-step" });
  expect(byId.ok && byId.targetId).toBe(res2Id);
  expect(byLabel.ok && byLabel.targetId).toBe(res2Id);

  // Unclosed/aborted assistant node remains reachable by ID (no unsafe_target_boundary)
  const sm2 = SessionManager.inMemory();
  sm2.appendMessage({ role: "user", content: "Abort mid-tool", timestamp: 1 });
  const abortedId = sm2.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "tc_abort", name: "read", arguments: { path: "a" } }],
    api: "x", provider: "x", model: "x",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "aborted", timestamp: 2,
  });
  const e2 = sm2.getEntries();
  const unclosed = resolveTarget({ entries: e2, branch: sm2.getBranch(), tree: sm2.getTree(), labelMaps: buildLabelMaps(e2), targetRaw: abortedId });
  expect(unclosed.ok && unclosed.targetId).toBe(abortedId);
});

test("Phase 1 E2E: double-entry <verified_effects>, branch VM isolation, carryVars teleport, and branch-scoped store()", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Write a file, run a shell command, store branch KV, travel back carrying only `keptVar`, then inspect VM + store."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Mutate file, run cmd, set vars, and travel carrying keptVar",
          code: `await write("p1.txt", "hello phase 1\\n");
const sh = await $("echo P1_CMD_OK").nothrow();
await store("branchKey", "departed-only");
const keptVar = { answer: 42, rc: sh.exitCode };
const secretSibling = "MUST_NOT_LEAK_99";
return await acm_travel({ target: "turn", summary: "Finished phase 1 work.", carryVars: ["keptVar"] });`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Check carried var, sibling isolation, and store isolation",
          code: `return {
  keptType: typeof keptVar,
  keptVal: typeof keptVar !== "undefined" ? keptVar : null,
  siblingType: typeof secretSibling,
  storeVal: await load("branchKey"),
};`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Phase 1 verified."),
    ],
  });

  // 1. Continuation message includes <verified_effects> with exact file write + command exit=0 (once, no duplication)
  const afterTravelCtx = JSON.stringify(res.seenContexts[1]!.messages);
  expect(afterTravelCtx).toContain("<verified_effects>");
  expect(afterTravelCtx).toContain("p1.txt");
  expect(afterTravelCtx).toContain("exit=0");
  expect(afterTravelCtx.split("p1.txt").length - 1).toBe(1);

  // 2. Next cell on target branch sees carried keptVar, does NOT see uncarried secretSibling, and store() from departed branch is isolated
  const checkToolRes = [...res.seenContexts[2]!.messages].reverse().find((m) => m.role === "toolResult") as { content?: Array<{ text?: string }> } | undefined;
  const checkText = (checkToolRes?.content ?? []).map((c) => c.text ?? "").join("\n");
  const jsonStart = checkText.indexOf("{");
  const parsedCheck = JSON.parse(checkText.slice(jsonStart)) as { keptType: string; keptVal: { answer: number; rc: number }; siblingType: string; storeVal?: unknown };
  expect(parsedCheck.keptType).toBe("object");
  expect(parsedCheck.keptVal).toEqual({ answer: 42, rc: 0 });
  expect(parsedCheck.siblingType).toBe("undefined");
  expect(parsedCheck.storeVal).toBeUndefined();
});

test("Phase 3 + Three-Plugin Ultimate E2E: autoBreathe folds heavy turn cleanly, acm_pin opts out, and @pN + session + curate.plan() work across rollover", async () => {
  const cmExt = createPiCodemodeExtension({
    settings: {
      codemode: {
        snapshots: "off",
        toolAdapters: [
          ...ACM_CODEMODE_TOOL_ADAPTERS,
          { tool: "new_context", global: "new_context", kind: "terminal", inject: "none", responseFormat: "appendVars" },
          { tool: "history", global: "history", kind: "direct", readOnly: true },
        ],
      },
    },
  }) as unknown as ExtensionFactory;

  const curateExt = createPiCurateExtension({
    config: { minReclaimTokens: 0, idleTidyEnabled: false },
  }) as unknown as ExtensionFactory;

  const res = await runSession({
    extensionFactories: [
      createAcmExtension({ autoBreathe: true, autoBreatheMinTokens: 500 }),
      curateExt,
      cmExt,
    ],
    turns: [
      "Turn 1: run heavy read/page + mutate file, let autoBreathe fold it.",
      "Turn 2: pin a heavy turn so autoBreathe does NOT fold it.",
      "Turn 3: dry-run curate.plan(), roll over with new_context(), then read @p1 and session.search() in W2.",
    ],
    responses: [
      // Turn 1: auto-paged >48k output + file write -> final reply -> autoBreathe fires!
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Heavy turn with >48k output and file write",
          code: `await write("breathed.txt", "kept on disk\\n");
const p = await page.put({ marker: "PAGED_GOLD_777", rows: 1200 }, "big-report");
await page.pin(p.id, true);
return "HEAVY_NOISE_999 ".repeat(400);`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Turn 1 final reply preserved."),

      // Turn 2: call acm_pin() so heavy turn stays verbatim
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Heavy pinned turn",
          code: `await acm_pin(); return "PINNED_RAW_888 ".repeat(400);`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Turn 2 pinned final reply."),

      // Turn 3: curate.plan() dry-run + new_context() in the same cell
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Plan and schedule rollover",
          code: `const plan = await curate.plan({ sections: { Task: "Continue after rollover" }, userRequested: true });
if (!plan.ok) throw new Error("plan failed: " + JSON.stringify(plan));
return await new_context({ sections: { Task: "Continue after rollover (planned tokens=" + plan.tokens + ")" }, userRequested: true });`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Switching to W2."),
      // W2 wake: read @p1 via page() and search archived turn via session.search()
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Read pinned page and search session in W2",
          code: `const data = await page("p1", { json: true });
const found = await session.search("HEAVY_NOISE_999", { scope: "archive" });
return { marker: data.json.marker, archiveHits: found.count };`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("All 5 Move-37 capabilities verified in W2."),
    ],
  });

  // 1. After Turn 1 autoBreathe: Turn 2 request sees Turn 1 final reply + <verified_effects> + <active_pages>, NOT raw HEAVY_NOISE_999
  const turn2Input = JSON.stringify(res.seenContexts[2]!.messages);
  expect(turn2Input).toContain("Turn 1 final reply preserved.");
  expect(turn2Input).toContain("<verified_effects>");
  expect(turn2Input).toContain("breathed.txt");
  expect(turn2Input).toContain("<active_pages>");
  expect(turn2Input).toContain("@p1");
  expect(turn2Input).not.toContain("HEAVY_NOISE_999");

  // 2. After Turn 2 acm_pin(): Turn 3 request STILL sees PINNED_RAW_888 verbatim
  const turn3Input = JSON.stringify(res.seenContexts[4]!.messages);
  expect(turn3Input).toContain("PINNED_RAW_888");
  expect(turn3Input).toContain("Turn 2 pinned final reply.");

  // 3. In W2 after rollover: compaction summary carries <active_pages> + planned tokens, and W2 cell reads @p1 + finds archived HEAVY_NOISE_999
  const w2Resume = JSON.stringify(res.seenContexts[6]!.messages);
  expect(w2Resume).toContain("planned tokens=");
  expect(w2Resume).toContain("<active_pages>");
  const w2AfterRead = JSON.stringify(res.seenContexts[7]!.messages);
  expect(w2AfterRead).toContain("PAGED_GOLD_777");
  expect(w2AfterRead).toContain("archiveHits");
});