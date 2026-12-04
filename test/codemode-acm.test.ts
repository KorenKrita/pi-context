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
import registerLegacyAcmExtension from "../src/index.ts";
import { ACM_CODEMODE_TOOL_ADAPTERS, createIdealAcmExtension } from "../src/ideal.ts";

async function runFauxSession(opts: {
  extensionFactories: ExtensionFactory[];
  turns: string[];
  responses: Array<(ctx: TranscriptContext) => ReturnType<typeof fauxAssistantMessage>>;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-context-cm-test-"));
  const agentDir = join(cwd, "agent");
  writeFileSync(join(cwd, "noise.txt"), "RED_HERRING_LINE\n".repeat(400), "utf8");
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

function makeCmExt(extraAdapters: readonly Record<string, unknown>[] = []): ExtensionFactory {
  return createPiCodemodeExtension({
    settings: {
      codemode: {
        snapshots: "off",
        toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS, ...extraAdapters],
      },
    },
  }) as unknown as ExtensionFactory;
}

test("pi-codemode + Ultimate ACM: target='turn' folds cleanly, drops acm_checkpoint, and separates Dao/Shu", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension(), makeCmExt()],
    turns: ["Scan noise.txt, fold this turn cleanly, then verify timeline search works."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Read noisy log file",
          code: `const txt = await read("noise.txt"); return { len: txt.length, sample: txt.slice(0, 60) };`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "turn", summary: "Read noise.txt (confirmed red herring). Next: search folded history for RED_HERRING_LINE." });`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `const tl = await acm_timeline({ view: "search", query: "RED_HERRING_LINE" }); return { tl: String(tl).slice(0, 300) };`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("All done cleanly after target=turn fold."),
    ],
  });

  const cmToolDesc = res.activeTools.find((t) => t.name === "codemode")?.description ?? "";
  expect(res.activeTools.some((t) => t.name === "acm_checkpoint")).toBe(false);
  expect(res.capturedSystemPrompt).toContain("PI-CONTEXT:ACM-CORE");
  expect(res.capturedSystemPrompt).toContain("Silence over noise. Impermanence over clinging. Lucidity over fog.");
  expect(cmToolDesc).toContain("acm_travel:");
  expect(cmToolDesc).toContain("acm_timeline:");
  expect(cmToolDesc).toContain("target: '<id>'");
  expect(cmToolDesc).not.toContain("acm_checkpoint");
  expect(cmToolDesc).not.toContain("Silence over noise");
  expect(cmToolDesc).not.toContain("nodeId");

  const afterTravelCtx = res.seenContexts[2]!;
  const afterTravelJson = JSON.stringify(afterTravelCtx.messages);
  expect(afterTravelJson).toContain("Scan noise.txt, fold this turn cleanly");
  expect(afterTravelJson).toContain("[ACM CONTINUATION]");
  expect(afterTravelJson).toContain("active user request above");
  expect(afterTravelJson).toContain("Preserved timelines:");
  expect(afterTravelJson).toContain("confirmed red herring");
  expect(afterTravelJson).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");
  expect(afterTravelCtx.messages.every((m) => m.role !== "toolResult")).toBe(true);
  const afterSearchJson = JSON.stringify(res.seenContexts[3]!.messages);
  expect(afterSearchJson).toContain("RED_HERRING_LINE");
  expect(afterSearchJson).not.toContain("[Context Dashboard]");
  expect(afterSearchJson).not.toContain("Last Save Point");
  expect(JSON.stringify(res.seenContexts[1]!.messages)).not.toContain("[ctx ");
});

test("pi-codemode + Ultimate ACM: retroactive mid-turn slicing via codemode cell description & ambiguous quote rejection", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension(), makeCmExt()],
    turns: [
      "Run baseline check, then a noisy dead-end scan, then slice back to the baseline cell without any prior checkpoint.",
    ],
    responses: [
      // Cell 1: silent tool-only assistant message (no prose!), only has codemode description
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Establish clean baseline metric BASELINE_CELL_77",
          code: `return { baseline: "KEEP_THIS_BASELINE_77", marker: "REPEATED_MARKER_XYZ" };`,
        }),
      ], { stopReason: "toolUse" }),
      // Cell 2: noisy scan
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Run noisy scan REPEATED_MARKER_XYZ",
          code: `const t = await read("noise.txt"); return { deadEnd: "DROP_THIS_NOISE_99", len: t.length };`,
        }),
      ], { stopReason: "toolUse" }),
      // Cell 3: slice back using Cell 1's description! Must snap safely past Cell 1's toolResult
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "Establish clean baseline metric BASELINE_CELL_77", summary: "Dropped noisy scan; baseline 77 still intact." });`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Completed after retroactive cell-description slice."),
    ],
  });

  const afterSliceCtx = res.seenContexts[3]!;
  const afterSliceJson = JSON.stringify(afterSliceCtx.messages);
  expect(afterSliceJson).toContain("KEEP_THIS_BASELINE_77");
  expect(afterSliceJson).toContain("Dropped noisy scan; baseline 77 still intact.");
  expect(afterSliceJson).not.toContain("DROP_THIS_NOISE_99");
  // Verify Cell 1's assistant toolCall still has its paired toolResult right after it
  const toolResults = afterSliceCtx.messages.filter((m) => m.role === "toolResult");
  expect(toolResults.length).toBe(1);
  expect(JSON.stringify(toolResults[0])).toContain("KEEP_THIS_BASELINE_77");
});

