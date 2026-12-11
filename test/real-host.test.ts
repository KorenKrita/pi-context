import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { createAcmExtension } from "../src/index.js";
import type { AcmMetricRecord } from "../src/metrics.js";

type ScriptedReply =
  | { text: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } }
  | {
      tool: string;
      id?: string;
      args?: Record<string, unknown>;
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };

async function startLoopbackLlm(queue: ScriptedReply[]): Promise<{
  endpoint: string;
  requests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const requests: Array<Record<string, unknown>> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (req.url === "/systemone") {
        const questions = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const answers: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(questions)) {
          if (q.type === "noul") {
            answers[k] = { type: "noul", noul: k === "resumes_archived" ? 0.95 : 0.01 };
          } else if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks[0];
            answers[k] = {
              type: "choice",
              choice: chosen,
              probabilities: Object.fromEntries(ks.map((id) => [id, id === chosen ? 1 : 0])),
              confidence: 1,
            };
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ answers }));
        return;
      }
      requests.push(body);
      const next = queue.shift();
      if (!next) {
        res.statusCode = 500;
        res.end("unexpected request");
        return;
      }
      const delta =
        "text" in next
          ? { role: "assistant", content: next.text }
          : {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: next.id ?? "call_1",
                  type: "function",
                  function: { name: next.tool, arguments: JSON.stringify(next.args ?? {}) },
                },
              ],
            };
      const finish = "text" in next ? "stop" : "tool_calls";
      const pkt = (d: Record<string, unknown>, fr: string | null, usage?: Record<string, number>) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-real-host",
          model: body.model,
          object: "chat.completion.chunk",
          created: 1,
          choices: [{ index: 0, delta: d, finish_reason: fr }],
          ...(usage ? { usage } : {}),
        })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(pkt(delta, null));
      res.write(pkt({}, finish, next.usage));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind loopback server");
  return {
    endpoint: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface HostHarnessOptions {
  queue: ScriptedReply[];
  extraFactories?: ExtensionFactory[];
  archiveHints?: {
    enabled: boolean;
    provider?: string;
    model?: string;
  };
  sessionManager?: SessionManager;
  allowWarnings?: boolean;
}

async function createRealPiHost(opts: HostHarnessOptions) {
  const root = mkdtempSync(join(tmpdir(), "pi-context-real-host-"));
  const cwd = join(root, "work");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  writeFileSync(join(root, ".keep"), "");
  const fs = await import("node:fs");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(cwd, "note.txt"), "Real Pi host integration note.\n");

  const llm = await startLoopbackLlm(opts.queue);
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        lab: {
          baseUrl: llm.endpoint,
          api: "openai-completions",
          apiKey: "loopback",
          models: [
            { id: "A", contextWindow: 100_000, maxTokens: 2048 },
            { id: "B", contextWindow: 100_000, maxTokens: 2048 },
          ],
        },
      },
    }),
  );

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  modelRuntime.setRuntimeApiKey("lab", "loopback");
  if (opts.archiveHints?.enabled) {
    modelRuntime.registerProvider("typesafe", {
      baseUrl: llm.endpoint.replace(/\/v1$/, ""),
      apiKey: "loopback-fixture",
    });
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 200 },
    retry: { enabled: false },
    cacheWarming: "off",
    enableAnalytics: false,
    enableInstallTelemetry: false,
  });
  const sm = opts.sessionManager ?? SessionManager.create(cwd, sessionsDir);
  const metrics: AcmMetricRecord[] = [];
  const extensionErrors: Array<{ event: string; error: string }> = [];
  const unexpectedUiAlerts: Array<{ message: string; level?: string }> = [];

  const acmFactory = createAcmExtension({
    archiveHints: opts.archiveHints ?? { enabled: false },
    metrics: { enabled: true, sink: (r) => metrics.push(r) },
  });

  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [...(opts.extraFactories ?? []), acmFactory],
  });
  await loader.reload();

  const modelA = modelRuntime.getModel("lab", "A");
  if (!modelA) throw new Error(`missing lab/A: ${modelRuntime.getError() ?? "unknown"}`);

  const { session, extensionsResult } = await createAgentSession({
    modelRuntime,
    sessionManager: sm,
    settingsManager,
    resourceLoader: loader,
    cwd,
    agentDir,
    model: modelA,
    thinkingLevel: "off",
  });
  expect(extensionsResult.errors).toEqual([]);

  await session.bindExtensions({
    onError: (e) => extensionErrors.push({ event: e.event, error: e.error }),
    uiContext: {
      notify(message: string, type?: "info" | "warning" | "error") {
        if (type === "warning" || type === "error") {
          unexpectedUiAlerts.push({ message, level: type });
        }
      },
    } as never,
  });

  const assertCleanHost = () => {
    expect(extensionErrors).toEqual([]);
    if (!opts.allowWarnings) {
      expect(unexpectedUiAlerts).toEqual([]);
      const anomalies = metrics.filter((m) => m.event === "context_projection_anomaly");
      expect(anomalies).toEqual([]);
    }
  };

  return {
    root,
    cwd,
    sm,
    session,
    modelRuntime,
    llm,
    metrics,
    assertCleanHost,
    async dispose() {
      try {
        assertCleanHost();
      } finally {
        session.dispose();
        await llm.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

describe("pi-context real Pi host integration regressions", () => {
  test("A16 & A17: hidden declarations, forced system prompt, compaction single-count, and post-usage shrink floor", async () => {
    const BIG = "Document the verification path and invariant.\n".repeat(260);
    const state: {
      hideCatalog: boolean;
      activeNames?: string[] | undefined;
      forced?: string | undefined;
      extraSection?: string | undefined;
    } = { hideCatalog: false };

    const catalogTool = {
      name: "project_catalog",
      description: "Look up one project code.",
      label: "catalog",
      parameters: Type.Object({ path: Type.Optional(Type.String({ description: BIG })) }),
      defaultActive: false,
      execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    };

    const hiderTool = {
      name: "loadout_hider",
      description: "Hides catalog declaration from provider requests when enabled.",
      label: "hider",
      parameters: Type.Object({}),
      defaultActive: false,
      prepareLoadout: () => (state.hideCatalog ? { hiddenDeclarations: ["project_catalog"] } : {}),
      execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
    };

    const driverFactory: ExtensionFactory = (pi) => {
      pi.registerTool(catalogTool as never);
      pi.registerTool(hiderTool as never);
      pi.on("session_before_compact", (event) => ({
        compaction: {
          summary: "Earlier inspection complete.",
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
        },
      }));
      pi.on("before_agent_start", (event) => {
        if (state.extraSection !== undefined) {
          event.systemPromptOptions.sections = {
            ...event.systemPromptOptions.sections,
            audit_rules: state.extraSection,
          };
        }
        if (state.activeNames) {
          pi.setActiveTools(state.activeNames);
        }
        if (state.forced !== undefined) {
          return { systemPrompt: state.forced };
        }
        return undefined;
      });
    };

    const queue: ScriptedReply[] = [
      // Turn 1: baseline no-usage
      { tool: "read", id: "r1", args: { path: "note.txt" } },
      { text: "Baseline done." },
      // Turn 2: hidden catalog (should NOT inflate no-usage viewport)
      { tool: "read", id: "r2", args: { path: "note.txt" } },
      { text: "Hidden done." },
      // Turn 3: short forced prompt
      { text: "Short forced done." },
      // Turn 4: long forced prompt (must raise no-usage viewport)
      { text: "Long forced done." },
      // Turn 5: post-compaction single-count turn (session_before_compact supplies summary)
      { tool: "read", id: "r3", args: { path: "note.txt" } },
      { text: "Post-compaction done." },
      // Turn 6: establish real provider usage with huge visible catalog + big section (smaller reported usage so shrink drops below floor)
      {
        text: "Usage anchored.",
        usage: { prompt_tokens: 8_000, completion_tokens: 200, total_tokens: 8_200 },
      },
      // Turn 7: drop huge catalog + section -> huge negative delta drops below visible content floor and falls back to visible estimate
      { text: "Shrunk done." },
    ];

    const host = await createRealPiHost({ queue, extraFactories: [driverFactory] });
    try {
      const baseTools = host.session.getActiveToolNames();

      // Turn 1: visible baseline without catalog
      state.activeNames = [...baseTools, "loadout_hider"];
      state.hideCatalog = true;
      await host.session.prompt("Inspect note.");
      const t1Views = host.metrics.filter((m) => m.event === "viewport_eval");
      const baseNoUsage = t1Views.at(-1)?.totalTokens ?? 0;
      expect(baseNoUsage).toBeGreaterThan(0);

      // Turn 2: activate big project_catalog while loadout_hider hides its declaration
      const beforeT2 = host.metrics.length;
      const beforeReq2 = host.llm.requests.length;
      state.activeNames = [...baseTools, "loadout_hider", "project_catalog"];
      state.hideCatalog = true;
      await host.session.prompt("Inspect note.");
      const t2Wire = host.llm.requests[beforeReq2] as { tools?: Array<{ function?: { name?: string } }> };
      expect((t2Wire.tools ?? []).some((t) => t.function?.name === "project_catalog")).toBe(false);
      const t2Views = host.metrics.slice(beforeT2).filter((m) => m.event === "viewport_eval");
      const hiddenUserTotal = t2Views[0]?.totalTokens ?? 0;
      // Hidden catalog schema (~3000+ tokens) must NOT inflate totalTokens
      expect(hiddenUserTotal - baseNoUsage).toBeLessThan(200);

      // Turn 3 & 4: forced system prompt length change must be reflected
      const beforeT3 = host.metrics.length;
      state.forced = "Short forced policy.";
      await host.session.prompt("Policy check.");
      const shortForcedTokens =
        host.metrics.slice(beforeT3).filter((m) => m.event === "viewport_eval")[0]?.totalTokens ?? 0;

      const beforeT4 = host.metrics.length;
      state.forced = `Long forced policy:\n${BIG}`;
      await host.session.prompt("Policy check. " + "stable history context ".repeat(40));
      const longForcedTokens =
        host.metrics.slice(beforeT4).filter((m) => m.event === "viewport_eval")[0]?.totalTokens ?? 0;
      expect(longForcedTokens - shortForcedTokens).toBeGreaterThan(2_000);

      // Real compaction: system load from compaction.systemMessage + post-compaction must be counted once
      state.forced = undefined;
      state.hideCatalog = false;
      state.activeNames = [...baseTools, "project_catalog"];
      state.extraSection = BIG;
      await host.session.compact();
      const compEntry = host.sm.getBranch().at(-1);
      expect(compEntry?.type).toBe("compaction");
      const beforeCompTurn = host.metrics.length;
      await host.session.prompt("Inspect after compaction.");
      const postCompEval = host.metrics.slice(beforeCompTurn).filter((m) => m.event === "viewport_eval")[0];
      expect(postCompEval?.hasBranchUsage).toBe(false);
      // Pre-compaction system load must not be double-counted (single catalog + single BIG section < 15k)
      expect(postCompEval?.totalTokens ?? 0).toBeGreaterThan(5_000);
      expect(postCompEval?.totalTokens ?? 0).toBeLessThan(15_000);

      // Anchor real usage with huge visible catalog + 4x BIG section (~15k system load vs 8.2k reported usage)
      state.extraSection = BIG.repeat(4);
      await host.session.prompt("Anchor usage.");

      // Drop huge catalog + section: negative sysDelta (~-15k) pushes 8.2k - 15k below visible content floor,
      // forcing fallback to current visible load estimation (totalSource === "estimated")
      const beforeShrink = host.metrics.length;
      state.activeNames = baseTools;
      state.extraSection = undefined;
      await host.session.prompt("After shrink.");
      const shrunkEval = host.metrics.slice(beforeShrink).filter((m) => m.event === "viewport_eval")[0];
      expect(shrunkEval?.hasBranchUsage).toBe(true);
      expect(shrunkEval?.totalSource).toBe("estimated");
      expect(shrunkEval?.totalTokens ?? 0).toBeGreaterThan(shrunkEval?.estimatedTotal ?? 0);
    } finally {
      await host.dispose();
    }
  });

  test("A25: virtual model physical route switch + no-op virtual reselection preserves boundary & usage", async () => {
    let routeIdx = 0;
    let modelA: unknown;
    let modelB: unknown;
    const virtualFactory: ExtensionFactory = (pi) => {
      pi.registerVirtualModel({
        provider: "router",
        id: "auto",
        name: "Auto Router",
        contextWindow: 100_000,
        route: async () => {
          const target = routeIdx === 0 ? modelA : modelB;
          routeIdx++;
          return { model: target as never, thinkingLevel: "off" };
        },
      });
    };

    const queue: ScriptedReply[] = [
      {
        tool: "read",
        id: "v1",
        args: { path: "note.txt" },
        usage: { prompt_tokens: 15_000, completion_tokens: 100, total_tokens: 15_100 },
      },
      {
        text: "Routed to B.",
        usage: { prompt_tokens: 55_000, completion_tokens: 120, total_tokens: 55_120 },
      },
      { text: "Still on B after no-op reselect." },
      { text: "After explicit switch back to A." },
    ];

    const host = await createRealPiHost({ queue, extraFactories: [virtualFactory] });
    try {
      modelA = host.modelRuntime.getModel("lab", "A");
      modelB = host.modelRuntime.getModel("lab", "B");
      const virtualModel = host.modelRuntime.getModel("router", "auto");
      expect(virtualModel).toBeTruthy();
      await host.session.setModel(virtualModel!);

      // Turn 1: routes first call to lab/A, second call to lab/B -> physical switch opens new segment on lab/B
      await host.session.prompt("Start routed turn.");
      // Re-select the exact same virtual model router/auto (e.g. reconnect/wakeup) -> must remain a no-op!
      await host.session.setModel(virtualModel!);

      const beforeT2 = host.metrics.length;
      await host.session.prompt("Continue after no-op reselect.");
      const t2Eval = host.metrics.slice(beforeT2).filter((m) => m.event === "viewport_eval")[0];
      expect(t2Eval?.hasBranchUsage).toBe(true);
      expect(t2Eval?.totalTokens ?? 0).toBeGreaterThan(50_000);

      // Explicit switch to physical lab/A must still open a new segment (drops B's usage)
      await host.session.setModel(modelA as never);
      const beforeT3 = host.metrics.length;
      await host.session.prompt("Switched back to A.");
      const t3Eval = host.metrics.slice(beforeT3).filter((m) => m.event === "viewport_eval")[0];
      expect(t3Eval?.hasBranchUsage).toBe(false);
    } finally {
      await host.dispose();
    }
  });

  test("A27: /tree retry anchored on host system patch delivers archive hints with or without new sections patch", async () => {
    let sectionBody = "Review rules v1.";
    const patchFactory: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", (event) => {
        event.systemPromptOptions.sections = {
          ...event.systemPromptOptions.sections,
          review_notes: sectionBody,
        };
      });
    };

    const queue: ScriptedReply[] = [
      { text: "Archived dead-end answer." },
      { text: "First retry answer." },
      { text: "Second retry with updated section." },
    ];

    const host = await createRealPiHost({
      queue,
      extraFactories: [patchFactory],
      archiveHints: {
        enabled: true,
        provider: "typesafe",
        model: "jev-latest",
      },
    });
    try {
      // Turn 1 creates a system sections patch right before the user message, then assistant reply
      await host.session.prompt("Resume cache key selection from notes.");
      const firstUser = host.sm.getBranch().find((e) => e.type === "message" && e.message.role === "user");
      expect(firstUser?.parentId).toBeTruthy();

      // Navigate to the user node's parent (the host system patch entry) just like /tree user retry
      await host.session.navigateTree(firstUser!.parentId!, { summarize: false });

      // Retry 1: no new sections patch inserted; sampled leaf IS the system patch entry itself
      const beforeR1 = host.metrics.length;
      await host.session.prompt("Resume cache key selection from notes.");
      const r1Delivery = host.metrics.slice(beforeR1).find((m) => m.event === "archive_hints_delivery");
      expect(r1Delivery?.status).toBe("delivered");

      // Retry 2: navigate back to the same system patch entry and mutate sections so Pi inserts a new patch
      await host.session.navigateTree(firstUser!.parentId!, { summarize: false });
      sectionBody = "Review rules v2.";
      const beforeR2 = host.metrics.length;
      await host.session.prompt("Resume cache key selection from notes.");
      const r2Delivery = host.metrics.slice(beforeR2).find((m) => m.event === "archive_hints_delivery");
      expect(r2Delivery?.status).toBe("delivered");
    } finally {
      await host.dispose();
    }
  });
});