import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createAcmExtension } from "../src/index.js";
import { spawnSync } from "node:child_process";
import { AcmMetricsWriter } from "../src/metrics.js";
import type { AcmMetricEnvelope, AcmMetricEvent, AcmMetricRecord } from "../src/metrics.js";
import {
  formatAcmTelemetryReport,
  parseCliArgs,
  parseTelemetryLines,
  summarizeAcmTelemetry,
} from "../scripts/telemetry-stats.js";

function makeRecord(
  ev: AcmMetricEvent,
  overrides: Partial<AcmMetricEnvelope> = {},
): AcmMetricRecord {
  const base: AcmMetricEnvelope = {
    v: 1,
    ts: "2026-12-11T00:00:00.000Z",
    monoMs: 1000,
    procId: "p-1",
    acmVersion: "4.0.0",
    sessionId: "sess-alpha",
    sessionFile: "/tmp/sess-alpha.jsonl",
    inT3: true,
    disableTelemetry: false,
    entriesCount: 100,
    leafId: "leaf-1",
    leafLine: 100,
    ...overrides,
  };
  return { ...base, ...ev };
}

describe("scripts/telemetry-stats", () => {
  it("computes post-graft recall rate, distinguishes recent departed vs earlier archive vs active ancestor reads, and pairs volume & latency", () => {
    const events: AcmMetricRecord[] = [
      // Graft #1 in sess-alpha: root graft, no previous boundary -> L2..L100 departed. No post-graft recall.
      makeRecord(
        {
          event: "acm_graft_attempt",
          stage: "staged",
          ok: true,
          rawTo: "root",
          targetKind: "root",
          resolvedTarget: "root",
          preserveVm: false,
          blockStats: {
            total: 1,
            verbatim: 0,
            verbatimRange: 0,
            rangeExpandedNodes: 0,
            synthesis: 1,
            synthesisWithRefs: 0,
            synthesisChars: 400,
            imageCount: 0,
          },
          preTokens: 200_000,
          payloadTokens: 500,
          estimatedResultTokens: 30_000,
          estimatedSavings: 170_000,
        },
        { ts: "2026-12-11T01:00:00.000Z", monoMs: 10_000, toolCallId: "tc-1", leafLine: 99 },
      ),
      makeRecord(
        {
          event: "acm_graft_outcome",
          outcome: "committed",
          rawTo: "root",
          resolvedTarget: "root",
          preserveVm: false,
          estimatedResultTokens: 30_000,
          committedSummaryEntryId: "sum-1",
          committedSummaryLine: 101,
          originRef: "L100",
          departedTokens: 150_000,
          departedEntryCount: 90,
          departedUserTurns: 4,
          postBarrierCount: 1,
          postBarrierOkCount: 1,
          postBarrierErrorCount: 0,
        },
        { ts: "2026-12-11T01:00:00.250Z", monoMs: 10_250, toolCallId: "tc-1", leafLine: 100 },
      ),
      makeRecord(
        {
          event: "turn_calibration_check",
          turnOutcome: "completed",
          predictedTotalTokens: 30_000,
          predictedSource: "projected",
          actualInputTokens: 35_000,
          actualOutputTokens: 500,
          actualTotalTokens: 35_500,
          errorTokens: 5_000,
          errorRatio: 0.1429,
          postGraftSummaryEntryId: "sum-1",
          postGraftEstimatedTokens: 30_000,
          postGraftErrorTokens: 5_000,
          postGraftErrorRatio: 0.1429,
          acmToolsCalled: [],
        },
        { ts: "2026-12-11T01:00:10.000Z", monoMs: 20_000, boundaryId: "sum-1" },
      ),
      // Active-only search after Graft #1 must NOT count as archive recall
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_search",
          ok: true,
          elapsedMs: 2.5,
          scope: "active",
          count: 3,
          activeMatchCount: 3,
          archiveMatchCount: 0,
        },
        { ts: "2026-12-11T01:01:00.000Z", monoMs: 70_000, boundaryId: "sum-1" },
      ),
      // Reading a node on the NEW branch (>= summaryLine 101) must NOT count as archive re-read
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_read",
          ok: true,
          elapsedMs: 0.4,
          ref: "L105",
          returnedChars: 300,
        },
        { ts: "2026-12-11T01:02:00.000Z", monoMs: 130_000, boundaryId: "sum-1" },
      ),

      // Graft #2 in sess-alpha: root graft after sum-1 (prevSummaryLine = 101), origin = L250, summaryLine = 251
      makeRecord(
        {
          event: "acm_graft_attempt",
          stage: "staged",
          ok: true,
          rawTo: "root",
          targetKind: "root",
          resolvedTarget: "root",
          preserveVm: true,
          blockStats: {
            total: 2,
            verbatim: 1,
            verbatimRange: 0,
            rangeExpandedNodes: 0,
            synthesis: 1,
            synthesisWithRefs: 1,
            synthesisChars: 800,
            imageCount: 0,
          },
          preTokens: 350_000,
          payloadTokens: 1_200,
          estimatedResultTokens: 40_000,
          estimatedSavings: 310_000,
        },
        { ts: "2026-12-11T02:00:00.000Z", monoMs: 3_600_000, boundaryId: "sum-1", toolCallId: "tc-2", leafLine: 249 },
      ),
      makeRecord(
        {
          event: "acm_graft_outcome",
          outcome: "committed",
          rawTo: "root",
          resolvedTarget: "root",
          preserveVm: true,
          estimatedResultTokens: 40_000,
          committedSummaryEntryId: "sum-2",
          committedSummaryLine: 251,
          originRef: "L250",
          departedTokens: 280_000,
          departedEntryCount: 140,
          departedUserTurns: 6,
          postBarrierCount: 1,
          postBarrierOkCount: 1,
          postBarrierErrorCount: 0,
        },
        { ts: "2026-12-11T02:00:00.400Z", monoMs: 3_600_400, boundaryId: "sum-1", toolCallId: "tc-2", leafLine: 250 },
      ),
      // Post-graft #2: archive search + recent departed read (L220, twice) + earlier archive read (L50) + archive path
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_search",
          ok: true,
          elapsedMs: 6.0,
          scope: "archive",
          count: 4,
          activeMatchCount: 0,
          archiveMatchCount: 4,
        },
        { ts: "2026-12-11T02:01:00.400Z", monoMs: 3_660_400, boundaryId: "sum-2" },
      ),
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_read",
          ok: true,
          elapsedMs: 0.5,
          ref: "L220",
          returnedChars: 1200,
          imageCount: 1,
        },
        { ts: "2026-12-11T02:01:05.400Z", monoMs: 3_665_400, boundaryId: "sum-2" },
      ),
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_read",
          ok: true,
          elapsedMs: 0.3,
          ref: "L220",
          returnedChars: 800,
        },
        { ts: "2026-12-11T02:01:06.400Z", monoMs: 3_666_400, boundaryId: "sum-2" },
      ),
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_read",
          ok: true,
          elapsedMs: 0.2,
          ref: "L50",
          returnedChars: 500,
        },
        { ts: "2026-12-11T02:01:07.400Z", monoMs: 3_667_400, boundaryId: "sum-2" },
      ),
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_path",
          ok: true,
          elapsedMs: 1.5,
          from: "L250",
          view: "nodes",
        },
        { ts: "2026-12-11T02:01:08.400Z", monoMs: 3_668_400, boundaryId: "sum-2" },
      ),

      // Graft #3 in sess-beta: ancestor graft to L80 (origin L140, summary L141)
      // Reading L60 (<= L80, active ancestor) must NOT count; reading L120 (> L80 && <= L140) MUST count as recent departed.
      makeRecord(
        {
          event: "acm_graft_attempt",
          stage: "staged",
          ok: true,
          rawTo: "before_current_turn",
          targetKind: "before_current_turn",
          resolvedTarget: "L80",
          preserveVm: false,
          preTokens: 120_000,
          payloadTokens: 300,
          estimatedResultTokens: 60_000,
          estimatedSavings: 60_000,
        },
        { sessionId: "sess-beta", ts: "2026-12-11T03:00:00.000Z", monoMs: 5000, toolCallId: "tc-b1" },
      ),
      makeRecord(
        {
          event: "acm_graft_outcome",
          outcome: "committed",
          rawTo: "before_current_turn",
          resolvedTarget: "L80",
          preserveVm: false,
          estimatedResultTokens: 60_000,
          committedSummaryEntryId: "sum-b1",
          committedSummaryLine: 141,
          originRef: "L140",
          departedTokens: 55_000,
          departedEntryCount: 40,
          departedUserTurns: 1,
        },
        { sessionId: "sess-beta", ts: "2026-12-11T03:00:00.100Z", monoMs: 5100, toolCallId: "tc-b1" },
      ),
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_read",
          ok: true,
          elapsedMs: 0.2,
          ref: "L60",
          returnedChars: 400,
        },
        { sessionId: "sess-beta", ts: "2026-12-11T03:00:10.100Z", monoMs: 15100, boundaryId: "sum-b1" },
      ),
      makeRecord(
        {
          event: "acm_query",
          tool: "acm_read",
          ok: true,
          elapsedMs: 0.3,
          ref: "L120",
          returnedChars: 900,
        },
        { sessionId: "sess-beta", ts: "2026-12-11T03:00:20.100Z", monoMs: 25100, boundaryId: "sum-b1" },
      ),

      // Dropped graft outcome must NOT enter committed denominator
      makeRecord(
        {
          event: "acm_graft_outcome",
          outcome: "dropped_error",
          rawTo: "root",
        },
        { sessionId: "sess-beta", ts: "2026-12-11T03:05:00.000Z", monoMs: 300_000, toolCallId: "tc-b2" },
      ),
    ];

    const summary = summarizeAcmTelemetry(events, { days: 7, dir: "/tmp/telemetry", parseErrors: 0 });

    expect(summary.grafts.committedCount).toBe(3);
    expect(summary.grafts.outcomesTotal).toBe(4);
    expect(summary.grafts.preserveVmTrueCount).toBe(1);

    // Graft #2 and Graft #3 had archive recall (2/3); Graft #1 had none
    expect(summary.grafts.recall.graftsWithAnyRecall).toBe(2);
    expect(Math.abs(summary.grafts.recall.recallRate - 2 / 3)).toBeLessThan(1e-5);
    expect(summary.grafts.recall.graftsWithExactReread).toBe(2);
    expect(summary.grafts.recall.graftsWithRecentReread).toBe(2);
    expect(summary.grafts.recall.graftsWithEarlierReread).toBe(1);
    expect(summary.grafts.recall.graftsWithArchiveSearch).toBe(1);

    // Exact re-read counts: Graft #2 had 2 recent (L220 x2) + 1 earlier (L50) = 3 (2 unique); Graft #3 had 1 recent (L120) (1 unique)
    expect(summary.grafts.recall.totalExactRereadCalls).toBe(4);
    expect(summary.grafts.recall.totalRecentRereadCalls).toBe(3);
    expect(summary.grafts.recall.totalEarlierRereadCalls).toBe(1);
    expect(summary.grafts.recall.totalUniqueRereadRefs).toBe(3);
    expect(summary.grafts.recall.totalRereadChars).toBe(1200 + 800 + 500 + 900);
    expect(summary.grafts.recall.totalArchiveSearchCalls).toBe(1);
    expect(summary.grafts.recall.totalArchiveSearchHits).toBe(4);
    expect(summary.grafts.recall.totalArchivePathCalls).toBe(1);

    // Volume & latency
    expect(summary.grafts.volumeAndLatency.commitMs?.min).toBe(100);
    expect(summary.grafts.volumeAndLatency.commitMs?.max).toBe(400);
    expect(summary.grafts.volumeAndLatency.actualPostTokens?.count).toBe(1);
    expect(summary.grafts.volumeAndLatency.actualSavings?.avg).toBe(165_000);
    expect(summary.grafts.recall.firstRecallAfterMs?.min).toBe(20_000);
    expect(summary.grafts.recall.firstRecallAfterMs?.max).toBe(60_000);

    // Breakdown by targetKind
    const rootBucket = summary.grafts.byTargetKind.find((b) => b.key === "root");
    const bctBucket = summary.grafts.byTargetKind.find((b) => b.key === "before_current_turn");
    expect(rootBucket?.grafts).toBe(2);
    expect(rootBucket?.recallGrafts).toBe(1);
    expect(bctBucket?.grafts).toBe(1);
    expect(bctBucket?.exactRereadGrafts).toBe(1);
  });

  it("never leaks viewText or conversation content in either JSON summary or formatted report", () => {
    const secretText = "SUPER_SECRET_CONVERSATION_BODY_DO_NOT_LEAK_948271";
    const events: AcmMetricRecord[] = [
      makeRecord({
        event: "viewport_eval",
        route: "user_turn",
        decision: "injected_expanded",
        triggerReason: "tokens_bucket",
        zone: "normal",
        utilizationRatio: 0.25,
        viewTokens: 180,
        archiveHintsAttached: 0,
        viewText: `<acm_view>${secretText}</acm_view>`,
      }),
    ];

    const summary = summarizeAcmTelemetry(events, { days: 7, dir: null, parseErrors: 0 });
    const report = formatAcmTelemetryReport(summary);
    const jsonOut = JSON.stringify(summary);

    expect(report).not.toContain(secretText);
    expect(jsonOut).not.toContain(secretText);
    expect(summary.viewport.total).toBe(1);
  });

  it("parses JSONL lines with cutoff filtering and malformed-line tolerance, plus CLI args", () => {
    const raw = [
      JSON.stringify(makeRecord({ event: "prompt_guidance", action: "injected_section" }, { ts: "2026-12-01T00:00:00.000Z" })),
      "not-valid-json",
      JSON.stringify({ noEventKey: true }),
      JSON.stringify(makeRecord({ event: "prompt_guidance", action: "already_present" }, { ts: "2026-12-11T00:00:00.000Z" })),
    ].join("\n");

    const parsed = parseTelemetryLines(raw, Date.parse("2026-12-05T00:00:00.000Z"));
    expect(parsed.events.length).toBe(1);
    expect(parsed.parseErrors).toBe(2);

    const cli1 = parseCliArgs(["14", "/custom/dir", "--json", "--top=5"]);
    expect(cli1).toMatchObject({ days: 14, all: false, dir: "/custom/dir", json: true, top: 5 });

    const cli2 = parseCliArgs(["all", "--dir=/other/dir"]);
    expect(cli2).toMatchObject({ all: true, dir: "/other/dir" });
  });
  it("end-to-end regressions (A11/A14/A19/A20/A21/A22): default dir alignment, error-code sanitization, model-switch graft attribution, hit-only archive recall, active-ancestor exclusion, and departed-ID age", async () => {
    const { loadTelemetryEvents } = await import("../scripts/telemetry-stats.js");
    // A11: default writer and no-dir CLI resolve the same default directory even when PI_CODING_AGENT_DIR is set
    const isoHome = mkdtempSync(join(tmpdir(), "acm-stats-a11-"));
    try {
      const isoEnv: Record<string, string> = {
        ...process.env as Record<string, string>,
        HOME: isoHome,
        PI_CODING_AGENT_DIR: join(isoHome, "custom-pi-profile"),
      };
      delete isoEnv.PI_ACM_TELEMETRY_DIR;
      delete isoEnv.BUN_ENV;
      delete isoEnv.NODE_ENV;
      const writeRun = spawnSync(
        process.execPath,
        [
          "-e",
          `import { AcmMetricsWriter } from "./src/metrics.ts"; const w = new AcmMetricsWriter({ enabled: true }); w.record({ v: 1, ts: new Date().toISOString(), monoMs: 1, procId: "p-a11", acmVersion: "4.0.0", sessionId: "s-a11", sessionFile: "/tmp/s.jsonl", isPersisted: true, inT3: false, disableTelemetry: false, entriesCount: 1, leafId: "e1", leafLine: 2 }, { event: "prompt_guidance", action: "injected_section" }); await w.flush();`,
        ],
        { cwd: process.cwd(), env: isoEnv, encoding: "utf8" },
      );
      expect(writeRun.status).toBe(0);
      const cliRun = spawnSync(process.execPath, ["scripts/telemetry-stats.ts", "7", "--json"], {
        cwd: process.cwd(),
        env: isoEnv,
        encoding: "utf8",
      });
      expect(cliRun.status).toBe(0);
      const parsedCli = JSON.parse(cliRun.stdout) as { window?: { totalEvents?: number; dir?: string }; error?: string };
      expect(parsedCli.error).toBeUndefined();
      expect(parsedCli.window?.totalEvents).toBe(1);
    } finally {
      rmSync(isoHome, { recursive: true, force: true });
    }

    // Drive real createAcmExtension + AcmMetricsWriter into a temp monthly JSONL directory
    const dir = mkdtempSync(join(tmpdir(), "acm-stats-e2e-"));
    try {
      const recorded: AcmMetricRecord[] = [];
      const writer = new AcmMetricsWriter({ enabled: true, dir, sink: (rec) => recorded.push(rec) });
      const tools = new Map<string, { execute: Function }>();
      const handlers = new Map<string, Function[]>();
      const fakePi = {
        registerTool: (def: { name: string; execute: Function }) => { tools.set(def.name, def); },
        on: (ev: string, fn: Function) => {
          const list = handlers.get(ev) ?? [];
          list.push(fn);
          handlers.set(ev, list);
        },
        events: { emit: () => {} },
      };
      createAcmExtension({
        archiveHints: { enabled: false },
        metrics: { enabled: true, dir, sink: (rec) => recorded.push(rec) },
      })(fakePi as any);

      const emit = async (ev: string, payload: unknown, ctx: unknown) => {
        for (const fn of handlers.get(ev) ?? []) await fn(payload, ctx);
      };

      const sm = SessionManager.create(dir, dir);
      const ctx = {
        sessionManager: sm,
        model: { provider: "p", id: "model-a", contextWindow: 128_000 },
        getContextUsage: () => ({ contextWindow: 128_000 }),
      };

      // Build initial branch: model_change + user L3 + user L4
      sm.appendModelChange("p", "model-a");
      sm.appendMessage({ role: "user", content: "ALPHA_ORIGINAL_FACT", timestamp: 1 });
      sm.appendMessage({ role: "user", content: "BETA_SECOND_TURN", timestamp: 2 });

      const commitGraft = async (to: string, headline: string, payload: string, tcId: string) => {
        const aId = sm.appendMessage({
          role: "assistant",
          content: [{ type: "toolCall", id: tcId, name: "acm_graft", arguments: { to, headline, payload } }],
          timestamp: Date.now(),
        } as any);
        const res = await tools.get("acm_graft")!.execute(tcId, { to, headline, payload }, undefined, undefined, ctx);
        expect(res.isError).not.toBe(true);
        sm.appendMessage({
          role: "toolResult",
          toolCallId: tcId,
          toolName: "acm_graft",
          content: res.content,
          isError: false,
          timestamp: Date.now(),
        } as any);
        await emit("turn_end", { outcome: "completed", messageEntryId: aId, toolResults: [{ toolCallId: tcId, isError: false }] }, ctx);
        return sm.getLeafId()!;
      };

      // Graft #1 (root): departs ALPHA_ORIGINAL_FACT (L3) & BETA_SECOND_TURN (L4)
      const sum1Id = await commitGraft("root", "first branch", "Summary 1", "tc-g1");
      const sum1Line = sm.getEntries().findIndex((e) => e.id === sum1Id) + 2;

      // A19: switch model on the SAME branch after Graft #1, then read departed L3 -> must attribute to Graft #1 as recent (A22)
      sm.appendModelChange("p", "model-b");
      ctx.model = { provider: "p", id: "model-b", contextWindow: 128_000 };
      const readAfterSwitch = await tools.get("acm_read")!.execute("tc-r1", { ref: "L3" }, undefined, undefined, ctx);
      expect(readAfterSwitch.isError).not.toBe(true);

      // A20: zero-hit archive search after Graft #2 must NOT count as recall
      await commitGraft("root", "second branch", "Summary 2", "tc-g2");
      const zeroSearch = await tools.get("acm_search")!.execute("tc-s0", { pattern: "NO_SUCH_TOKEN_999", scope: "archive" }, undefined, undefined, ctx);
      expect(zeroSearch.isError).not.toBe(true);

      // A22: after Graft #2, reading sum1Line (departed in Graft #2) -> recent; reading L3 (departed in Graft #1) -> earlier
      await tools.get("acm_read")!.execute("tc-r2", { ref: `L${sum1Line}` }, undefined, undefined, ctx);
      await tools.get("acm_read")!.execute("tc-r3", { ref: "L3" }, undefined, undefined, ctx);

      // A21: graft back to L4 (other_branch_tip, whose parent is L3); reading L3 (active ancestor) must NOT count as archive re-read
      const sum3Id = await commitGraft("L4", "return to main", "Back to L4", "tc-g3");
      expect(sum3Id).toBeTruthy();
      await tools.get("acm_read")!.execute("tc-r4", { ref: "L3" }, undefined, undefined, ctx);

      // A21 (round-2): real preflight_rejected with REF_NOT_FOUND must retain REF_NOT_FOUND in attemptErrors (not collapsed to OTHER_ERROR)
      sm.appendMessage({
        role: "assistant",
        content: [{ type: "toolCall", id: "tc-g-badref", name: "acm_graft", arguments: { to: "root", headline: "missing ref", payload: [{ ref: "L999" }] } }],
        timestamp: Date.now(),
      } as any);
      const badRefRes = await tools.get("acm_graft")!.execute("tc-g-badref", { to: "root", headline: "missing ref", payload: [{ ref: "L999" }] }, undefined, undefined, ctx);
      expect(badRefRes.isError).toBe(true);

      // A13 (round-2): navigating back to Graft #1 and reading a node created AFTER Graft #1 must be unknownAge (not earlier)
      const lateNodeId = sm.appendMessage({ role: "user", content: "LATE_SIDE_EXPLORATION", timestamp: 999 });
      const lateNodeLine = sm.getEntries().findIndex((e) => e.id === lateNodeId) + 2;
      sm.branch(sum1Id);
      await tools.get("acm_read")!.execute("tc-r-late", { ref: `L${lateNodeLine}` }, undefined, undefined, ctx);

      // A14: record a failed acm_search whose errorCode holds a leaked parenthesized user token ("NBRX")
      writer.record(
        {
          v: 1,
          ts: new Date().toISOString(),
          monoMs: 9999,
          procId: "p-e2e",
          acmVersion: "4.0.0",
          sessionId: sm.getSessionId(),
          sessionFile: sm.getSessionFile() ?? null,
          isPersisted: true,
          inT3: false,
          disableTelemetry: false,
          entriesCount: sm.getEntries().length,
          leafId: sm.getLeafId(),
          leafLine: sm.getEntries().length + 1,
        },
        {
          event: "acm_query",
          tool: "acm_search",
          ok: false,
          errorCode: "NBRX",
          errorMessage: "Validation failed: Settlement Reconciliation (NBRX)",
          elapsedMs: 1,
        },
      );
      await writer.flush();
      // Give the extension's internal writer a tick to flush
      await new Promise((r) => setTimeout(r, 80));

      const loaded = loadTelemetryEvents(dir, 7);
      const summary = summarizeAcmTelemetry(loaded.events, { days: 7, dir, parseErrors: loaded.parseErrors });
      const report = formatAcmTelemetryReport(summary);
      const jsonOut = JSON.stringify(summary);

      // A14: leaked token never appears in text or JSON; counted under OTHER_ERROR
      expect(report).not.toContain("NBRX");
      expect(jsonOut).not.toContain("NBRX");
      const searchStats = summary.queries.byTool.find((t) => t.tool === "acm_search");
      expect(searchStats?.topErrors).toEqual([["OTHER_ERROR", 1]]);

      // A19 + A20 + A21 + A22:
      // 3 committed grafts:
      //   G1: recalled (1 exact recent read of L3 after model_change)
      //   G2: recalled by reads (1 recent read of sum1, 1 earlier read of L3), archiveSearchHitCalls=0 (zero-hit search NOT counted as recall)
      //   G3: NOT recalled (reading active ancestor L3 excluded)
      expect(summary.grafts.committedCount).toBe(3);
      expect(summary.grafts.recall.graftsWithAnyRecall).toBe(2);
      expect(summary.grafts.recall.graftsWithArchiveSearch).toBe(0);
      expect(summary.grafts.recall.totalArchiveSearchCalls).toBe(1);
      expect(summary.grafts.recall.totalArchiveSearchHitCalls).toBe(0);
      expect(summary.grafts.attemptErrors).toEqual([["preflight_rejected:REF_NOT_FOUND", 1]]);
      // Preflight policy rejection codes must stay distinct (not collapsed into OTHER_ERROR)
      const policySummary = summarizeAcmTelemetry(
        [
          makeRecord({
            event: "acm_graft_attempt",
            stage: "preflight_rejected",
            ok: false,
            rawTo: "L30",
            targetKind: "ancestor",
            resolvedTarget: "L30",
            errorCode: "DROPPED_OPEN_USER_THREAD",
          }),
          makeRecord({
            event: "acm_graft_attempt",
            stage: "preflight_rejected",
            ok: false,
            rawTo: "root",
            targetKind: "root",
            resolvedTarget: "root",
            errorCode: "PREFER_SAFE_ANCHOR",
          }),
        ],
        { days: 7, dir: "/tmp", parseErrors: 0 },
      );
      expect(policySummary.grafts.attemptErrors).toEqual([
        ["preflight_rejected:DROPPED_OPEN_USER_THREAD", 1],
        ["preflight_rejected:PREFER_SAFE_ANCHOR", 1],
      ]);
      expect(summary.grafts.recall.totalExactRereadCalls).toBe(4);
      expect(summary.grafts.recall.totalRecentRereadCalls).toBe(2);
      expect(summary.grafts.recall.totalEarlierRereadCalls).toBe(1);
      expect(summary.grafts.recall.totalUnknownAgeRereadCalls).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("splits raw vs post-barrier-adjusted post-graft calibration error and flags legacy unmeasured post-barrier records", () => {
    const records: AcmMetricRecord[] = [
      makeRecord(
        {
          event: "acm_graft_attempt",
          stage: "staged",
          ok: true,
          rawTo: "root",
          targetKind: "root",
          resolvedTarget: "root",
          preserveVm: false,
          preTokens: 200_000,
          estimatedResultTokens: 30_000,
          estimatedSavings: 170_000,
          payloadTokens: 1_000,
        },
        { sessionId: "sess-pb-cal", ts: "2026-12-12T01:00:00.000Z", monoMs: 100, toolCallId: "tc-1" },
      ),
      makeRecord(
        {
          event: "acm_graft_outcome",
          outcome: "committed",
          rawTo: "root",
          resolvedTarget: "root",
          preserveVm: false,
          estimatedResultTokens: 30_000,
          committedSummaryEntryId: "sum-measured",
          committedSummaryLine: 101,
          postBarrierCount: 1,
          postBarrierOkCount: 1,
          postBarrierErrorCount: 0,
          postBarrierTokens: 4_800,
        },
        { sessionId: "sess-pb-cal", ts: "2026-12-12T01:00:01.000Z", monoMs: 1100, toolCallId: "tc-1" },
      ),
      makeRecord(
        {
          event: "turn_calibration_check",
          turnOutcome: "completed",
          actualInputTokens: 35_000,
          actualOutputTokens: 200,
          actualTotalTokens: 35_200,
          postGraftSummaryEntryId: "sum-measured",
          postGraftEstimatedTokens: 30_000,
          postGraftErrorTokens: 5_000,
          postGraftErrorRatio: 5_000 / 35_000,
          acmToolsCalled: [],
        },
        { sessionId: "sess-pb-cal", ts: "2026-12-12T01:00:05.000Z", monoMs: 5000, boundaryId: "sum-measured" },
      ),
      makeRecord(
        {
          event: "acm_graft_attempt",
          stage: "staged",
          ok: true,
          rawTo: "root",
          targetKind: "root",
          resolvedTarget: "root",
          preserveVm: false,
          preTokens: 200_000,
          estimatedResultTokens: 30_000,
          estimatedSavings: 170_000,
          payloadTokens: 900,
        },
        { sessionId: "sess-pb-cal", ts: "2026-12-12T02:00:00.000Z", monoMs: 10000, toolCallId: "tc-2" },
      ),
      makeRecord(
        {
          event: "acm_graft_outcome",
          outcome: "committed",
          rawTo: "root",
          resolvedTarget: "root",
          preserveVm: false,
          estimatedResultTokens: 30_000,
          committedSummaryEntryId: "sum-legacy",
          committedSummaryLine: 201,
          postBarrierCount: 1,
          postBarrierOkCount: 1,
          postBarrierErrorCount: 0,
        },
        { sessionId: "sess-pb-cal", ts: "2026-12-12T02:00:01.000Z", monoMs: 11000, toolCallId: "tc-2" },
      ),
      makeRecord(
        {
          event: "turn_calibration_check",
          turnOutcome: "completed",
          actualInputTokens: 40_000,
          actualOutputTokens: 200,
          actualTotalTokens: 40_200,
          postGraftSummaryEntryId: "sum-legacy",
          postGraftEstimatedTokens: 30_000,
          postGraftErrorTokens: 10_000,
          postGraftErrorRatio: 10_000 / 40_000,
          acmToolsCalled: [],
        },
        { sessionId: "sess-pb-cal", ts: "2026-12-12T02:00:05.000Z", monoMs: 15000, boundaryId: "sum-legacy" },
      ),
    ];

    const summary = summarizeAcmTelemetry(records, { days: null, dir: null, parseErrors: 0 });
    expect(summary.grafts.volumeAndLatency.postBarrierTokens?.avg).toBe(4_800);
    expect(summary.calibration.postGraftCount).toBe(2);
    expect(summary.calibration.postGraftAdjustedCount).toBe(1);
    expect(summary.calibration.postGraftUnadjustedPostBarrierCount).toBe(1);
    expect(Math.abs(summary.calibration.postGraftAdjustedAbsErrorRatio!.p50 - 200 / 35_000)).toBeLessThan(1e-5);

    const rendered = formatAcmTelemetryReport(summary);
    expect(rendered).toContain("postBarrier avg=4.80k");
    expect(rendered).toContain("Post-graft |err| (raw, barrier-est vs next-turn actual, n=2)");
    expect(rendered).toContain("Post-graft |err| (incl. post-barrier est, n=1)");
    expect(rendered).toContain("legacy w/ unmeasured post-barrier=1");
  });
});