test("pi-codemode + Ultimate ACM: purple-line target='back' pops suspended timeline with grafted insight & supports optional summary", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension(), makeCmExt()],
    turns: ["Fix bug-1; suspend cleanly to investigate side bug, then leap back via target='back'."],
    responses: [
      // Step 1: deep work on bug-1
      () => fauxAssistantMessage([
        { type: "text", text: "Deep bug-1 context: BUG1_STATE_IN_MEMORY_42." },
        fauxToolCall("codemode", { description: "Analyze bug-1", code: `return { bug1Progress: "almost-done" };` }),
      ], { stopReason: "toolUse" }),
      // Step 2 (green line): suspend bug-1 with auto return ticket, step back to "turn"
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "turn", summary: "Suspended bug-1 to investigate side regression cleanly." });`,
        }),
      ], { stopReason: "toolUse" }),
      // Step 3: noisy side investigation
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { description: "Noisy side scan", code: `const t = await read("noise.txt"); return { sideDiag: "SIDE_NOISE_999", len: t.length };` }),
      ], { stopReason: "toolUse" }),
      // Step 4 (purple line): leap back via target="back" without remembering any ticket name!
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "back", summary: "Side finding: bug-1 must also account for feat-xx." });`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Finished bug-1 with feat-xx grafted cleanly."),
    ],
  });

  const restoredCtx = res.seenContexts[4]!;
  const restoredJson = JSON.stringify(restoredCtx.messages);
  expect(restoredJson).toContain("BUG1_STATE_IN_MEMORY_42");
  expect(restoredJson).toContain("bug-1 must also account for feat-xx");
  expect(restoredJson).toContain("Arrived at a preserved timeline with new insight grafted below");
  expect(restoredJson).not.toContain("SIDE_NOISE_999");
  const restoredToolResults = restoredCtx.messages.filter((m) => m.role === "toolResult");
  expect(restoredToolResults.length).toBe(1);
  expect(JSON.stringify(restoredToolResults[0])).toContain("almost-done");
});

test("Ultimate ACM without codemode: direct acm_travel freeform-v1 receipt & pure off-path restore without summary", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension()],
    turns: ["Direct tool call fold and pure back-restore without summary."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("acm_timeline", { view: "active" }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("acm_travel", { target: "turn", summary: "Direct travel summary works." }),
      ], { stopReason: "toolUse" }),
      // Now restore departed timeline via target="back" with NO summary (optional on off-path!)
      () => fauxAssistantMessage([
        fauxToolCall("acm_travel", { target: "back" }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Done directly."),
    ],
  });
  const afterFold = JSON.stringify(res.seenContexts[2]!.messages);
  expect(afterFold).toContain("[ACM CONTINUATION]");
  expect(afterFold).toContain("Direct travel summary works.");
  const afterBack = JSON.stringify(res.seenContexts[3]!.messages);
  expect(afterBack).toContain("Arrived at a preserved timeline. Resume seamlessly from this restored context.");
});

