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

async function runWithCodemode(acmFactory: ExtensionFactory, travelCode: string) {
  const cwd = mkdtempSync(join(tmpdir(), "pi-context-cm-test-"));
  const agentDir = join(cwd, "agent");
  writeFileSync(join(cwd, "noise.txt"), "RED_HERRING_LINE\n".repeat(400), "utf8");
  const seenContexts: TranscriptContext[] = [];
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 200_000 }] });
  let step = 0;
  faux.setResponses([
    (ctx) => {
      seenContexts.push(ctx);
      return fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `await acm_checkpoint({ name: "before-scan" });\nconst txt = await read("noise.txt");\nreturn { len: txt.length };`,
        }),
      ], { stopReason: "toolUse" });
    },
    (ctx) => {
      seenContexts.push(ctx);
      return fauxAssistantMessage([
        fauxToolCall("codemode", { code: travelCode }),
      ], { stopReason: "toolUse" });
    },
    (ctx) => {
      seenContexts.push(ctx);
      step++;
      return fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `const tl = await acm_timeline({ view: "search", query: "RED_HERRING_LINE" });\nreturn { tl: String(tl).slice(0, 300) };`,
        }),
      ], { stopReason: "toolUse" });
    },
    (ctx) => {
      seenContexts.push(ctx);
      return fauxAssistantMessage("All done cleanly after codemode travel.");
    },
  ]);

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const cmExt = createPiCodemodeExtension({
    settings: {
      codemode: {
        snapshots: "off",
        toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS],
      },
    },
  }) as unknown as ExtensionFactory;

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: [acmFactory, cmExt],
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
    await session.prompt("Scan noise.txt, fold it away, then verify timeline search works.");
    await session.waitForIdle();
    const branch = session.sessionManager.getBranch();
    return { seenContexts, branch, step };
  } finally {
    session.dispose();
    (faux as { unregister?: () => void }).unregister?.();
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("pi-codemode + Ideal Dao ACM: checkpoint, terminal travel, folded context & timeline search work end to end", async () => {
  const res = await runWithCodemode(
    createIdealAcmExtension(),
    `return await acm_travel({ target: "before-scan", summary: "Read noise.txt (confirmed red herring). Next: verify timeline search recovers RED_HERRING_LINE." });`,
  );
  // Request 3 (immediately after acm_travel) must see ACM CONTINUATION and MUST NOT carry the folded RED_HERRING_LINE dump
  const afterTravelCtx = res.seenContexts[2]!;
  const afterTravelJson = JSON.stringify(afterTravelCtx.messages);
  expect(afterTravelJson).toContain("[ACM CONTINUATION]");
  expect(afterTravelJson).toContain("confirmed red herring");
  expect(afterTravelJson).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");
  // Request 4 (after acm_timeline search) must recover RED_HERRING_LINE from folded branch
  const afterSearchJson = JSON.stringify(res.seenContexts[3]!.messages);
  expect(afterSearchJson).toContain("RED_HERRING_LINE");
  // Zero gauge decoration in ideal mode
  expect(JSON.stringify(res.seenContexts[1]!.messages)).not.toContain("[ctx ");
  // No orphaned toolResult in provider messages after travel
  expect(afterTravelCtx.messages.every((m) => m.role !== "toolResult")).toBe(true);
});

test("pi-codemode + Legacy Full ACM: terminal travel with 7-slot handoff works end to end", async () => {
  const res = await runWithCodemode(
    registerLegacyAcmExtension,
    `return await acm_travel({ target: "before-scan", handoff: { goal: "Verify legacy travel via codemode", state: "Read noise.txt; red herring.", next: "Search folded history via acm_timeline", evidence: null, external: null, exclusions: "noise.txt", recover: null } });`,
  );
  const afterTravelCtx = res.seenContexts[2]!;
  const afterTravelJson = JSON.stringify(afterTravelCtx.messages);
  expect(afterTravelJson).toContain("ACM CONTINUATION");
  expect(afterTravelJson).not.toContain("RED_HERRING_LINE\\nRED_HERRING_LINE");
  expect(afterTravelCtx.messages.every((m) => m.role !== "toolResult")).toBe(true);
});