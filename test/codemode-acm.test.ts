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

test("pi-codemode + Ultimate ACM: target='turn' folds exploration with zero checkpoint/ID lookup & preserves search", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension(), makeCmExt()],
    turns: ["Scan noise.txt, fold this turn cleanly, then verify timeline search works."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `const txt = await read("noise.txt"); return { len: txt.length, sample: txt.slice(0, 60) };` }),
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

  // Verify Dao lives cleanly in systemPrompt and crisp tool contracts (Shu) live in codemode description with zero overlap or legacy leak
  const cmToolDesc = res.activeTools.find((t) => t.name === "codemode")?.description ?? "";
  expect(res.capturedSystemPrompt).toContain("PI-CONTEXT:ACM-CORE");
  expect(res.capturedSystemPrompt).toContain("Silence over noise. Impermanence over clinging. Lucidity over fog.");
  expect(cmToolDesc).toContain("acm_travel:");
  expect(cmToolDesc).toContain("acm_timeline:");
  expect(cmToolDesc).toContain("target: '<id>'");
  expect(cmToolDesc).toContain("never required before calling acm_travel.");
  expect(cmToolDesc).not.toContain("Silence over noise");
  expect(cmToolDesc).not.toContain("nodeId");
  expect(cmToolDesc).not.toContain("Use acm_checkpoint at phase boundaries");

  const afterTravelCtx = res.seenContexts[2]!;
  const afterTravelJson = JSON.stringify(afterTravelCtx.messages);
  expect(afterTravelJson).toContain("Scan noise.txt, fold this turn cleanly");
  expect(afterTravelJson).toContain("[ACM CONTINUATION]");
  expect(afterTravelJson).toContain("active user request above");
  expect(afterTravelJson).not.toContain("Earlier requests visible above are historical context");
  expect(afterTravelJson).toContain("confirmed red herring");
  expect(afterTravelJson).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");
  expect(afterTravelCtx.messages.every((m) => m.role !== "toolResult")).toBe(true);
  // Search recovers folded content
  expect(JSON.stringify(res.seenContexts[3]!.messages)).toContain("RED_HERRING_LINE");
  // Zero gauge decoration
  expect(JSON.stringify(res.seenContexts[1]!.messages)).not.toContain("[ctx ");
  // targetMode recorded as "turn"
  const bs = res.entries.find((e) => e.type === "branch_summary");
  expect((bs as { details?: { targetMode?: string } })?.details?.targetMode).toBe("turn");
});

test("pi-codemode + Ultimate ACM: unique quote targeting snaps safely past assistant toolCall batch & rejects ambiguous quotes", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension(), makeCmExt()],
    turns: [
      "Phase 1: establish UNIQUE_ANCHOR_PHRASE_ALPHA and shared token REPEATED_MARKER_XYZ.",
      "Phase 2: also mention REPEATED_MARKER_XYZ and run a noisy scan before folding back.",
    ],
    responses: [
      // Turn 1: assistant says text + toolCall so we also test protocol-safe snapping
      () => fauxAssistantMessage([
        { type: "text", text: "Acknowledged UNIQUE_ANCHOR_PHRASE_ALPHA and starting check." },
        fauxToolCall("codemode", { code: `return { step: 1 };` }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Phase 1 settled cleanly."),
      // Turn 2: first read noise
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `const t = await read("noise.txt"); return { len: t.length };` }),
      ], { stopReason: "toolUse" }),
      // Try ambiguous quote first -> should return ambiguous_target error with candidate list
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "REPEATED_MARKER_XYZ", summary: "should fail ambiguous" });`,
        }),
      ], { stopReason: "toolUse" }),
      // Now use unique quote hitting the Turn 1 assistant-with-toolCall message -> must snap safely to its toolResult!
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "Acknowledged UNIQUE_ANCHOR_PHRASE_ALPHA", summary: "Folded noisy phase 2 cleanly via quote anchor." });`,
        }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Completed after quote-addressed travel."),
    ],
  });

  // Response 5 saw the ambiguous_target error in toolResult
  const afterAmbiguousJson = JSON.stringify(res.seenContexts[4]!.messages);
  expect(afterAmbiguousJson).toContain("matched 2 entries");

  // Response 6 (after successful quote travel) must have valid tool protocol (no unpaired toolCall!)
  const afterQuoteCtx = res.seenContexts[5]!;
  const afterQuoteJson = JSON.stringify(afterQuoteCtx.messages);
  expect(afterQuoteJson).toContain("Folded noisy phase 2 cleanly via quote anchor");
  expect(afterQuoteJson).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");
  // Verify the kept assistant toolCall in Turn 1 still has its paired toolResult right after it
  const assistantWithTcIdx = afterQuoteCtx.messages.findIndex(
    (m) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((p) => p.type === "toolCall"),
  );
  expect(assistantWithTcIdx).toBeGreaterThanOrEqual(0);
  expect(afterQuoteCtx.messages[assistantWithTcIdx + 1]?.role).toBe("toolResult");
  const bs = res.entries.find((e) => e.type === "branch_summary");
  expect((bs as { details?: { targetMode?: string } })?.details?.targetMode).toBe("quote");
});

