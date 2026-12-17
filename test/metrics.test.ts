import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, SessionEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ACM_METRICS_SCHEMA_VERSION,
  ACM_VERSION,
  AcmMetricsWriter,
  createAcmExtension,
  sanitizeMetricText,
  type AcmMetricEnvelope,
  type AcmMetricRecord,
} from "../src/index.js";

interface FakePersistedSession {
  sessionId: string;
  sessionFile: string | undefined;
  parentSession?: string;
  cwd: string;
  persisted: boolean;
  entries: SessionEntry[];
  leafId: string | null;
  getSessionId(): string;
  getSessionFile(): string | undefined;
  getCwd(): string;
  getHeader(): { parentSession?: string } | null;
  isPersisted(): boolean;
  getEntries(): SessionEntry[];
  getBranch(leafId?: string): SessionEntry[];
  getLeafId(): string | null;
  append(entry: Omit<SessionEntry, "id" | "parentId" | "timestamp"> & { id?: string }, explicitParent?: string | null): SessionEntry;
  branchWithSummary(branchFromId: string | null, summary: string, details?: Record<string, unknown>, fromHook?: boolean): string;
  appendCustomMessageEntry(customType: string, content: unknown, display?: boolean, details?: unknown): string;
  appendContextEdit(targetId: string, replacement: unknown): string;
}

function createFakePersistedSession(opts: {
  sessionId?: string;
  sessionFile?: string | undefined;
  parentSession?: string;
  cwd?: string;
  persisted?: boolean;
} = {}): FakePersistedSession {
  let seq = 0;
  const entries: SessionEntry[] = [];
  const byId = new Map<string, SessionEntry>();
  let leafId: string | null = null;

  const pushEntry = (raw: Record<string, unknown>, explicitParent?: string | null): SessionEntry => {
    const id = typeof raw.id === "string" ? raw.id : `e${++seq}`;
    const parentId = explicitParent !== undefined ? explicitParent : leafId;
    const entry = {
      ...raw,
      id,
      parentId,
      timestamp: new Date(1_700_000_000_000 + seq * 1000).toISOString(),
    } as SessionEntry;
    entries.push(entry);
    byId.set(id, entry);
    leafId = id;
    return entry;
  };

  return {
    sessionId: opts.sessionId ?? "sess-metrics",
    sessionFile: "sessionFile" in opts ? opts.sessionFile : undefined,
    ...(opts.parentSession ? { parentSession: opts.parentSession } : {}),
    cwd: opts.cwd ?? "/tmp/project",
    persisted: opts.persisted ?? true,
    entries,
    get leafId() {
      return leafId;
    },
    set leafId(v: string | null) {
      leafId = v;
    },
    getSessionId() {
      return this.sessionId;
    },
    getSessionFile() {
      return this.sessionFile;
    },
    getCwd() {
      return this.cwd;
    },
    getHeader() {
      return this.parentSession ? { parentSession: this.parentSession } : {};
    },
    isPersisted() {
      return this.persisted;
    },
    getEntries() {
      return entries.slice();
    },
    getBranch(fromId?: string) {
      const target = fromId ?? leafId;
      if (!target) return [];
      const chain: SessionEntry[] = [];
      let cur = byId.get(target);
      while (cur) {
        chain.push(cur);
        cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      }
      return chain.reverse();
    },
    getLeafId() {
      return leafId;
    },
    append(raw, explicitParent) {
      return pushEntry(raw as Record<string, unknown>, explicitParent);
    },
    branchWithSummary(branchFromId, summary, details, fromHook) {
      const fromId = leafId ?? "none";
      const entry = pushEntry(
        {
          type: "branch_summary",
          fromId,
          summary,
          details,
          fromHook,
        },
        branchFromId,
      );
      return entry.id;
    },
    appendCustomMessageEntry(customType, content, display, details) {
      const entry = pushEntry({
        type: "custom_message",
        customType,
        content,
        display: Boolean(display),
        details,
      });
      return entry.id;
    },
    appendContextEdit(targetId, replacement) {
      const entry = pushEntry({
        type: "context_edit",
        targetId,
        replacement,
      });
      return entry.id;
    },
  };
}

function createHarness(opts?: Parameters<typeof createAcmExtension>[0]) {
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, Array<(...args: any[]) => any>>();
  const pi = {
    registerTool(def: ToolDefinition) {
      tools.set(def.name, def);
    },
    on(ev: string, fn: (...args: any[]) => any) {
      const list = handlers.get(ev) ?? [];
      list.push(fn);
      handlers.set(ev, list);
      return () => {};
    },
    sendMessage() {},
  } as unknown as ExtensionAPI;

  createAcmExtension(opts)(pi);
  return {
    tools,
    async emit(ev: string, event: any, ctx: any) {
      let last: any;
      for (const fn of handlers.get(ev) ?? []) {
        last = await fn(event, ctx);
      }
      return last;
    },
  };
}

