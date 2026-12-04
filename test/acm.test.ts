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
  createAcmExtension,
  normalizeAcmContext,
} from "../src/index.ts";

async function runSession(opts: {
  extensionFactories: ExtensionFactory[];
  turns: string[];
  responses: Array<(ctx: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>>;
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
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: faux.models[0]!,
    modelRuntime,
    sessionManager: SessionManager.inMemory(join(cwd, "session.jsonl")),
    settingsManager,
    resourceLoader,
  });

  try {
    for (const turn of opts.turns) {
      await session.prompt(turn);
      await session.waitForIdle();
    }
    const activeTools = session.agent.state.tools.map((t) => ({ name: t.name, description: t.description }));
    return { seenContexts, activeTools, capturedSystemPrompt, branch: session.sessionManager.getBranch(), entries: session.sessionManager.getEntries() };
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

test("normalizeAcmContext strips orphan/duplicate toolResults, unpaired toolCalls, and system messages", () => {
  const repaired = normalizeAcmContext(
    [
      { role: "system", content: "drop-me" } as never,
      { role: "user", content: "hi", timestamp: 1 },
      {
        role: "assistant",
        content: [
          { type: "text", text: "working" },
          { type: "toolCall", id: "ok-1", name: "read", arguments: {} },
          { type: "toolCall", id: "unpaired-2", name: "read", arguments: {} },
        ],
        api: "faux",
        provider: "faux",
        model: "m",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: "toolUse",
        timestamp: 2,
      },
      { role: "toolResult", toolCallId: "ok-1", toolName: "read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
      { role: "toolResult", toolCallId: "ok-1", toolName: "read", content: [{ type: "text", text: "dup" }], isError: false, timestamp: 4 },
      { role: "toolResult", toolCallId: "orphan-9", toolName: "read", content: [{ type: "text", text: "orphan" }], isError: false, timestamp: 5 },
    ],
    [],
  );
  expect(repaired.map((m) => m.role)).toEqual(["user", "assistant", "toolResult"]);
  const assistant = repaired[1]!;
  expect(assistant.role === "assistant" && Array.isArray(assistant.content) ? assistant.content.map((b) => b.type === "toolCall" ? b.id : b.type) : []).toEqual(["text", "ok-1"]);
});

test("Dao/Shu separation, target='turn' fold, and clean timeline search without legacy dashboard", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Scan noise.txt, fold this turn cleanly, then search folded history."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { description: "Read noisy file", code: `const t = await read("noise.txt"); return { len: t.length, head: t.slice(0, 60) };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_travel({ target: "turn", summary: "noise.txt is a red herring. Next: verify timeline search." });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `const s = await acm_timeline({ view: "search", query: "RED_HERRING_LINE" }); const a = await acm_timeline({ view: "active", limit: 5 }); return { s, a };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Done cleanly."),
    ],
  });

  const cmDesc = res.activeTools.find((t) => t.name === "codemode")?.description ?? "";
  expect(res.activeTools.some((t) => t.name === "acm_checkpoint")).toBe(false);
  expect(res.capturedSystemPrompt).toContain("Silence over noise. Impermanence over clinging. Lucidity over fog.");
  expect(cmDesc).toContain("acm_travel:");
  expect(cmDesc).toContain("acm_fold_after:");
  expect(cmDesc).toContain("acm_timeline:");
  expect(cmDesc).not.toContain("Silence over noise");

  const afterTravel = JSON.stringify(res.seenContexts[2]!.messages);
  expect(afterTravel).toContain("active user request above");
  expect(afterTravel).toContain("Preserved timelines:");
  expect(afterTravel).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");

  const afterSearch = JSON.stringify(res.seenContexts[3]!.messages);
  expect(afterSearch).toContain("RED_HERRING_LINE");
  expect(afterSearch).toContain("[ACM Timeline");
  expect(afterSearch).not.toContain("[Context Dashboard]");
  expect(afterSearch).not.toContain("Last Save Point");
});

