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

async function startLoopbackLlm(
  queue: ScriptedReply[],
): Promise<{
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
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface HostHarnessOptions {
  imageInput?: boolean;
  queue: ScriptedReply[];
  extraFactories?: ExtensionFactory[];
  observer?: ExtensionFactory;
  sessionManager?: SessionManager;
  retry?: boolean;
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
    extensionFactories: [...(opts.extraFactories ?? []), acmFactory, ...(opts.observer ? [opts.observer] : [])],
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

  test("graft rejects a sibling revision in single, selected and ranged quotes", async () => {
    const queue: ScriptedReply[] = [];
    const host = await createRealPiHost({ queue });
    const say = async () => {
      queue.push({ text: "Done" });
      await host.session.prompt("Continue");
    };
    try {
      await say();
      const id = host.sm.appendMessage({ role: "user", content: "Initial", timestamp: Date.now() });
      const ref = `L${host.sm.getEntries().length + 1}`;
      const first = host.sm.appendContextEdit(id, { content: "VersionA" });
      await say();
      const source = host.sm.getLeafId()!;
      const end = `L${host.sm.getEntries().length + 1}`;
      await host.session.navigateTree(first, { summarize: false });
      host.sm.appendContextEdit(id, { content: "VersionB" });
      await say();
      const results = [];
      for (const pick of [{ ref }, { refs: [ref], view: "dialogue" }, { range: [ref, end] }, { range: [ref, ref], view: "dialogue" }]) {
        await host.session.navigateTree(source, { summarize: false });
        queue.push({ tool: "acm_graft", args: { to: "root", headline: "carry", payload: [pick] } });
        await say();
        const sent = JSON.stringify(host.llm.requests.at(-1)?.messages);
        results.push([sent.includes("differs at the target"), sent.includes("VersionB")]);
      }
      expect(results).toEqual(Array(4).fill([true, false]));
      await host.session.navigateTree(source, { summarize: false });
      queue.push({ tool: "acm_graft", args: { to: end, headline: "same version", payload: [
        { refs: [ref], view: "dialogue" }, { range: [ref, end] },
      ] } });
      await say();
      const sent = JSON.stringify(host.llm.requests.at(-1)?.messages);
      expect(sent).toContain(`[historical dialogue · ${ref} · user]\\nVersionA\\n\\n`);
      expect(sent).toContain(`[historical verbatim · ${ref} · user]\\nVersionA\\n\\n`);
      expect(sent).not.toContain("VersionB");
    } finally { await host.dispose(); }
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
        queue.push({ tool, id: "pick", args: read ? block : { to, payload: [block], headline: "pick" } }, { text: "Done" });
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

  test("collapseSystem folds the graft prefix once, not later updates or sibling branches", async () => {
    const queue: ScriptedReply[] = [];
    let version = "phase_one";
    const seen: string[][] = [];
    const host = await createRealPiHost({
      queue,
      extraFactories: [(pi) => {
        pi.on("before_agent_start", (e) => {
          e.systemPromptOptions.sections = { ...e.systemPromptOptions.sections, fixture: version };
        });
      }],
      observer: (pi) => {
        pi.on("context_with_system", (e) => {
          seen.push(e.messages.filter((m) => m.role === "system").map((m) => m.sections?.fixture?.match(/phase_\w+/)?.[0] ?? "-"));
        });
      },
    });
    const say = async (v: string) => {
      version = v;
      queue.push({ text: "Done" });
      await host.session.prompt(v.substring(6));
    };
    try {
      await say("phase_one");
      await say("phase_two");
      const leaf = host.sm.getLeafId()!;
      const to = `L${host.sm.getEntries().length + 1}`;
      for (const collapseSystem of [false, true]) {
        queue.push({ tool: "acm_graft", args: { to, headline: "save", payload: "preserve this", collapseSystem } });
        await say("phase_three");
        expect(seen.at(-1)!.filter(v => v !== "-")).toEqual(collapseSystem ? ["phase_three"] : ["phase_one", "phase_two", "phase_three"]);
        if (!collapseSystem) await host.session.navigateTree(leaf, { summarize: false });
      }
      await say("phase_four");
      expect(seen.at(-1)!.filter(v => v !== "-")).toEqual(["phase_three", "phase_four"]);
      expect(JSON.stringify(host.llm.requests.at(-1)?.messages)).toContain("preserve this");
      await host.session.navigateTree(leaf, { summarize: false });
      await say("phase_two");
      expect(seen.at(-1)).toContain("phase_one");
    } finally { await host.dispose(); }
  });

  test("legacy archive hints stay on disk but not in replayed views", async () => {
    const host = await createRealPiHost({ queue: [{ text: "First" }, { text: "Next" }] });
    try {
      await host.session.prompt("Start");
      const user = host.sm.getBranch().find((e) => e.type === "message" && e.message.role === "user")!;
      const viewText = [
        "<acm_view>", "branch: ~81k tokens", "archived branches:",
        '  L18 (fork L5) "retired hint" (dialogue L6, L8)', '  L23 "another hint"',
        "For factual recall, match the exact source, field and scope. Without direct evidence or an explicit shared rule, do not propose a value, even provisionally; state what to verify.",
        "safe anchors:", "  L5  before_current_turn", "</acm_view>",
      ].join("\n");
      host.sm.appendCustomEntry("acm:view_snapshot", {
        targetEntryId: user.id, targetRole: "user", viewText, sessionId: host.sm.getSessionId(), sourceEntryIds: [user.id],
      });
      await host.session.prompt("Continue");
      const sent = JSON.stringify(host.llm.requests.at(-1)?.messages);
      expect(sent).toContain("branch: ~81k tokens");
      expect(sent).toContain("L5  before_current_turn");
      expect(sent).not.toMatch(/archived branches:|retired hint|another hint|For factual recall/);
      const stored = SessionManager.open(host.sm.getSessionFile()!).getEntries();
      expect(stored.some((e) => e.type === "custom" && (e.data as { viewText?: string }).viewText === viewText)).toBe(true);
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

  test("A1/INC1/INC2 (real host): folded view preserves interior user L<n>, and post-anchor context_edit updates target projection & cache label", async () => {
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
      { tool: "acm_graft", id: "g-m1", args: { to: "root", headline: "Milestone", payload: [{ ref: "L5" }, { text: "Milestone carrying deferred item." }] } },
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
    });

    try {
      await host.session.prompt("Defer rollback checklist until handoff.");
      const t1Leaf = host.sm.getLeafId()!;
      const t1Branch = host.sm.getBranch();
      const u1Entry = t1Branch.find((e) => e.type === "message" && e.message.role === "user")!;
      const t1ToolResult = t1Branch.find((e) => e.type === "message" && e.message.role === "toolResult")!;
      const idx1 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), t1Branch);
      const u1Ref = `L${idx1.lineById.get(u1Entry.id)!}`;
      // Fix graft ref in queued reply to exact u1Ref
      (queue[0] as { args: Record<string, unknown> }).args.payload = [{ ref: u1Ref }, { text: "Milestone carrying deferred item." }];

      await host.session.prompt("Create milestone summary.");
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

  test("R2 A2 (real host): nested milestone equal-length edit flips cached->prefix changed", async () => {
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
      // Turn 9 (A2): build milestone carrying u1, then big read, then equal-length edit on u1
      { tool: "acm_graft", id: "r2-m1", args: { to: "before_current_turn", headline: "Nested M1", payload: [{ ref: "PLACEHOLDER" }, { text: "M1." }] } },
      { text: "M1 done." },
      { tool: "r2_bulk", id: "r2-b1", args: { tag: "B1" }, usage: { prompt_tokens: 10_000, completion_tokens: 30, total_tokens: 10_030 } },
      { text: "B1 done.", usage: { prompt_tokens: 55_000, completion_tokens: 30, total_tokens: 55_030 } },
      { text: "Observed A2 view." },
    ];

    let oldestRef = "";
    const host = await createRealPiHost({
      queue,
      extraFactories: [bulkFactory],
    });

    try {
      for (let i = 0; i < 7; i++) {
        await host.session.prompt(`Defer item #${i} in STAGING env.`);
      }
      const branch7 = host.sm.getBranch();
      const firstUser = branch7.find((e) => e.type === "message" && e.message.role === "user")!;
      const idx7 = buildSessionIndex(host.sm.getEntries(), host.sm.getSessionId(), branch7);
      oldestRef = `L${idx7.lineById.get(firstUser.id)!}`;

      await host.session.prompt("Complete oldest item #0 now.");
      // Keep the source on the active path: the host rejects edits to departed messages.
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

  test("R1 SC1 (real host): rejected invalid limit arg on acm_search logs code and field name to JSONL without echoing private pattern", async () => {
    const q: ScriptedReply[] = [];
    const secretUuid = "73fea24d-3a2d-4c7d-b4ed-1a1a42139b37";
    const host = await createRealPiHost({
      queue: q,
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
    const host = await createRealPiHost({ queue });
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
    const host = await createRealPiHost({ queue });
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
    const host = await createRealPiHost({ queue });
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
    const host = await createRealPiHost({ queue });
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
    const host = await createRealPiHost({ queue });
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
        childBranch, childEntries, childSm.getSessionId(), 1_000_000, undefined, undefined,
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
    const host = await createRealPiHost({ queue });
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