function createGraftMetricsHarness() {
  const records: AcmMetricRecord[] = [];
  const h = createHarness({
    archiveHints: { enabled: false },
    metrics: { enabled: true, sink: (r) => { records.push(r); } },
  });
  const sm = createFakePersistedSession({ persisted: false });
  sm.append({ type: "model_change", provider: "local-openai", modelId: "test" } as any);
  sm.append({ type: "message", message: { role: "user", content: "Continue the task" } } as any);
  const ctx = {
    sessionManager: sm,
    model: { contextWindow: 100_000 },
    signal: new AbortController().signal,
  };
  const appendAssistant = (usage?: Record<string, number>, stopReason = "stop", toolCallId?: string) => {
    const content = toolCallId ? [{ type: "toolCall", id: toolCallId, name: "acm_graft", arguments: {} }] : [];
    const message = { role: "assistant", content, usage, stopReason };
    const entry = sm.append({ type: "message", message } as any);
    return { message, messageEntryId: entry.id };
  };
  const stage = async (toolCallId: string, usage: Record<string, number>) => {
    await h.emit("turn_start", {}, ctx);
    await h.emit("context_with_system", { messages: [{ role: "custom", content: "fixture" }] }, ctx);
    const batch = appendAssistant(usage, "toolUse", toolCallId);
    const result = await h.tools.get("acm_graft")!.execute(
      toolCallId, { to: "root", headline: "Resume work", payload: "Carry findings" }, undefined, undefined, ctx as any,
    );
    expect(result.details).toMatchObject({ status: "staged" });
    return batch;
  };
  const endTurn = async (response: ReturnType<typeof appendAssistant>, outcome = "completed", toolResults: unknown[] = []) => {
    await h.emit("turn_end", { ...response, outcome, toolResults }, ctx);
  };
  const flush = async () => {
    await h.emit("session_shutdown", { reason: "quit" }, ctx);
    return {
      calibration: records.filter((r) => r.event === "turn_calibration_check"),
      outcomes: records.filter((r) => r.event === "acm_graft_outcome"),
      attempts: records.filter((r) => r.event === "acm_graft_attempt"),
    };
  };
  return { h, ctx, sm, stage, endTurn, appendAssistant, flush };
}