test("Ultimate ACM without codemode: direct acm_travel freeform-v1 receipt is trusted and normalized", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension()],
    turns: ["Direct tool call fold test without codemode."],
    responses: [
      () => fauxAssistantMessage([
        fauxToolCall("acm_checkpoint", { name: "p0" }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage([
        fauxToolCall("acm_travel", { target: "turn", summary: "Direct travel summary works." }),
      ], { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Done directly."),
    ],
  });
  const afterTravelCtx = res.seenContexts[2]!;
  const afterTravelJson = JSON.stringify(afterTravelCtx.messages);
  expect(afterTravelJson).toContain("[ACM CONTINUATION]");
  expect(afterTravelJson).toContain("Direct travel summary works.");
  expect(afterTravelCtx.messages.every((m) => m.role !== "toolResult")).toBe(true);
});

test("pi-codemode + Ultimate ACM: purple-line leap restores suspended timeline with grafted side insight", async () => {
  const res = await runFauxSession({
    extensionFactories: [createIdealAcmExtension(), makeCmExt()],
    turns: ["Fix bug-1; if a side bug appears, suspend bug-1, investigate the side bug cleanly, then leap back with the finding."],
    responses: [
      // Step 1: deep work on bug-1
      () => fauxAssistantMessage([
        { type: "text", text: "Deep bug-1 context: BUG1_STATE_IN_MEMORY_42." },
        fauxToolCall("codemode", { code: `return { bug1Progress: "almost-done" };` }),
      ], { stopReason: "toolUse" }),
      // Step 2 (green line): suspend bug-1 with explicit return ticket, step back to "turn" for clean side check
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "turn", backupCurrentHeadAs: "bug1-suspended", summary: "Suspended bug-1 to investigate side regression cleanly." });`,
        }),
      ], { stopReason: "toolUse" }),
      // Step 3: noisy side investigation
      () => fauxAssistantMessage([
        fauxToolCall("codemode", { code: `const t = await read("noise.txt"); return { sideDiag: "SIDE_NOISE_999", len: t.length };` }),
      ], { stopReason: "toolUse" }),
      // Step 4 (purple line): leap back to bug1-suspended carrying ONLY the distilled side insight!
      () => fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "bug1-suspended", summary: "Side finding: bug-1 must also account for feat-xx." });`,
        }),
      ], { stopReason: "toolUse" }),
      // Step 5: finish on restored bug-1 timeline
      () => fauxAssistantMessage("Finished bug-1 with feat-xx grafted cleanly."),
    ],
  });

  // On step 5 (seenContexts[4]), the restored context MUST have BUG1_STATE_IN_MEMORY_42 + side finding + restored-timeline wording,
  // and MUST NOT contain the noisy side-investigation dump SIDE_NOISE_999!
  const restoredCtx = res.seenContexts[4]!;
  const restoredJson = JSON.stringify(restoredCtx.messages);
  expect(restoredJson).toContain("BUG1_STATE_IN_MEMORY_42");
  expect(restoredJson).toContain("bug-1 must also account for feat-xx");
  expect(restoredJson).toContain("Arrived at a preserved timeline with new insight grafted below");
  expect(restoredJson).toContain("Restored timeline 'bug1-suspended'");
  expect(restoredJson).not.toContain("SIDE_NOISE_999");
  // The restored bug-1 timeline retains its own paired toolResult (bug1Progress) with zero orphan/side toolResults
  const restoredToolResults = restoredCtx.messages.filter((m) => m.role === "toolResult");
  expect(restoredToolResults.length).toBe(1);
  expect(JSON.stringify(restoredToolResults[0])).toContain("almost-done");
});

test("pi-codemode + Legacy Full ACM: terminal travel with 7-slot handoff remains compatible", async () => {
  const res = await runFauxSession({
    extensionFactories: [registerLegacyAcmExtension, makeCmExt()],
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