test("retroactive mid-turn slicing via codemode cell description snaps safely past paired toolResult", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Establish baseline, run dead-end scan, then slice back to baseline cell."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { description: "Establish clean baseline metric BASELINE_CELL_77", code: `return { baseline: "KEEP_BASELINE_77" };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { description: "Run noisy dead-end scan", code: `const t = await read("noise.txt"); return { deadEnd: "DROP_NOISE_99", len: t.length };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return await acm_travel({ target: "Establish clean baseline metric BASELINE_CELL_77", summary: "Dropped dead-end scan." });` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Sliced cleanly."),
    ],
  });

  const afterSlice = res.seenContexts[3]!;
  const json = JSON.stringify(afterSlice.messages);
  expect(json).toContain("KEEP_BASELINE_77");
  expect(json).not.toContain("DROP_NOISE_99");
  const toolResults = afterSlice.messages.filter((m) => m.role === "toolResult");
  expect(toolResults.length).toBe(1);
});

test("purple-line target='back' pops suspended timeline with grafted insight & supports optional summary", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Work on bug-1, suspend to check side bug, leap back via target='back'."],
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

test("direct non-codemode acm_travel & pure target='back' restore without summary", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension()],
    turns: ["Direct tool fold and pure back restore."],
    responses: [
      () => fauxAssistantMessage([fauxToolCall("acm_timeline", { view: "active" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("acm_travel", { target: "turn", summary: "Folded directly." })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([fauxToolCall("acm_travel", { target: "back" })], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Done directly."),
    ],
  });
  expect(JSON.stringify(res.seenContexts[2]!.messages)).toContain("Folded directly.");
  expect(JSON.stringify(res.seenContexts[3]!.messages)).toContain("Arrived at a preserved timeline. Resume seamlessly");
});

test("Move 37 acm_fold_after commits at agent_end even after earlier extensions append metadata, and keeps final reply", async () => {
  const metadataWriter: ExtensionFactory = (pi) => {
    pi.on("agent_end", (_ev, ctx) => {
      const sm = ctx.sessionManager as unknown as { appendCustomEntry?: (t: string, d: unknown) => void; appendSessionInfo?: (n: string) => void };
      sm.appendCustomEntry?.("token-stats", { tokens: 123 });
      sm.appendSessionInfo?.("Auto-named");
    });
  };
  const res = await runSession({
    extensionFactories: [metadataWriter, createAcmExtension(), makeCmExt()],
    turns: [
      "Inspect noise.txt and arm post-reply fold.",
      "Follow-up turn to verify clean context.",
    ],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `const t = await read("noise.txt");\nawait acm_fold_after({ target: "turn", summary: "noise.txt is benign decoy." });\nreturn { len: t.length };`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("All set: noise.txt is benign."),
      () => fauxAssistantMessage("Verified clean context on turn 2."),
    ],
  });

  const turn2 = JSON.stringify(res.seenContexts[2]!.messages);
  expect(turn2).toContain("Folded earlier exploration from the preceding turn; the final reply delivered to the user follows below.");
  expect(turn2).toContain("noise.txt is benign decoy.");
  expect(turn2).toContain("All set: noise.txt is benign.");
  expect(turn2).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");
  expect(res.seenContexts[2]!.messages.every((m) => m.role !== "toolResult")).toBe(true);
});

test("Move 37 acm_fold_after auto-disarms if another tool turn runs afterward", async () => {
  const res = await runSession({
    extensionFactories: [createAcmExtension(), makeCmExt()],
    turns: ["Arm then do extra work.", "Check survival."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `await acm_fold_after({ target: "turn", summary: "Stale summary" }); return { step: 1 };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `return { crucial: "SURVIVED_888" };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Finished extra work."),
      () => fauxAssistantMessage("Confirmed."),
    ],
  });

  expect(JSON.stringify(res.seenContexts[3]!.messages)).toContain("SURVIVED_888");
  expect(res.entries.some((e) => e.type === "branch_summary")).toBe(false);
});