describe("pi-context out-of-band telemetry & reconstruction anchors", () => {
  test("1. Persists monthly JSONL with full anchor, honors enable precedence & short limits, isolates async sink, and guards same-path session file", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "acm-metrics-"));
    const realSessionFile = join(tmpDir, "sess-disk-1.jsonl");
    writeFileSync(realSessionFile, '{"type":"session","version":3,"id":"sess-disk-1"}\n', "utf8");
    try {
      // A1: Default writer under bun test does NOT record even with dir/sink unless enabled or env=1
      const defaultWriter = new AcmMetricsWriter();
      expect(defaultWriter.shouldRecord(true)).toBe(false);
      expect(defaultWriter.shouldRecord(false)).toBe(false);
      const dirOnlyWriter = new AcmMetricsWriter({ dir: tmpDir });
      expect(dirOnlyWriter.shouldRecord(true)).toBe(false);
      const sinkOnlyWriter = new AcmMetricsWriter({ sink: () => {} });
      expect(sinkOnlyWriter.shouldRecord(true)).toBe(false);

      const prevEnv = process.env.PI_ACM_TELEMETRY;
      try {
        process.env.PI_ACM_TELEMETRY = "0";
        expect(new AcmMetricsWriter({ dir: tmpDir }).shouldRecord(true)).toBe(false);
        expect(new AcmMetricsWriter({ enabled: true, dir: tmpDir }).shouldRecord(true)).toBe(true);
        process.env.PI_ACM_TELEMETRY = "1";
        expect(new AcmMetricsWriter({ enabled: false, dir: tmpDir }).shouldRecord(true)).toBe(false);
        expect(new AcmMetricsWriter({ dir: tmpDir }).shouldRecord(false)).toBe(true);
      } finally {
        if (prevEnv === undefined) delete process.env.PI_ACM_TELEMETRY;
        else process.env.PI_ACM_TELEMETRY = prevEnv;
      }

      // A12: Secret redaction & short custom limits (below old 256/64 floor)
      expect(sanitizeMetricText("Authorization: Bearer secret_token_1234567890 ok", 200)).toBe(
        "Authorization: [REDACTED] ok",
      );
      expect(sanitizeMetricText("key=sk-proj1234567890abcdef", 200)).toBe("key=[REDACTED]");
      expect(sanitizeMetricText("a".repeat(20), 10)).toBe(`${"a".repeat(9)}…`);
      expect(sanitizeMetricText("notes.🐉data", 8)).toBe("notes.…");

      // A6: Async sink must not run synchronously inside hook/tool stack, and shutdown flush drains async promises + swallows rejections
      const records: AcmMetricRecord[] = [];
      let sinkCalledSync = false;
      const h = createHarness({
        metrics: {
          enabled: true,
          dir: tmpDir,
          maxViewChars: 128,
          maxErrorChars: 48,
          sink: ((r: AcmMetricRecord) => {
            sinkCalledSync = true;
            return Promise.resolve().then(() => {
              records.push(r);
              if (r.event === "acm_query") throw new Error("sink transient failure");
            });
          }) as (r: AcmMetricRecord) => void,
        },
      });
      const sm = createFakePersistedSession({
        sessionId: "sess-disk-1",
        sessionFile: realSessionFile,
        parentSession: "/tmp/sessions/sess-parent.jsonl",
        cwd: "/tmp/repo",
      });
      const m1 = sm.append({ type: "model_change", provider: "local-openai", modelId: "gemini-4-neon" } as any);
      const u1 = sm.append({ type: "message", message: { role: "user", content: "hello" } } as any);

      const ctx: any = {
        sessionManager: sm,
        cwd: "/tmp/repo",
        mode: "rpc",
        model: { provider: "local-openai", id: "gemini-4-neon", contextWindow: 200_000 },
        thinkingLevel: "high",
        getContextUsage: () => ({ contextWindow: 200_000, tokens: 1200, percent: 0.6 }),
      };

      sinkCalledSync = false;
      await h.emit("session_start", { reason: "startup" }, ctx);
      expect(sinkCalledSync).toBe(false); // deferred off synchronous hook stack

      // A12: acm_read error with secret pasted into ref must redact & cap both errorMessage and ref
      await h.tools.get("acm_read")!.execute(
        "tc-secret-ref",
        { ref: "Authorization: Bearer secret_token_1234567890 " + "z".repeat(120) },
        undefined,
        undefined,
        ctx,
      );
      await h.emit("session_shutdown", { reason: "quit" }, ctx);

      const files = readdirSync(tmpDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
      expect(files.length).toBe(1);
      const monthlyFile = join(tmpDir, files[0]!);
      const rawLines = readFileSync(monthlyFile, "utf8").trim().split("\n");
      expect(rawLines.length).toBe(3);

      const parsed = rawLines.map((l) => JSON.parse(l) as AcmMetricRecord);
      const startRec = parsed[0]!;
      expect(startRec.v).toBe(ACM_METRICS_SCHEMA_VERSION);
      expect(startRec.acmVersion).toBe(ACM_VERSION);
      expect(startRec.tracerRev).toBe(2);
      expect(startRec.event).toBe("session_lifecycle");
      if (startRec.event === "session_lifecycle") {
        expect(startRec.phase).toBe("start");
        expect(startRec.configSnapshot?.fogRatio).toBe(0.48);
        expect(startRec.configSnapshot?.redlineRatio).toBe(0.84);
        expect(startRec.configSnapshot?.archiveHintsThreshold).toBe(0.65);
      }
      expect(startRec.sessionId).toBe("sess-disk-1");
      expect(startRec.sessionFile).toBe(realSessionFile);
      expect(startRec.sessionFileExists).toBe(true);
      expect(startRec.parentSessionFile).toBe("/tmp/sessions/sess-parent.jsonl");
      expect(startRec.entriesCount).toBe(2);
      expect(startRec.leafId).toBe(u1.id);
      expect(startRec.leafLine).toBe(3);
      expect(startRec.boundaryId).toBe(m1.id); // A16: computed from branch even before first viewport
      expect(startRec.runtimeMode).toBe("rpc");
      expect(startRec.provider).toBe("local-openai");
      expect(startRec.modelId).toBe("gemini-4-neon");
      expect(startRec.thinkingLevel).toBe("high");
      expect(startRec.contextWindow).toBe(200_000);
      expect(startRec.contextWindowSource).toBe("usage");
      expect(records.length).toBe(3);

      const readErr = parsed[1]!;
      expect(readErr.event).toBe("acm_query");
      if (readErr.event === "acm_query") {
        expect(readErr.errorMessage!.length).toBeLessThanOrEqual(48);
        expect(readErr.errorMessage).not.toContain("secret_token_1234567890");
        expect(readErr.ref!.length).toBeLessThanOrEqual(48);
        expect(readErr.ref).not.toContain("secret_token_1234567890");
      }

      // R2 A3: PI_ACM_TELEMETRY_DIR + { enabled: true, sink } writes to BOTH env dir and sink
      const envDir = mkdtempSync(join(tmpdir(), "acm-metrics-envdir-"));
      const prevDirEnv = process.env.PI_ACM_TELEMETRY_DIR;
      try {
        process.env.PI_ACM_TELEMETRY_DIR = envDir;
        const envSinkRecords: AcmMetricRecord[] = [];
        const hEnvDir = createHarness({
          metrics: { enabled: true, sink: (r) => { envSinkRecords.push(r); } },
        });
        await hEnvDir.emit("session_start", { reason: "startup" }, ctx);
        await hEnvDir.emit("session_shutdown", { reason: "quit" }, ctx);
        const envFiles = readdirSync(envDir).filter((f) => /^events-\d{4}-\d{2}\.jsonl$/.test(f));
        expect(envFiles.length).toBe(1);
        const envDiskRows = readFileSync(join(envDir, envFiles[0]!), "utf8").trim().split("\n");
        expect(envDiskRows.length).toBe(2);
        expect(envSinkRecords.length).toBe(2);
      } finally {
        if (prevDirEnv === undefined) delete process.env.PI_ACM_TELEMETRY_DIR;
        else process.env.PI_ACM_TELEMETRY_DIR = prevDirEnv;
        rmSync(envDir, { recursive: true, force: true });
      }

      // A10: Same-path guard refuses writing metrics into the active session file
      const bytesBefore = readFileSync(monthlyFile, "utf8");
      const hSame = createHarness({ metrics: { enabled: true, dir: tmpDir } });
      const smSame = createFakePersistedSession({ sessionId: "sess-same", sessionFile: monthlyFile });
      const ctxSame: any = { sessionManager: smSame, cwd: "/tmp", mode: "rpc" };
      await hSame.emit("session_start", { reason: "startup" }, ctxSame);
      await hSame.emit("session_shutdown", { reason: "quit" }, ctxSame);
      expect(readFileSync(monthlyFile, "utf8")).toBe(bytesBefore);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Redacts and caps classifier errors in preflight and ambient metrics", async () => {
    const dir = mkdtempSync(join(tmpdir(), "acm-metrics-classifier-"));
    try {
      const records: AcmMetricRecord[] = [];
      const writer = new AcmMetricsWriter({
        enabled: true,
        dir,
        maxErrorChars: 24,
        sink: (record) => { records.push(record); },
      });
      const envelope: AcmMetricEnvelope = {
        v: ACM_METRICS_SCHEMA_VERSION,
        ts: "2026-01-15T00:00:00.000Z",
        monoMs: 1,
        procId: "p-fixture",
        acmVersion: ACM_VERSION,
        sessionId: "s-fixture",
        sessionFile: null,
        inT3: false,
        disableTelemetry: false,
        entriesCount: 0,
        leafId: null,
        leafLine: null,
      };
      const errorMessage = `key=sk-fixture-not-a-real-key1234 ${"x".repeat(40)}`;
      writer.record(envelope, {
        event: "graft_preflight", outcome: "bad_response", elapsedMs: 5,
        droppedUserCount: 0, candidateDroppedRefs: [], checkedSameThread: true, forceRoot: false, errorMessage,
      });
      writer.record(envelope, {
        event: "ambient_jev_eval", trigger: "turn_tag", outcome: "bad_response", elapsedMs: 7, errorMessage,
      });
      await writer.flush();

      const persisted = readFileSync(join(dir, "events-2026-01.jsonl"), "utf8").trim().split("\n")
        .map((line) => JSON.parse(line) as AcmMetricRecord);
      const expected = [
        ["graft_preflight", "key=[REDACTED] xxxxxxxx…"],
        ["ambient_jev_eval", "key=[REDACTED] xxxxxxxx…"],
      ];
      for (const output of [persisted, records]) {
        expect(output.map((r) => [r.event, "errorMessage" in r ? r.errorMessage : undefined])).toEqual(expected);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Measures adjacent graft batches with skipped viewports and preserves zero versus absent cache counts", async () => {
    const f = createGraftMetricsHarness();
    const first = await f.stage("first", { input: 6_000, cacheRead: 4_000, cacheWrite: 1_000 });
    await f.endTurn(first);
    const second = await f.stage("second", { input: 3_000, cacheRead: 0 });
    await f.endTurn(second);
    const after = f.appendAssistant({ input: 2_000, cacheWrite: 0 });
    await f.endTurn(after);

    const { calibration, outcomes, attempts } = await f.flush();
    expect(outcomes.map((r) => r.outcome)).toEqual(["committed", "committed"]);
    expect(calibration.map((r) => r.batchEntryId)).toEqual([first.messageEntryId, second.messageEntryId, after.messageEntryId]);
    expect(calibration[0]).toMatchObject({
      sessionId: outcomes[0]!.sessionId,
      batchEntryId: outcomes[0]!.batchEntryId,
      actualInputTokens: 11_000,
      actualCacheReadTokens: 4_000,
      actualCacheWriteTokens: 1_000,
    });
    expect(calibration[1]).toMatchObject({
      sessionId: outcomes[0]!.sessionId,
      postGraftSummaryEntryId: outcomes[0]!.committedSummaryEntryId,
      batchEntryId: outcomes[1]!.batchEntryId,
      actualInputTokens: 3_000,
      actualCacheReadTokens: 0,
    });
    expect(Object.hasOwn(calibration[1]!, "actualCacheWriteTokens")).toBe(false);
    expect(calibration[2]).toMatchObject({
      sessionId: outcomes[1]!.sessionId,
      postGraftSummaryEntryId: outcomes[1]!.committedSummaryEntryId,
      actualInputTokens: 2_000,
      actualCacheWriteTokens: 0,
    });
    expect(Object.hasOwn(calibration[2]!, "actualCacheReadTokens")).toBe(false);
    for (const r of calibration) expect(r.predictedTotalTokens).toBeUndefined();
    for (const r of attempts) expect(r.preTokens).toBeUndefined();
  });

  const invalidPostTurns: Array<{
    name: string;
    usage?: Record<string, number>;
    outcome?: string;
    stopReason?: string;
    aborted?: boolean;
  }> = [
    { name: "missing usage" },
    { name: "output-only usage", usage: { input: 0, output: 4, totalTokens: 4 } },
    { name: "non-finite total input", usage: { input: Number.MAX_VALUE, cacheRead: Number.MAX_VALUE } },
    { name: "failed turn", usage: { input: 1_000 }, outcome: "error" },
    { name: "failed assistant", usage: { input: 1_000 }, stopReason: "error" },
    { name: "aborted signal", usage: { input: 1_000 }, aborted: true },
  ];
  for (const { name, usage, outcome, stopReason, aborted } of invalidPostTurns) {
    test(`Does not measure or defer POST past a first turn with ${name}`, async () => {
      const f = createGraftMetricsHarness();
      const first = await f.stage("first", { input: 6_000 });
      await f.endTurn(first);
      if (aborted) f.ctx.signal = AbortSignal.abort();
      await f.endTurn(f.appendAssistant(usage, stopReason), outcome);
      if (aborted) f.ctx.signal = new AbortController().signal;
      await f.endTurn(f.appendAssistant({ input: 2_000 }));

      const { calibration, outcomes } = await f.flush();
      expect(outcomes.map((r) => r.outcome)).toEqual(["committed"]);
      expect(calibration.filter((r) => r.postGraftSummaryEntryId !== undefined)).toEqual([]);
      expect(calibration.map((r) => r.batchEntryId)).toEqual([first.messageEntryId]);
    });
  }

  test("Does not carry a graft with no subsequent request into the next run", async () => {
    const f = createGraftMetricsHarness();
    const start = () => f.h.emit(
      "before_agent_start", { messageType: "user", prompt: "Continue work", systemPrompt: "", systemPromptOptions: {} }, f.ctx,
    );
    await start();
    await f.endTurn(await f.stage("first", { input: 6_000 }));
    await f.h.emit("agent_settled", { aborted: false }, f.ctx);
    await start();
    await f.endTurn(f.appendAssistant({ input: 2_000 }));

    const { calibration, outcomes } = await f.flush();
    expect(outcomes.map((r) => r.outcome)).toEqual(["committed"]);
    expect(calibration.filter((r) => r.postGraftSummaryEntryId !== undefined)).toEqual([]);
  });

  test("Does not count a different assistant batch as the staged graft's PRE", async () => {
    const f = createGraftMetricsHarness();
    const first = await f.stage("first", { input: 6_000 });
    await f.endTurn(f.appendAssistant({ input: 2_000 }));

    const { calibration, outcomes } = await f.flush();
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ outcome: "dropped_batch_mismatch", batchEntryId: first.messageEntryId });
    expect(Object.hasOwn(outcomes[0]!, "commitMs")).toBe(false);
    expect(calibration).toEqual([]);
  });

  test("Times only ACM commit preparation and both writes when continuation reports an error", async () => {
    const f = createGraftMetricsHarness();
    let now = 100;
    const originalNow = Object.getOwnPropertyDescriptor(performance, "now");
    Object.defineProperty(performance, "now", { configurable: true, value: () => now });
    try {
      const batch = await f.stage("first", { input: 6_000 });
      now += 5_000; // continuation/sibling work completes before turn_end
      const { getEntries, branchWithSummary, appendCustomMessageEntry } = f.sm;
      f.sm.getEntries = function () {
        now += 5; // includes pre-commit index input; also used by calibration and later bookkeeping
        return getEntries.call(this);
      };
      f.sm.branchWithSummary = function (...args) {
        now += 7;
        return branchWithSummary.apply(this, args);
      };
      f.sm.appendCustomMessageEntry = function (...args) {
        now += 11;
        return appendCustomMessageEntry.apply(this, args);
      };
      await f.endTurn(batch, "completed", [{
        toolCallId: "first",
        isError: false,
        details: { postBarrier: { tool: "acm_graft", ok: false, hasContent: true, text: "continuation failed" } },
      }]);

      const { outcomes, attempts } = await f.flush();
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({ outcome: "committed", postBarrierCount: 1, postBarrierErrorCount: 1 });
      expect(outcomes[0]!.commitMs).toBe(23);
      expect(outcomes[0]!.monoMs - attempts[0]!.monoMs).toBeGreaterThan(5_000);
    } finally {
      if (originalNow) Object.defineProperty(performance, "now", originalNow);
      else Reflect.deleteProperty(performance, "now");
    }
  });

  test("2. Records full decision/output trail: L1 delivery states, viewports, batchEntryId, graft commit & calibration isolation, full projection anomalies, and host compaction", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "acm-metrics-full-"));
    const realSessionFile = join(tmpDir, "sess-full.jsonl");
    writeFileSync(realSessionFile, '{"type":"session","version":3,"id":"sess-full"}\n', "utf8");
    try {
      const records: AcmMetricRecord[] = [];
      const h = createHarness({
        metrics: { enabled: true, sink: (r) => { records.push(r); } },
        telemetry: { fogRatio: 0.48, redlineRatio: 0.84, minMidTurnSteps: 2, maxMidTurnSteps: 4 },
      });

      const sm = createFakePersistedSession({ sessionId: "sess-full", sessionFile: realSessionFile });
      const setup = sm.append({ type: "model_change", provider: "local-openai", modelId: "gemini-4-neon" } as any);

      // Archived branch so L1 classifier sees 1 candidate
      sm.append({ type: "message", message: { role: "user", content: "Fix payment retry bug in pay.ts" } } as any);
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Root cause: missing idempotency key in pay.ts." }],
          usage: { input: 10_000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 10_200 },
        },
      } as any);

      // Active branch
      sm.leafId = setup.id;
      sm.append({ type: "message", message: { role: "user", content: "Inspect logs" } } as any);
      sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc-prev", name: "codemode", arguments: { code: "read('a.ts')" } }],
          usage: { input: 20_000, output: 150, cacheRead: 5_000, cacheWrite: 0, totalTokens: 25_150 },
        },
      } as any);
      sm.append({
        type: "message",
        message: {
          role: "toolResult",
          toolCallId: "tc-prev",
          toolName: "codemode",
          content: [{ type: "text", text: "x".repeat(40_000) }],
        },
      } as any);

      const ctx: any = {
        sessionManager: sm,
        cwd: "/tmp/project",
        mode: "tui",
        model: { provider: "local-openai", id: "gemini-4-neon", contextWindow: 100_000 },
        thinkingLevel: "high",
        getContextUsage: () => ({ contextWindow: 100_000, tokens: 35_000, percent: 35 }),
        modelRegistry: {
          findOfType: () => ({ id: "jev-latest", provider: "typesafe" }),
          classify: async () => ({
            stopReason: "stop",
            model: "jev-latest",
            answers: {
              resumes_archived: { type: "bool", probability: 0.88 },
              recalls_archived: { type: "bool", probability: 0.42 },
              repeats_dead_end: { type: "bool", probability: 0.05 },
            },
          }),
        },
      };

      const flush = async () => {
        await h.emit("session_shutdown", { reason: "reload" }, ctx);
      };

      // A24: User turn with no archive hints emits cache_miss
      await h.emit("context_with_system", { messages: [{ role: "user", content: "Inspect logs" }] }, ctx);

      // 1. before_agent_start -> prompt_guidance + archive_hints_eval (hit)
      await h.emit(
        "before_agent_start",
        {
          messageType: "user",
          prompt: "Continue fixing payment retry bug",
          systemPrompt: "base prompt",
          systemPromptOptions: { sections: {} },
        },
        ctx,
      );

      // 2. Append user turn & invoke context -> context_with_system -> archive_hints_delivery + viewport_eval
      sm.append({ type: "message", message: { role: "user", content: "Continue fixing payment retry bug" } } as any);
      await h.emit("turn_start", {}, ctx);
      await h.emit(
        "context_with_system",
        { messages: [{ role: "user", content: "Continue fixing payment retry bug" }] },
        ctx,
      );

      // 3. Query tools + pre-execute argument rejection (A18: batchEntryId populated; A32: rejected tool recorded in acmToolsCalled)
      const aCall = sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "toolCall", id: "tc-tree", name: "acm_tree", arguments: {} },
            { type: "toolCall", id: "tc-search", name: "acm_search", arguments: { pattern: "idempotency" } },
            { type: "toolCall", id: "tc-bad-read", name: "acm_read", arguments: {} },
            { type: "toolCall", id: "tc-graft", name: "acm_graft", arguments: { to: "root", headline: "Inspect logs", payload: "Carry summary" } },
          ],
          usage: { input: 36_000, output: 300, cacheRead: 2_000, cacheWrite: 0, totalTokens: 38_300 },
        },
      } as any);

      await h.tools.get("acm_tree")!.execute("tc-tree", {}, undefined, undefined, ctx);
      await h.tools.get("acm_search")!.execute("tc-search", { pattern: "idempotency" }, undefined, undefined, ctx);
      await h.emit(
        "tool_execution_end",
        {
          toolCallId: "tc-bad-read",
          toolName: "acm_read",
          isError: true,
          result: { content: [{ type: "text", text: "acm_read refused (INVALID_INTEGER): `offset` must be an integer." }] },
        },
        ctx,
      );

      // 4. Graft staging + commit on turn_end
      await h.tools.get("acm_graft")!.execute(
        "tc-graft",
        { to: "root", headline: "Inspect logs", payload: [{ text: "Need to continue pay.ts fix" }] },
        undefined,
        undefined,
        ctx,
      );

      await h.emit(
        "turn_end",
        {
          outcome: "completed",
          message: (aCall as any).message,
          messageEntryId: aCall.id,
          toolResults: [
            {
              role: "toolResult",
              toolCallId: "tc-graft",
              toolName: "acm_graft",
              isError: false,
              details: { postBarrier: { tool: "acm_graft", callKey: "acm.graft", ok: true, hasContent: true, text: "post ok" } },
            },
          ],
          toolResultEntryIds: [],
        },
        ctx,
      );

      // 5. Post-graft turn where viewport is skipped_role (A16: boundaryId = new branch_summary; A32: no stale viewport prediction, only postGraft calibration!)
      await h.emit("turn_start", {}, ctx);
      await h.emit("context_with_system", { messages: [{ role: "custom", customType: "acm:graft", content: "g" }] }, ctx);
      const aAfterGraft = sm.append({
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Resumed on new branch" }],
          usage: { input: 5_000, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 5_080 },
        },
      } as any);
      await h.emit(
        "turn_end",
        { outcome: "completed", message: (aAfterGraft as any).message, messageEntryId: aAfterGraft.id, toolResults: [], toolResultEntryIds: [] },
        ctx,
      );

      // 6. A31 + A17: Broken origin + verbatim + synthesis provenance refs all reported AND llmCallSeq matches subsequent viewport_eval
      const badSummary = sm.append({
        type: "branch_summary",
        fromId: "none",
        summary: "broken summary",
        details: {
          kind: "acm_graft",
          version: 1,
          headline: "Broken",
          preserveVm: false,
          target: "root",
          targetId: setup.id,
          origin: { sessionId: "other-session", entryId: "missing-origin", line: 9 },
          blocks: [
            { kind: "verbatim", ref: { sessionId: "other-session", entryId: "missing-e1", line: 7 } },
            { kind: "synthesis", text: "summary", refs: [{ sessionId: "other-session", entryId: "missing-s1", line: 6 }] },
          ],
        },
      } as any);
      const bsMsg = {
        role: "branchSummary",
        summary: "broken summary",
        fromId: "none",
        timestamp: new Date(badSummary.timestamp).getTime(),
      };
      await h.emit("context_with_system", { messages: [bsMsg] }, ctx);
      await h.emit("context_with_system", { messages: [bsMsg] }, ctx); // deduped on same leaf + missing sig

      // 7. Read-only host compaction observer
      const beforeCompactRet = await h.emit(
        "session_before_compact",
        { reason: "threshold", willRetry: false, preparation: { tokensBefore: 86_000 }, branchEntries: sm.getBranch() },
        ctx,
      );
      expect(beforeCompactRet).toBeUndefined();
      const compEntry = sm.append({ type: "compaction", summary: "compacted", firstKeptEntryId: setup.id, tokensBefore: 86_000 } as any);
      await h.emit(
        "session_compact",
        { reason: "threshold", willRetry: false, fromExtension: false, compactionEntry: compEntry },
        ctx,
      );
      await h.emit(
        "session_compact_failed",
        { reason: "overflow", willRetry: true, fromExtension: false, aborted: false, errorMessage: "upstream timeout" },
        ctx,
      );

      await flush();

      // Assertions after async queue drain
      const cacheMissDeliv = records.find((r) => r.event === "archive_hints_delivery" && r.status === "cache_miss");
      expect(cacheMissDeliv).toBeDefined();

      const hintsEv = records.find((r) => r.event === "archive_hints_eval");
      expect(hintsEv?.event).toBe("archive_hints_eval");
      if (hintsEv?.event === "archive_hints_eval") {
        expect(hintsEv.outcome).toBe("hit");
        expect(hintsEv.boolProbs?.resumes_archived).toBe(0.88);
        expect(hintsEv.gateScore).toBe(0.88);
      }

      const deliveredEv = records.find((r) => r.event === "archive_hints_delivery" && r.status === "delivered");
      expect(deliveredEv?.event === "archive_hints_delivery" ? deliveredEv.evalRunId : null).toBe(hintsEv?.runId);

      // A18: batchEntryId on tree, search, and pre-execute rejected acm_read
      const treeMetric = records.find((r) => r.event === "acm_query" && r.tool === "acm_tree");
      expect(treeMetric?.batchEntryId).toBe(aCall.id);
      const searchMetric = records.find((r) => r.event === "acm_query" && r.tool === "acm_search");
      expect(searchMetric?.batchEntryId).toBe(aCall.id);
      const argRejectedRead = records.find((r) => r.event === "acm_query" && r.tool === "acm_read" && !r.ok);
      expect(argRejectedRead?.batchEntryId).toBe(aCall.id);

      // A32: Turn 1 calibration includes rejected acm_read in acmToolsCalled
      const calEvs = records.filter((r) => r.event === "turn_calibration_check");
      expect(calEvs.length).toBe(2);
      if (calEvs[0]?.event === "turn_calibration_check") {
        expect(calEvs[0].actualInputTokens).toBe(38_000);
        expect(calEvs[0].acmToolsCalled).toEqual(["acm_tree", "acm_search", "acm_read", "acm_graft"]);
      }

      // A32: Turn 2 (after graft, skipped_role viewport) omits stale viewport prediction while preserving postGraft calibration
      const commitEv = records.find((r) => r.event === "acm_graft_outcome" && r.outcome === "committed");
      expect(commitEv?.event).toBe("acm_graft_outcome");
      if (commitEv?.event === "acm_graft_outcome") {
        expect(commitEv.leafId).toBe(aCall.id);
        expect(commitEv.leafLine).toBeGreaterThan(2);
        expect(commitEv.afterLeafId).not.toBe(commitEv.leafId);
        expect(commitEv.afterLeafLine).toBeGreaterThan(commitEv.leafLine!);
        expect(commitEv.committedSummaryEntryId).toBeTruthy();

        // A16: skipped_role viewport after graft sees the new branch_summary as boundaryId
        const postGraftSkippedView = records.find((r) => r.event === "viewport_eval" && r.route === "skipped_role");
        expect(postGraftSkippedView?.boundaryId).toBe(commitEv.committedSummaryEntryId);
      }
      if (calEvs[1]?.event === "turn_calibration_check") {
        expect(calEvs[1].predictedTotalTokens).toBeUndefined();
        expect(calEvs[1].errorTokens).toBeUndefined();
        expect(calEvs[1].postGraftSummaryEntryId).toBeTruthy();
        expect(calEvs[1].postGraftEstimatedTokens).toBeGreaterThan(0);
      }

      // A31 + A17: All 3 missing refs (origin + verbatim + synthesis ref) reported, and llmCallSeq aligns with viewport_eval
      const projAnomalies = records.filter((r) => r.event === "context_projection_anomaly");
      expect(projAnomalies.length).toBe(1);
      if (projAnomalies[0]?.event === "context_projection_anomaly") {
        expect(projAnomalies[0].missingRefCount).toBe(3);
        expect(projAnomalies[0].missingRefs.map((m) => m.entryId)).toEqual([
          "missing-origin",
          "missing-e1",
          "missing-s1",
        ]);
        const matchingView = records.find(
          (r) => r.event === "viewport_eval" && r.llmCallSeq === projAnomalies[0]!.llmCallSeq,
        );
        expect(matchingView).toBeDefined();
      }

      // Host compaction events
      const compEvs = records.filter((r) => r.event === "host_compaction");
      expect(compEvs.length).toBe(3);
      if (compEvs[1]?.event === "host_compaction") {
        expect(compEvs[1].phase).toBe("completed");
        expect(compEvs[1].compactionEntryId).toBe(compEntry.id);
        expect(compEvs[1].boundaryId).toBe(compEntry.id); // A16: compaction updates boundaryId immediately
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});