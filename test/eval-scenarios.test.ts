import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
} from "@earendil-works/pi-coding-agent";
import { ARMS } from "../eval/arms.ts";
import { SCENARIOS } from "../eval/scenarios.ts";

test("all 6 benchmark scenarios start RED before edits and S5 deletes temp file before turn 2", async () => {
  for (const sc of SCENARIOS) {
    const dir = mkdtempSync(join(tmpdir(), `acm-sc-check-${sc.id}-`));
    try {
      sc.setup(dir);
      const initial = await sc.grade(dir, sc.turns.map(() => ""));
      expect(initial.passed).toBe(false);
      if (sc.id === "s5-recall-after-fold") {
        expect(existsSync(join(dir, "tmp/legacy-gateway-dump.md"))).toBe(true);
        sc.beforeTurn?.(dir, 1);
        expect(existsSync(join(dir, "tmp/legacy-gateway-dump.md"))).toBe(false);
      }
      if (sc.id === "s4-uncertainty-pivot") {
        expect(existsSync(join(dir, "reports/live-profile.json"))).toBe(false);
        sc.beforeTurn?.(dir, 1);
        expect(existsSync(join(dir, "reports/live-profile.json"))).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("dao-structured arm runs end to end under pi-codemode", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "acm-dao-struct-"));
  const agentDir = join(cwd, "agent");
  const seen: TranscriptContext[] = [];
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", contextWindow: 200_000 }] });
  faux.setResponses([
    (ctx) => {
      seen.push(ctx);
      return fauxAssistantMessage([
        fauxToolCall("codemode", { code: `await acm_checkpoint({ name: "start" }); return "ok";` }),
      ], { stopReason: "toolUse" });
    },
    (ctx) => {
      seen.push(ctx);
      return fauxAssistantMessage([
        fauxToolCall("codemode", {
          code: `return await acm_travel({ target: "start", handoff: { goal: "Test structured dao", state: "Checked.", next: "Finish." } });`,
        }),
      ], { stopReason: "toolUse" });
    },
    (ctx) => {
      seen.push(ctx);
      return fauxAssistantMessage("Completed cleanly.");
    },
  ]);

  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: ARMS["dao-structured"].createExtensions(),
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
    await session.prompt("Run structured dao travel.");
    await session.waitForIdle();
    const afterTravelJson = JSON.stringify(seen[2]!.messages);
    expect(afterTravelJson).toContain("[ACM CONTINUATION]");
    expect(afterTravelJson).toContain("Goal: Test structured dao");
    expect(afterTravelJson).not.toContain("[ctx ");
  } finally {
    session.dispose();
    rmSync(cwd, { recursive: true, force: true });
  }
});