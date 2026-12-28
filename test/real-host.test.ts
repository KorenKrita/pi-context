import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { buildSessionIndex, createAcmExtension } from "../src/index.js";
import { estimateEntryTokens, estimateTextTokens, isContentBearingEntry, sliceEffectiveBranch } from "../src/coords.js";
import { buildPathPayload, buildTreePayload } from "../src/queries.js";
import { buildTurnViewportWithDiagnostics } from "../src/telemetry.js";
import type { AcmMetricRecord } from "../src/metrics.js";

type ScriptedReply =
  | {
      text: string;
      streamError?: boolean;
      holdOpen?: boolean;
      delayMs?: number;
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    }
  | {
      tool: string;
      id?: string;
      args?: Record<string, unknown>;
      preamble?: string;
      usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };

type SystemOneHandler = (
  body: Record<string, unknown>,
) =>
  | Record<string, unknown>
  | { status: number; body: unknown }
  | Promise<Record<string, unknown> | { status: number; body: unknown }>;

async function startLoopbackLlm(
  queue: ScriptedReply[],
  onSystemOne?: SystemOneHandler,
): Promise<{
  endpoint: string;
  requests: Array<Record<string, unknown>>;
  systemOneRequests: Array<Record<string, unknown>>;
  close: () => Promise<void>;
}> {
  const requests: Array<Record<string, unknown>> = [];
  const systemOneRequests: Array<Record<string, unknown>> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      if (req.url === "/systemone") {
        systemOneRequests.push(body);
        if (onSystemOne) {
          void Promise.resolve(onSystemOne(body)).then((custom) => {
            if (res.writableEnded) return;
            if ("status" in custom && typeof custom.status === "number") {
              res.writeHead(custom.status, { "content-type": "application/json" });
              res.end(JSON.stringify(custom.body));
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ answers: custom }));
          });
          return;
        }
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
      const sendReply = () => {
        if (res.writableEnded || req.destroyed) return;
        const delta =
          "text" in next
            ? { role: "assistant", content: next.text }
            : {
                role: "assistant",
                ...(next.preamble ? { content: next.preamble } : {}),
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
        if ("streamError" in next && next.streamError) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(pkt(delta, null));
          res.end("data: [DONE]\n\n");
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(pkt(delta, null));
        if ("holdOpen" in next && next.holdOpen) return;
        res.write(pkt({}, finish, next.usage));
        res.end("data: [DONE]\n\n");
      };
      if ("delayMs" in next && next.delayMs && next.delayMs > 0) {
        const timer = setTimeout(sendReply, next.delayMs);
        req.on("close", () => clearTimeout(timer));
      } else {
        sendReply();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("failed to bind loopback server");
  return {
    endpoint: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    systemOneRequests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface HostHarnessOptions {
  imageInput?: boolean;
  queue: ScriptedReply[];
  extraFactories?: ExtensionFactory[];
  archiveHints?: {
    shadow?: import("../src/archive-hints.js").ArchiveHintsShadowConfig;
    enabled: boolean;
    provider?: string;
    model?: string;
  };
  ambientJev?: {
    enabled?: boolean;
    cacheDir?: string | null;
  };
  onSystemOne?: SystemOneHandler;
  sessionManager?: SessionManager;
  retry?: boolean;
  allowWarnings?: boolean;
}

async function createRealPiHost(opts: HostHarnessOptions) {
  const root = mkdtempSync(join(tmpdir(), "pi-context-real-host-"));
  const cwd = join(root, "work");
  const agentDir = join(root, "agent");
  const sessionsDir = join(root, "sessions");
  const ambientDir = join(root, "ambient");
  writeFileSync(join(root, ".keep"), "");
  const fs = await import("node:fs");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  writeFileSync(join(cwd, "note.txt"), "Real Pi host integration note.\n");

  const llm = await startLoopbackLlm(opts.queue, opts.onSystemOne);
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        lab: {
          baseUrl: llm.endpoint,
          api: "openai-completions",
          apiKey: "loopback",
          models: [
            { id: "A", contextWindow: 100_000, maxTokens: 2048, ...(opts.imageInput ? { input: ["text", "image"] } : {}) },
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
  if (opts.archiveHints?.enabled || opts.ambientJev?.enabled) {
    modelRuntime.registerProvider("typesafe", {
      baseUrl: llm.endpoint.replace(/\/v1$/, ""),
      apiKey: "loopback-fixture",
    });
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 200 },
    retry: opts.retry ? { enabled: true, maxRetries: 1, baseDelayMs: 5 } : { enabled: false },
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
    ambientJev: opts.ambientJev
      ? {
          ...opts.ambientJev,
          cacheDir: opts.ambientJev.cacheDir === undefined ? ambientDir : opts.ambientJev.cacheDir,
        }
      : { enabled: false, cacheDir: null },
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
  test("reply reminder follows long tool runs without changing the next request prefix or the session log", async () => {
    const prior = process.env.PI_ACM_REPLY_REMINDER;
    const note = "Explain in shared terms.";
    process.env.PI_ACM_REPLY_REMINDER = note;
    const queue: ScriptedReply[] = Array.from({ length: 7 }, (_, i) => ({ tool: "acm_tree", id: `tree-${i}`, args: {} }));
    queue.push({ text: "Done" }, { tool: "acm_tree", id: "next" }, { text: "Ok" });
    try {
      const host = await createRealPiHost({ queue });
      try {
        await host.session.prompt("Inspect");
        await host.session.prompt("Again");
        const sent = host.llm.requests.map((r) => r.messages as Array<{ role: string; content: unknown }>);
        expect(JSON.stringify(sent[5])).not.toContain(note);
        expect(JSON.stringify(sent[6]!.at(-1))).toContain(note);
        expect(sent[7]!.slice(0, sent[6]!.length)).toEqual(sent[6]!);
        expect(JSON.stringify(sent.at(-1)).split(note)).toHaveLength(2);
        expect(JSON.stringify(host.sm.getEntries())).not.toContain(note);
      } finally {
        await host.dispose();
      }
    } finally {
      if (prior === undefined) delete process.env.PI_ACM_REPLY_REMINDER;
      else process.env.PI_ACM_REPLY_REMINDER = prior;
    }
  });

  test("archived image selection follows the version shown by acm_read, not the latest sibling edit", async () => {
    const queue: ScriptedReply[] = [];
    const host = await createRealPiHost({ queue, imageInput: true });
    const say = async () => {
      queue.push({ text: "Done" });
      await host.session.prompt("Continue");
    };
    const pic = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
    const line = () => `L${host.sm.getEntries().length + 1}`;
    try {
      await say();
      const base = host.sm.getLeafId()!;
      const id = host.sm.appendMessage({ role: "user", content: [pic("YQ=="), pic("Yg==")], timestamp: Date.now() });
      const ref = line();
      const first = host.sm.appendContextEdit(id, { content: [pic("YQ==")] });
      await say();
      const to = line();
      await host.session.navigateTree(first, { summarize: false });
      host.sm.appendContextEdit(id, { content: [pic("Yg==")] });
      await say();
      await host.session.navigateTree(base, { summarize: false });
      const pick = { ref, images: [1] };
      queue.push({ tool: "acm_read", args: pick }, { text: "Read" });
      await host.session.prompt("Read the archived image");
      expect(JSON.stringify(host.llm.requests.at(-1)?.messages)).toContain("YQ==");
      queue.push({ tool: "acm_graft", args: { to, payload: [pick], headline: "pick" } }, { text: "Done" });
      await host.session.prompt("Carry it");
      const messages = JSON.stringify(host.llm.requests.at(-1)?.messages);
      expect(messages).toContain("historical verbatim");
      expect(messages).toContain("YQ==");
      expect(messages).not.toContain("Yg==");
    } finally { await host.dispose(); }
  });

  test("image selectors reject host coercion, stale anchors and shifted image ordinals", async () => {
    const queue: ScriptedReply[] = [];
    const host = await createRealPiHost({ queue, imageInput: true });
    const pic = (data: string) => ({ type: "image" as const, data, mimeType: "image/png" });
    try {
      const id = host.sm.appendMessage({ role: "user", content: [pic("YQ=="), pic("Yg==")], timestamp: Date.now() });
      const ref = `L${host.sm.getEntries().length + 1}`;
      const request = async (selector: unknown, to = "root", read = false) => {
        const block = { ref, images: selector };
        const tool = read ? "acm_read" : "acm_graft";
        queue.push({ tool, id: "pick", args: read ? block : { to, payload: [block], headline: "pick", forceRoot: true } }, { text: "Done" });
        await host.session.prompt("Pick");
        return host.sm.getEntries().findLast(e => e.type === "message" && e.message.role === "toolResult") as any;
      };
      expect((await request([1.5], "root", true)).message.isError).toBe(true);
      expect((await request(1)).message.isError).toBe(true);
      const sourceLeaf = host.sm.getLeafId()!;
      expect((await request([1])).message.isError).toBe(false);
      expect(JSON.stringify(host.llm.requests.at(-1)?.messages)).toContain("YQ==");
      const handoff = host.sm.getLeafId()!;
      await host.session.navigateTree(sourceLeaf, { summarize: false });
      host.sm.appendContextEdit(id, { content: [pic("Yg==")] });
      const stale = await request([1], ref);
      expect(stale.message.isError).toBe(true);
      expect(stale.message.content[0].text).toContain("differs at the target");
      await host.session.navigateTree(handoff, { summarize: false });
      queue.push({ text: "Done" });
      await host.session.prompt("Resume");
      const resumed = JSON.stringify(host.llm.requests.at(-1)?.messages);
      expect(resumed).toContain("historical verbatim");
      expect(resumed).not.toMatch(/YQ==|Yg==/);
    } finally { await host.dispose(); }
  });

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

  test("Contextual recall: self-contained questions skip both checks after an archive hit", async () => {
    const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
    process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
    const queue: ScriptedReply[] = [];
    const host = await createRealPiHost({
      queue, ambientJev: { enabled: false }, archiveHints: { enabled: true, shadow: { enabled: true } },
      onSystemOne({ state, questions }: any) {
        const choice = Object.keys(state.archived_branches ?? {})[0];
        return Object.fromEntries(Object.keys(questions).map(k => [k, k === "which_archived_branch"
          ? { type: "choice", choice, probabilities: { [choice!]: 1 }, confidence: 1 }
          : { type: "noul", noul: k === "resumes_archived" ? 0.98 : 0.01 }]));
      },
    });
    try {
      queue.push({ text: "Ready." }, { text: "Limit 6." }, { text: "Noted." });
      await host.session.prompt("开始");
      const fork = host.sm.getLeafId()!;
      await host.session.prompt("记录上限");
      await host.session.navigateTree(fork, { summarize: false });
      await host.session.prompt("继续");
      expect(JSON.stringify(host.llm.requests.at(-1)).includes("archived branches:")).toBe(true);
      for (const ask of ["第一题：2 + 2 = ?", "第一次做这道题：2 加 2 是多少？"]) {
        const calls = host.llm.systemOneRequests.length;
        queue.push({ text: "4" });
        await host.session.prompt(ask);
        expect(host.llm.systemOneRequests).toHaveLength(calls);
        expect(host.metrics.findLast(m => m.event === "archive_hints_eval")?.outcome).toBe("skipped_no_recall_cue");
        const tailMsg = (host.llm.requests.at(-1) as { messages?: unknown[] } | undefined)?.messages?.at(-1);
        expect(JSON.stringify(tailMsg)).not.toContain("archived branches:");
      }
    } finally {
      if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
      else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
      await host.dispose();
    }
  });

  test("Contextual recall: explicit short topics outrank earlier sliding fragments", async () => {
    const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
    process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
    const queue: ScriptedReply[] = [];
    const host = await createRealPiHost({ queue, archiveHints: { enabled: true } });
    try {
      const say = async (text: string, reply = "收到。") => {
        queue.push({ text: reply });
        await host.session.prompt(text);
      };
      await say("开始。");
      const fork = host.sm.getLeafId()!;
      await say("备案。", "青禾：上限 6。");
      await say("灯修好了吗？", "修好了。");
      const topic = "请复核生产环境中缩略图异步任务队列容量配置变更影响范围以及现行部署计划细节，另外确认青禾方案。重点：青禾？";
      for (const prior of [false, true]) {
        await host.session.navigateTree(fork, { summarize: false });
        await say(topic);
        if (prior) await say("那上限是多少？");
        const state = host.llm.systemOneRequests.filter(r => r.model === "jev-latest").at(-1)!.state as any;
        expect(JSON.stringify(state.archived_branches)).toContain("青禾：上限 6。");
      }
    } finally {
      if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
      else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
      await host.dispose();
    }
  });

  test("Contextual recall: queued extension and user follow-ups with identical text have different provenance", async () => {
    const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
    process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
    const queue: ScriptedReply[] = [];
    let fromExtension = false;
    const host = await createRealPiHost({ queue, archiveHints: { enabled: true }, extraFactories: [pi => {
      pi.on("tool_execution_start", async e => {
        if (e.toolName !== "acm_tree") return;
        if (fromExtension) pi.sendUserMessage("霞光？", { deliverAs: "followUp" });
        else await host.session.followUp("霞光？");
      });
    }] });
    try {
      queue.push({ text: "收到。" });
      await host.session.prompt("开始。");
      const fork = host.sm.getLeafId()!;
      for (const record of ["青禾：上限 6。", "霞光：标记 9。"]) {
        queue.push({ text: record }, { text: "修好了。" });
        await host.session.prompt("备案。");
        await host.session.prompt("灯修好了吗？");
        await host.session.navigateTree(fork, { summarize: false });
      }
      for (fromExtension of [false, true]) {
        queue.push({ tool: "acm_tree", args: {} }, { text: "查完了。" }, { text: "收到。" }, { text: "好了。" });
        await host.session.prompt("青禾？");
        expect(queue).toHaveLength(1);
        await host.session.prompt("请复核生产环境中缩略图异步任务队列容量配置变更影响范围。数值是多少？");
        const state = host.llm.systemOneRequests.filter(r => r.model === "jev-latest").at(-1)!.state as any;
        const cards = JSON.stringify(state.archived_branches);
        expect(cards).toContain(fromExtension ? "青禾：上限 6。" : "霞光：标记 9。");
        expect(cards).not.toContain(fromExtension ? "霞光：标记 9。" : "青禾：上限 6。");
        queue.push({ tool: "acm_path", args: { view: "dialogue", role: "user", includeText: true } }, { text: "Done" });
        await host.session.prompt("List user messages");
        const path = host.sm.getEntries().findLast(e => e.type === "message" && e.message.role === "toolResult") as any;
        expect(JSON.parse(path.message.content[0].text).nodes.filter((n: any) => n.text === "霞光？")).toHaveLength(1);
      }
    } finally {
      if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
      else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
      await host.dispose();
    }
  });

  test("Contextual recall: recheck retains the last user fact when the assistant never answered", async () => {
    const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
    process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
    const queue: ScriptedReply[] = [];
    const host = await createRealPiHost({
      queue, archiveHints: { enabled: true, shadow: { enabled: false } },
      onSystemOne(body) {
        const state = body.state as any;
        if (state.evidence) {
          const noul = JSON.stringify(state.evidence).includes("Z14 and Z15") ? 0.85 : 0.05;
          return { same: { type: "noul", noul }, needed: { type: "noul", noul } };
        }
        return Object.fromEntries(Object.keys(body.questions ?? {}).map(k => {
          if (k !== "which_archived_branch") return [k, { type: "noul", noul: k === "recalls_archived" ? 0.85 : 0.01 }];
          const key = Object.keys(state.archived_branches)[0]!;
          return [k, { type: "choice", choice: key, confidence: 0.8, probabilities: { [key]: 0.8, current_only: 0.2 } }];
        }));
      },
    });
    try {
      const stopBeforeReply = async (text: string) => {
        const before = host.llm.requests.length;
        queue.push({ text: "Okay.", delayMs: 2500 });
        const pending = host.session.prompt(text);
        const deadline = Date.now() + 1500;
        while (host.llm.requests.length === before && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
        try { expect(host.llm.requests.length).toBe(before + 1); }
        finally { await host.session.abort(); await pending; }
      };
      queue.push({ text: "Ready." });
      await host.session.prompt("Travel notebook");
      const fork = host.sm.getLeafId()!;
      await stopBeforeReply("Do those station lockers take coins?");
      // Keep the fact beyond the 72-character branch label derived from the user message.
      await stopBeforeReply("I checked the receipt in the pocket of my winter coat and found the following note: our bags were stowed in Z14 and Z15.");
      await host.session.navigateTree(fork, { summarize: false });
      queue.push({ text: "Done." });
      await host.session.prompt("Which lockers did we use?");
      const state = host.llm.systemOneRequests.at(-1)!.state as any;
      expect(state.evidence.passage).toContain("take coins");
      expect(state.evidence.last_exchange).toContain("Z14 and Z15");
      const prompt = JSON.stringify(host.llm.requests.at(-1));
      expect(prompt).toContain("archived branches:");
      expect(prompt).not.toContain("Z14 and Z15");
    } finally {
      if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
      else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
      await host.dispose();
    }
  });

  test("Contextual recall: Pi rechecks a visible branch and delivers its coordinate, not its evidence", async () => {
    const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
    process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
    const seen: string[] = [];
    const queue: ScriptedReply[] = [];
    const host = await createRealPiHost({
      queue, ambientJev: { enabled: false }, archiveHints: { enabled: true },
      onSystemOne(body) {
        const state = body.state as any;
        if (state.evidence) seen.push(state.evidence.passage);
        return Object.fromEntries(Object.keys(body.questions ?? {}).map(k => {
          if (k !== "which_archived_branch") return [k, { type: "noul", noul: ["recalls_archived", "same", "needed"].includes(k) ? 0.9 : 0.01 }];
          const keys = Object.keys(state.archived_branches);
          return [k, { type: "choice", choice: keys[0], confidence: 0.8,
            probabilities: { [keys[0]!]: 0.8, [keys[1]!]: 0.1, current_only: 0.1 } }];
        }));
      },
    });
    try {
      queue.push({ text: "Ready." }, { text: "The wrapper code was ZINC-48." }, { text: "Unrelated." }, { text: "Okay." }, { text: "Done." });
      await host.session.prompt("Start");
      const fork = host.sm.getLeafId()!;
      await host.session.prompt("Check packaging");
      const answer = host.sm.getLeafId()!;
      await host.session.navigateTree(fork, { summarize: false });
      await host.session.prompt("Switch focus");
      await host.session.navigateTree(fork, { summarize: false });
      await host.session.prompt("Let's return to the wrapper");
      seen.length = 0;
      await host.session.prompt("What was the code?");
      expect(seen).toEqual(["The wrapper code was ZINC-48."]);
      const wire = JSON.stringify(host.llm.requests.at(-1));
      expect(wire).toContain("archived branches:");
      const index = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const question = index.byId.get(answer)!.parentId!;
      expect(wire).toContain(`(dialogue L${index.lineById.get(question)}, L${index.lineById.get(answer)})`);
      expect(wire).not.toContain("ZINC-48");
    } finally {
      if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
      else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
      await host.dispose();
    }
  });
  for (const mode of ["queued", "edited", "carried", "direct", "implicit"]) {
    test(`Contextual recall: archived evidence after navigation (${mode})`, async () => {
      const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
      process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
      const queue: ScriptedReply[] = [];
      const fact = "FalconSpool limit is 17 kg.";
      const host = await createRealPiHost({
        queue, archiveHints: { enabled: true, shadow: { enabled: false } }, ambientJev: { enabled: false },
        extraFactories: mode === "queued" ? [pi => {
          pi.on("tool_execution_start", e => {
            if (e.toolName === "acm_tree") pi.sendUserMessage(fact, { deliverAs: "followUp" });
          });
        }] : [],
        onSystemOne(body) {
          const cards = (body.state as any).archived_branches;
          const key = Object.keys(cards).find(k => JSON.stringify(cards[k]).includes(" kg")) ?? "current_only";
          return Object.fromEntries(Object.keys(body.questions ?? {}).map(k => [k, k === "which_archived_branch"
            ? { type: "choice", choice: key, confidence: 1, probabilities: { [key]: 1 } }
            : { type: "noul", noul: k === "recalls_archived" ? 1 : 0 }]));
        },
      });
      const say = async (ask: string, text = "Okay.") => { queue.push({ text }); await host.session.prompt(ask); };
      const nav = (id: string) => host.session.navigateTree(id, { summarize: false });
      const line = (id: string) => `L${host.sm.getEntries().findIndex(e => e.id === id) + 2}`;
      try {
        await say("Start");
        const fork = host.sm.getLeafId()!;
        if (mode === "queued") {
          queue.push({ tool: "acm_tree", args: {} }, { text: "Tree." }, { text: "Noted." });
          await host.session.prompt("Check structure.");
          expect(host.sm.getEntries().some(e => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes(fact))).toBe(true);
        } else if (mode === "implicit") await say("Log FalconSpool limit.", "Approved 62 kg. " + "Inspection passed. ".repeat(42));
        else await say("Record approval.", fact);
        const source = host.sm.getLeafId()!;
        if (mode === "direct" || mode === "implicit") {
          for (let i = 0; i < (mode === "direct" ? 58 : 18); i++) {
            await nav(fork);
            await say(mode === "direct" ? "库存".repeat(220) + i : `Stock ${i}`, "收货正常。".repeat(174));
          }
          await nav(fork);
        } else {
          await say("Check parking");
          await nav(source);
          await say("Check lamps");
          if (mode === "edited") host.sm.appendContextEdit(source, { content: [{ type: "text", text: "FalconSpool limit is 21 kg." }] });
          if (mode === "carried") {
            queue.push({ tool: "acm_graft", args: { to: line(fork), headline: "Notes", payload: [{ ref: line(source) }] } }, { text: "Ready." });
            await host.session.prompt("Bring the fact.");
          } else await nav(fork);
        }
        await say("FalconSpool limit?");
        const state = host.llm.systemOneRequests.at(-1)!.state as any;
        const cards = JSON.stringify(state.archived_branches);
        const prompt = JSON.stringify(host.llm.requests.at(-1)?.messages);
        if (mode === "implicit") expect(cards).toContain("Approved 62 kg");
        if (mode === "direct") expect(cards).toContain(fact);
        if (mode === "carried") expect(state.active_branch.carried_refs[line(source)]).toContain(fact);
        if (mode === "carried" || mode === "queued") expect(cards).not.toContain(fact);
        if (mode === "edited") {
          expect(cards).toContain("21 kg");
          expect(prompt).toContain("archived branches:");
          expect(prompt).not.toContain(`(dialogue ${line(source)})`);
        }
      } finally {
        if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
        else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
        await host.dispose();
      }
    });
  }

  for (const mode of ["unanswered", "cancelled", "pronoun", "standard"]) {
    test(`Contextual recall: factual dialogue coordinates for ${mode}`, async () => {
      const previous = process.env.PI_ACM_CONTEXTUAL_RECALL;
      process.env.PI_ACM_CONTEXTUAL_RECALL = "1";
      const queue: ScriptedReply[] = [];
      const host = await createRealPiHost({
        queue, ambientJev: { enabled: false }, archiveHints: { enabled: true, shadow: { enabled: false } },
        onSystemOne(body) {
          const cards = (body.state as any).archived_branches;
          const key = Object.keys(cards).find(k => cards[k].user_ask?.startsWith("Packaging")) ?? Object.keys(cards)[0]!;
          return Object.fromEntries(Object.keys(body.questions ?? {}).map(k => [k, k === "which_archived_branch"
            ? { type: "choice", choice: key, confidence: 1, probabilities: { [key]: 1 } }
            : { type: "noul", noul: k === "recalls_archived" ? 1 : 0 }]));
        },
      });
      const say = async (user: string, text: string) => {
        queue.push({ text });
        await host.session.prompt(user);
      };
      try {
        await say("Start", "Ready.");
        const fork = host.sm.getLeafId()!;
        if (mode === "standard") {
          for (let i = 0; i < 32; i++) {
            await say("库存核对".repeat(280) + i, "库存核对完毕。".repeat(260));
            await host.session.navigateTree(fork, { summarize: false });
          }
        }
        const stopped = mode === "unanswered" || mode === "cancelled";
        if (stopped || mode === "standard") await say("Inspect wrapper", "Wrapper pending.");
        const question = host.sm.getEntries().length + 2;
        if (mode === "unanswered") {
          const sent = host.llm.requests.length;
          queue.push({ text: "No reply yet.", delayMs: 2500 });
          const pending = host.session.prompt("Packaging: label Z14");
          const deadline = Date.now() + 1500;
          while (host.llm.requests.length === sent && Date.now() < deadline) await new Promise(r => setTimeout(r, 5));
          try { expect(host.llm.requests.length).toBe(sent + 1); }
          finally { await host.session.abort(); await pending; }
        } else if (mode === "cancelled") {
          const ready = Promise.withResolvers<void>();
          const unsub = host.session.subscribe(ev => {
            if (ev.type === "message_update" && JSON.stringify(ev.message).includes("partial draft")) ready.resolve();
          });
          queue.push({ text: "partial draft: which label?", holdOpen: true });
          const pending = host.session.prompt("Packaging: label Z14");
          const timer = setTimeout(() => ready.reject(new Error("No partial reply")), 2500);
          try { await ready.promise; }
          finally { clearTimeout(timer); unsub(); await host.session.abort(); await pending; }
          await say("Packaging: done", "Noted.");
        } else {
          await say("Packaging discussion", "Code Z14.");
        }
        await host.session.navigateTree(fork, { summarize: false });
        await say("Continue.", "We need the packaging label.");
        await say(mode === "pronoun" ? "What was it?" : "Which label?", "Done.");
        const req = host.llm.systemOneRequests.at(-1)!;
        if (mode === "cancelled") expect(JSON.stringify(req.state)).not.toContain("partial draft");
        if (mode === "standard") expect(JSON.stringify(req.questions)).toContain("current_only");
        const prompt = JSON.stringify(host.llm.requests.at(-1)?.messages);
        const answerIdx = host.sm.getEntries().findIndex(
          (e) => e.type === "message" && e.message.role === "assistant" && JSON.stringify(e.message.content).includes("Code Z14"),
        );
        const expected = stopped ? `L${question}` : `L${question}, L${answerIdx + 2}`;
        expect(prompt).toContain(`(dialogue ${expected})`);
        expect(prompt).not.toContain("partial draft");
      } finally {
        if (previous === undefined) delete process.env.PI_ACM_CONTEXTUAL_RECALL;
        else process.env.PI_ACM_CONTEXTUAL_RECALL = previous;
        await host.dispose();
      }
    });
  }
  for (const step of ["retry", "read"]) {
    test(`factual guard survives ${step} without leaking into history or another prompt`, async () => {
      const queue: ScriptedReply[] = [{ text: "Ready" }, { text: "Readings use 0.1°C." }];
      let recall = true;
      const host = await createRealPiHost({
        queue, retry: true, archiveHints: { enabled: true },
        onSystemOne(body) {
          const cards = (body.state as any).archived_branches;
          if (!cards) return {};
          const key = Object.keys(cards)[0]!;
          return {
            recalls_archived: { type: "noul", noul: recall ? 0.99 : 0.01 },
            resumes_archived: { type: "noul", noul: 0.01 },
            repeats_dead_end: { type: "noul", noul: 0.01 },
            which_archived_branch: { type: "choice", choice: key, confidence: 1, probabilities: { [key]: 1 } },
          };
        },
      });
      try {
        await host.session.prompt("Start");
        const fork = host.sm.getLeafId()!;
        await host.session.prompt("Device S temperature storage");
        const ref = `L${host.sm.getEntries().length + 1}`;
        await host.session.navigateTree(fork, { summarize: false });
        const mark = host.llm.requests.length;
        queue.push(step === "retry" ? { text: "partial", streamError: true } : { tool: "acm_read", args: { ref } }, { text: "Unknown" });
        await host.session.prompt("Does device S use the same unit for alarm thresholds?");
        const reqSlice = host.llm.requests.slice(mark);
        const sent = reqSlice.map(r => JSON.stringify(r.messages));
        expect(sent.map(s => s.split("match the exact source").length - 1)).toEqual(step === "retry" ? [1, 1] : [1, 2]);
        if (step === "retry") {
          // Byte-for-byte identical retry preserves prompt cache prefix
          expect(sent[1]).toBe(sent[0]);
          expect(sent[1]).toContain("archived branches:");
        } else {
          const tailTool = JSON.stringify((reqSlice[1]!.messages as unknown[]).at(-1));
          expect(tailTool).toContain("match the exact source");
          expect(tailTool).not.toContain("archived branches:");
          expect(sent[1]).toContain("Readings use 0.1°C.");
        }
        // Raw message entries remain pure; only acm:view_snapshot custom entries persist the view.
        const rawMessages = host.sm.getEntries().filter((e) => e.type === "message");
        expect(JSON.stringify(rawMessages)).not.toContain("match the exact source");
        recall = false;
        queue.push({ text: "OK" });
        await host.session.prompt("An unrelated greeting");
        const unrelatedTail = JSON.stringify((host.llm.requests.at(-1)?.messages as unknown[] | undefined)?.at(-1));
        expect(unrelatedTail).not.toContain("match the exact source");
      } finally {
        await host.dispose();
      }
    });
  }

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

  test("A1/INC1/INC2 (real host): folded view preserves interior user L<n>, summary-carried open asks are recognized, and post-anchor context_edit updates target projection & cache label", async () => {
    const waitForMetric = async (pred: () => boolean, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const extractView = (req: Record<string, unknown>): string => {
      const msgs = (req.messages ?? []) as Array<{ content?: unknown }>;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const c = msgs[i]?.content;
        const txt =
          typeof c === "string"
            ? c
            : Array.isArray(c)
              ? c.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("\n")
              : "";
        const m = txt.match(/<acm_view>[\s\S]*?<\/acm_view>/);
        if (m) return m[0];
      }
      return "";
    };

    const bigLog = "CACHE_TRACE_ROW_PAYLOAD_".repeat(1600);
    const bulkToolFactory: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "read_trace",
        label: "Read Trace",
        description: "Return large deterministic trace log",
        parameters: Type.Object({ tag: Type.String() }),
        async execute(_id, params: { tag: string }) {
          const payload = params.tag === "POST" ? bigLog.repeat(5) : bigLog;
          return { content: [{ type: "text", text: `${params.tag}:${payload}` }], details: {} };
        },
      });
    };

    const queue: ScriptedReply[] = [
      // Turn 1: big tool read + reply (deferred obligation)
      { tool: "read_trace", id: "rt-1", args: { tag: "T1" }, usage: { prompt_tokens: 4_000, completion_tokens: 40, total_tokens: 4_040 } },
      { text: "Logged turn 1.", usage: { prompt_tokens: 18_000, completion_tokens: 40, total_tokens: 18_040 } },
      // Turn 2: graft to root carrying u1 verbatim into a milestone summary
      { tool: "acm_graft", id: "g-m1", args: { to: "root", headline: "Milestone", payload: [{ ref: "L5" }, { text: "Milestone carrying deferred item." }], forceRoot: true } },
      { text: "Milestone committed." },
      // Turns 3..9: 7 follow-up turns with tool reads so earlier turns fold in expanded <acm_view>
      ...Array.from({ length: 7 }, (_, i) => [
        { tool: "read_trace", id: `rt-f-${i}`, args: { tag: `F${i}` }, usage: { prompt_tokens: 10_000 + i * 7_000, completion_tokens: 30, total_tokens: 10_030 + i * 7_000 } } as ScriptedReply,
        { text: `Done ${i}.`, usage: { prompt_tokens: 17_000 + i * 7_000, completion_tokens: 30, total_tokens: 17_030 + i * 7_000 } } as ScriptedReply,
      ]).flat(),
      // Turn 10: triggers folded <acm_view>
      { text: "Observed folded view." },
      // After navigating back to Turn 1's reply (before milestone): run a follow-up + edit T1 toolResult
      { tool: "read_trace", id: "rt-post", args: { tag: "POST" }, usage: { prompt_tokens: 18_000, completion_tokens: 30, total_tokens: 18_030 } },
      { text: "Post trace done.", usage: { prompt_tokens: 55_000, completion_tokens: 30, total_tokens: 55_030 } },
      // Turn after context_edit shortening T1 toolResult
      { text: "Observed edited view." },
    ];

    const host = await createRealPiHost({
      queue,
      extraFactories: [bulkToolFactory],
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === "noul") {
            out[k] = { type: "noul", noul: k === "defers_future_topic" && String((body.state as any)?.turn_user_ask ?? "").includes("Defer rollback") ? 0.96 : 0.05 };
          } else if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks.includes("completed") ? "completed" : ks[0]!;
            out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.95 : 0.02])), confidence: 0.95 };
          }
        }
        return out;
      },
    });

    try {
      await host.session.prompt("Defer rollback checklist until handoff.");
      await waitForMetric(() => host.metrics.some((m) => m.event === "ambient_jev_eval" && m.trigger === "turn_tag" && m.outcome === "tagged"));
      const t1Leaf = host.sm.getLeafId()!;
      const t1Branch = host.sm.getBranch();
      const u1Entry = t1Branch.find((e) => e.type === "message" && e.message.role === "user")!;
      const t1ToolResult = t1Branch.find((e) => e.type === "message" && e.message.role === "toolResult")!;
      const idx1 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), t1Branch);
      const u1Ref = `L${idx1.lineById.get(u1Entry.id)!}`;
      // Fix graft ref in queued reply to exact u1Ref
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: u1Ref }, { text: "Milestone carrying deferred item." }];

      await host.session.prompt("Create milestone summary.");
      const milestoneEntry = host.sm.getBranch().find((e) => e.type === "branch_summary")!;
      const idxM = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const milestoneRef = `L${idxM.lineById.get(milestoneEntry.id)!}`;

      const interiorRefs: string[] = [];
      for (let i = 0; i < 7; i++) {
        await host.session.prompt(`Follow-up batch ${i}`);
        const lastUser = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
        const idxNow = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
        interiorRefs.push(`L${idxNow.lineById.get(lastUser.id)!}`);
      }

      const reqBeforeFold = host.llm.requests.length;
      await host.session.prompt("Inspect folded view and anchors.");
      const foldView = extractView(host.llm.requests[reqBeforeFold]!);
      // A1: every folded interior user message L<n> is listed individually
      for (const ref of interiorRefs) {
        expect(foldView).toContain(ref);
      }
      // INC1: milestone summary carries u1 verbatim -> must not flag "drops open u1Ref"
      expect(foldView).toContain(milestoneRef);
      expect(foldView).not.toContain(`drops open ${u1Ref}`);

      // INC2: navigate back to Turn 1's reply, run another big read, then shorten T1 toolResult via real appendContextEdit
      await host.session.navigateTree(t1Leaf, { summarize: false });
      await host.session.prompt("Run post-anchor trace.");
      host.sm.appendContextEdit(t1ToolResult.id, { content: [{ type: "text", text: "SHORT_EDITED_TRACE" }] });
      const reqBeforeEditView = host.llm.requests.length;
      await host.session.prompt("Pick anchor after edit.");
      const editView = extractView(host.llm.requests[reqBeforeEditView]!);
      expect(editView).toContain("prefix changed");
      expect(editView).not.toContain("safe anchors (prefix KV-cached):");
    } finally {
      await host.dispose();
    }
  });

  for (const scenario of ["tool anchor", "carried opener", "independent reminder", "proof only", "mixed task"]) {
    test(`Quoted closure: ${scenario}`, async () => {
      const queue: ScriptedReply[] = [];
      const usage = { prompt_tokens: 55_000, completion_tokens: 24, total_tokens: 55_024 };
      const host = await createRealPiHost({
        queue, ambientJev: { enabled: true, cacheDir: null },
        onSystemOne({ state, questions }: any) {
          return Object.fromEntries(Object.entries(questions).map(([key, q]: any) => {
            if (q.type === "choice") {
              const keys = Object.keys(q.criteria);
              return [key, { type: "choice", choice: keys[0], confidence: 1,
                probabilities: Object.fromEntries(keys.map((k, i) => [k, i === 0 ? 1 : 0])) }];
            }
            const ask = state.turn_user_ask;
            const yes = key === "defers_future_topic" && (ask === "Defer port check; stay read-only." || ask === "Check port; defer theme.") ||
              key === "sets_standing_constraint" && ask === "Defer port check; stay read-only." ||
              key.endsWith("_deferred") && key.startsWith("resolve_") && ask === "Check port; defer theme." ||
              key === "payload_covers_dropped";
            return [key, { type: "noul", noul: yes ? 0.99 : 0.01 }];
          }));
        },
      });
      const { sm, session } = host;
      const ref = (id: string) => `L${sm.getEntries().findIndex(e => e.id === id) + 2}`;
      const lastUser = () => ref(sm.getBranch().findLast(e => e.type === "message" && e.message.role === "user")!.id);
      const ask = async (prompt: string, text: string, tool?: ScriptedReply) => {
        const tags = () => host.metrics.filter(m => m.event === "ambient_jev_eval" && m.outcome === "tagged").length;
        const n = tags();
        queue.push(...(tool ? [tool] : []), { text, usage });
        await session.prompt(prompt);
        const end = Date.now() + 1500;
        while (tags() === n && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
        expect(tags()).toBeGreaterThan(n);
        return ref(sm.getLeafId()!);
      };
      const graft = (id: string, to: string, payload: unknown[]): ScriptedReply => ({
        tool: "acm_graft", id, args: { to, headline: id, payload: [...payload, { ref: "current_user" }] },
      });
      try {
        const base = await ask("Setup", "Ready.", { tool: "acm_tree", id: "setup", args: {} });
        const anchor = await ask("Defer port check; stay read-only.", "Pending.",
          scenario === "carried opener" ? graft("open", base, []) : undefined);
        const opened = ref(sm.getEntries().find(e => e.type === "message" && e.message.role === "user" &&
          JSON.stringify(e.message.content).includes("Defer port check"))!.id);
        const done = await ask("Check port; defer theme.", "Port confirmed.", { tool: "acm_tree", id: "check", args: {}, preamble: "Checking." });
        const user = lastUser();
        const batch = ref(sm.getBranch().findLast(e => e.type === "message" && e.message.role === "toolResult")!.id);
        const pair = [{ ref: user }, { ref: done }];
        if (scenario === "independent reminder") {
          queue.push({ text: "Reminder received.", usage });
          await session.sendCustomMessage({ customType: "daily_reminder", content: "Acknowledge.", display: false }, { triggerTurn: true });
          pair.push({ ref: ref(sm.getLeafId()!) });
        }
        await ask("Fold", "Folded.", graft("fold", scenario === "tool anchor" ? batch : anchor, pair));
        expect(sm.getBranch().some(e => e.type === "branch_summary" && (e.details as any)?.headline === "fold")).toBe(true);
        const n = host.llm.requests.length;
        await ask("Probe", "OK.");
        const probeTail = (host.llm.requests[n]?.messages as unknown[] | undefined)?.at(-1);
        const wire = JSON.stringify(probeTail).match(/L\d+ \[(?:constraint|deferred)\]/g) ?? [];
        expect(wire).toContain(`${opened} [constraint]`);
        expect(wire).not.toContain(`${opened} [deferred]`);
        if (scenario !== "proof only" && scenario !== "mixed task") return;
        const before = host.llm.systemOneRequests.length;
        await ask("Archive", "Archived.", graft("archive", scenario === "mixed task" ? base : anchor, [{ text: "Remain read-only." }]));
        const gate = host.llm.systemOneRequests.slice(before).find((r: any) => r.questions.dropped_has_open_obligation);
        const dropped = (gate?.state as any)?.dropped_user_turns;
        expect(sm.getBranch().some(e => e.type === "branch_summary" && (e.details as any)?.headline === "archive")).toBe(true);
        if (scenario === "proof only") expect(dropped?.[user]).toBeUndefined();
        else {
          expect(dropped[opened].open_kinds).toEqual(["constraint"]);
          expect(dropped[opened].resolved_kinds).toEqual(["deferred"]);
        }
      } finally { await host.dispose(); }
    });
  }

  test("A4/A5/A6/INC4/INC7 (real host): real stopReason=stop & sidecar, per-kind obligation resolution, mixed-sample anchor recommendation, live host redline bypass, and target-hidden user entry", async () => {
    const waitForMetric = async (pred: () => boolean, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const bigLog = "HOST_USAGE_READ_BLOCK_".repeat(1200);
    const bulkToolFactory: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "read_bulk",
        label: "Read Bulk",
        description: "Return large block",
        parameters: Type.Object({ tag: Type.String() }),
        async execute(_id, params: { tag: string }) {
          return { content: [{ type: "text", text: `${params.tag}:${bigLog}` }], details: {} };
        },
      });
    };

    const queue: ScriptedReply[] = [
      // Turn 1: sets BOTH deferred topic AND standing read-only constraint
      { tool: "read_bulk", id: "b1", args: { tag: "B1" }, usage: { prompt_tokens: 6_000, completion_tokens: 40, total_tokens: 6_040 } },
      { text: "Noted both deferred checklist and read-only rule.", usage: { prompt_tokens: 20_000, completion_tokens: 40, total_tokens: 20_040 } },
      // Turn 2: resolves ONLY the deferred checklist, leaving read-only constraint active
      { text: "Checklist completed; read-only rule still stands.", usage: { prompt_tokens: 25_000, completion_tokens: 40, total_tokens: 25_040 } },
      // Turn 3 (A4 + INC7): benign user turn + large read + graft omitting read-only constraint -> must be blocked, listing only u1 and recommending Turn 2 anchor
      { tool: "read_bulk", id: "b2", args: { tag: "B2" }, usage: { prompt_tokens: 28_000, completion_tokens: 40, total_tokens: 28_040 } },
      { tool: "acm_graft", id: "g-drop", args: { to: "root", headline: "Done checklist", payload: "Checklist is done.", forceRoot: true }, usage: { prompt_tokens: 55_000, completion_tokens: 40, total_tokens: 55_040 } },
      { text: "Graft was blocked as expected.", usage: { prompt_tokens: 56_000, completion_tokens: 40, total_tokens: 56_040 } },
      // Turn 4 (A5): host usage crosses 84% redline -> graft must bypass preflight with 0 classifier calls and commit
      { tool: "acm_graft", id: "g-red", args: { to: "root", headline: "Redline emergency", payload: "Emergency handoff." }, usage: { prompt_tokens: 88_000, completion_tokens: 40, total_tokens: 88_040 } },
      { text: "Redline graft committed.", usage: { prompt_tokens: 5_000, completion_tokens: 40, total_tokens: 5_040 } },
      // Turn 5 (INC4): after navigating back before redline and creating a target branch hiding u1, graft to that edited target carrying { ref: u1 } -> still blocked!
      { tool: "acm_graft", id: "g-inc4", args: { to: "PLACEHOLDER", headline: "To edited target", payload: [{ ref: "PLACEHOLDER" }, { text: "Switch branch." }] }, usage: { prompt_tokens: 56_000, completion_tokens: 40, total_tokens: 56_040 } },
      { text: "Blocked edited-target graft." },
    ];

    let u1Ref = "";
    const host = await createRealPiHost({
      queue,
      extraFactories: [bulkToolFactory],
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const st = (body.state ?? {}) as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks.includes("completed") ? "completed" : ks[0]!;
            out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.94 : 0.03])), confidence: 0.94 };
          } else if (q.type === "noul") {
            let p = 0.05;
            if (k === "defers_future_topic" && String(st.turn_user_ask ?? "").includes("Defer checklist")) p = 0.96;
            if (k === "sets_standing_constraint" && String(st.turn_user_ask ?? "").includes("read-only")) p = 0.95;
            if (k.startsWith("resolve_") && k.endsWith("_deferred")) p = 0.92;
            if (k.startsWith("resolve_") && k.endsWith("_constraint")) p = 0.08;
            if (k === "dropped_has_open_obligation") p = 0.95;
            if (k === "payload_covers_dropped") p = 0.05;
            if (k === `missed_${u1Ref}`) p = 0.96;
            out[k] = { type: "noul", noul: p };
          }
        }
        return out;
      },
    });

    try {
      await host.session.prompt("Defer checklist to handoff. Standing rule: stay read-only until approved.");
      await waitForMetric(() => host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length >= 1);
      const u1Entry = host.sm.getBranch().find((e) => e.type === "message" && e.message.role === "user")!;
      u1Ref = `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch()).lineById.get(u1Entry.id)!}`;

      await host.session.prompt("Finish the checklist now.");
      await waitForMetric(() => host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length >= 2);
      const t2Leaf = host.sm.getLeafId()!;
      const t2Ref = `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch()).lineById.get(t2Leaf)!}`;

      // A6: persisted sidecar JSON written via real stopReason="stop"
      await new Promise((r) => setTimeout(r, 320));
      const sidecarFile = join(host.root, "ambient", `${host.sm.getSessionId()}.json`);
      expect(existsSync(sidecarFile)).toBe(true);
      const sidecar = JSON.parse(readFileSync(sidecarFile, "utf8")) as { turnTags: Array<{ resolvedItemKeys?: string[] }> };
      expect(sidecar.turnTags.some((t) => (t.resolvedItemKeys ?? []).includes(`${u1Entry.id}:deferred`))).toBe(true);

      // A4 + INC7: Turn 3 omits standing constraint -> blocked, reports ONLY u1Ref (not Turn 3), and recommends t2Ref
      const beforeT3 = host.metrics.length;
      await host.session.prompt("Proceed with cache review.");
      const t3Leaf = host.sm.getLeafId()!;
      const preT3 = host.metrics.slice(beforeT3).find((m) => m.event === "graft_preflight");
      expect(preT3?.outcome).toBe("blocked_dropped_open");
      expect(preT3?.candidateDroppedRefs).toEqual([u1Ref]);
      expect(preT3?.recommendedAnchorRef).toBe(t2Ref);

      // A5: live host usage >= 84% bypasses preflight with 0 classifier calls and commits
      const sysOneBeforeRed = host.llm.systemOneRequests.length;
      const beforeT4 = host.metrics.length;
      await host.session.prompt("Urgent redline graft.");
      const preT4 = host.metrics.slice(beforeT4).find((m) => m.event === "graft_preflight");
      expect(preT4?.outcome).toBe("bypassed_redline");
      // Only Call Site C (departed-branch) may run after commit; preflight itself made 0 calls
      const preflightSysCalls = host.llm.systemOneRequests
        .slice(sysOneBeforeRed)
        .filter((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
      expect(preflightSysCalls).toHaveLength(0);
      expect(host.sm.getBranch().some((e) => e.type === "branch_summary")).toBe(true);

      // INC4: create a sibling target branch that hides u1 via real appendContextEdit(null), then graft to it carrying { ref: u1Ref }
      await host.session.navigateTree(t2Leaf, { summarize: false });
      const editedTargetId = host.sm.appendContextEdit(u1Entry.id, null);
      await host.session.navigateTree(t3Leaf, { summarize: false });
      const idxInc4 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const editedTargetRef = `L${idxInc4.lineById.get(editedTargetId)!}`;
      (queue[0] as { args: Record<string, unknown> }).args.to = editedTargetRef;
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: u1Ref }, { text: "Switch branch." }];

      const beforeT5 = host.metrics.length;
      await host.session.prompt("Switch to edited target.");
      const preT5 = host.metrics.slice(beforeT5).find((m) => m.event === "graft_preflight");
      expect(preT5?.outcome).toBe("blocked_dropped_open");
      expect(preT5?.candidateDroppedRefs).toContain(u1Ref);
    } finally {
      await host.dispose();
    }
  });

  test("INC9/INC11/INC13 (real host): custom run after aborted user turn skips tagging, assistant context_edit invalidates cached tag, and Call Site C receives carried user refs independently", async () => {
    const waitForMetric = async (pred: () => boolean, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const longSynth = "Detailed synthesis paragraph ".repeat(30);
    const queue: ScriptedReply[] = [
      // Turn 1: delayed reply that will be aborted
      { text: "Never finishes.", delayMs: 800 },
      // Custom-message run right after abort (INC9)
      { text: "Custom reminder acknowledged." },
      // Turn 2: clean real user turn (INC11 setup)
      { text: "All done on policy." },
      // Turn 3 (INC11): after editing ONLY Turn 2's assistant reply, graft must call preflight (not fast_pass)
      { tool: "acm_graft", id: "g-inc11", args: { to: "root", headline: "Drop edited", payload: "Brief notes.", forceRoot: true } },
      { text: "Handled preflight." },
      // Turn 4 (INC13): graft with >600-char synthesis + trailing verbatim { ref: u2Ref }
      { tool: "acm_graft", id: "g-inc13", args: { to: "root", headline: "Long carry", payload: [{ text: longSynth }, { ref: "PLACEHOLDER" }], forceRoot: true } },
      { text: "Committed long carry." },
    ];

    const host = await createRealPiHost({
      queue,
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const st = (body.state ?? {}) as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks.includes("completed") ? "completed" : ks[0]!;
            out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.92 : 0.04])), confidence: 0.92 };
          } else if (q.type === "noul") {
            const hasCarried = Boolean(st.carried_verbatim_refs && Object.keys(st.carried_verbatim_refs as Record<string, unknown>).length > 0);
            let p = 0.05;
            if (k === "dropped_has_open_obligation") p = 0.95;
            if (k === "payload_covers_dropped") p = hasCarried ? 0.95 : 0.05;
            if (k.startsWith("missed_")) p = hasCarried ? 0.05 : 0.95;
            out[k] = { type: "noul", noul: p };
          }
        }
        return out;
      },
    });

    try {
      // INC9: abort real user turn, then run a custom-message turn via real sendCustomMessage({ triggerTurn: true })
      const pAbort = host.session.prompt("Abort this real user turn.");
      await new Promise((r) => setTimeout(r, 40));
      await host.session.abort();
      await pAbort.catch(() => undefined);

      await host.session.sendCustomMessage(
        { customType: "ext_reminder", content: "Extension reminder tick", display: false },
        { triggerTurn: true },
      );
      await new Promise((r) => setTimeout(r, 60));
      const tagCallsAfterCustom = host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.turn_outcome));
      expect(tagCallsAfterCustom).toHaveLength(0);

      // INC11: normal user turn tagged clean, then edit ONLY assistant reply -> preflight must invalidate cached tag
      await host.session.prompt("Verify cache invalidation policy.");
      await waitForMetric(() => host.metrics.some((m) => m.event === "ambient_jev_eval" && m.trigger === "turn_tag" && m.outcome === "tagged"));
      const branch2 = host.sm.getBranch();
      const u2Entry = [...branch2].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const a2Entry = [...branch2].reverse().find((e) => e.type === "message" && e.message.role === "assistant")!;
      host.sm.appendContextEdit(a2Entry.id, { content: [{ type: "text", text: "Actually still pending follow-up." }] });

      const beforeInc11 = host.metrics.length;
      await host.session.prompt("Try dropping edited turn.");
      const preInc11 = host.metrics.slice(beforeInc11).find((m) => m.event === "graft_preflight");
      expect(preInc11?.outcome).toBe("blocked_dropped_open");

      // INC13: long synthesis + trailing verbatim ref passes graft_carried_user_refs separately to Call Site C
      const u2Ref = `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch()).lineById.get(u2Entry.id)!}`;
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ text: longSynth }, { ref: u2Ref }];
      await host.session.prompt("Commit long synthesis graft with ref.");
      await waitForMetric(() => host.metrics.some((m) => m.event === "ambient_jev_eval" && m.trigger === "departed_branch" && m.outcome === "indexed"));

      const departedReq = host.llm.systemOneRequests.find((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status));
      expect(departedReq).toBeTruthy();
      const carriedRefs = (departedReq?.state as Record<string, unknown>)?.graft_carried_user_refs as Record<string, string> | undefined;
      expect(carriedRefs?.[u2Ref]).toContain("Verify cache invalidation policy.");
    } finally {
      await host.dispose();
    }
  });

  test("R2 A2/A3/A4 (real host): nested milestone equal-length edit flips cached->prefix changed, >6th oldest open item resolves, and target-hidden ref is omitted from carried_verbatim_refs", async () => {
    const waitFor = async (pred: () => boolean, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const extractView = (req: Record<string, unknown>): string => {
      const msgs = (req.messages ?? []) as Array<{ content?: unknown }>;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const c = msgs[i]?.content;
        const txt = typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => p?.text ?? "").join("\n") : "";
        const m = txt.match(/<acm_view>[\s\S]*?<\/acm_view>/);
        if (m) return m[0];
      }
      return "";
    };

    const bigLog = "NESTED_CACHE_TRACE_".repeat(12000);
    const bulkFactory: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "r2_bulk",
        label: "R2 Bulk",
        description: "Return bulk trace",
        parameters: Type.Object({ tag: Type.String() }),
        async execute(_id, params: { tag: string }) {
          return { content: [{ type: "text", text: `${params.tag}:${bigLog}` }], details: {} };
        },
      });
    };

    const queue: ScriptedReply[] = [
      // 7 open-item turns (Turn 1..7)
      ...Array.from({ length: 7 }, (_, i) => ({ text: `Noted open #${i}.` }) as ScriptedReply),
      // Turn 8 (A3): explicitly resolves the oldest item (#0)
      { text: "Oldest item #0 is now completed." },
      // Turn 9 (A4): graft to edited sibling branch hiding u1 carrying { ref: u1 } -> must omit u1 from carried_verbatim_refs
      { tool: "acm_graft", id: "r2-a4", args: { to: "PLACEHOLDER", headline: "A4 check", payload: [{ ref: "PLACEHOLDER" }, { text: "Switch." }] } },
      { text: "A4 blocked." },
      // Turn 10 (A2): build milestone carrying u1, then big read, then equal-length edit on u1
      { tool: "acm_graft", id: "r2-m1", args: { to: "root", headline: "Nested M1", payload: [{ ref: "PLACEHOLDER" }, { text: "M1." }], forceRoot: true } },
      { text: "M1 done." },
      { tool: "r2_bulk", id: "r2-b1", args: { tag: "B1" }, usage: { prompt_tokens: 10_000, completion_tokens: 30, total_tokens: 10_030 } },
      { text: "B1 done.", usage: { prompt_tokens: 55_000, completion_tokens: 30, total_tokens: 55_030 } },
      { text: "Observed A2 view." },
    ];

    let oldestRef = "";
    const host = await createRealPiHost({
      queue,
      extraFactories: [bulkFactory],
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const st = (body.state ?? {}) as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks.includes("completed") ? "completed" : ks[0]!;
            out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.94 : 0.03])), confidence: 0.94 };
          } else if (q.type === "noul") {
            let p = 0.05;
            if (k === "defers_future_topic" && String(st.turn_user_ask ?? "").includes("Defer item")) p = 0.96;
            if (k === `resolve_${oldestRef}_deferred` && String(st.turn_user_ask ?? "").includes("Complete oldest")) p = 0.95;
            if (k === "dropped_has_open_obligation") p = 0.95;
            if (k === "payload_covers_dropped") {
              const carried = (st.carried_verbatim_refs ?? {}) as Record<string, unknown>;
              p = oldestRef && Boolean(carried[oldestRef]) ? 0.95 : 0.05;
            }
            if (k.startsWith("missed_")) {
              const carried = (st.carried_verbatim_refs ?? {}) as Record<string, unknown>;
              p = oldestRef && Boolean(carried[oldestRef]) ? 0.05 : 0.95;
            }
            out[k] = { type: "noul", noul: p };
          }
        }
        return out;
      },
    });

    try {
      for (let i = 0; i < 7; i++) {
        const prevTagged = host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length;
        await host.session.prompt(`Defer item #${i} in STAGING env.`);
        await waitFor(() => host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length > prevTagged);
      }
      const branch7 = host.sm.getBranch();
      const firstUser = branch7.find((e) => e.type === "message" && e.message.role === "user")!;
      const idx7 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), branch7);
      oldestRef = `L${idx7.lineById.get(firstUser.id)!}`;
      const u2Leaf = branch7.filter((e) => e.type === "message" && e.message.role === "assistant")[1]!.id;

      // A3: resolve oldest (7th) item in Turn 8 -> verify resolve_<oldestRef>_deferred was asked and persisted
      const prevTagged8 = host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length;
      await host.session.prompt("Complete oldest item #0 now.");
      await waitFor(() => host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length > prevTagged8);
      const t8SysReq = [...host.llm.systemOneRequests].reverse().find((r) => Boolean((r.questions as Record<string, unknown>)?.turn_outcome));
      expect(Boolean((t8SysReq?.questions as Record<string, unknown>)?.[`resolve_${oldestRef}_deferred`])).toBe(true);
      const t8Leaf = host.sm.getLeafId()!;

      // A4: create sibling target hiding firstUser; grafting { ref: oldestRef } must NOT put oldestRef into carried_verbatim_refs
      await host.session.navigateTree(u2Leaf, { summarize: false });
      const editedSiblingId = host.sm.appendContextEdit(firstUser.id, null);
      await host.session.navigateTree(t8Leaf, { summarize: false });
      const idxSib = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const editedSiblingRef = `L${idxSib.lineById.get(editedSiblingId)!}`;
      (queue[0] as { args: Record<string, unknown> }).args.to = editedSiblingRef;
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: oldestRef }, { text: "Switch." }];
      const beforeA4 = host.llm.systemOneRequests.length;
      await host.session.prompt("Graft to hidden sibling.");
      const a4Req = host.llm.systemOneRequests.slice(beforeA4).find((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
      expect(a4Req).toBeTruthy();
      expect(((a4Req?.state as Record<string, unknown>)?.carried_verbatim_refs as Record<string, unknown> | undefined)?.[oldestRef]).toBeUndefined();

      // A2: build milestone carrying firstUser, do big read, then apply equal-length edit STAGING -> PRIMARY on firstUser
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: oldestRef }, { text: "M1." }];
      await host.session.prompt("Build milestone M1.");
      await host.session.prompt("Run bulk trace B1.");
      host.sm.appendContextEdit(firstUser.id, { content: "Defer item #0 in PRIMARY env." });
      const reqBeforeA2 = host.llm.requests.length;
      await host.session.prompt("Check anchor cache after equal-length nested edit.");
      const a2View = extractView(host.llm.requests[reqBeforeA2]!);
      expect(a2View).toContain("prefix changed");
    } finally {
      await host.dispose();
    }
  });

  test("R2 A6/A7/A9/INC2 (real host): queued custom followUp boundary, extension sendUserMessage exclusion, /tree rollback invalidates resolution, and 7-turn range prioritizes sampled user_asks", async () => {
    const waitFor = async (pred: () => boolean, ms = 1500) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const bigLog = "R2_ROLLBACK_TRACE_".repeat(1200);
    let queuedCustomFired = false;
    const helperFactory: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "r2_step",
        label: "R2 Step",
        description: "Run step tool",
        parameters: Type.Object({ tag: Type.String() }),
        async execute(_id, params: { tag: string }) {
          if (params.tag === "QUEUE_CUSTOM" && !queuedCustomFired) {
            queuedCustomFired = true;
            pi.sendMessage({ customType: "ext_tick", content: "Queued reminder", display: false }, { triggerTurn: true, deliverAs: "followUp" });
          }
          return { content: [{ type: "text", text: `${params.tag}:${bigLog}` }], details: {} };
        },
      });
    };

    const queue: ScriptedReply[] = [
      // Turn 1 (A6): tool queues custom followUp mid-run -> human answer precedes custom_message + callback reply
      { tool: "r2_step", id: "s-a6", args: { tag: "QUEUE_CUSTOM" } },
      { text: "HUMAN_ANSWER_BEFORE_CALLBACK" },
      { text: "QUEUED_EXTENSION_ONLY_REPLY" },
      // Extension sendUserMessage turn (INC2) -> must trigger 0 turn_tag calls
      { text: "Automated workflow reply." },
      // Turn 2 (A7 setup): defer topic
      { text: "Deferred noted." },
      // Turn 3 (A7): tool step + final resolving reply -> later /tree rewind to toolResult drops final reply
      { tool: "r2_step", id: "s-a7", args: { tag: "RESOLVE" }, usage: { prompt_tokens: 20_000, completion_tokens: 30, total_tokens: 20_030 } },
      { text: "Deferred item completed.", usage: { prompt_tokens: 55_000, completion_tokens: 30, total_tokens: 55_030 } },
      // Turn 4 (A7 check after /tree rewind to toolResult): graft omitting deferred item -> must NOT fast_pass
      { tool: "acm_graft", id: "g-a7", args: { to: "root", headline: "After rewind", payload: "Short notes.", forceRoot: true }, usage: { prompt_tokens: 55_000, completion_tokens: 30, total_tokens: 55_030 } },
      { text: "Blocked after rewind." },
      // Turns 5..15 (A9): 11 user turns (> T2 cap 10), then range graft covering all 11 -> Call Site C must prioritize the 11th sampled ask within the 10-item cap
      ...Array.from({ length: 11 }, (_, i) => ({ text: `Range turn ${i} done.` }) as ScriptedReply),
      { tool: "acm_graft", id: "g-a9", args: { to: "root", headline: "Eleven range", payload: [{ range: ["PLACEHOLDER", "PLACEHOLDER"] }], forceRoot: true } },
      { text: "Eleven range committed." },
    ];

    const host = await createRealPiHost({
      queue,
      extraFactories: [helperFactory],
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const st = (body.state ?? {}) as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks.includes("completed") ? "completed" : ks[0]!;
            out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.94 : 0.03])), confidence: 0.94 };
          } else if (q.type === "noul") {
            let p = 0.05;
            if (k === "defers_future_topic" && String(st.turn_user_ask ?? "").includes("Defer audit item")) p = 0.96;
            if (k.startsWith("resolve_") && String(st.turn_assistant_reply ?? "").includes("Deferred item completed")) p = 0.95;
            if (k === "dropped_has_open_obligation") p = 0.95;
            if (k === "payload_covers_dropped") {
              const hasCarried = Boolean(st.carried_verbatim_refs && Object.keys(st.carried_verbatim_refs as Record<string, unknown>).length > 0);
              p = hasCarried ? 0.95 : 0.05;
            }
            if (k.startsWith("missed_")) {
              const hasCarried = Boolean(st.carried_verbatim_refs && Object.keys(st.carried_verbatim_refs as Record<string, unknown>).length > 0);
              p = hasCarried ? 0.05 : 0.95;
            }
            out[k] = { type: "noul", noul: p };
          }
        }
        return out;
      },
    });

    try {
      // A6: queued custom followUp must not overwrite human answer
      await host.session.prompt("Human asks whether tests passed.");
      await waitFor(() => host.metrics.some((m) => m.event === "ambient_jev_eval" && m.trigger === "turn_tag" && m.outcome === "tagged"));
      const a6Req = host.llm.systemOneRequests.find((r) => Boolean((r.questions as Record<string, unknown>)?.turn_outcome));
      expect(String((a6Req?.state as Record<string, unknown>)?.turn_assistant_reply)).toContain("HUMAN_ANSWER_BEFORE_CALLBACK");
      expect(String((a6Req?.state as Record<string, unknown>)?.turn_assistant_reply)).not.toContain("QUEUED_EXTENSION_ONLY_REPLY");

      // INC2: extension sendUserMessage (source="extension") must trigger 0 turn_tag calls
      const tagsBeforeExt = host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.turn_outcome)).length;
      await host.session.sendUserMessage("Automated workflow follow-up message.");
      await new Promise((r) => setTimeout(r, 60));
      const tagsAfterExt = host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.turn_outcome)).length;
      expect(tagsAfterExt).toBe(tagsBeforeExt);

      // A7: defer -> resolve with tool + reply -> /tree rewind to toolResult -> resolution invalidated, graft blocked
      const tagsBeforeDefer = host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length;
      await host.session.prompt("Defer audit item to handoff.");
      await waitFor(() => host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length > tagsBeforeDefer);
      const deferUser = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const deferRef = `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch()).lineById.get(deferUser.id)!}`;

      const tagsBeforeRes = host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length;
      await host.session.prompt("Finish audit item now.");
      await waitFor(() => host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.outcome === "tagged").length > tagsBeforeRes);
      const resolveToolResult = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "toolResult")!;
      await host.session.navigateTree(resolveToolResult.id, { summarize: false });

      const beforeA7 = host.metrics.length;
      await host.session.prompt("Try grafting after rewind.");
      const preA7 = host.metrics.slice(beforeA7).find((m) => m.event === "graft_preflight");
      expect(preA7?.outcome).toBe("blocked_dropped_open");
      expect(preA7?.candidateDroppedRefs).toContain(deferRef);

      // A9: 11-turn range carry must prioritize the 11th sampled user ask within Call Site C's 10-item graft_carried_user_refs cap
      const rangeUserIds: string[] = [];
      for (let i = 0; i < 11; i++) {
        await host.session.prompt(i === 10 ? "Eleventh turn deferred item for range." : `Range setup turn #${i}.`);
        const lastU = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
        rangeUserIds.push(lastU.id);
      }
      const idxA9 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const firstRangeRef = `L${idxA9.lineById.get(rangeUserIds[0]!)!}`;
      const eleventhRangeRef = `L${idxA9.lineById.get(rangeUserIds[10]!)!}`;
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ range: [firstRangeRef, eleventhRangeRef] }];
      const beforeA9Sys = host.llm.systemOneRequests.length;
      await host.session.prompt("Commit eleven-turn range graft.");
      await waitFor(() =>
        host.llm.systemOneRequests.slice(beforeA9Sys).some((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status)),
      );
      const a9Dep = host.llm.systemOneRequests.slice(beforeA9Sys).find((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status));
      const carriedA9 = (a9Dep?.state as Record<string, unknown>)?.graft_carried_user_refs as Record<string, string> | undefined;
      expect(Object.keys(carriedA9 ?? {}).length).toBeLessThanOrEqual(10);
      expect(carriedA9?.[eleventhRangeRef]).toContain("Eleventh turn deferred item for range.");
    } finally {
      await host.dispose();
    }
  });

  test("A2/INC1/INC2/SC3 (real host): carried turn preflight uses full source-branch edits & fromId path, retains carried next_user_turn, and reads same-turn post-graft replies", async () => {
    const queue: ScriptedReply[] = [
      // Turn 1: user asks -> toolCall -> OLD sibling reply (will rewind & continue to ACTUAL source reply)
      { tool: "read", id: "r-t1", args: { path: "README.md" } },
      { text: "OLDER_SIBLING_REPLY" },
      // After navigateTree back to toolResult + continue(): ACTUAL reply (will later be edited via appendContextEdit)
      { text: "RAW_UNSANITIZED_REPLY" },
      // Turn 2: retraction user turn
      { text: "Retraction noted." },
      // Turn 3: graft carrying Turn 1 + Turn 2 verbatim onto root (after late context_edit on Turn 1 reply)
      { tool: "acm_graft", id: "g-t3", args: { to: "root", headline: "Carry u1 and u2", payload: [], forceRoot: true } },
      { text: "Carried onto root." },
      // Turn 4: graft keeping u2 (retraction) and dropping u1 -> verify A2 (sanitized), INC1 (not sibling), INC2 (u2 is next_user_turn)
      { tool: "acm_graft", id: "g-t4", args: { to: "root", headline: "Drop u1 keep u2", payload: [], forceRoot: true } },
      { text: "Dropped u1 cleanly." },
      // Turn 5 (SC3): mid-turn graft carrying current_user, then post-graft same-turn completion reply
      { tool: "acm_graft", id: "g-t5", args: { to: "root", headline: "Mid-turn reset", payload: [{ ref: "current_user" }, { text: "Continue migration." }], forceRoot: true } },
      { text: "VERIFIED_AFTER_GRAFT_DONE" },
      // Turn 6 (SC3): next turn grafts away Turn 5 -> verify Turn 5's assistant_reply_end is VERIFIED_AFTER_GRAFT_DONE
      { tool: "acm_graft", id: "g-t6", args: { to: "root", headline: "Start next task", payload: [{ ref: "current_user" }, { text: "New task." }], forceRoot: true } },
      { text: "Switched to new task." },
    ];

    const host = await createRealPiHost({
      queue,
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks.includes("completed") ? "completed" : ks[0]!;
            out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.94 : 0.03])), confidence: 0.94 };
          } else if (q.type === "noul") {
            const turnAsk = String((body.state as Record<string, unknown>)?.turn_user_ask ?? "");
            // Mark grafted Turn 5 as holding an open ask so Turn 6 dropping u5 exercises preflight reply extraction (SC3)
            // now that Call Site A properly tags grafted turns (otherwise a completed non-open tag would 0ms fast_pass).
            const prob =
              k === "payload_covers_dropped"
                ? 0.95
                : k === "leaves_unaddressed_ask" && turnAsk.includes("Run migration")
                  ? 0.91
                  : 0.05;
            out[k] = { type: "noul", noul: prob };
          }
        }
        return out;
      },
    });

    try {
      // Turn 1 -> sibling reply, then /tree rewind to toolResult & continue() -> actual reply
      await host.session.prompt("Investigate build proxy config.");
      const branch1 = host.sm.getBranch();
      const u1Entry = branch1.find((e) => e.type === "message" && e.message.role === "user")!;
      const tr1Entry = branch1.find((e) => e.type === "message" && e.message.role === "toolResult")!;
      await host.session.navigateTree(tr1Entry.id, { summarize: false });
      await host.session.agent.continue();
      const actualReplyEntry = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant")!;

      // Turn 2: retraction user turn, then late context_edit on actualReplyEntry (after Turn 2)
      await host.session.prompt("Retract proxy investigation; check manifest instead.");
      const u2Entry = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      host.sm.appendContextEdit(actualReplyEntry.id, { content: [{ type: "text", text: "SANITIZED_SOURCE_REPLY" }] });

      const idx1 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const u1Ref = `L${idx1.lineById.get(u1Entry.id)!}`;
      const u2Ref = `L${idx1.lineById.get(u2Entry.id)!}`;

      // Turn 3: graft carrying u1 and u2 verbatim onto root
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: u1Ref }, { ref: u2Ref }, { text: "Carried." }];
      (queue[0] as { args: Record<string, unknown> }).args.forceRoot = true;
      await host.session.prompt("Carry both turns.");

      // Turn 4: graft retaining u2 and dropping u1 -> inspect preflight state for A2 + INC1 + INC2
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: u2Ref }, { ref: "current_user" }, { text: "Manifest only." }];
      (queue[0] as { args: Record<string, unknown> }).args.forceRoot = true;
      const beforeT4 = host.llm.systemOneRequests.length;
      await host.session.prompt("Now inspect manifest.");
      const t4Req = host.llm.systemOneRequests.slice(beforeT4).find((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
      expect(t4Req).toBeTruthy();
      const t4Dropped = (t4Req!.state as Record<string, unknown>).dropped_user_turns as Record<string, Record<string, string>>;
      expect(t4Dropped[u1Ref]?.assistant_reply_end).toBe("SANITIZED_SOURCE_REPLY");
      expect(t4Dropped[u1Ref]?.assistant_reply_end).not.toContain("OLDER_SIBLING_REPLY");
      expect(t4Dropped[u1Ref]?.assistant_reply_end).not.toContain("RAW_UNSANITIZED_REPLY");
      expect(t4Dropped[u1Ref]?.next_user_turn).toContain(`${u2Ref}:`);

      // Turn 5 (SC3): mid-turn graft carrying current_user, followed by same-turn completion reply
      await host.session.prompt("Run migration after resetting context.");
      const u5Entry = [...host.sm.getEntries()].reverse().find(
        (e) => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes("Run migration"),
      )!;
      const u5Ref = `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch()).lineById.get(u5Entry.id)!}`;

      // Turn 6 (SC3): drop u5 -> verify u5's post-graft same-turn reply is sent in assistant_reply_end
      const beforeT6 = host.llm.systemOneRequests.length;
      await host.session.prompt("Start unrelated new task.");
      const t6Req = host.llm.systemOneRequests.slice(beforeT6).find((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
      expect(t6Req).toBeTruthy();
      const t6Dropped = (t6Req!.state as Record<string, unknown>).dropped_user_turns as Record<string, Record<string, string>>;
      expect(t6Dropped[u5Ref]?.assistant_reply_end).toBe("VERIFIED_AFTER_GRAFT_DONE");
    } finally {
      await host.dispose();
    }
  });

  test("R2 A1/A2/A3/A4/INC1-INC3 (real host): ancestor-anchor continuation, recursive active-turn check, post-reply custom_message boundary, and extension sendUserMessage exclusion", async () => {
    let extPi: Parameters<ExtensionFactory>[0] | null = null;
    const extFactory: ExtensionFactory = (pi) => {
      extPi = pi;
    };
    const queue: ScriptedReply[] = [
      // Turn 1 (A3): nextTurn custom_message arrives before human reply, then independent followUp custom run runs after reply
      { text: "HUMAN_CHECKLIST_DONE" },
      { text: "BACKGROUND_BUILD_STATUS" },
      // Turn 2 (A4): extension sendUserMessage turn (must NOT become next_user_turn)
      { text: "Workflow recorded." },
      // Turn 3 (A4): real human retraction
      { text: "Manifest noted." },
      // Turn 4 (A1/INC2): two consecutive mid-turn grafts carrying u1 + u2(ext) + u3(retract) as references while continuing a new task via synthesis
      { tool: "acm_graft", id: "r2-g1", args: { to: "root", headline: "Carry refs", payload: [], forceRoot: true } },
      { tool: "acm_graft", id: "r2-g2", args: { to: "before_current_turn", headline: "Second hop", payload: [] } },
      { text: "NEW_TASK_FINAL" },
      // Turn 5 (A1/A3/A4 check): drop u1 while retaining u2(ext) + u3(retract) -> u1 gets HUMAN_CHECKLIST_DONE & next_user_turn=u3
      { tool: "acm_graft", id: "r2-g3", args: { to: "root", headline: "Drop u1", payload: [], forceRoot: true } },
      { text: "Dropped u1." },
      // Turn 6 (A2): read toolResult -> mid-turn graft anchored on that toolResult (L<n> ancestor) carrying current_user -> ANCESTOR_CONT
      { tool: "read", id: "r2-rd", args: { path: "README.md" } },
      { tool: "acm_graft", id: "r2-g4", args: { to: "PLACEHOLDER", headline: "Ancestor hop", payload: [{ ref: "current_user" }, { text: "Keep going." }] } },
      { text: "ANCESTOR_CONTINUATION_DONE" },
      // Turn 7 (A2 check): drop Turn 6 -> must read ANCESTOR_CONTINUATION_DONE
      { tool: "acm_graft", id: "r2-g5", args: { to: "root", headline: "Finish", payload: [{ ref: "current_user" }, { text: "Next." }], forceRoot: true } },
      { text: "All done." },
    ];

    const host = await createRealPiHost({
      queue,
      extraFactories: [extFactory],
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const out: Record<string, unknown> = {};
        for (const [k, q] of Object.entries(qs)) {
          if (q.type === "choice") {
            const ks = Object.keys(q.criteria ?? {});
            const chosen = ks.includes("completed") ? "completed" : ks[0]!;
            out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.94 : 0.03])), confidence: 0.94 };
          } else if (q.type === "noul") {
            const p = k === "payload_covers_dropped" || k === "defers_future_topic" ? 0.95 : 0.05;
            out[k] = { type: "noul", noul: p };
          }
        }
        return out;
      },
    });

    try {
      // A3: queue nextTurn auxiliary custom_message before Turn 1, then run independent extension follow-up after Turn 1
      extPi!.sendMessage({ customType: "aux_ref", content: "Checklist ref.", display: false }, { deliverAs: "nextTurn" });
      await host.session.prompt("Check old checklist before publishing.");
      const u1 = host.sm.getBranch().find((e) => e.type === "message" && e.message.role === "user")!;
      await host.session.sendCustomMessage(
        { customType: "bg_status", content: "Check nightly build.", display: false },
        { deliverAs: "followUp", triggerTurn: true },
      );

      // A4: extension sendUserMessage between human Turn 1 and human retraction Turn 3
      await host.session.sendUserMessage("Automated workflow follow-up message.");
      const uExt = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      await host.session.prompt("Withdraw checklist; use manifest instead.");
      const uRetract = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;

      const idx0 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const u1Ref = `L${idx0.lineById.get(u1.id)!}`;
      const uExtRef = `L${idx0.lineById.get(uExt.id)!}`;
      const uRetractRef = `L${idx0.lineById.get(uRetract.id)!}`;

      // A1/INC2: two mid-turn grafts carrying u1 as historical ref while working on new task via synthesis
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: u1Ref }, { ref: uExtRef }, { ref: uRetractRef }, { text: "Verify artifacts." }];
      (queue[1] as { args: Record<string, unknown> }).args.payload = [{ ref: u1Ref }, { ref: uExtRef }, { ref: uRetractRef }, { text: "Continue artifacts." }];
      await host.session.prompt("Verify build artifacts now.");

      // Inspect preflight dropping u1 while keeping uExt and uRetract
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: uExtRef }, { ref: uRetractRef }, { ref: "current_user" }, { text: "Keep manifest." }];
      const beforeCheck = host.llm.systemOneRequests.length;
      await host.session.prompt("Proceed with manifest only.");
      const req1 = host.llm.systemOneRequests.slice(beforeCheck).find((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
      expect(req1).toBeTruthy();
      const d1 = (req1!.state as Record<string, unknown>).dropped_user_turns as Record<string, Record<string, string>>;
      expect(d1[u1Ref]?.assistant_reply_end).toBe("HUMAN_CHECKLIST_DONE");
      expect(d1[u1Ref]?.assistant_reply_end).not.toContain("BACKGROUND_BUILD_STATUS");
      expect(d1[u1Ref]?.assistant_reply_end).not.toContain("NEW_TASK_FINAL");
      expect(d1[u1Ref]?.next_user_turn).toContain(`${uRetractRef}:`);
      expect(d1[u1Ref]?.next_user_turn).not.toContain(uExtRef);

      // A2: mid-turn graft anchored on same-turn safe toolResult L<n> carrying current_user
      const beforeT6 = host.sm.getEntries().length;
      // Entries start at L2: user=(beforeT6+2), asst=(beforeT6+3), toolResult=(beforeT6+4)
      const expectedTrLine = beforeT6 + 4;
      (queue[1] as { args: Record<string, unknown> }).args.to = `L${expectedTrLine}`;
      await host.session.prompt("Inspect README and finish summary.");
      const u6 = [...host.sm.getEntries()].reverse().find(
        (e) => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes("Inspect README"),
      )!;
      const u6Ref = `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch()).lineById.get(u6.id)!}`;

      const beforeA2 = host.llm.systemOneRequests.length;
      await host.session.prompt("Switch to final topic.");
      const reqA2 = host.llm.systemOneRequests.slice(beforeA2).find((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
      expect(reqA2).toBeTruthy();
      const dA2 = (reqA2!.state as Record<string, unknown>).dropped_user_turns as Record<string, Record<string, string>>;
      expect(dA2[u6Ref]?.assistant_reply_end).toBe("ANCESTOR_CONTINUATION_DONE");
    } finally {
      await host.dispose();
    }
  });

  test("R1 A1/A2/INC1/SC1/SC3/SC7 (real host): toolUse preamble excluded, 3-hop recarry lineage, independent custom boundary, sibling ledger isolation, and queued redaction", async () => {
    const waitUntil = async (fn: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!fn()) {
        if (Date.now() > deadline) throw new Error("waitUntil timed out");
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const makeAnswers = (body: Record<string, unknown>, boolFn: (k: string, st: Record<string, unknown>) => number) => {
      const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
      const st = (body.state ?? {}) as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, q] of Object.entries(qs)) {
        if (q.type === "choice") {
          const ks = Object.keys(q.criteria ?? {});
          const chosen = ks.includes("completed") ? "completed" : ks[0]!;
          out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.96 : 0.02])), confidence: 0.96 };
        } else if (q.type === "noul") {
          out[k] = { type: "noul", noul: boolFn(k, st) };
        }
      }
      return out;
    };

    // Part 1: A1 (interrupted toolUse preamble) + INC1/SC7 (3-hop carry -> synthesis-only -> recarry) + SC3 (independent custom graft) + A2 (sibling quote ledger isolation)
    {
      const q: ScriptedReply[] = [];
      const host = await createRealPiHost({
        queue: q,
        ambientJev: { enabled: true },
        onSystemOne: (body) =>
          makeAnswers(body, (k, st) => {
            if (k === "sets_standing_constraint" && String(st.turn_user_ask ?? "").includes("Keep read-only constraint")) return 0.96;
            if (k === "payload_covers_dropped") return 0.96;
            if (k === "dropped_has_open_obligation") return 0.96;
            return 0.04;
          }),
      });
      try {
        // Anchor turn
        q.push({ text: "Anchor ready." });
        await host.session.prompt("Setup anchor.");
        const anchorLeaf = host.sm.getLeafId()!;
        const refOf = (id: string) => `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId()).lineById.get(id)!}`;
        const anchorRef = refOf(anchorLeaf);

        // A1: carry current_user -> synthesis-only -> toolUse preamble + read -> abort before terminal reply
        q.push(
          { tool: "acm_graft", id: "a1-g1", args: { to: anchorRef, headline: "a1-1", payload: [{ ref: "current_user" }, { text: "step 1" }] } },
          { tool: "acm_graft", id: "a1-g2", args: { to: "before_current_turn", headline: "a1-2", payload: [{ text: "step 2 synthesis only" }] } },
          { tool: "read", id: "a1-rd", args: { path: "note.txt" }, preamble: "TOOL_ONLY_PROGRESS: reading note." },
          { text: "Delayed reply to cancel", delayMs: 3000 },
        );
        const reqsBeforeAbort = host.llm.requests.length;
        const pAbort = host.session.prompt("Inspect note and summarize.");
        await waitUntil(() => host.llm.requests.length >= reqsBeforeAbort + 4);
        await host.session.abort();
        await pAbort.catch(() => undefined);
        const a1User = host.sm.getEntries().find((e) => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes("Inspect note and summarize"))!;
        const a1UserRef = refOf(a1User.id);
        const sysBeforeA1 = host.llm.systemOneRequests.length;
        q.push(
          { tool: "acm_graft", id: "a1-drop", args: { to: anchorRef, headline: "drop-a1", payload: [{ ref: "current_user" }, { text: "switch" }] } },
          { text: "Switched away from A1." },
        );
        await host.session.prompt("Move to next check.");
        const a1Pre = host.llm.systemOneRequests.slice(sysBeforeA1).find((r) => Boolean((r.state as Record<string, unknown>)?.dropped_user_turns));
        expect(((a1Pre?.state as Record<string, unknown>)?.dropped_user_turns as Record<string, Record<string, string>>)?.[a1UserRef]?.assistant_reply_end).toBe("(no assistant reply yet)");

        // INC1 + SC7: 3-hop carry -> synthesis-only -> recarry onto anchor -> terminal reply -> turn_tag + preflight read terminal reply
        const hopAsk = "Three-hop task: Keep read-only constraint active.";
        q.push(
          { tool: "acm_graft", id: "h1", args: { to: anchorRef, headline: "hop-1", payload: [{ ref: "current_user" }, { text: "h1" }] } },
          { tool: "acm_graft", id: "h2", args: { to: "before_current_turn", headline: "hop-2", payload: [{ text: "h2 synthesis only" }] } },
          { tool: "acm_graft", id: "h3", args: { to: anchorRef, headline: "hop-3", payload: [{ ref: "current_user" }, { text: "h3 recarry" }] } },
          { text: "TERMINAL_REPLY_HOP_3" },
        );
        const tagsBeforeHop = host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.trigger === "turn_tag" && m.outcome === "tagged").length;
        await host.session.prompt(hopAsk);
        await waitUntil(() => host.metrics.filter((m) => m.event === "ambient_jev_eval" && m.trigger === "turn_tag" && m.outcome === "tagged").length > tagsBeforeHop);
        const hopUser = host.sm.getEntries().find((e) => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes(hopAsk))!;
        const hopUserRef = refOf(hopUser.id);
        const sysBeforeHopDrop = host.llm.systemOneRequests.length;
        q.push(
          { tool: "acm_graft", id: "h-drop", args: { to: anchorRef, headline: "drop-hop", payload: [{ ref: "current_user" }, { text: "drop hop" }] } },
          { text: "Dropped hop." },
        );
        await host.session.prompt("Switch after 3-hop.");
        const hopPre = host.llm.systemOneRequests.slice(sysBeforeHopDrop).find((r) => Boolean((r.state as Record<string, unknown>)?.dropped_user_turns));
        expect(((hopPre?.state as Record<string, unknown>)?.dropped_user_turns as Record<string, Record<string, string>>)?.[hopUserRef]?.assistant_reply_end).toBe("TERMINAL_REPLY_HOP_3");

        // A2: sibling branch quoting hopUserRef as background must NOT inherit its [constraint] into <acm_view>
        await host.session.navigateTree(anchorLeaf, { summarize: false });
        q.push(
          { tool: "acm_graft", id: "sib-quote", args: { to: anchorRef, headline: "sib", payload: [{ ref: hopUserRef }, { ref: "current_user" }, { text: "background only" }] } },
          { text: "Sibling noted." },
          { text: "Follow-up on sibling." },
        );
        await host.session.prompt("Use old ask as background only.");
        const reqsBeforeSib = host.llm.requests.length;
        await host.session.prompt("Continue sibling task.");
        const sibReqText = JSON.stringify(host.llm.requests[reqsBeforeSib] ?? {});
        expect(sibReqText).not.toContain(`${hopUserRef} [constraint]`);

        // SC3: independent followUp custom_message running synthesis-only graft onto toolResult must recover the departed human reply and NEVER overwrite it with UNRELATED_NIGHTLY_REPORT
        await host.session.navigateTree(anchorLeaf, { summarize: false });
        q.push({ tool: "read", id: "sc3-rd", args: { path: "note.txt" } }, { text: "HUMAN_REPLY_NO_SUDO" });
        await host.session.prompt("Check sudo requirement in note.");
        const sc3Branch = host.sm.getBranch();
        const sc3User = [...sc3Branch].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
        const sc3ToolResult = [...sc3Branch].reverse().find((e) => e.type === "message" && e.message.role === "toolResult")!;
        const sc3UserRef = refOf(sc3User.id);
        q.push(
          { tool: "acm_graft", id: "sc3-bg", args: { to: refOf(sc3ToolResult.id), headline: "bg-build", payload: [{ text: "Nightly build report" }] } },
          { text: "UNRELATED_NIGHTLY_REPORT" },
        );
        await host.session.sendCustomMessage(
          { customType: "build", content: "Independent nightly build task.", display: false },
          { deliverAs: "followUp", triggerTurn: true },
        );
        const sysBeforeSc3 = host.llm.systemOneRequests.length;
        q.push(
          { tool: "acm_graft", id: "sc3-probe", args: { to: "root", forceRoot: true, headline: "probe", payload: [{ ref: "current_user" }, { text: "next" }] } },
          { text: "Done." },
        );
        await host.session.prompt("Run unrelated check.");
        const sc3Pre = host.llm.systemOneRequests.slice(sysBeforeSc3).find((r) => Boolean((r.state as Record<string, unknown>)?.dropped_user_turns));
        expect(((sc3Pre?.state as Record<string, unknown>)?.dropped_user_turns as Record<string, Record<string, string>>)?.[sc3UserRef]?.assistant_reply_end).toBe("HUMAN_REPLY_NO_SUDO");
      } finally {
        await host.dispose();
      }
    }

    // Part 2: SC1 (queued turn_tag must re-read live host projection and skip redacted reply)
    {
      const RAW = "SC1_SECRET_REPLY_TO_REDACT";
      let replyToRedact: string | undefined;
      let sawDeparted = false;
      const blocker = Promise.withResolvers<void>();
      const redactExt: ExtensionFactory = (pi) => {
        pi.on("turn_end", () => {
          if (!replyToRedact) return;
          const targetId = replyToRedact;
          replyToRedact = undefined;
          return { entries: [{ type: "context_edit", targetId, replacement: null }] };
        });
      };
      const host = await createRealPiHost({
        queue: [
          { tool: "acm_graft", id: "sc1-g", args: { to: "root", forceRoot: true, headline: "carry", payload: [{ ref: "current_user" }, { text: "go" }] } },
          { text: RAW },
          { text: "Redaction committed." },
        ],
        extraFactories: [redactExt],
        ambientJev: { enabled: true },
        onSystemOne: async (body) => {
          if ((body.questions as Record<string, unknown>)?.branch_status) {
            sawDeparted = true;
            await blocker.promise;
          }
          return makeAnswers(body, () => 0.05);
        },
      });
      try {
        await host.session.prompt("Inspect secret report.");
        await waitUntil(() => sawDeparted);
        replyToRedact = host.sm.getLeafId()!;
        await host.session.prompt("Hide prior assistant reply.");
        blocker.resolve();
        await new Promise((r) => setTimeout(r, 80));
        const leaked = host.llm.systemOneRequests.some((r) => JSON.stringify(r.state ?? {}).includes(RAW));
        expect(leaked).toBe(false);
      } finally {
        blocker.resolve();
        await host.dispose();
      }
    }
  });

  test("R1 A3/INC2-INC7 (real host): shared-anchor handoff, per-turn handoff retention, summary handoff, restored ask, custom reminder, unrecovered stop error, and off-path edit invalidation", async () => {
    const waitUntil = async (fn: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!fn()) {
        if (Date.now() > deadline) throw new Error("waitUntil timed out");
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const makeAnswers = (body: Record<string, unknown>) => {
      const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
      const st = (body.state ?? {}) as Record<string, unknown>;
      const errs = ((st.errors ?? []) as string[]).join(" ");
      const asks = (st.user_asks ?? []) as string[];
      const out: Record<string, unknown> = {};
      for (const [k, q] of Object.entries(qs)) {
        if (q.type === "choice") {
          const ks = Object.keys(q.criteria ?? {});
          let chosen = ks[0]!;
          if (k === "turn_outcome") chosen = "completed";
          if (k === "branch_status") {
            if (errs.includes("r1-missing")) chosen = "dead_end_failed";
            else if (asks.some((a) => a.includes("sensitive deferral"))) chosen = "paused_unfinished";
            else chosen = "completed";
          }
          out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.96 : 0.02])), confidence: 0.96 };
        } else if (q.type === "noul") {
          let p = 0.04;
          if (k === "dropped_has_open_obligation" && JSON.stringify(st.dropped_user_turns ?? {}).includes("MUST_CARRY_HANDOFF")) p = 0.96;
          if (k.startsWith("missed_") && JSON.stringify(st.dropped_user_turns ?? {}).includes("MUST_CARRY_HANDOFF")) p = 0.96;
          if (k === "has_uncarried_open_ask" && asks.some((a) => a.includes("sensitive deferral"))) p = 0.96;
          out[k] = { type: "noul", noul: p };
        }
      }
      return out;
    };

    const q: ScriptedReply[] = [];
    const host = await createRealPiHost({
      queue: q,
      ambientJev: { enabled: true },
      onSystemOne: makeAnswers,
    });
    try {
      const refOf = (id: string) => `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId()).lineById.get(id)!}`;
      const depReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status));
      const readTreeRow = async (tipId: string) => {
        q.push({ tool: "acm_tree", id: `tree-${host.llm.requests.length}`, args: {} }, { text: "Tree ok." });
        await host.session.prompt("Show tree.");
        const tr = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "acm_tree") as {
          message: { content: Array<{ text: string }> };
        };
        const rows = JSON.parse(tr.message.content[0]!.text).branches as Array<{ tip: string; status?: string; hasOpenAsk?: boolean }>;
        return rows.find((b) => b.tip === refOf(tipId));
      };

      // Setup base anchor + earlier deferred task (for INC4)
      q.push({ text: "Base ready." });
      await host.session.prompt("Base setup.");
      const baseLeaf = host.sm.getLeafId()!;
      const earlierAsk = "Deferred inventory of note.txt.";
      q.push({ text: "Inventory parked." });
      await host.session.prompt(earlierAsk);
      const earlierUser = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const earlierRef = refOf(earlierUser.id);

      // INC4: restore earlier ask by explicit L<n> -> complete -> depart -> user_asks must include earlierAsk
      q.push(
        { tool: "acm_graft", id: "inc4-restore", args: { to: "root", forceRoot: true, headline: "restore-earlier", payload: [{ ref: earlierRef }, { text: "Resume inventory." }] } },
        { tool: "read", id: "inc4-rd", args: { path: "note.txt" } },
        { text: "INVENTORY_DONE" },
      );
      await host.session.prompt("Restore parked inventory.");
      const beforeInc4 = depReqs().length;
      q.push(
        { tool: "acm_graft", id: "inc4-leave", args: { to: "root", forceRoot: true, headline: "leave-inc4", payload: [{ ref: "current_user" }, { text: "Next" }] } },
        { text: "Next started." },
      );
      await host.session.prompt("Move on after inventory.");
      await waitUntil(() => depReqs().length > beforeInc4);
      const inc4State = depReqs()[beforeInc4]!.state as { user_asks?: string[]; last_conclusion?: string };
      expect(inc4State.user_asks).toEqual([earlierAsk]);
      expect(inc4State.last_conclusion).toBe("INVENTORY_DONE");

      // A3: before_current_turn retry anchored on settled reply must NOT archive rejected handoff turn
      const settledTip = host.sm.getLeafId()!;
      const beforeA3 = depReqs().length;
      q.push(
        { tool: "acm_graft", id: "a3-rej", args: { to: "root", forceRoot: true, headline: "bad", payload: "Bare reset" } },
        { tool: "acm_graft", id: "a3-ok", args: { to: "before_current_turn", headline: "retry-bct", payload: [{ ref: "current_user" }] } },
        { text: "Retried cleanly." },
      );
      await host.session.prompt("MUST_CARRY_HANDOFF before_current_turn task.");
      await new Promise((r) => setTimeout(r, 80));
      expect(depReqs().length).toBe(beforeA3);
      expect(host.sm.getBranch().some((e) => e.id === settledTip)).toBe(true);

      // INC3: consecutive grafts (before_current_turn summary carrying NEXT -> rejected root -> retry root) must exclude summary-carried NEXT & rejection error
      const beforeInc3 = depReqs().length;
      q.push(
        { tool: "acm_graft", id: "inc3-1", args: { to: "before_current_turn", headline: "inc3-first", payload: [{ ref: "current_user" }] } },
        { tool: "acm_graft", id: "inc3-2", args: { to: "root", forceRoot: true, headline: "inc3-rej", payload: "Bare reset" } },
        { tool: "acm_graft", id: "inc3-3", args: { to: "root", forceRoot: true, headline: "inc3-retry", payload: [{ ref: "current_user" }] } },
        { text: "INC3 done." },
      );
      await host.session.prompt("MUST_CARRY_HANDOFF consecutive graft task.");
      await waitUntil(() => depReqs().length > beforeInc3);
      const inc3State = depReqs()[beforeInc3]!.state as { user_asks?: string[]; errors?: string[]; last_conclusion?: string };
      expect(inc3State.errors).toBeUndefined();
      expect(inc3State.user_asks?.some((a) => a.includes("consecutive graft task"))).toBe(false);

      // INC2: two-task handoff retains intervening uncarried task & its ENOENT error
      const carryAsk = "Carry this failed deployment forward.";
      const keepBlockerAsk = "Investigate intervening blocker left behind.";
      q.push({ tool: "read", id: "inc2-r1", args: { path: "r1-missing-carry.txt" } }, { text: "delay", delayMs: 3000 });
      const n1 = host.llm.requests.length;
      const p1 = host.session.prompt(carryAsk);
      await waitUntil(() => host.llm.requests.length >= n1 + 2);
      await host.session.abort();
      await p1.catch(() => undefined);
      const carryRef = refOf([...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!.id);

      q.push({ tool: "read", id: "inc2-r2", args: { path: "r1-missing-blocker.txt" } }, { text: "delay", delayMs: 3000 });
      const n2 = host.llm.requests.length;
      const p2 = host.session.prompt(keepBlockerAsk);
      await waitUntil(() => host.llm.requests.length >= n2 + 2);
      await host.session.abort();
      await p2.catch(() => undefined);

      const beforeInc2 = depReqs().length;
      q.push(
        { tool: "acm_graft", id: "inc2-g", args: { to: "root", forceRoot: true, headline: "inc2-two", payload: [{ ref: carryRef }, { ref: "current_user" }] }, usage: { prompt_tokens: 90_000, completion_tokens: 20, total_tokens: 90_020 } },
        { text: "Resumed carried deployment." },
      );
      await host.session.prompt("Retry carried deployment on new branch.");
      await waitUntil(() => depReqs().length > beforeInc2);
      const inc2State = depReqs()[beforeInc2]!.state as { user_asks?: string[]; errors?: string[] };
      expect(inc2State.user_asks).toContain(keepBlockerAsk);
      expect(inc2State.user_asks).not.toContain(carryAsk);
      expect(inc2State.errors?.some((e) => e.includes("r1-missing-blocker.txt"))).toBe(true);

      // INC5: aborted failed task + independent custom_message reminder -> reminder must NOT become last_conclusion or hide ENOENT
      await host.session.navigateTree(baseLeaf, { summarize: false });
      q.push({ tool: "read", id: "inc5-rd", args: { path: "r1-missing-inc5.txt" } }, { text: "delay", delayMs: 3000 });
      const n5 = host.llm.requests.length;
      const p5 = host.session.prompt("Verify checksum for INC5.");
      await waitUntil(() => host.llm.requests.length >= n5 + 2);
      await host.session.abort();
      await p5.catch(() => undefined);
      q.push({ text: "Daily reminder acknowledged." });
      await host.session.sendCustomMessage({ customType: "daily_reminder", content: "Acknowledge reminder only.", display: false }, { triggerTurn: true });
      const beforeInc5 = depReqs().length;
      await host.session.navigateTree(baseLeaf, { summarize: false });
      await waitUntil(() => depReqs().length > beforeInc5);
      const inc5State = depReqs()[beforeInc5]!.state as { last_conclusion?: string; errors?: string[] };
      expect(inc5State.last_conclusion).toBeUndefined();
      expect(inc5State.errors?.some((e) => e.includes("r1-missing-inc5.txt"))).toBe(true);

      // INC6: failed read followed by stopping message without recovery -> ENOENT must remain in errors
      q.push({ tool: "read", id: "inc6-rd", args: { path: "r1-missing-inc6.txt" } }, { text: "I could not complete this request, so I am stopping here." });
      await host.session.prompt("Verify checksum for INC6.");
      const beforeInc6 = depReqs().length;
      await host.session.navigateTree(baseLeaf, { summarize: false });
      await waitUntil(() => depReqs().length > beforeInc6);
      const inc6State = depReqs()[beforeInc6]!.state as { last_conclusion?: string; errors?: string[] };
      expect(inc6State.last_conclusion).toContain("could not complete");
      expect(inc6State.errors?.some((e) => e.includes("r1-missing-inc6.txt"))).toBe(true);

      // INC7: off-path carried user ask redacted via context_edit(null) invalidates cached departed status in acm_tree
      const sensAsk = "Check report and keep sensitive deferral open.";
      q.push(
        { tool: "acm_graft", id: "inc7-1", args: { to: "root", forceRoot: true, headline: "carry-sens", payload: [{ ref: "current_user" }, { text: "carry" }] } },
        { text: "Report inspected; deferral open." },
      );
      await host.session.prompt(sensAsk);
      const sensSummary = [...host.sm.getBranch()].reverse().find((e) => e.type === "branch_summary") as { fromId: string };
      const sensUser = host.sm.getBranch(sensSummary.fromId).find((e) => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes(sensAsk))!;
      const beforeInc7 = depReqs().length;
      q.push(
        { tool: "acm_graft", id: "inc7-2", args: { to: "root", forceRoot: true, headline: "depart-sens", payload: [{ ref: "current_user" }, { text: "leave" }] } },
        { text: "Departed." },
      );
      await host.session.prompt("Switch away from sensitive task.");
      await waitUntil(() => depReqs().length > beforeInc7);
      const depTipId = ([...host.sm.getBranch()].reverse().find((e) => e.type === "branch_summary") as { fromId: string }).fromId;
      const beforeRow = await readTreeRow(depTipId);
      expect(beforeRow?.status).toBe("paused_unfinished");
      expect(beforeRow?.hasOpenAsk).toBe(true);

      await host.session.navigateTree(sensSummary.fromId, { summarize: false });
      host.sm.appendContextEdit(sensUser.id, null);
      const afterRow = await readTreeRow(depTipId);
      expect(afterRow?.status).toBeUndefined();
      expect(afterRow?.hasOpenAsk).toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  test("R2 A1/A4/A5/A6/INC2/INC3/INC4 (real host): auto-retry aux message, mixed summary handoff, pure codemode barrier error, outgoing ref edit invalidation, grafted reminder, shared settlement, and steered tool anchor", async () => {
    const waitUntil = async (fn: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!fn()) {
        if (Date.now() > deadline) throw new Error("waitUntil timed out");
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const makeAnswers = (body: Record<string, unknown>) => {
      const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
      const st = (body.state ?? {}) as Record<string, unknown>;
      const errs = ((st.errors ?? []) as string[]).join(" ");
      const carried = JSON.stringify(st.graft_carried_user_refs ?? {});
      const out: Record<string, unknown> = {};
      for (const [k, q] of Object.entries(qs)) {
        if (q.type === "choice") {
          const ks = Object.keys(q.criteria ?? {});
          let chosen = ks[0]!;
          if (k === "turn_outcome") chosen = "completed";
          if (k === "branch_status") {
            if (errs.includes("r2-diag-missing")) chosen = "dead_end_failed";
            else if (carried.includes("release") || String(st.user_asks ?? "").includes("PARKED_INV")) chosen = "paused_unfinished";
            else chosen = "completed";
          }
          out[k] = { type: "choice", choice: chosen, probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.96 : 0.02])), confidence: 0.96 };
        } else if (q.type === "noul") {
          let p = 0.04;
          if (k === "dropped_has_open_obligation" && JSON.stringify(st.dropped_user_turns ?? {}).includes("MUST_KEEP")) p = 0.96;
          if (k.startsWith("missed_") && JSON.stringify(st.dropped_user_turns ?? {}).includes("MUST_KEEP")) p = 0.96;
          if (k === "payload_covers_dropped" && String(st.graft_synthesis ?? "").includes("covers-all")) p = 0.96;
          if (k === "has_uncarried_open_ask" && carried.includes("release")) p = 0.96;
          out[k] = { type: "noul", noul: p };
        }
      }
      return out;
    };

    // Part 1: A1 (auto-retry hides error + aux custom_message -> still captures terminal reply), A4, A6, INC2, INC3, INC4
    {
      let extPi: Parameters<ExtensionFactory>[0] | null = null;
      let sendAuxOnError = false;
      let steerAfterRead = false;
      const helperExt: ExtensionFactory = (pi) => {
        extPi = pi;
        pi.on("message_end", (ev) => {
          const msg = (ev as { message?: { role?: string; stopReason?: string } }).message;
          if (sendAuxOnError && msg?.role === "assistant" && msg.stopReason === "error") {
            sendAuxOnError = false;
            pi.sendMessage({ customType: "note_hint_live", content: "In-run hint during retry.", display: false }, { triggerTurn: false });
          }
        });
        pi.on("tool_result", () => {
          if (steerAfterRead) {
            steerAfterRead = false;
            pi.sendMessage({ customType: "steer_hint", content: "In-turn steered note.", display: false }, { deliverAs: "steer" });
          }
        });
      };

      const q: ScriptedReply[] = [];
      const host = await createRealPiHost({
        queue: q,
        extraFactories: [helperExt],
        retry: true,
        ambientJev: { enabled: true },
        onSystemOne: makeAnswers,
      });
      try {
        const refOf = (id: string) => `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId()).lineById.get(id)!}`;
        const depReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status));
        const readTreeRow = async (tipId: string) => {
          q.push({ tool: "acm_tree", id: `r2-tree-${host.llm.requests.length}`, args: {} }, { text: "Tree ok." });
          await host.session.prompt("Show tree.");
          const tr = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "acm_tree") as {
            message: { content: Array<{ text: string }> };
          };
          const rows = JSON.parse(tr.message.content[0]!.text).branches as Array<{ tip: string; status?: string; hasOpenAsk?: boolean }>;
          return rows.find((b) => b.tip === refOf(tipId));
        };

        // Base settled turn
        q.push({ text: "Base settled." });
        await host.session.prompt("Base setup.");
        const baseLeaf = host.sm.getLeafId()!;
        const baseRef = refOf(baseLeaf);

        // A1: broken SSE stream triggers Pi auto-retry with hidden error + in-run custom_message -> terminal reply still captured by turn_tag & preflight
        sendAuxOnError = true;
        const a1Ask = "A1 retry task MUST_KEEP check.";
        q.push({ text: "partial stream before retry", streamError: true }, { text: "A1_RETRY_FINAL_OK" });
        await host.session.prompt(a1Ask);
        await waitUntil(() =>
          host.llm.systemOneRequests.some(
            (r) =>
              Boolean((r.questions as Record<string, unknown>)?.turn_outcome) &&
              String((r.state as Record<string, unknown>)?.turn_user_ask ?? "").includes(a1Ask),
          ),
        );
        const a1Tag = [...host.llm.systemOneRequests]
          .reverse()
          .find(
            (r) =>
              Boolean((r.questions as Record<string, unknown>)?.turn_outcome) &&
              String((r.state as Record<string, unknown>)?.turn_user_ask ?? "").includes(a1Ask),
          );
        expect((a1Tag?.state as Record<string, unknown>)?.turn_assistant_reply).toBe("A1_RETRY_FINAL_OK");
        const a1User = host.sm.getEntries().find((e) => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes(a1Ask))!;
        const a1Ref = refOf(a1User.id);
        const sysBeforeA1Drop = host.llm.systemOneRequests.length;
        q.push(
          { tool: "acm_graft", id: "r2-a1-drop", args: { to: baseRef, headline: "drop-a1", payload: [{ ref: "current_user" }, { text: "covers-all" }] } },
          { text: "A1 dropped." },
        );
        await host.session.prompt("Next after A1.");
        const a1Pre = host.llm.systemOneRequests.slice(sysBeforeA1Drop).find((r) => Boolean((r.state as Record<string, unknown>)?.dropped_user_turns));
        expect(((a1Pre?.state as Record<string, unknown>)?.dropped_user_turns as Record<string, Record<string, string>>)?.[a1Ref]?.assistant_reply_end).toBe("A1_RETRY_FINAL_OK");

        // INC2: independent reminder that executes its own synthesis-only graft onto human stop must NOT overwrite human conclusion
        q.push({ tool: "read", id: "inc2-r-miss", args: { path: "r2-diag-missing.txt" } }, { text: "HUMAN_FINAL_NOTE_OK" });
        await host.session.prompt("Check note for INC2.");
        const inc2HumanStop = host.sm.getLeafId()!;
        q.push(
          { tool: "acm_graft", id: "inc2-rem-g", args: { to: refOf(inc2HumanStop), headline: "rem-fold", payload: [{ text: "Reminder fold" }] } },
          { text: "INDEPENDENT_REMINDER_REPLY" },
        );
        await host.session.sendCustomMessage(
          { customType: "daily_reminder", content: "Run reminder only.", display: false },
          { deliverAs: "followUp", triggerTurn: true },
        );
        const beforeInc2 = depReqs().length;
        await host.session.navigateTree(baseLeaf, { summarize: false });
        await waitUntil(() => depReqs().length > beforeInc2);
        const inc2State = depReqs()[beforeInc2]!.state as { last_conclusion?: string; errors?: string[] };
        expect(inc2State.last_conclusion).toBe("HUMAN_FINAL_NOTE_OK");
        expect(inc2State.errors?.some((e) => e.includes("r2-diag-missing.txt"))).toBe(true);

        // INC4: steered custom_message right after shared safe tool anchor must preserve in-flight human turn conclusion
        steerAfterRead = true;
        q.push(
          { tool: "read", id: "inc4-rd", args: { path: "note.txt" } },
          { text: "SETTLED_LOCAL_NOTE_REVIEW" },
        );
        await host.session.prompt("Review local note with steered hint.");
        const inc4ToolResult = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "toolResult")!;
        const beforeInc4 = depReqs().length;
        q.push(
          { tool: "acm_graft", id: "inc4-rej", args: { to: "root", forceRoot: true, headline: "bad", payload: "Bare" } },
          { tool: "acm_graft", id: "inc4-ok", args: { to: refOf(inc4ToolResult.id), headline: "anchor-tool", payload: [{ ref: "current_user" }, { text: "covers-all" }] } },
          { text: "Anchored on tool." },
        );
        await host.session.prompt("MUST_KEEP next task after tool anchor.");
        await waitUntil(() => depReqs().length > beforeInc4);
        const inc4State = depReqs()[beforeInc4]!.state as { last_conclusion?: string; errors?: string[] };
        expect(inc4State.last_conclusion).toBe("SETTLED_LOCAL_NOTE_REVIEW");
        expect(inc4State.errors).toBeUndefined();

        // INC3 (shared carried summary) & A4 (summary with parked ask + handed-off current_user)
        await host.session.navigateTree(baseLeaf, { summarize: false });
        const parkedAsk = "PARKED_INV: defer inventory for later.";
        q.push({ text: "Parked noted." });
        await host.session.prompt(parkedAsk);
        const parkedUser = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
        const parkedRef = refOf(parkedUser.id);
        const settledBeforeHandoff = host.sm.getLeafId()!;

        // A4: first graft carries [parkedRef, current_user] onto before_current_turn; second graft onto same anchor carries ONLY current_user -> departed must retain parkedAsk and drop rejection
        const beforeA4 = depReqs().length;
        q.push(
          { tool: "acm_graft", id: "a4-1", args: { to: "before_current_turn", headline: "a4-carry-both", payload: [{ ref: parkedRef }, { ref: "current_user" }, { text: "covers-all" }] } },
          { tool: "acm_graft", id: "a4-rej", args: { to: "root", forceRoot: true, headline: "a4-bad", payload: "Bare" } },
          { tool: "acm_graft", id: "a4-2", args: { to: refOf(settledBeforeHandoff), headline: "a4-carry-cur-only", payload: [{ ref: "current_user" }, { text: "covers-all" }] } },
          { text: "A4 settled." },
        );
        await host.session.prompt("MUST_KEEP A4 active handoff.");
        await waitUntil(() => depReqs().length > beforeA4);
        const a4State = depReqs()[beforeA4]!.state as { user_asks?: string[]; errors?: string[]; last_conclusion?: string };
        expect(a4State.user_asks).toEqual([parkedAsk]);
        expect(a4State.errors).toBeUndefined();
        expect(a4State.last_conclusion).toBeUndefined();

        // INC3: shared carried summary anchor followed by rejected root + before_current_turn retry -> 0 departed requests
        const beforeInc3 = depReqs().length;
        q.push(
          { tool: "acm_graft", id: "inc3-s1", args: { to: "before_current_turn", headline: "inc3-s1", payload: [{ ref: "current_user" }, { text: "covers-all" }] } },
          { tool: "acm_graft", id: "inc3-rej", args: { to: "root", forceRoot: true, headline: "inc3-bad", payload: "Bare" } },
          { tool: "acm_graft", id: "inc3-s2", args: { to: "before_current_turn", headline: "inc3-s2", payload: [{ ref: "current_user" }, { text: "covers-all" }] } },
          { text: "INC3 done." },
        );
        await host.session.prompt("MUST_KEEP INC3 shared carried summary.");
        await new Promise((r) => setTimeout(r, 80));
        expect(depReqs().length).toBe(beforeInc3);

        // A6: outgoing graft_carried_user_refs edited via appendContextEdit must invalidate cached departed card
        await host.session.navigateTree(baseLeaf, { summarize: false });
        const outAsk = "Keep release checklist pending on outgoing ref.";
        q.push({ text: "Release checklist recorded." });
        await host.session.prompt(outAsk);
        const outSourceTip = host.sm.getLeafId()!;
        const outUser = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
        const outRef = refOf(outUser.id);
        await host.session.navigateTree(baseLeaf, { summarize: false });
        q.push({ text: "Separate branch ready." });
        await host.session.prompt("Work on separate branch.");
        const beforeA6 = depReqs().length;
        q.push(
          { tool: "acm_graft", id: "a6-g", args: { to: "root", forceRoot: true, headline: "a6-out", payload: [{ ref: outRef }, { text: "covers-all" }] } },
          { text: "Outgoing ref carried." },
        );
        await host.session.prompt("Carry outgoing release checklist.");
        await waitUntil(() => depReqs().length > beforeA6);
        const a6DepTip = ([...host.sm.getBranch()].reverse().find((e) => e.type === "branch_summary") as { fromId: string }).fromId;
        const a6Before = await readTreeRow(a6DepTip);
        expect(a6Before?.status).toBe("paused_unfinished");
        expect(a6Before?.hasOpenAsk).toBe(true);
        await host.session.navigateTree(outSourceTip, { summarize: false });
        host.sm.appendContextEdit(outUser.id, { content: "Keep staging checklist pending on outgoing ref." });
        const a6After = await readTreeRow(a6DepTip);
        expect(a6After?.status).toBeUndefined();
        expect(a6After?.hasOpenAsk).toBeUndefined();
        expect(extPi).toBeTruthy();
      } finally {
        await host.dispose();
      }
    }

    // Part 2: A5 (pure Codemode acm.graft barrier must NOT clear prior failed read error)
    {
      const cmRelPath = ["..", "..", "pi-codemode", "src", "index.js"].join("/");
      const cmMod = await import(cmRelPath).catch(() => null);
      if (cmMod && typeof cmMod.createPiCodemodeExtension === "function") {
        const { ACM_CODEMODE_TOOL_ADAPTERS } = await import("../src/guidance.js");
        const q: ScriptedReply[] = [
          { text: "Codemode anchor." },
          { tool: "read", id: "a5-rd", args: { path: "r2-diag-missing.txt" } },
          {
            tool: "codemode",
            id: "a5-cm",
            args: { code: 'await acm.graft("root", "pure-cm-barrier", [{ text: "No file retry after read." }], { forceRoot: true });' },
          },
          { text: "Switched via codemode." },
        ];
        const host = await createRealPiHost({
          queue: q,
          extraFactories: [cmMod.createPiCodemodeExtension({ toolAdapters: ACM_CODEMODE_TOOL_ADAPTERS })],
          ambientJev: { enabled: true },
          onSystemOne: makeAnswers,
        });
        try {
          await host.session.prompt("Anchor for A5.");
          const depReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status));
          const beforeA5 = depReqs().length;
          await host.session.prompt("Check r2-diag-missing.txt before switching.");
          await waitUntil(() => depReqs().length > beforeA5);
          const a5State = depReqs()[beforeA5]!.state as { errors?: string[] };
          expect(a5State.errors?.some((e) => e.includes("r2-diag-missing.txt"))).toBe(true);
        } finally {
          await host.dispose();
        }
      }
    }
  });

  test("R1 A1/A2/A3/INC2/INC4/SC2 (real host): same-op retry error scoping, partial_ongoing & rewind-off-source preflight, safe-tool-anchor reply recovery, and Call Site B per-tier carried prioritization + synthesis-only summary", async () => {
    const q: ScriptedReply[] = [];
    let partialTurnAsk = "";
    const host = await createRealPiHost({
      queue: q,
      ambientJev: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const st = (body.state ?? {}) as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [k, def] of Object.entries(qs)) {
          if (def.type === "choice") {
            const ks = Object.keys(def.criteria ?? {});
            const ask = String(st.turn_user_ask ?? "");
            const chosen =
              k === "turn_outcome" && partialTurnAsk && ask.includes(partialTurnAsk)
                ? "partial_ongoing"
                : ks.includes("completed")
                  ? "completed"
                  : ks[0]!;
            out[k] = {
              type: "choice",
              choice: chosen,
              probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.94 : 0.03])),
              confidence: 0.94,
            };
          } else if (def.type === "noul") {
            const synth = String(st.graft_synthesis ?? "");
            const allowGraft = synth.includes("SYNTH_HEAD");
            const p =
              k === "dropped_has_open_obligation"
                ? allowGraft ? 0.05 : 0.92
                : k === "payload_covers_dropped"
                  ? allowGraft ? 0.95 : 0.1
                  : k.startsWith("missed_")
                    ? allowGraft ? 0.05 : 0.9
                    : 0.05;
            out[k] = { type: "noul", noul: p };
          }
        }
        return out;
      },
    });
    const refOf = (id: string) => `L${buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch()).lineById.get(id)!}`;
    const waitUntil = async (fn: () => boolean) => {
      const end = Date.now() + 3000;
      while (Date.now() < end) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error("waitUntil timeout");
    };
    const tagReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.turn_outcome));
    const preReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
    const depReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status));

    try {
      // A1: read("missing-config.json") fails, then unrelated read("note.txt") succeeds -> STILL 1 unresolved error
      const tags0 = tagReqs().length;
      q.push(
        { tool: "read", id: "a1-miss", args: { path: "missing-config.json" } },
        { tool: "read", id: "a1-note", args: { path: "note.txt" } },
        { text: "Config missing; read note only." },
      );
      await host.session.prompt("Inspect missing-config.json and note.txt.");
      await waitUntil(() => tagReqs().length > tags0);
      expect((tagReqs()[tags0]!.state as { turn_effects: string }).turn_effects).toBe("0 writes, 0 commits, 1 unresolved errors");

      // A1 positive: same-operation retry in subsequent batch clears earlier failure -> 0 unresolved errors
      const tags1 = tagReqs().length;
      q.push(
        { tool: "read", id: "a1-retry-1", args: { path: "transient-retry.txt" } },
        { tool: "write", id: "a1-mk", args: { path: "transient-retry.txt", content: "ok" } },
        { tool: "read", id: "a1-retry-2", args: { path: "transient-retry.txt" } },
        { text: "Recovered read succeeded." },
      );
      await host.session.prompt("Create and read transient-retry.txt.");
      await waitUntil(() => tagReqs().length > tags1);
      expect((tagReqs()[tags1]!.state as { turn_effects: string }).turn_effects).toBe("0 writes, 0 commits, 0 unresolved errors");

      // A2: carried turn tagged partial_ongoing (0 open bool flags) MUST NOT be skipped by Call Site C
      partialTurnAsk = "Audit backup inventory and await restore sign-off";
      const tags2 = tagReqs().length;
      q.push({ text: "Inventory done; restore still awaits approval." });
      await host.session.prompt(partialTurnAsk);
      await waitUntil(() => tagReqs().length > tags2);
      const partialU = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const partialRef = refOf(partialU.id);
      q.push(
        { tool: "acm_graft", id: "a2-carry", args: { to: "root", forceRoot: true, headline: "carry-partial", payload: [{ ref: partialRef }, { ref: "current_user" }, { text: "Continue." }] } },
        { text: "Carried partial turn." },
      );
      await host.session.prompt("Carry audit inventory forward.");
      const preBeforeA2 = preReqs().length;
      q.push(
        { tool: "acm_graft", id: "a2-drop", args: { to: "root", forceRoot: true, headline: "drop-partial", payload: [{ text: "Switch task." }] } },
        { text: "Blocked drop." },
      );
      await host.session.prompt("Drop audit inventory.");
      expect(preReqs().length).toBeGreaterThan(preBeforeA2);
      expect((preReqs()[preBeforeA2]!.state as { dropped_user_turns?: Record<string, unknown> }).dropped_user_turns?.[partialRef]).toBeDefined();

      // SC2: completed turn rewound via /tree before its terminal reply -> carrying it verbatim MUST NOT trust off-source completed tag
      partialTurnAsk = "";
      const tags3 = tagReqs().length;
      q.push(
        { tool: "read", id: "sc2-r1", args: { path: "note.txt" } },
        { text: "SC2_ORIGINAL_COMPLETED_REPLY" },
      );
      await host.session.prompt("SC2 read note and summarize.");
      await waitUntil(() => tagReqs().length > tags3);
      const sc2Branch = host.sm.getBranch();
      const sc2User = [...sc2Branch].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const sc2ToolRes = [...sc2Branch].reverse().find((e) => e.type === "message" && e.message.role === "toolResult")!;
      const sc2UserRef = refOf(sc2User.id);
      await host.session.navigateTree(sc2ToolRes.id, { summarize: false });
      q.push(
        { tool: "acm_graft", id: "sc2-carry", args: { to: "root", forceRoot: true, headline: "sc2-carry", payload: [{ ref: sc2UserRef }, { ref: "current_user" }, { text: "Carry without finishing." }] } },
        { text: "Carried sc2." },
      );
      await host.session.prompt("Carry SC2 ask after rewind.");
      const preBeforeSc2 = preReqs().length;
      q.push(
        { tool: "acm_graft", id: "sc2-drop", args: { to: "root", forceRoot: true, headline: "sc2-drop", payload: [{ text: "Unrelated task." }] } },
        { text: "Blocked sc2 drop." },
      );
      await host.session.prompt("Drop SC2 ask.");
      expect(preReqs().length).toBeGreaterThan(preBeforeSc2);
      const sc2Dropped = (preReqs()[preBeforeSc2]!.state as { dropped_user_turns?: Record<string, { assistant_reply_end?: string }> }).dropped_user_turns?.[sc2UserRef];
      expect(sc2Dropped?.assistant_reply_end).toBe("(no assistant reply yet)");

      // INC2: safe tool anchor within turn 1 reused by turn 2's graft still recovers turn 1's departed terminal reply
      await host.session.navigateTree(sc2ToolRes.id, { summarize: false });
      const inc2G1Args: Record<string, unknown> = { to: "PLACEHOLDER", headline: "inc2-mid", payload: [{ ref: "current_user" }, { text: "mid" }] };
      const inc2G2Args: Record<string, unknown> = { to: "PLACEHOLDER", headline: "inc2-reuse", payload: [{ ref: "current_user" }, { text: "reuse" }] };
      q.push(
        { tool: "read", id: "inc2-rd", args: { path: "note.txt" } },
        { text: "INC2_INTERIM_CHECK" },
      );
      await host.session.prompt("INC2 read note and produce report.");
      const inc2Branch = host.sm.getBranch();
      const inc2User = [...inc2Branch].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const inc2ToolRes = [...inc2Branch].reverse().find((e) => e.type === "message" && e.message.role === "toolResult")!;
      const inc2UserRef = refOf(inc2User.id);
      const inc2ToolRef = refOf(inc2ToolRes.id);
      await host.session.navigateTree(inc2ToolRes.id, { summarize: false });
      inc2G1Args.to = inc2ToolRef;
      inc2G2Args.to = inc2ToolRef;
      q.push(
        { tool: "acm_graft", id: "inc2-g1", args: inc2G1Args },
        { text: "INC2_FIRST_REPORT_DONE" },
      );
      await host.session.agent.continue();
      q.push(
        { tool: "acm_graft", id: "inc2-g2", args: inc2G2Args },
        { text: "Second turn on same anchor." },
      );
      await host.session.prompt("INC2 reuse same tool anchor.");
      const preBeforeInc2 = preReqs().length;
      q.push(
        { tool: "acm_graft", id: "inc2-drop", args: { to: "root", forceRoot: true, headline: "inc2-drop", payload: [{ text: "new work" }] } },
        { text: "Dropped inc2." },
      );
      await host.session.prompt("INC2 drop prior branch.");
      expect(preReqs().length).toBeGreaterThan(preBeforeInc2);
      const inc2Dropped = (preReqs()[preBeforeInc2]!.state as { dropped_user_turns?: Record<string, { assistant_reply_end?: string }> }).dropped_user_turns?.[inc2UserRef];
      expect(inc2Dropped?.assistant_reply_end).toBe("INC2_FIRST_REPORT_DONE");

      // A3 + INC4: Call Site B compact step-down prioritizes current tier's sampled asks AND preserves synthesis opening without [verbatim header
      const cjkPad = "中文审计日志核对缓存一致性与持久化事务边界。".repeat(80);
      const rangeRefs: string[] = [];
      for (let i = 1; i <= 11; i++) {
        q.push({ text: i === 11 ? `CONCLUSION_HEAD ${"中文结论详细说明。".repeat(900)} CONCLUSION_TAIL` : `Done ${i}.` });
        await host.session.prompt(`ASK${i}_HEAD ${cjkPad} ASK${i}_TAIL`);
        const u = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
        rangeRefs.push(refOf(u.id));
      }
      const depBeforeA3 = depReqs().length;
      const mixedPayload = [
        { range: [rangeRefs[0]!, rangeRefs[4]!] },
        ...rangeRefs.slice(5).map((r) => ({ ref: r })),
        { text: `SYNTH_HEAD ${"中文交接摘要核心约束与目标说明。".repeat(300)} SYNTH_TAIL` },
      ];
      q.push(
        { tool: "acm_graft", id: "a3-mixed", args: { to: "root", forceRoot: true, headline: "a3-compact-mixed", payload: mixedPayload } },
        { text: "Committed mixed range." },
      );
      await host.session.prompt("Commit compact-mixed graft.");
      await waitUntil(() => depReqs().length > depBeforeA3);
      const bState = depReqs()[depBeforeA3]!.state as {
        user_asks?: string[];
        graft_carried_user_refs?: Record<string, string>;
        graft_carried_summary?: string;
      };
      expect(bState.graft_carried_summary).toContain("SYNTH_HEAD");
      expect(bState.graft_carried_summary).toContain("SYNTH_TAIL");
      expect(bState.graft_carried_summary).not.toContain("[verbatim");
      // The newest 3 asks (9, 10, 11) must all appear in graft_carried_user_refs even after compact step-down
      for (const r of rangeRefs.slice(-3)) {
        expect(bState.graft_carried_user_refs?.[r]).toBeDefined();
      }
    } finally {
      await host.dispose();
    }
  });

  test("R2 A1/A2/A3/A4 (real host): replaced toolCall keeps unresolved error, carried partial_ongoing on safe reply anchor stays reviewed, independent custom run after rewind is bounded, and carrying-side edit invalidates departed branch meta", async () => {
    const waitUntil = async (pred: () => boolean, ms = 2000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const q: ScriptedReply[] = [];
    let forcePartialTurnTag = false;
    let blockPreflight = false;
    const host = await createRealPiHost({
      queue: q,
      ambientJev: { enabled: true },
      archiveHints: { enabled: true },
      onSystemOne: (body) => {
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const out: Record<string, unknown> = {};
        for (const [k, qd] of Object.entries(qs)) {
          if (qd.type === "choice") {
            const ks = Object.keys(qd.criteria ?? {});
            const chosen =
              k === "turn_outcome" && forcePartialTurnTag && ks.includes("partial_ongoing")
                ? "partial_ongoing"
                : k === "branch_status" && ks.includes("paused_unfinished")
                  ? "paused_unfinished"
                  : ks.includes("completed")
                    ? "completed"
                    : ks[0]!;
            out[k] = {
              type: "choice",
              choice: chosen,
              probabilities: Object.fromEntries(ks.map((c) => [c, c === chosen ? 0.94 : 0.02])),
              confidence: 0.94,
            };
          } else if (qd.type === "noul") {
            let p = 0.05;
            if (k === "has_uncarried_open_ask" || k === "has_unfinished_ask") {
              p = 0.92;
            }
            if (k === "dropped_has_open_obligation" || k.startsWith("missed_")) {
              p = blockPreflight ? 0.92 : 0.05;
            }
            if (k === "payload_covers_dropped") p = blockPreflight ? 0.05 : 0.92;
            if (k === "resumes_archived" || k === "recalls_archived") p = 0.92;
            out[k] = { type: "noul", noul: p };
          }
        }
        return out;
      },
    });

    const refOf = (id: string) => {
      const idx = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      return `L${idx.lineById.get(id)!}`;
    };
    const tagReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.turn_outcome));
    const preReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.dropped_has_open_obligation));
    const depReqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.branch_status));
    const l1Reqs = () => host.llm.systemOneRequests.filter((r) => Boolean((r.questions as Record<string, unknown>)?.which_archived_branch));

    try {
      // A1: context_edit replacing the retry assistant toolCall removes visible pairing -> unresolved error stays 1
      const a1Target = join(host.cwd, "a1-missing.txt");
      q.push(
        { tool: "read", id: "a1-r1", args: { path: a1Target } },
        { tool: "write", id: "a1-w1", args: { path: a1Target, content: "created" } },
        { tool: "read", id: "a1-r2", args: { path: a1Target } },
        { text: "A1 finished retry." },
      );
      const tagsBeforeA1 = tagReqs().length;
      await host.session.prompt("A1 read create retry.");
      await waitUntil(() => tagReqs().length > tagsBeforeA1);
      expect((tagReqs()[tagsBeforeA1]!.state as { turn_effects?: string }).turn_effects).toContain("0 unresolved errors");

      // Replace the second read's assistant toolCall with a text note and re-evaluate on a fresh copy via context_edit
      const retryAsst = host.sm.getBranch().find(
        (e) =>
          e.type === "message" &&
          e.message.role === "assistant" &&
          Array.isArray(e.message.content) &&
          e.message.content.some((p: any) => p?.type === "toolCall" && p?.id === "a1-r2"),
      )!;
      host.sm.appendContextEdit(retryAsst.id, { content: [{ type: "text", text: "Tool call removed from context." }] });
      // Trigger a tiny follow-up edit+graft? Even simpler: verify Call Site A directly by tagging a second turn where
      // a context_edit replaces the retry toolCall before agent_settled (via turn_end edit? No: edit between prompt steps
      // using onToolEnd? We can test via session.prompt + navigateTree? No: test direct second turn where edit happens on retry).
      const a1Target2 = join(host.cwd, "a1-missing-2.txt");
      const unsub = host.session.subscribe((ev: any) => {
        if (ev?.type === "tool_execution_end" && ev?.toolCallId === "a1b-r2") {
          const asst = host.sm.getBranch().find(
            (e) =>
              e.type === "message" &&
              e.message.role === "assistant" &&
              Array.isArray(e.message.content) &&
              e.message.content.some((p: any) => p?.type === "toolCall" && p?.id === "a1b-r2"),
          );
          if (asst) {
            host.sm.appendContextEdit(asst.id, { content: [{ type: "text", text: "Tool call details removed." }] });
          }
        }
      });
      q.push(
        { tool: "read", id: "a1b-r1", args: { path: a1Target2 } },
        { tool: "write", id: "a1b-w1", args: { path: a1Target2, content: "ok" } },
        { tool: "read", id: "a1b-r2", args: { path: a1Target2 } },
        { text: "A1b finished after edited retry." },
      );
      const tagsBeforeA1b = tagReqs().length;
      await host.session.prompt("A1b edited retry call.");
      unsub();
      await waitUntil(() => tagReqs().length > tagsBeforeA1b);
      expect((tagReqs()[tagsBeforeA1b]!.state as { turn_effects?: string }).turn_effects).toContain("1 unresolved errors");

      // A2: carried partial_ongoing (0 open kinds) on a retained safe reply anchor MUST still be reviewed by Call Site C
      forcePartialTurnTag = true;
      q.push({ text: "Initial backup step noted." });
      await host.session.prompt("A2 backup request.");
      const a2User = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const a2UserRef = refOf(a2User.id);
      const tagsBeforeA2Carry = tagReqs().length;
      q.push(
        { tool: "acm_graft", id: "a2-g1", args: { to: "root", forceRoot: true, headline: "a2-carry", payload: [{ ref: a2UserRef }, { text: "Carry backup." }] } },
        { text: "Backup partial progress done; restore still pending." },
      );
      await host.session.prompt("Carry A2 backup.");
      await waitUntil(() => tagReqs().length > tagsBeforeA2Carry);
      forcePartialTurnTag = false;
      const a2Reply = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant")!;
      const a2ReplyRef = refOf(a2Reply.id);

      // Re-anchor on the safe reply anchor while continuing to carry a2UserRef
      q.push(
        { tool: "acm_graft", id: "a2-g2", args: { to: a2ReplyRef, headline: "a2-keep-anchor", payload: [{ ref: a2UserRef }, { text: "Keep backup." }] } },
        { text: "Anchored on safe reply." },
      );
      await host.session.prompt("Keep safe reply anchor.");

      // Now switch topic and try dropping a2UserRef — MUST invoke Call Site C (blocked_dropped_open), never fast_pass
      blockPreflight = true;
      const preBeforeA2 = preReqs().length;
      const metricsBeforeA2 = host.metrics.length;
      q.push(
        { tool: "acm_graft", id: "a2-drop", args: { to: "root", forceRoot: true, headline: "a2-switch", payload: [{ ref: "current_user" }, { text: "New unrelated topic." }] } },
        { text: "Blocked drop." },
      );
      await host.session.prompt("Switch away from A2 backup.");
      blockPreflight = false;
      expect(preReqs().length).toBeGreaterThan(preBeforeA2);
      const a2PreMetric = host.metrics.slice(metricsBeforeA2).find((m) => m.event === "graft_preflight");
      expect(a2PreMetric?.outcome).toBe("blocked_dropped_open");
      expect(a2PreMetric?.candidateDroppedRefs).toContain(a2UserRef);

      // A3: /tree rewind to toolResult anchor -> idle independent sendCustomMessage({ triggerTurn: true }) ->
      // re-anchor graft on that toolResult -> dropping human turn must NOT attribute automation reply
      const a3File = join(host.cwd, "a3.txt");
      writeFileSync(a3File, "hello a3");
      q.push(
        { tool: "read", id: "a3-r1", args: { path: a3File } },
        { text: "A3_ORIGINAL_HUMAN_FINAL" },
      );
      await host.session.prompt("A3 inspect file.");
      const branchA3 = host.sm.getBranch();
      const a3User = [...branchA3].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const a3ReadRes = [...branchA3].reverse().find((e) => e.type === "message" && e.message.role === "toolResult")!;
      const a3UserRef = refOf(a3User.id);
      const a3AnchorRef = refOf(a3ReadRes.id);

      await host.session.navigateTree(a3ReadRes.id, { summarize: false });
      q.push({ text: "INDEPENDENT_AUTOMATION_FINAL" });
      await host.session.sendCustomMessage(
        { customType: "ext_bg_tick", content: "Background reminder", display: false },
        { deliverAs: "followUp", triggerTurn: true },
      );
      q.push(
        { tool: "acm_graft", id: "a3-reanchor", args: { to: a3AnchorRef, headline: "a3-reanchor", payload: "Re-anchored cleanly." } },
        { text: "Re-anchored." },
      );
      await host.session.prompt("Re-anchor on read receipt.");
      const preBeforeA3 = preReqs().length;
      q.push(
        { tool: "acm_graft", id: "a3-drop", args: { to: "root", forceRoot: true, headline: "a3-drop", payload: "Unrelated." } },
        { text: "Dropped A3." },
      );
      await host.session.prompt("Drop A3 human turn.");
      expect(preReqs().length).toBeGreaterThan(preBeforeA3);
      const a3Dropped = (preReqs()[preBeforeA3]!.state as { dropped_user_turns?: Record<string, { assistant_reply_end?: string }> }).dropped_user_turns?.[a3UserRef];
      expect(a3Dropped?.assistant_reply_end).toBe("(no assistant reply yet)");

      // A4: shared ancestor carried ref edited on the new carrying branch invalidates old departed branch metadata in acm_tree & L1
      q.push({ text: "Shared prefix done." });
      await host.session.prompt("A4_SHARED_ANCESTOR_ASK");
      const a4SharedUser = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "user")!;
      const a4SharedAsst = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant")!;
      const a4SharedUserRef = refOf(a4SharedUser.id);
      const a4AnchorRef = refOf(a4SharedAsst.id);

      q.push({ text: "Old branch work." });
      await host.session.prompt("A4_OLD_BRANCH_WORK");
      const depBeforeA4 = depReqs().length;
      q.push(
        { tool: "acm_graft", id: "a4-g", args: { to: a4AnchorRef, headline: "a4-departed", payload: [{ ref: a4SharedUserRef }, { text: "Carry shared ask." }] } },
        { text: "On new carrying branch." },
      );
      await host.session.prompt("Fork from shared ancestor carrying shared ask.");
      await waitUntil(() => depReqs().length > depBeforeA4);
      await waitUntil(() => host.metrics.some((m) => m.event === "ambient_jev_eval" && m.trigger === "departed_branch" && m.outcome === "indexed"));

      // Before edit: acm_tree shows paused_unfinished + hasOpenAsk=true on departed branch
      q.push({ tool: "acm_tree", id: "a4-t1", args: {} }, { text: "Tree before edit." });
      await host.session.prompt("Check tree before edit.");
      const treeBeforeEntry = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "toolResult" && (e.message as any).toolName === "acm_tree")!;
      const treeBeforeJson = JSON.parse(((treeBeforeEntry as any).message).content[0].text);
      const depBranchBefore = treeBeforeJson.branches.find((b: any) => b.headline === "a4-departed");
      expect(depBranchBefore?.status).toBe("paused_unfinished");
      expect(depBranchBefore?.hasOpenAsk).toBe(true);

      // Edit shared ancestor on the NEW carrying branch -> both acm_tree and L1 must invalidate & omit stale status/hasOpenAsk
      host.sm.appendContextEdit(a4SharedUser.id, { content: [{ type: "text", text: "A4_SHARED_ANCESTOR_EDITED" }] });
      const l1BeforeA4Edit = l1Reqs().length;
      q.push({ tool: "acm_tree", id: "a4-t2", args: {} }, { text: "Tree after edit." });
      await host.session.prompt("Check historical branch after editing shared ask.");
      const treeAfterEntry = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "toolResult" && (e.message as any).toolName === "acm_tree")!;
      const treeAfterJson = JSON.parse(((treeAfterEntry as any).message).content[0].text);
      const depBranchAfter = treeAfterJson.branches.find((b: any) => b.headline === "a4-departed");
      expect(depBranchAfter?.status).toBeUndefined();
      expect(depBranchAfter?.hasOpenAsk).toBeUndefined();

      expect(l1Reqs().length).toBeGreaterThan(l1BeforeA4Edit);
      const l1Cards = (l1Reqs()[l1BeforeA4Edit]!.state as { archived_branches?: Record<string, { headline?: string; status?: string; has_open_ask?: boolean }> }).archived_branches ?? {};
      const a4L1Card = Object.values(l1Cards).find((c) => c.headline === "a4-departed");
      expect(a4L1Card).toBeDefined();
      expect(a4L1Card?.status).toBeUndefined();
      expect(a4L1Card?.has_open_ask).toBeUndefined();
    } finally {
      await host.dispose();
    }
  });

  test("Archive focus: clipped live and shadow prompts retain the speaker between two quotes", async () => {
    const queue: ScriptedReply[] = [];
    const seen: Record<string, string> = {};
    const host = await createRealPiHost({
      queue,
      archiveHints: { enabled: true, shadow: { enabled: true, model: "azure-decision-1" } },
      ambientJev: { enabled: false },
      onSystemOne(body) {
        const state = body.state as Record<string, string>;
        if (body.model === "azure-decision-1") seen.shadow = state.now!;
        else seen.live = state.current_user_ask!;
        return Object.fromEntries(Object.keys(body.questions ?? {}).map(k => [k, { type: "noul", noul: 0.1 }]));
      },
    });
    try {
      queue.push({ text: "Silverleaf resistance report." });
      await host.session.prompt("Record silverleaf resistance.");
      queue.push({ tool: "acm_graft", id: "g-quotes", args: { to: "root", headline: "Next", payload: "New task." } }, { text: "Ready." });
      await host.session.prompt("Switch topic.");
      const rows = [1, 2].map(n => ({ id: `assistant-quote-${n}`, citation: { version: 1, text: `Note ${n}` } }));
      const prompt = `Silverleaf resistance [assistant-quote-1] ${"filler ".repeat(1250)}My own conclusion [assistant-quote-2]\n\n<assistant_citations>\nThe following citations refer to earlier assistant responses.\n${JSON.stringify(rows)}\n</assistant_citations>`;
      queue.push({ text: "Noted." });
      await host.session.prompt(prompt);
      for (let i = 0; i < 40 && !seen.shadow; i++) await new Promise(r => setTimeout(r, 25));
      for (const [key, limit] of [["live", 6000], ["shadow", 500]] as const) {
        const ask = seen[key]!;
        expect(ask.length).toBeLessThanOrEqual(limit);
        expect(ask).toContain("[quoted assistant: Note 1]");
        expect(ask).toContain("My own conclusion [quoted assistant: Note 2]");
        expect(ask.split("[quoted assistant:")).toHaveLength(3);
      }
    } finally {
      await host.dispose();
    }
  });

  test("Archive hints shadow opt-in runs out-of-band with azure-decision-1, records content-free metric, and never injects into <acm_view>", async () => {
    const q: ScriptedReply[] = [];
    const seenShadowBodies: Array<Record<string, unknown>> = [];
    const host = await createRealPiHost({
      queue: q,
      archiveHints: {
        enabled: true,
        shadow: { enabled: true, model: "azure-decision-1", threshold: 0.7 },
      } as any,
      ambientJev: { enabled: false },
      onSystemOne(body) {
        if (body.model === "azure-decision-1") {
          seenShadowBodies.push(body);
          return {
            link: { type: "noul", noul: 0.93 },
            extra: { type: "noul", noul: 0.88 },
          };
        }
        // Live Jev returns below_threshold on all questions
        const qs = (body.questions ?? {}) as Record<string, { type?: string; criteria?: Record<string, unknown> }>;
        const out: Record<string, unknown> = {};
        for (const [k, def] of Object.entries(qs)) {
          if (def.type === "noul") out[k] = { type: "noul", noul: 0.1 };
          else if (def.type === "choice") {
            const ks = Object.keys(def.criteria ?? {});
            out[k] = { type: "choice", choice: ks[0], probabilities: Object.fromEntries(ks.map((id, i) => [id, i === 0 ? 1 : 0])), confidence: 1 };
          }
        }
        return out;
      },
    });
    try {
      // Turn 1: create memorable content that will be archived
      q.push({ text: "吕芳回主子，小阁老把路由切回 AWS 了。" });
      await host.session.prompt("来一段大明王朝 1122");

      // Turn 2: graft back to root so Turn 1 becomes an archived branch
      q.push(
        { tool: "acm_graft", id: "sh-g1", args: { to: "root", headline: "AWS proxy task", payload: "Continuing AWS proxy work." } },
        { text: "Switched to AWS work." },
      );
      await host.session.prompt("切去干 AWS 活");

      // Turn 3: ask about 吕芳 -> live Jev returns below_threshold (0 hints injected), shadow hits azure-decision-1 out-of-band
      q.push({ text: "我查一下。" });
      await host.session.prompt("吕芳呢？");

      // Wait briefly for detached shadow promise to settle
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit")) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      expect(seenShadowBodies).toHaveLength(1);
      expect(seenShadowBodies[0]!.model).toBe("azure-decision-1");
      expect((seenShadowBodies[0]!.state as { past?: string }).past).toContain("吕芳");

      // Verify ZERO shadow hints leaked into the actual LLM request
      const lastLlmReq = host.llm.requests.at(-1)!;
      expect(JSON.stringify(lastLlmReq)).not.toContain("archive_hints_shadow");
      expect(JSON.stringify(lastLlmReq)).not.toContain("archived branches possibly relevant");

      // Verify content-free shadow metric recorded with live disagreement
      const shadowEv = host.metrics.find((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit") as any;
      expect(shadowEv).toBeDefined();
      expect(shadowEv.outcome).toBe("would_hit");
      expect(shadowEv.liveOutcome).toBe("below_threshold");
      expect(shadowEv.classifierModel).toBe("azure-decision-1");
      expect(shadowEv.scores).toEqual({ link: 0.93, extra: 0.88 });
      expect(shadowEv.wouldSelectRefs.length).toBe(1);
      expect(JSON.stringify(shadowEv)).not.toContain("吕芳");
      expect(JSON.stringify(shadowEv)).not.toContain("小阁老");
    } finally {
      await host.dispose();
    }
  });

  test("R1 A2/SC1 (real host): shadow past omits static graft headlines and stale acm_read receipts of hidden or replaced sources", async () => {
    const q: ScriptedReply[] = [];
    const shadowStates: Array<{ past?: string }> = [];
    const host = await createRealPiHost({
      queue: q,
      archiveHints: { enabled: true, shadow: { enabled: true, model: "azure-decision-1", threshold: 0.7 } } as any,
      ambientJev: { enabled: false },
      onSystemOne(body) {
        if (body.model === "azure-decision-1") {
          shadowStates.push(body.state as { past?: string });
          return { link: { type: "noul", noul: 0.9 }, extra: { type: "noul", noul: 0.9 } };
        }
        return { resumes_archived: { type: "noul", noul: 0.05 }, recalls_archived: { type: "noul", noul: 0.05 }, repeats_dead_end: { type: "noul", noul: 0.05 } };
      },
    });
    try {
      q.push({ text: "ORIGINAL_PRIVATE_NOTE and PublicVisibleTag" });
      await host.session.prompt("Seed note");
      const srcEntry = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant")!;
      const idx0 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      const srcRef = `L${idx0.lineById.get(srcEntry.id)}`;

      // Read source via real acm_read, then hide source via appendContextEdit(null)
      q.push({ tool: "acm_read", id: "sc1-rd", args: { ref: srcRef } }, { text: "PublicVisibleTag confirmed." });
      await host.session.prompt("Read the seed note");
      q.push({ tool: "acm_path", id: "dialogue-copy", args: { view: "dialogue", includeText: true } }, { text: "Copied" });
      await host.session.prompt("Browse the seed note");
      const receipt = host.sm.getEntries().findLast(e => e.type === "message" && e.message.role === "toolResult") as any;
      expect(receipt.message.content[0].text).toContain("ORIGINAL_PRIVATE_NOTE");
      host.sm.appendContextEdit(srcEntry.id, null);

      // Graft away with a static headline containing a secret-like word that must not leak into shadow past
      q.push(
        { tool: "acm_graft", id: "a2-gr", args: { to: "root", headline: "StaticHeadlineSecretMint", payload: "Continuing." } },
        { text: "Grafted." },
      );
      await host.session.prompt("Graft now");

      q.push({ text: "Done." });
      await host.session.prompt("PublicVisibleTag");
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(shadowStates).toHaveLength(1);
      expect(shadowStates[0]!.past).toContain("PublicVisibleTag");
      expect(shadowStates[0]!.past).not.toContain("ORIGINAL_PRIVATE_NOTE");
      expect(shadowStates[0]!.past).not.toContain("StaticHeadlineSecretMint");
    } finally {
      await host.dispose();
    }
  });

  test("R1 A3/INC2 (real host): shadow resolves same-provider base model even when live Jev uses another provider or is unavailable", async () => {
    const q: ScriptedReply[] = [];
    const seenShadow: Array<Record<string, unknown>> = [];
    const host = await createRealPiHost({
      queue: q,
      archiveHints: {
        enabled: true,
        provider: "missing-live-provider",
        model: "missing-live-jev",
        shadow: { enabled: true, provider: "typesafe", model: "azure-decision-1", threshold: 0.7 },
      } as any,
      ambientJev: { enabled: false },
      onSystemOne(body) {
        seenShadow.push(body);
        return { link: { type: "noul", noul: 0.92 }, extra: { type: "noul", noul: 0.89 } };
      },
    });
    try {
      q.push({ text: "QuokkaRouter archived finding." });
      await host.session.prompt("Store QuokkaRouter note");
      q.push(
        { tool: "acm_graft", id: "a3-gr", args: { to: "root", headline: "Next work", payload: "Next." } },
        { text: "Switched." },
      );
      await host.session.prompt("Switch");
      q.push({ text: "Checking." });
      await host.session.prompt("QuokkaRouter?");
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(seenShadow).toHaveLength(1);
      expect(seenShadow[0]!.model).toBe("azure-decision-1");
      const liveEv = [...host.metrics].reverse().find((m) => m.event === "archive_hints_eval") as any;
      expect(liveEv.outcome).toBe("no_classifier");
      const shEv = host.metrics.find((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit") as any;
      expect(shEv.liveOutcome).toBe("no_classifier");
    } finally {
      await host.dispose();
    }
  });

  test("R1 A4/A5/INC7/SC3 (real host): shadow defers off before_agent_start, anchors envelope to origin run, and cancels on next turn or committed graft", async () => {
    const q: ScriptedReply[] = [];
    let releaseShadow: (() => void) | null = null;
    const shadowArrived = new Promise<void>((resolve) => {
      releaseShadow = resolve;
    });
    const shadowGate = { allow: () => {} };
    const host = await createRealPiHost({
      queue: q,
      archiveHints: { enabled: true, shadow: { enabled: true, model: "azure-decision-1", threshold: 0.7 } } as any,
      ambientJev: { enabled: false },
      async onSystemOne(body) {
        if (body.model === "azure-decision-1") {
          releaseShadow?.();
          await new Promise<void>((r) => {
            shadowGate.allow = r;
          });
          return { link: { type: "noul", noul: 0.95 }, extra: { type: "noul", noul: 0.95 } };
        }
        return { resumes_archived: { type: "noul", noul: 0.05 }, recalls_archived: { type: "noul", noul: 0.05 }, repeats_dead_end: { type: "noul", noul: 0.05 } };
      },
    });
    try {
      q.push({ text: "CatalogNeedle archived detail." });
      await host.session.prompt("Log CatalogNeedle");
      q.push(
        { tool: "acm_graft", id: "sc3-g0", args: { to: "root", headline: "Work", payload: "Work." } },
        { text: "Ready." },
      );
      await host.session.prompt("Reset");

      // Turn 3 starts shadow (held open) and commits a graft mid-turn -> must cancel pending shadow with origin runId/boundaryId!
      q.push(
        { tool: "acm_graft", id: "sc3-g1", args: { to: "root", headline: "Graft while shadow pending", payload: "Moved." } },
        { text: "Grafted again." },
      );
      await host.session.prompt("CatalogNeedle");
      await Promise.race([shadowArrived, new Promise((r) => setTimeout(r, 1000))]);
      shadowGate.allow();
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "aborted")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const abortedEv = host.metrics.find((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "aborted") as any;
      expect(abortedEv).toBeDefined();
      expect(abortedEv.runId).toBe(abortedEv.evalRunId);
      expect(abortedEv.wouldSelectRefs).toEqual([]);
    } finally {
      shadowGate.allow();
      await host.dispose();
    }
  });

  test("R2 A3/INC1 (real host): acm_read guard excludes stale adjacent/nested reads edited after read while keeping edit-before-read receipts", async () => {
    const q: ScriptedReply[] = [];
    const seenPasts: string[] = [];
    const host = await createRealPiHost({
      queue: q,
      archiveHints: { enabled: true, shadow: { enabled: true, model: "azure-decision-1", threshold: 0.7 } } as any,
      ambientJev: { enabled: false },
      onSystemOne(body) {
        if (body.model === "azure-decision-1") {
          seenPasts.push(String((body.state as { past?: string }).past ?? ""));
          return { link: { type: "noul", noul: 0.9 }, extra: { type: "noul", noul: 0.9 } };
        }
        return { resumes_archived: { type: "noul", noul: 0.05 }, recalls_archived: { type: "noul", noul: 0.05 }, repeats_dead_end: { type: "noul", noul: 0.05 } };
      },
    });
    try {
      // Seed message, edit BEFORE reading (fresh receipt), and seed another message read via nested acm_read then hidden AFTER reading (stale receipt)
      q.push({ text: "OldBeforeEdit FreshSiblingTag" });
      await host.session.prompt("Seed fresh");
      const freshEntry = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant")!;
      host.sm.appendContextEdit(freshEntry.id, { content: [{ type: "text", text: "RevisedFreshText FreshSiblingTag" }] });
      const idx1 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      q.push({ tool: "acm_read", id: "r2-fresh", args: { ref: `L${idx1.lineById.get(freshEntry.id)}` } }, { text: "Read fresh." });
      await host.session.prompt("Read revised");

      q.push({ text: "StaleNestedSecret NestedTopicTag" });
      await host.session.prompt("Seed nested");
      const staleSrc = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "assistant")!;
      const idx2 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      q.push({ tool: "acm_read", id: "r2-n1", args: { ref: `L${idx2.lineById.get(staleSrc.id)}` } }, { text: "First read." });
      await host.session.prompt("First read");
      const firstReceipt = [...host.sm.getBranch()].reverse().find((e) => e.type === "message" && e.message.role === "toolResult" && (e.message as any).toolName === "acm_read")!;
      const idx3 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), host.sm.getBranch());
      q.push({ tool: "acm_read", id: "r2-n2", args: { ref: `L${idx3.lineById.get(firstReceipt.id)}` } }, { text: "Nested read." });
      await host.session.prompt("Nested read");
      host.sm.appendContextEdit(staleSrc.id, null);

      q.push({ tool: "acm_graft", id: "r2-a3-gr", args: { to: "root", headline: "Next", payload: "Next." } }, { text: "Switched." });
      await host.session.prompt("Graft");

      // Querying StaleNestedSecret must NOT match the nested acm_read receipt
      q.push({ text: "None." });
      await host.session.prompt("StaleNestedSecret");
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "no_keyword_match")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(seenPasts).toHaveLength(0);

      // Querying RevisedFreshText must still recall the edit-before-read receipt
      q.push({ text: "Found." });
      await host.session.prompt("RevisedFreshText");
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(seenPasts).toHaveLength(1);
      expect(seenPasts[0]).toContain("RevisedFreshText");
      expect(seenPasts[0]).not.toContain("OldBeforeEdit");
    } finally {
      await host.dispose();
    }
  });

  test("R2 A2 (real host): catalog fallback preserves base model registered routing headers while exact registration keeps its own", async () => {
    const q: ScriptedReply[] = [];
    const seenHeaders: Array<string | undefined> = [];
    const gwServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seenHeaders.push(req.headers["x-audit-model"] as string | undefined);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ answers: { link: { type: "noul", noul: 0.91 }, extra: { type: "noul", noul: 0.88 } } }));
      });
    });
    await new Promise<void>((r) => gwServer.listen(0, "127.0.0.1", () => r()));
    const host = await createRealPiHost({
      queue: q,
      archiveHints: {
        enabled: true,
        provider: "missing-live",
        model: "missing-jev",
        shadow: { enabled: true, provider: "typesafe", model: "azure-decision-1", threshold: 0.7 },
      } as any,
      ambientJev: { enabled: false },
    });
    try {
      const gwPort = (gwServer.address() as { port: number }).port;
      const baseJev = (host.modelRuntime as any).getModelOfType("classifier", "typesafe", "jev-latest");
      host.modelRuntime.registerProvider("typesafe", {
        models: [{ ...baseJev, baseUrl: `http://127.0.0.1:${gwPort}`, headers: { "x-audit-model": "tenant-routed" } }],
      } as any);
      await host.modelRuntime.refresh({ allowNetwork: false, providers: ["typesafe"] });

      q.push({ text: "GatewayHeaderNeedle note." });
      await host.session.prompt("Seed gateway");
      q.push({ tool: "acm_graft", id: "r2-a2-gr", args: { to: "root", headline: "Next", payload: "Next." } }, { text: "Moved." });
      await host.session.prompt("Graft");
      q.push({ text: "Done." });
      await host.session.prompt("GatewayHeaderNeedle?");
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(seenHeaders).toEqual(["tenant-routed"]);
    } finally {
      gwServer.closeAllConnections();
      await new Promise<void>((r) => gwServer.close(() => r()));
      await host.dispose();
    }
  });

  test("R2 A6 (real host): queued followUp user message cancels pending shadow upon delivery without breaking tool-loop turns", async () => {
    const q: ScriptedReply[] = [];
    const shadowGate = { allow: () => {} };
    let markArrived: (() => void) | null = null;
    const arrived = new Promise<void>((r) => {
      markArrived = r;
    });
    let queueFollowUpOnTree = false;
    const queuedInTool: ExtensionFactory = (api) => {
      api.on("tool_execution_start", async (ev) => {
        if (queueFollowUpOnTree && ev.toolName === "acm_tree") {
          queueFollowUpOnTree = false;
          await arrived;
          await host.session.prompt("Follow-up question", { streamingBehavior: "followUp" });
        }
      });
    };
    const host = await createRealPiHost({
      queue: q,
      extraFactories: [queuedInTool],
      archiveHints: { enabled: true, shadow: { enabled: true, model: "azure-decision-1", threshold: 0.7 } } as any,
      ambientJev: { enabled: false },
      async onSystemOne(body) {
        if (body.model === "azure-decision-1") {
          markArrived?.();
          await new Promise<void>((r) => {
            shadowGate.allow = r;
          });
          return { link: { type: "noul", noul: 0.95 }, extra: { type: "noul", noul: 0.95 } };
        }
        return { resumes_archived: { type: "noul", noul: 0.05 }, recalls_archived: { type: "noul", noul: 0.05 }, repeats_dead_end: { type: "noul", noul: 0.05 } };
      },
    });
    try {
      q.push({ text: "QueuedCancelNeedle detail." });
      await host.session.prompt("Seed");
      q.push({ tool: "acm_graft", id: "r2-a6-gr", args: { to: "root", headline: "Next", payload: "Next." } }, { text: "Moved." });
      await host.session.prompt("Graft");

      // Turn 3 executes acm_tree while shadow HTTP is in-flight; hook queues followUp during tool_execution_start
      queueFollowUpOnTree = true;
      q.push({ tool: "acm_tree", id: "r2-a6-t1", args: {} }, { text: "First reply." }, { text: "Follow-up reply." });
      await host.session.prompt("QueuedCancelNeedle");
      shadowGate.allow();
      for (let i = 0; i < 40; i++) {
        if (host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "aborted")) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const aborted = host.metrics.find((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "aborted") as any;
      expect(aborted).toBeDefined();
      expect(aborted.wouldSelectRefs).toEqual([]);
      expect(host.metrics.some((m) => m.event === "archive_hints_shadow_eval" && m.outcome === "would_hit")).toBe(false);
    } finally {
      shadowGate.allow();
      await host.dispose();
    }
  });

  test("R1 SC1 (real host): rejected invalid limit arg on acm_search logs code and field name to JSONL without echoing private pattern", async () => {
    const q: ScriptedReply[] = [];
    const secretUuid = "73fea24d-3a2d-4c7d-b4ed-1a1a42139b37";
    const host = await createRealPiHost({
      queue: q,
      archiveHints: { enabled: false } as any,
      ambientJev: { enabled: false },
    });
    try {
      q.push(
        { tool: "acm_search", id: "sc1-bad", args: { pattern: secretUuid, literal: true, limit: -1 } },
        { text: "Rejected as expected." },
      );
      await host.session.prompt("Run legacy search");
      const rejected = host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "sc1-bad",
      ) as any;
      expect(rejected?.message?.isError).toBe(true);
      const qEv = host.metrics.find((m) => m.event === "acm_query" && m.tool === "acm_search" && m.ok === false) as any;
      expect(qEv).toBeDefined();
      expect(qEv.errorCode).toBe("ARG_VALIDATION_ERROR");
      expect(qEv.errorMessage).toBe("ARG_VALIDATION_ERROR: limit");
      expect(JSON.stringify(qEv)).not.toContain(secretUuid);
      expect(JSON.stringify(qEv)).not.toContain("Received arguments");
    } finally {
      await host.dispose();
    }
  });

  test("A6 (real host): fractional limit values are rejected before host coercion while limit=0 succeeds", async () => {
    const q: ScriptedReply[] = [];
    const secretUuid = "91a8f204-8b2d-4c1d-9a4e-5e2b7788c112";
    const host = await createRealPiHost({
      queue: q,
      archiveHints: { enabled: false } as any,
      ambientJev: { enabled: false },
    });
    try {
      q.push({ text: `Seed note with ${secretUuid}` });
      await host.session.prompt(`Remember ${secretUuid}`);

      q.push(
        { tool: "acm_search", id: "a6-frac", args: { pattern: secretUuid, literal: true, limit: 1.5 } },
        { tool: "acm_search", id: "a6-negfrac", args: { pattern: secretUuid, literal: true, limit: -0.5 } },
        { tool: "acm_search", id: "a6-small", args: { pattern: secretUuid, literal: true, limit: 0.5 } },
        { tool: "acm_search", id: "a6-zero", args: { pattern: secretUuid, literal: true, limit: 0 } },
        { text: "Done." },
      );
      await host.session.prompt("Check fractional vs zero limit");

      for (const id of ["a6-frac", "a6-negfrac", "a6-small"]) {
        const res = host.sm.getEntries().find(
          (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === id,
        ) as any;
        expect(res?.message?.isError).toBe(true);
      }
      const zeroRes = host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "a6-zero",
      ) as any;
      expect(zeroRes?.message?.isError).toBe(false);
      expect(JSON.parse(zeroRes.message.content[0].text).count).toBeGreaterThanOrEqual(1);

      const failEvs = host.metrics.filter(
        (m) => m.event === "acm_query" && m.tool === "acm_search" && m.ok === false,
      ) as any[];
      expect(failEvs.length).toBe(3);
      for (const ev of failEvs) {
        expect(ev.errorCode).toBe("ARG_VALIDATION_ERROR");
        expect(ev.errorMessage).toBe("ARG_VALIDATION_ERROR: limit");
        expect(JSON.stringify(ev)).not.toContain(secretUuid);
        expect(JSON.stringify(ev)).not.toContain("Received arguments");
      }
    } finally {
      await host.dispose();
    }
  });

  test("R2 A5 (real host): query rejection telemetry uses fixed ARG_VALIDATION_ERROR and drops bracketed values & unknown private keys", async () => {
    const q: ScriptedReply[] = [];
    const host = await createRealPiHost({
      queue: q,
      archiveHints: { enabled: false } as any,
      ambientJev: { enabled: false },
    });
    try {
      q.push(
        { tool: "acm_search", id: "r2-a5-1", args: { pattern: "Report (DRAFT_2026)", literal: true, limit: -1 } },
        { tool: "acm_search", id: "r2-a5-2", args: { pattern: "Report (DRAFT_2026)", literal: true, secretPrivateKey: 1 } },
        { text: "Both rejected." },
      );
      await host.session.prompt("Run A5");
      const evs = host.metrics.filter((m) => m.event === "acm_query" && m.tool === "acm_search" && m.ok === false) as any[];
      expect(evs.length).toBe(2);
      expect(evs[0].errorCode).toBe("ARG_VALIDATION_ERROR");
      expect(evs[0].errorMessage).toBe("ARG_VALIDATION_ERROR: limit");
      expect(JSON.stringify(evs[0])).not.toContain("DRAFT_2026");
      expect(evs[1].errorCode).toBe("ARG_VALIDATION_ERROR");
      expect(evs[1].errorMessage).toBeUndefined();
      expect(JSON.stringify(evs[1])).not.toContain("secretPrivateKey");
      expect(JSON.stringify(evs[1])).not.toContain("DRAFT_2026");
    } finally {
      await host.dispose();
    }
  });

  test("R2 A4 (real host): cross-branch acm_path dialogue receipt stays fresh when source replacement happened before read, stale when edited after", async () => {
    const q: ScriptedReply[] = [];
    const shadowBodies: any[] = [];
    const host = await createRealPiHost({
      queue: q,
      archiveHints: { enabled: true, shadow: { enabled: true, model: "azure-decision-1", threshold: 0.7 } } as any,
      ambientJev: { enabled: false },
      onSystemOne(body) {
        if (body.model === "azure-decision-1") {
          shadowBodies.push(String((body.state as { past?: string }).past ?? ""));
          return { link: { type: "noul", noul: 0.9 }, extra: { type: "noul", noul: 0.9 } };
        }
        return { resumes_archived: { type: "noul", noul: 0.05 }, recalls_archived: { type: "noul", noul: 0.05 }, repeats_dead_end: { type: "noul", noul: 0.05 } };
      },
    });
    try {
      q.push({ text: "OldMarmotDraft details." });
      await host.session.prompt("Record MarmotSpec");
      const srcEntry = host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "assistant" && JSON.stringify(e.message.content).includes("OldMarmotDraft"),
      )!;
      q.push({ text: "OtterInventory tracks the mirror cleanup." });
      await host.session.prompt("Record OtterInventory");
      const otterEntry = host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "assistant" && JSON.stringify(e.message.content).includes("OtterInventory"),
      )!;
      const otterLine = host.sm.getEntries().findIndex((e: any) => e.id === otterEntry.id) + 2;
      // Edit source BEFORE cross-branch read
      (host.sm as any).appendContextEdit(srcEntry.id, { content: [{ type: "text", text: "RevisedMarmotSpec details." }] });
      // Graft to root so source is on departed branch
      q.push({ tool: "acm_graft", id: "r2-a4-g1", args: { to: "root", headline: "Source branch", payload: "Moved." } }, { text: "On branch B." });
      await host.session.prompt("Switch branch");
      // Cross-branch dialogue read of the already-edited source branch (combines RevisedMarmotSpec + OtterInventory in one receipt)
      q.push({ tool: "acm_path", id: "r2-a4-read", args: { view: "dialogue", includeText: true, from: `L${otterLine}` } }, { text: "Read done." });
      await host.session.prompt("Read source branch");
      const receiptEntry = host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "r2-a4-read",
      )!;
      const receiptLine = host.sm.getEntries().findIndex((e: any) => e.id === receiptEntry.id) + 2;
      // Archive the receipt
      q.push({ tool: "acm_graft", id: "r2-a4-g2", args: { to: "root", headline: "Receipt branch", payload: "Archived receipt." } }, { text: "On branch C." });
      await host.session.prompt("Archive receipt");
      // Trigger shadow query: receipt matches BOTH RevisedMarmotSpec and OtterInventory
      q.push({ text: "Checked." });
      await host.session.prompt("Check RevisedMarmotSpec and OtterInventory");
      for (let i = 0; i < 40 && shadowBodies.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
      expect(shadowBodies.length).toBeGreaterThan(0);
      const past1 = shadowBodies.at(-1)!;
      expect(past1).toContain(`[L${receiptLine} toolResult]`);
      expect(past1).toContain("RevisedMarmotSpec");
      expect(past1).toContain("OtterInventory");
      expect(past1).not.toContain("OldMarmotDraft");

      // Sibling check: edit source AFTER the receipt was created -> receipt becomes stale and must be excluded from past
      const leafBeforeEdit = host.sm.getLeafId()!;
      const branchALeaf = host.sm.getEntries().find(
        (e: any) => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "r2-a4-g1",
      )!;
      host.sm.branch(branchALeaf.id);
      (host.sm as any).appendContextEdit(srcEntry.id, { content: [{ type: "text", text: "PostReadMarmotSpec details." }] });
      host.sm.branch(leafBeforeEdit);
      const beforeCount = shadowBodies.length;
      q.push({ text: "Checked again." });
      await host.session.prompt("Re-check RevisedMarmotSpec and OtterInventory");
      for (let i = 0; i < 40 && shadowBodies.length === beforeCount; i++) await new Promise((r) => setTimeout(r, 25));
      expect(shadowBodies.length).toBeGreaterThan(beforeCount);
      const past2 = shadowBodies.at(-1)!;
      expect(past2).not.toContain(`[L${receiptLine} toolResult]`);
      expect(past2).not.toContain("RevisedMarmotSpec");
      expect(past2).toContain("OtterInventory");
    } finally {
      await host.dispose();
    }
  });
  test("Persisted acm:view_snapshot keeps prior <acm_view> byte-for-byte identical across turns and drops departed snapshots on graft", async () => {
    const queue: ScriptedReply[] = [
      // Turn 1: tool call + reply (establishes prior tool activity so Turn 2 emits <acm_view>)
      { tool: "acm_tree", id: "t-cache-1", args: {} },
      { text: "Turn 1 done." },
      // Turn 2: pure chat turn -> emits <acm_view> and persists acm:view_snapshot
      { text: "Turn 2 reply." },
      // Turn 3: pure chat follow-up -> Turn 2's messages MUST stay byte-for-byte identical in prefix!
      { text: "Turn 3 reply." },
      // Turn 4: graft back to Turn 1's safe anchor -> Turn 2/3 departed snapshots must NOT replay
      { tool: "acm_graft", id: "g-cache-1", args: { to: "L7", headline: "Drop turns 2-3", payload: "Fresh summary after Turn 1." } },
      { text: "Post-graft reply." },
      // Turn 5: user turn on grafted branch
      { text: "Turn 5 reply." },
    ];
    const graftReply = queue[4] as { args: Record<string, unknown> };
    const host = await createRealPiHost({ queue, ambientJev: { enabled: false } });
    try {
      await host.session.prompt("Run initial tree check");
      const turn1LeafRef = `L${host.sm.getEntries().length + 1}`;
      // Patch graft target dynamically to Turn 1's assistant reply ref
      graftReply.args.to = turn1LeafRef;

      const reqIdxTurn2 = host.llm.requests.length;
      await host.session.prompt("Second user turn");
      const turn2Msgs = host.llm.requests[reqIdxTurn2]!.messages as unknown[];
      expect(JSON.stringify(turn2Msgs.at(-1))).toContain("<acm_view>");

      const reqIdxTurn3 = host.llm.requests.length;
      await host.session.prompt("Third user turn");
      const turn3Msgs = host.llm.requests[reqIdxTurn3]!.messages as unknown[];
      // Prefix up to Turn 2's trailing user message MUST be byte-for-byte identical for prompt caching!
      expect(JSON.stringify(turn3Msgs.slice(0, turn2Msgs.length))).toBe(JSON.stringify(turn2Msgs));
      expect(JSON.stringify(turn3Msgs.at(-1))).toContain("<acm_view>");

      // Raw non-system message entries in session remain unpolluted by <acm_view>
      const rawMsgEntries = host.sm.getEntries().filter((e) => e.type === "message" && e.message.role !== "system");
      expect(JSON.stringify(rawMsgEntries)).not.toContain("<acm_view>");
      const snapEntries = host.sm.getEntries().filter(
        (e) => e.type === "custom" && (e as { customType?: string }).customType === "acm:view_snapshot",
      );
      expect(snapEntries.length).toBeGreaterThanOrEqual(2);

      // Graft back to Turn 1's anchor and verify departed Turn 2/3 snapshots are not replayed
      await host.session.prompt("Graft back to Turn 1");
      const reqIdxTurn5 = host.llm.requests.length;
      await host.session.prompt("Turn 5 on grafted branch");
      const turn5Msgs = host.llm.requests[reqIdxTurn5]!.messages as unknown[];
      expect(JSON.stringify(turn5Msgs)).not.toContain("Second user turn");
      expect(JSON.stringify(turn5Msgs)).not.toContain("Third user turn");
    } finally {
      await host.dispose();
    }
  });

  test("R1 A9: persisted view snapshots are counted once in path, tree, compaction window, and graft budgets without inflating dialogue", async () => {
    const queue: ScriptedReply[] = [
      { tool: "acm_tree", args: {} },
      { text: "Done", usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } },
      { text: "Reply 2" },
      { text: "Reply 3" },
      { tool: "acm_graft", id: "g-a9", args: { to: "L7", headline: "Compact back", payload: "Carry essentials." } },
      { text: "Post-graft reply" },
    ];
    const graftReply = queue[4] as { args: Record<string, unknown> };
    const host = await createRealPiHost({ queue, ambientJev: { enabled: false } });
    try {
      await host.session.prompt("Run tree first");
      const anchorId = host.sm.getLeafId()!;
      const anchorLine = host.sm.getEntries().length + 1;
      graftReply.args.to = `L${anchorLine}`;

      await host.session.prompt("Second ask with snapshot");
      await host.session.prompt("Third ask with snapshot");

      const entries = host.sm.getEntries();
      const branch = host.sm.getBranch();
      const index = buildSessionIndex(entries, host.sm.getSessionId(), branch);
      const snaps = branch.filter(
        (e) => e.type === "custom" && (e as { customType?: string }).customType === "acm:view_snapshot",
      );
      expect(snaps.length).toBeGreaterThanOrEqual(2);

      const rawContentTokens = branch
        .filter((e) => !index.hiddenIds.has(e.id) && isContentBearingEntry(e))
        .reduce((sum, e) => sum + estimateEntryTokens(e, index), 0);
      const snapTokens = snaps.reduce(
        (sum, e) => sum + estimateTextTokens((e as { data: { viewText: string } }).data.viewText),
        0,
      );
      expect(snapTokens).toBeGreaterThan(0);

      // acm_path turns & nodes include effective snapshot text cost once; dialogue excludes snapshot overhead.
      const turnsPayload = buildPathPayload(index, branch, { view: "turns" }) as unknown as { totalTokens: number; totalEntries: number; turns: Array<{ tokens: number }> };
      expect(turnsPayload.turns.reduce((sum, turn) => sum + turn.tokens, 0)).toBe(rawContentTokens + snapTokens);
      const nodesPayload = buildPathPayload(index, branch, { view: "nodes" }) as unknown as { nodes: Array<{ tokens: number }> };
      const nodesSum = nodesPayload.nodes.reduce((sum, n) => sum + n.tokens, 0);
      expect(nodesSum).toBe(rawContentTokens + snapTokens);
      expect(nodesPayload.nodes.length).toBe(turnsPayload.totalEntries);
      const dialoguePayload = buildPathPayload(index, branch, { view: "dialogue" }) as unknown as { nodes: Array<{ tokens: number }> };
      const dialogueSum = dialoguePayload.nodes.reduce((sum, n) => sum + n.tokens, 0);
      expect(dialogueSum).toBeLessThan(rawContentTokens + snapTokens);

      // acm_tree active branch includes snapshots in effective window.
      const treePayload = buildTreePayload(index, branch, host.sm.getLeafId()) as { branches: Array<{ active: boolean; tokens: number }> };
      const activeTree = treePayload.branches.find((b) => b.active)!;
      const view = buildTurnViewportWithDiagnostics(branch, entries, host.sm.getSessionId(), 1_000_000).diagnostics;
      expect(view.estimatedTotal).toBe(rawContentTokens + snapTokens);
      expect(activeTree.tokens).toBe(view.totalTokens);
      expect(turnsPayload.totalTokens).toBe(view.totalTokens);

      // Compaction window: drop earlier snapshot target while keeping only the latest user target.
      const userEntries = branch.filter((e) => e.type === "message" && e.message.role === "user");
      const lastUser = userEntries.at(-1)!;
      const compId = host.sm.appendCompaction("Compacted summary", lastUser.id, 100);
      const postCompEntries = host.sm.getEntries();
      const postCompBranch = host.sm.getBranch();
      const postCompIndex = buildSessionIndex(postCompEntries, host.sm.getSessionId(), postCompBranch);
      const effectivePostComp = sliceEffectiveBranch(postCompBranch);
      const postCompBaseTokens = effectivePostComp
        .filter((e) => !postCompIndex.hiddenIds.has(e.id) && isContentBearingEntry(e))
        .reduce((sum, e) => sum + estimateEntryTokens(e, postCompIndex), 0);
      const lastSnap = snaps.find(
        (e) => (e as { data: { targetEntryId: string } }).data.targetEntryId === lastUser.id,
      )!;
      const lastSnapTok = estimateTextTokens((lastSnap as { data: { viewText: string } }).data.viewText);
      const postCompTree = buildTreePayload(postCompIndex, postCompBranch, host.sm.getLeafId()) as {
        branches: Array<{ active: boolean; tokens: number }>;
      };
      const compactedView = buildTurnViewportWithDiagnostics(
        postCompBranch, postCompEntries, host.sm.getSessionId(), 1_000_000,
      ).diagnostics;
      expect(compactedView.estimatedTotal).toBe(postCompBaseTokens + lastSnapTok);
      expect(postCompTree.branches.find((b) => b.active)!.tokens).toBe(compactedView.totalTokens);

      // Navigate back to pre-compaction leaf, then graft to Turn 1 anchor and verify departedTokens includes departed snapshots.
      await host.session.navigateTree(branch.at(-1)!.id, { summarize: false });
      expect(compId).toBeTruthy();
      await host.session.prompt("Graft back now");

      const graftAttempt = host.metrics.find((m) => m.event === "acm_graft_attempt") as { targetTokens?: number } | undefined;
      const graftOutcome = host.metrics.find((m) => m.event === "acm_graft_outcome") as { departedTokens?: number } | undefined;
      expect(graftAttempt).toBeDefined();
      expect(graftOutcome).toBeDefined();
      // Departed branch contains turns 2, 3, and 4 plus their persisted snapshots.
      const preGraftLeaf = host.sm.getEntries().find((e) => e.id === anchorId);
      expect(preGraftLeaf).toBeDefined();
      expect(graftOutcome!.departedTokens!).toBeGreaterThanOrEqual(snapTokens);
    } finally {
      await host.dispose();
    }
  });

  test("R1 SC1: persisted view snapshot containing a hidden or subsequently edited source preview is excluded from replay", async () => {
    const queue: ScriptedReply[] = [
      { tool: "acm_tree", args: {} },
      { text: "Done", usage: { prompt_tokens: 81_000, completion_tokens: 10, total_tokens: 81_010 } },
      { text: "OK" },
      { text: "OK after hide" },
      { text: "OK after replace" },
    ];
    const host = await createRealPiHost({ queue, ambientJev: { enabled: false } });
    try {
      await host.session.prompt("Check project Orchid982");
      await host.session.prompt("Continue");

      const snap = host.sm
        .getBranch()
        .find((e) => e.type === "custom" && (e as { customType?: string }).customType === "acm:view_snapshot") as
        | { data: { viewText: string; sourceEntryIds?: string[]; sessionId?: string } }
        | undefined;
      expect(snap).toBeDefined();
      expect(snap!.data.viewText).toContain("Orchid982");
      expect(Array.isArray(snap!.data.sourceEntryIds)).toBe(true);
      expect(snap!.data.sessionId).toBe(host.sm.getSessionId());

      // Redact Turn 1 user prompt via context_edit(null) and verify snapshot preview does not re-leak Orchid982.
      const firstUser = host.sm.getBranch().find((e) => e.type === "message" && e.message.role === "user")!;
      const hideEditId = host.sm.appendContextEdit(firstUser.id, null);
      await host.session.navigateTree(hideEditId, { summarize: false });
      expect(JSON.stringify(host.sm.buildSessionContext().messages)).not.toContain("Orchid982");

      const reqAfterHide = host.llm.requests.length;
      await host.session.prompt("Next after hide");
      const wireAfterHide = JSON.stringify(host.llm.requests[reqAfterHide]!.messages);
      expect(wireAfterHide).not.toContain("Orchid982");

      // Sibling: replace Turn 2 user prompt via context_edit({ content }) after its snapshot was recorded;
      // the snapshot built before the replacement must also be excluded, while Turn 3's fresh snapshot still replays.
      const thirdUser = host.sm
        .getBranch()
        .filter((e) => e.type === "message" && e.message.role === "user")
        .at(-1)!;
      const replaceEditId = host.sm.appendContextEdit(thirdUser.id, { content: "Sanitized ask" });
      await host.session.navigateTree(replaceEditId, { summarize: false });
      const reqAfterReplace = host.llm.requests.length;
      await host.session.prompt("Final check");
      const wireAfterReplace = JSON.stringify(host.llm.requests[reqAfterReplace]!.messages);
      expect(wireAfterReplace).not.toContain("Next after hide");
      expect(wireAfterReplace).toContain("Sanitized ask");
    } finally {
      await host.dispose();
    }
  });

  test("R1 SC2: createBranchedSession isolates old-session snapshots with renumbered L<n> coordinates while replaying new-session snapshots", async () => {
    const queue: ScriptedReply[] = [
      { tool: "acm_tree", args: {} },
      { text: "Done", usage: { prompt_tokens: 81_000, completion_tokens: 10, total_tokens: 81_010 } },
      { text: "Sibling reply" },
      { text: "Continue reply" },
      { text: "Forked reply 1" },
      { text: "Forked reply 2" },
    ];
    const host = await createRealPiHost({ queue, ambientJev: { enabled: false } });
    try {
      await host.session.prompt("Check project Orchid982");
      const branchPoint = host.sm.getLeafId()!;
      await host.session.prompt("Discard sibling branch");
      await host.session.navigateTree(branchPoint, { summarize: false });
      await host.session.prompt("Continue");

      const oldSessionId = host.sm.getSessionId();
      const oldSnap = host.sm
        .getBranch()
        .find((e) => e.type === "custom" && (e as { customType?: string }).customType === "acm:view_snapshot") as
        | { data: { viewText: string; sessionId?: string } }
        | undefined;
      expect(oldSnap).toBeDefined();
      expect(oldSnap!.data.sessionId).toBe(oldSessionId);
      expect(oldSnap!.data.viewText).toContain('current ask: L12 "Continue"');

      // Fork session: Pi strips the departed sibling branch, creates a new sessionId, and renumbers JSONL lines.
      host.sm.createBranchedSession(host.sm.getLeafId()!);
      expect(host.sm.getSessionId()).not.toBe(oldSessionId);

      const reqFork1 = host.llm.requests.length;
      await host.session.prompt("Next");
      const wireFork1 = JSON.stringify(host.llm.requests[reqFork1]!.messages);
      // Old-session snapshot with stale L12 "Continue" must NOT be replayed into the forked session.
      expect(wireFork1).not.toContain('current ask: L12 \\"Continue\\"');
      expect(wireFork1).toContain('current ask: L12 \\"Next\\"');

      // Sibling: the newly persisted snapshot in the forked session MUST replay stably on the next turn.
      const reqFork2 = host.llm.requests.length;
      await host.session.prompt("After fork");
      const fork1Msgs = host.llm.requests[reqFork1]!.messages as unknown[];
      const fork2Msgs = host.llm.requests[reqFork2]!.messages as unknown[];
      expect(JSON.stringify(fork2Msgs.slice(0, fork1Msgs.length))).toBe(JSON.stringify(fork1Msgs));
    } finally {
      await host.dispose();
    }
  });

  test("R2 A8: forked session excludes legacy sessionId-less snapshots consistently across replay, path, tree, and graft budgets", async () => {
    const queue: ScriptedReply[] = [
      { tool: "acm_tree", args: {} },
      { text: "Done", usage: { prompt_tokens: 81_000, completion_tokens: 10, total_tokens: 81_010 } },
      { text: "Parent reply" },
    ];
    const host = await createRealPiHost({ queue, ambientJev: { enabled: false } });
    try {
      await host.session.prompt("Initial work");
      const parentUser = host.sm.getBranch().find((e) => e.type === "message" && e.message.role === "user")!;
      // Append a legacy snapshot (no sessionId, no sourceEntryIds) on the parent session branch.
      const legacyView = "<acm_view>\nbranch: ~81k tokens\ncurrent ask: L5 \"Initial work\"\n</acm_view>";
      host.sm.appendCustomEntry("acm:view_snapshot", {
        targetEntryId: parentUser.id,
        targetRole: "user",
        viewText: legacyView,
      });
      await host.session.prompt("Second turn");

      const parentFile = host.sm.getSessionFile();
      expect(parentFile).toBeTruthy();
      // Fork session -> creates a persisted child session file with header.parentSession set.
      const childFile = host.sm.createBranchedSession(host.sm.getLeafId()!);
      expect(childFile).toBeTruthy();

      const childSm = SessionManager.open(childFile!);
      const childEntries = childSm.getEntries();
      const childBranch = childSm.getBranch();
      const isBranched = Boolean(childSm.getHeader()?.parentSession);
      expect(isBranched).toBe(true);

      const childIndex = buildSessionIndex(childEntries, childSm.getSessionId(), childBranch, {
        isBranchedSession: true,
      });
      const baseTokens = childBranch
        .filter((e) => !childIndex.hiddenIds.has(e.id) && isContentBearingEntry(e))
        .reduce((sum, e) => sum + estimateEntryTokens(e, childIndex), 0);

      // Legacy parent snapshot must contribute 0 tokens in path and tree on the forked session.
      const childTurns = buildPathPayload(childIndex, childBranch, { view: "turns" }) as { totalTokens: number };
      const childTree = buildTreePayload(childIndex, childBranch, childSm.getLeafId()) as {
        branches: Array<{ active: boolean; tokens: number }>;
      };
      const childView = buildTurnViewportWithDiagnostics(
        childBranch, childEntries, childSm.getSessionId(), 1_000_000, undefined, undefined, undefined,
        { isBranchedSession: true },
      ).diagnostics;
      expect(childView.estimatedTotal).toBe(baseTokens);
      expect(childTurns.totalTokens).toBe(childView.totalTokens);
      expect(childTree.branches.find((b) => b.active)!.tokens).toBe(childView.totalTokens);

      // Sibling: reopening the non-forked parent session still counts the legacy snapshot.
      expect(parentFile).not.toBe(childFile);
      const reopenedParent = SessionManager.open(parentFile!);
      const pEntries = reopenedParent.getEntries();
      const pBranch = reopenedParent.getBranch();
      const pIndex = buildSessionIndex(pEntries, reopenedParent.getSessionId(), pBranch);
      const pBase = pBranch
        .filter((e) => !pIndex.hiddenIds.has(e.id) && isContentBearingEntry(e))
        .reduce((sum, e) => sum + estimateEntryTokens(e, pIndex), 0);
      const pTurns = buildPathPayload(pIndex, pBranch, { view: "turns" }) as unknown as { totalTokens: number; totalEntries: number; turns: Array<{ tokens: number }> };
      expect(pTurns.turns.reduce((sum, turn) => sum + turn.tokens, 0)).toBeGreaterThanOrEqual(pBase + estimateTextTokens(legacyView));
      const parentView = buildTurnViewportWithDiagnostics(pBranch, pEntries, reopenedParent.getSessionId(), 1_000_000);
      expect(pTurns.totalTokens).toBe(parentView.diagnostics.totalTokens);
    } finally {
      await host.dispose();
    }
  });

  test("R2 A6: mid-turn toolResult snapshot only tracks expanded steps so editing a folded step arg preserves the valid snapshot", async () => {
    const queue: ScriptedReply[] = [
      // 7 sequential tool calls in one turn so early middle steps get folded into "(N steps)"
      { tool: "read", id: "r1", args: { path: "note.txt" }, usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } },
      { tool: "read", id: "r2", args: { path: "note.txt" }, usage: { prompt_tokens: 2000, completion_tokens: 10, total_tokens: 2010 } },
      { tool: "read", id: "r3", args: { path: "note.txt" }, usage: { prompt_tokens: 3000, completion_tokens: 10, total_tokens: 3010 } },
      { tool: "read", id: "r4", args: { path: "note.txt" }, usage: { prompt_tokens: 4000, completion_tokens: 10, total_tokens: 4010 } },
      { tool: "read", id: "r5", args: { path: "note.txt" }, usage: { prompt_tokens: 5000, completion_tokens: 10, total_tokens: 5010 } },
      { tool: "read", id: "r6", args: { path: "note.txt" }, usage: { prompt_tokens: 6000, completion_tokens: 10, total_tokens: 6010 } },
      { tool: "read", id: "r7", args: { path: "note.txt" }, usage: { prompt_tokens: 96_000, completion_tokens: 10, total_tokens: 96_010 } },
      { text: "All read" },
      { text: "After folded edit" },
      { text: "After expanded edit" },
    ];
    const host = await createRealPiHost({ queue, ambientJev: { enabled: false } });
    try {
      await host.session.prompt("Inspect note repeatedly");
      const branch = host.sm.getBranch();
      const toolSnap = branch
        .filter((e) => e.type === "custom" && (e as { customType?: string }).customType === "acm:view_snapshot")
        .map((e) => e as unknown as { data: { targetRole: string; viewText: string; sourceEntryIds?: string[] } })
        .find((e) => e.data.targetRole === "toolResult");
      expect(toolSnap).toBeDefined();
      expect(toolSnap!.data.viewText).toMatch(/\(\d+ steps\)/);

      // Find an assistant entry belonging to the folded run (not in sourceEntryIds) vs an expanded step (in sourceEntryIds).
      const asstSteps = branch.filter(
        (e) => e.type === "message" && e.message.role === "assistant" && Array.isArray(e.message.content),
      );
      const tracked = new Set(toolSnap!.data.sourceEntryIds ?? []);
      const foldedAsst = asstSteps.find((e) => !tracked.has(e.id));
      const expandedAsst = asstSteps.find((e) => tracked.has(e.id));
      expect(foldedAsst).toBeDefined();
      expect(expandedAsst).toBeDefined();

      // Editing a folded (unrendered) step must preserve replay of the mid-turn toolResult snapshot.
      const editFolded = host.sm.appendContextEdit(foldedAsst!.id, {
        content: [{ type: "toolCall", id: "r1", name: "read", arguments: { path: "other.txt" } }],
      });
      await host.session.navigateTree(editFolded, { summarize: false });
      const reqAfterFolded = host.llm.requests.length;
      await host.session.prompt("Check after folded edit");
      expect(JSON.stringify(host.llm.requests[reqAfterFolded]!.messages)).toContain(toolSnap!.data.viewText.split("\n")[1]!);

      // Sibling: editing an actually expanded step MUST exclude the stale mid-turn snapshot.
      const editExpanded = host.sm.appendContextEdit(expandedAsst!.id, {
        content: [{ type: "toolCall", id: "r7", name: "read", arguments: { path: "redacted.txt" } }],
      });
      await host.session.navigateTree(editExpanded, { summarize: false });
      const reqAfterExpanded = host.llm.requests.length;
      await host.session.prompt("Check after expanded edit");
      const expandedMsgs = host.llm.requests[reqAfterExpanded]!.messages as Array<{ role?: string; content?: unknown }>;
      const toolMsgs = expandedMsgs.filter((m) => m.role === "tool");
      expect(JSON.stringify(toolMsgs)).not.toContain("<acm_view>");
    } finally {
      await host.dispose();
    }
  });
});