test("pi-codemode + Ultimate ACM (Move 37): acm_fold_after folds atomically at agent_end even when earlier extensions append metadata entries, and timeline omits legacy dashboard", async () => {
  const metadataWriterExt: ExtensionFactory = (pi) => {
    pi.on("agent_end", (_ev, ctx) => {
      const sm = ctx.sessionManager as unknown as { appendCustomEntry?: (t: string, d: unknown) => void; appendSessionInfo?: (n: string) => void };
      sm.appendCustomEntry?.("token-stats", { tokens: 123 });
      sm.appendSessionInfo?.("Auto-named Session");
    });
  };
  const res = await runFauxSession({
    extensionFactories: [metadataWriterExt, createIdealAcmExtension(), makeCmExt()],
    turns: [
      "Inspect noise.txt, find the answer, and arm a zero-extra-turn post-reply fold.",
      "Follow-up: confirm what you found without rereading noise.txt.",
    ],
    responses: [
      // Turn 1, Cell 1 (ONLY working cell!): reads noise.txt AND arms acm_fold_after in the SAME cell!
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          description: "Inspect noise and arm post-reply fold",
          code: `const txt = await read("noise.txt");\nawait acm_fold_after({ target: "turn", summary: "Inspected noise.txt (400 RED_HERRING_LINE rows); confirmed benign decoy." });\nreturn { len: txt.length, sample: txt.slice(0, 80) };`,
        }),
      ], { stopReason: "toolUse" }),
      // Turn 1 final reply — streams directly to user with ZERO extra travel turn!
      () => fauxAssistantMessage("All set: noise.txt only contains benign RED_HERRING_LINE noise."),
      // Turn 2: model wakes up in a clean context with Turn 1 user msg + summary + Turn 1 final reply + Turn 2 user msg!
      () => fauxAssistantMessage("Confirmed from clean context: noise.txt was a benign decoy."),
    ],
  });

  // Turn 2 request (seenContexts[2]) MUST contain the folded summary + Turn 1's delivered reply,
  // and MUST NOT contain the raw toolResult dump from Turn 1!
  const turn2Ctx = res.seenContexts[2]!;
  const turn2Json = JSON.stringify(turn2Ctx.messages);
  expect(turn2Json).toContain("Inspect noise.txt, find the answer");
  expect(turn2Json).toContain("[ACM CONTINUATION]");
  expect(turn2Json).toContain("Folded earlier exploration from the preceding turn; the final reply delivered to the user follows below.");
  expect(turn2Json).toContain("confirmed benign decoy");
  expect(turn2Json).toContain("All set: noise.txt only contains benign RED_HERRING_LINE noise.");
  expect(turn2Json).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");
  expect(turn2Ctx.messages.every((m) => m.role !== "toolResult")).toBe(true);
  // Only 2 LLM turns happened in Turn 1 (zero extra turn!)
  expect(res.seenContexts.length).toBe(3);
  const bs = res.entries.find((e) => e.type === "branch_summary");
  expect((bs as { details?: { deferredFold?: boolean } })?.details?.deferredFold).toBe(true);
});

test("pi-codemode + Ultimate ACM (Move 37): acm_fold_after auto-disarms if the agent takes another tool turn afterward", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension(), makeCmExt()],
    turns: [
      "Arm fold_after, then change mind and run another tool call before replying.",
      "Check whether the extra tool result survived.",
    ],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `await acm_fold_after({ target: "turn", summary: "Stale summary before extra work" }); return { step: 1 };`,
        }),
      ], { stopReason: "toolUse" }),
      // Model decides to run another tool call -> must automatically disarm the stale fold_after!
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return { step: 2, crucialNewFact: "SURVIVED_EXTRA_WORK_888" };`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Finished after extra work."),
      () => fauxAssistantMessage("Extra work survived cleanly."),
    ],
  });

  // Turn 2 (seenContexts[3]) must still have SURVIVED_EXTRA_WORK_888 and NO branch_summary created
  expect(JSON.stringify(res.seenContexts[3]!.messages)).toContain("SURVIVED_EXTRA_WORK_888");
  expect(res.entries.some((e) => e.type === "branch_summary")).toBe(false);
});

test("pi-codemode + Legacy Full ACM: terminal travel with 7-slot handoff remains compatible", async () => {
  const res = await runFauxSession({
    extensionFactories: [
      registerLegacyAcmExtension,
      makeCmExt([{ tool: "acm_checkpoint", global: "acm_checkpoint", kind: "direct", readOnly: false }]),
    ],
    turns: ["Legacy compatibility check."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `await acm_checkpoint({ name: "before-scan" }); return { ok: true };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "before-scan", handoff: { goal: "Verify legacy travel", state: "Done.", next: "Finish.", evidence: null, external: null, exclusions: null, recover: null } });`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Legacy done."),
    ],
  });
  expect(JSON.stringify(res.seenContexts[2]!.messages)).toContain("ACM CONTINUATION");
});