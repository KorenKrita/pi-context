import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function makeRecord<T extends AcmMetricEvent>(
  ev: T,
  overrides: Partial<AcmMetricEnvelope> = {},
): AcmMetricEnvelope & T {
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

    // Legacy staged-to-outcome timestamps include continuation, not just commit work.
    expect(summary.grafts.volumeAndLatency.commitMs).toBeNull();
    expect(summary.grafts.volumeAndLatency.stagedToOutcomeMs?.min).toBe(100);
    expect(summary.grafts.volumeAndLatency.stagedToOutcomeMs?.max).toBe(400);
    // The old 165k "actual" delta subtracted a measured post from a viewport estimate.
    expect(summary.grafts.volumeAndLatency.actualPostTokens?.count).toBe(1);
    expect(summary.grafts.volumeAndLatency.observedInputReductionTokens).toBeNull();
    expect(summary.grafts.actualPairUnavailableCount).toBe(3);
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

  it("does not treat legacy post-only receipts and viewport estimates as measured pairs", () => {
    const records = [
      makeRecord({ event: "acm_graft_attempt", stage: "staged", ok: true, rawTo: "root", preTokens: 1000,
        estimatedResultTokens: 300 }, { toolCallId: "tc-1", monoMs: 1000 }),
      makeRecord({ event: "acm_graft_outcome", outcome: "committed", rawTo: "root",
        committedSummaryEntryId: "sum-1" }, { toolCallId: "tc-1", monoMs: 1200 }),
      makeRecord({ event: "turn_calibration_check", turnOutcome: "completed", actualInputTokens: 400,
        actualOutputTokens: 10, actualTotalTokens: 410, postGraftSummaryEntryId: "sum-1", acmToolsCalled: [] }, { monoMs: 1400 }),
    ];
    const summary = summarizeAcmTelemetry(records, { days: null, dir: null, parseErrors: 0 });
    expect(summary.grafts.volumeAndLatency.actualPostTokens?.avg).toBe(400);
    expect(summary.grafts.actualPairCount).toBe(0);
    expect(summary.grafts.byTargetKind[0]).toMatchObject({ avgPreTokens: null, avgPostTokens: null, avgReductionRatio: null });
  });

  it("does not report legacy staged-to-outcome elapsed time as commit work", () => {
    const records = [
      makeRecord({ event: "acm_graft_attempt", stage: "staged", ok: true }, { toolCallId: "tc-1", monoMs: 1000 }),
      makeRecord({ event: "acm_graft_outcome", outcome: "committed" }, { toolCallId: "tc-1", monoMs: 1200 }),
    ];
    const summary = summarizeAcmTelemetry(records, { days: null, dir: null, parseErrors: 0 });
    expect(summary.grafts.volumeAndLatency.commitMs).toBeNull();
    expect(summary.grafts.volumeAndLatency.stagedToOutcomeMs?.count).toBe(1);
  });

  it("uses the same exact pairs for pre/post averages and keeps cache reads and commit time separate", () => {
    const usage = (actualInputTokens: number, overrides: Partial<AcmMetricEnvelope>, previous?: string, cacheRead?: number) =>
      makeRecord({ event: "turn_calibration_check", turnOutcome: "completed", actualInputTokens,
        actualOutputTokens: 10, actualTotalTokens: actualInputTokens + 10, acmToolsCalled: [],
        ...(previous !== undefined ? { postGraftSummaryEntryId: previous } : {}),
        ...(cacheRead !== undefined ? { actualCacheReadTokens: cacheRead, actualCacheWriteTokens: 0 } : {}),
      }, overrides);
    const records = [
      makeRecord({ event: "acm_graft_attempt", stage: "staged", ok: true, rawTo: "root", preTokens: 900,
        estimatedResultTokens: 450 }, { batchEntryId: "b1", turnSeq: 1, monoMs: 1000, tracerRev: 2 }),
      usage(600, { batchEntryId: "b1", turnSeq: 1, monoMs: 1200, tracerRev: 2 }, undefined, 0),
      makeRecord({ event: "acm_graft_outcome", outcome: "committed", rawTo: "root", committedSummaryEntryId: "s1",
        commitMs: 2, postBarrierCount: 1, postBarrierErrorCount: 1 },
        { batchEntryId: "b1", turnSeq: 1, monoMs: 1203, tracerRev: 2 }),
      // b2 is both the first request after s1 and the request that triggers the next graft.
      usage(300, { batchEntryId: "b2", turnSeq: 2, monoMs: 1400, tracerRev: 2 }, "s1", 150),
      makeRecord({ event: "acm_graft_outcome", outcome: "committed", rawTo: "root", committedSummaryEntryId: "s2",
        commitMs: 0 }, { batchEntryId: "b2", turnSeq: 2, monoMs: 1401, tracerRev: 2 }),
      usage(450, { batchEntryId: "b3", turnSeq: 3, monoMs: 1500, tracerRev: 2 }, "s2"),
      makeRecord({ event: "acm_graft_outcome", outcome: "dropped_error", rawTo: "root" },
        { batchEntryId: "b3", turnSeq: 3, monoMs: 1501, tracerRev: 2 }),
      makeRecord({ event: "acm_query", tool: "acm_search", ok: true, elapsedMs: 2, scope: "archive", archiveMatchCount: 1 },
        { boundaryId: "s1", monoMs: 1400, tracerRev: 2 }),
      makeRecord({ event: "acm_graft_outcome", outcome: "committed", rawTo: "root", committedSummaryEntryId: "legacy",
        estimatedResultTokens: 999 }, { monoMs: 1800 }),
      usage(900, { monoMs: 1900 }, "legacy"),
      makeRecord({ event: "acm_query", tool: "acm_search", ok: true, elapsedMs: 2, scope: "archive", archiveMatchCount: 1 },
        { boundaryId: "legacy", monoMs: 2000 }),
    ];
    // Exercise JSONL ingestion with old and new schema-v1 records together.
    const parsed = parseTelemetryLines(records.map((event) => JSON.stringify(event)).join("\n"), null);
    expect(parsed.parseErrors).toBe(0);
    const summary = summarizeAcmTelemetry(parsed.events, { days: null, dir: null, parseErrors: 0 });
    expect(summary.tracerRevisionCounts).toEqual([["2", 8], ["legacy/unknown", 3]]);
    expect(summary.grafts).toMatchObject({ committedCount: 3, droppedOutcomeCount: 1, committedWithContinuationErrors: 1,
      postBarrierErrorTotal: 1, actualPairCount: 2, actualPairUnavailableCount: 1 });
    expect(summary.grafts.attemptEstimates.estimatedPreTokens).toMatchObject({ count: 1, avg: 900 });
    expect(summary.grafts.volumeAndLatency).toMatchObject({
      actualPreTokens: { count: 2, avg: 450 }, actualPostTokens: { count: 3, avg: 550 },
      pairedPreTokens: { count: 2, avg: 450 }, pairedPostTokens: { count: 2, avg: 375 },
      observedInputReductionTokens: { count: 2, min: -150, avg: 75 },
      observedInputReductionRatio: { count: 2, min: -0.5, avg: 0 },
      actualPreCacheReadTokens: { count: 2, min: 0, avg: 75 },
      actualPostCacheReadTokens: { count: 1, avg: 150 },
      actualPostCacheWriteTokens: { count: 1, avg: 0 },
      commitMs: { count: 2, min: 0, max: 2 }, stagedToOutcomeMs: { count: 1, avg: 203 },
    });
    expect(summary.grafts.byTargetKind[0]).toMatchObject({ grafts: 3, actualPairCount: 2,
      avgPreTokens: 450, avgPostTokens: 375, avgInputReductionTokens: 75, avgReductionRatio: 0 });
    const hot = JSON.parse(JSON.stringify(summary)).grafts.topRecalledGrafts;
    expect(hot.find((r: { summaryEntryId: string }) => r.summaryEntryId === "legacy")).toMatchObject({
      actualPreTokens: null, actualPostTokens: 900, observedInputReductionTokens: null,
      actualPostCacheReadTokens: null, estimatedResultTokens: 999, commitMs: null,
    });
    const report = formatAcmTelemetryReport(summary);
    expect(report).toContain("Paired input (n=2): avg 450->375");
    expect(report).toContain("actual input=600->300 (reduction=300, change=-50.0%) | cache read pre=0 post=150");
    expect(report).toContain("actual input=pre=- post=900 (unpaired)");
    expect(report).toContain("commit work (n=2)");
    expect(report).toContain("staged-to-outcome (incl. continuation) (n=1)");
    expect(report).toContain("dropped grafts=1 | continuations=1 (errors=1 across 1 committed grafts)");
  });

  it("rejects failed, stale, conflicting and cross-session usage evidence", () => {
    const outcome = makeRecord({ event: "acm_graft_outcome", outcome: "committed", committedSummaryEntryId: "sum" },
      { batchEntryId: "pre", runId: "run", turnSeq: 1, monoMs: 1100 });
    const pre = makeRecord({ event: "turn_calibration_check", turnOutcome: "completed", actualInputTokens: 100,
      actualOutputTokens: 1, actualTotalTokens: 101, acmToolsCalled: [] },
      { batchEntryId: "pre", runId: "run", turnSeq: 1, monoMs: 1000 });
    const post = { ...pre, batchEntryId: "post", turnSeq: 2, monoMs: 1200, postGraftSummaryEntryId: "sum" };
    const scenarios: Array<[string, AcmMetricRecord[], number, number]> = [
      ["wrong PRE batch", [{ ...pre, batchEntryId: "other" }, outcome, post], 0, 1],
      ["cross-session POST", [pre, outcome, { ...post, sessionId: "other" }], 1, 0],
      ["cross-run POST", [pre, outcome, { ...post, runId: "other" }], 1, 0],
      ["non-adjacent POST", [pre, outcome, { ...post, turnSeq: 3 }], 1, 0],
      ["POST predates outcome", [pre, outcome, { ...post, monoMs: 1099 }], 1, 0],
      ["failed POST", [pre, outcome, { ...post, turnOutcome: "failed" }], 1, 0],
      ["fake zero POST", [pre, outcome, { ...post, actualInputTokens: 0 }], 1, 0],
      ["duplicate POST", [pre, outcome, post, post], 1, 0],
      ["duplicate POST batch", [pre, outcome, post, { ...post, postGraftSummaryEntryId: "other" }], 1, 0],
      ["duplicate outcome summary", [pre, outcome, { ...outcome, batchEntryId: "other" }, post], 1, 0],
      ["duplicate PRE", [pre, pre, outcome, post], 0, 1],
      ["dropped graft", [pre, { ...outcome, outcome: "dropped_error" }, post], 0, 0],
    ];
    for (const [name, records, preCount, postCount] of scenarios) {
      const { grafts } = summarizeAcmTelemetry(records, { days: null, dir: null, parseErrors: 0 });
      expect({ name, pairs: grafts.actualPairCount, pre: grafts.volumeAndLatency.actualPreTokens?.count ?? 0,
        post: grafts.volumeAndLatency.actualPostTokens?.count ?? 0 }).toEqual({ name, pairs: 0, pre: preCount, post: postCount });
    }
  });

  it("recovers only the unique same-batch staged tool call in the CLI (SC1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "acm-stats-sc1-"));
    try {
      const records = ["same", "other", "absent", "duplicate"].flatMap((sessionId) => {
        const stage = (toolCallId: string, monoMs: number, preTokens: number, batchEntryId?: string) =>
          makeRecord({ event: "acm_graft_attempt", stage: "staged", ok: true, preTokens },
            { sessionId, toolCallId, monoMs, ...(batchEntryId ? { batchEntryId } : {}) });
        const alternatives = [stage("first", 1000, 800, "batch"), stage("second", 1100, 600, "batch")];
        if (sessionId !== "same") {
          alternatives.push(stage(sessionId === "duplicate" ? "second" : "selected", 1150, 400,
            sessionId === "absent" ? undefined : "different-batch"));
        }
        return [...alternatives, makeRecord({ event: "acm_graft_outcome", outcome: "committed" },
          { sessionId, toolCallId: sessionId === "same" || sessionId === "duplicate" ? "second" : "selected",
            batchEntryId: "batch", monoMs: 1500 })];
      });
      writeFileSync(join(dir, "events-2026-12.jsonl"), records.map((record) => JSON.stringify(record)).join("\n"));
      const cli = spawnSync(process.execPath, ["--no-env-file", "--no-install", "scripts/telemetry-stats.ts", "--all", "--dir", dir, "--json"],
        { cwd: process.cwd(), env: { HOME: dir, PI_CODING_AGENT_DIR: dir }, encoding: "utf8", timeout: 5000 });
      expect(cli.status).toBe(0);
      const { grafts } = JSON.parse(cli.stdout) as ReturnType<typeof summarizeAcmTelemetry>;
      expect(grafts.committedCount).toBe(4);
      expect(grafts.volumeAndLatency.stagedToOutcomeMs).toMatchObject({ count: 1, avg: 400 });
      expect(grafts.attemptEstimates.estimatedPreTokens).toMatchObject({ count: 1, avg: 600 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retains SDK auth failures but excludes them from classifier timings (A6)", () => {
    const home = mkdtempSync(join(tmpdir(), "acm-stats-a6-"));
    const dir = join(home, "telemetry");
    const env = { HOME: home, PI_CODING_AGENT_DIR: join(home, "agent"), TMPDIR: home,
      XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home, CI: "1" };
    try {
      const fixture = spawnSync(process.execPath, ["--no-env-file", "--no-install", "-e", `
        let networkCalls = 0;
        globalThis.fetch = () => { networkCalls++; throw new Error("network forbidden in A6 fixture"); };
        const { equal, deepStrictEqual, ok } = await import("node:assert/strict");
        const { mkdirSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { createAgentSession, DefaultResourceLoader, ModelRegistry, ModelRuntime, SessionManager, SettingsManager } =
          await import("@earendil-works/pi-coding-agent");
        const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
        const { createAcmExtension } = await import("./src/index.ts");
        const { loadTelemetryEvents } = await import("./scripts/telemetry-stats.ts");
        const agentDir = process.env.PI_CODING_AGENT_DIR, cwd = join(process.env.HOME, "work");
        const sessions = join(process.env.HOME, "sessions"), dir = join(process.env.HOME, "telemetry");
        for (const path of [agentDir, cwd, sessions, dir]) mkdirSync(path, { recursive: true });
        const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null,
          modelsStorePath: join(agentDir, "models-store.json"), allowModelNetwork: false, refreshOnCreate: false });
        const classifier = new ModelRegistry(modelRuntime).findOfType("classifier", "typesafe", "jev-latest");
        ok(classifier);
        equal(await modelRuntime.getAuth(classifier), undefined);
        const faux = fauxProvider();
        modelRuntime.registerNativeProvider(faux.provider);
        faux.setResponses([
          fauxAssistantMessage("The sample contains two findings."),
          fauxAssistantMessage(fauxToolCall("acm_graft", { to: "root", headline: "Fixture handoff",
            payload: "Carry synthetic findings.", forceRoot: true })),
          fauxAssistantMessage("Handoff complete."),
          fauxAssistantMessage("Here are the findings."),
        ]);
        const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false },
          cacheWarming: "off", enableAnalytics: false, enableInstallTelemetry: false });
        const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noExtensions: true,
          noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
          extensionFactories: [createAcmExtension({ metrics: { enabled: true, dir }, ambientJev: { cacheDir: null } })] });
        await resourceLoader.reload();
        const { session, extensionsResult } = await createAgentSession({ cwd, agentDir, settingsManager, resourceLoader,
          modelRuntime, sessionManager: SessionManager.create(cwd, sessions), model: faux.getModel(), thinkingLevel: "off" });
        const errors = [...extensionsResult.errors];
        try {
          await session.bindExtensions({ onError: (error) => errors.push(error), uiContext: { notify() {} } });
          await session.prompt("Investigate fixture results and preserve the explanation.");
          await session.prompt("Fold this synthetic branch into a handoff.");
          await session.prompt("What was in the earlier discussion?");
          equal(faux.getPendingResponseCount(), 0);
          deepStrictEqual(errors, []);
        } finally {
          session.dispose();
        }
        for (let i = 0; i < 100; i++) {
          const { events } = loadTelemetryEvents(dir, null);
          if (events.some((e) => e.event === "archive_hints_eval" && e.outcome === "bad_response" && e.validCandidates > 0) &&
              events.some((e) => e.event === "graft_preflight" && e.outcome === "bad_response")) break;
          if (i === 99) throw new Error("missing SDK auth failure telemetry");
          await Bun.sleep(10);
        }
        equal(networkCalls, 0);
      `], { cwd: process.cwd(), env, encoding: "utf8", timeout: 5000 });
      if (fixture.status !== 0) throw new Error(fixture.stderr || String(fixture.error));
      const cli = (flags: string[]) => {
        const result = spawnSync(process.execPath, ["--no-env-file", "--no-install", "scripts/telemetry-stats.ts", "--all", "--dir", dir, ...flags],
          { cwd: process.cwd(), env, encoding: "utf8", timeout: 5000 });
        if (result.status !== 0) throw new Error(result.stderr || String(result.error));
        return result.stdout;
      };
      const { archiveHints, graftPreflight } = JSON.parse(cli(["--json"])) as ReturnType<typeof summarizeAcmTelemetry>;
      expect(archiveHints.candidateWaitCount).toBe(0);
      expect(graftPreflight.classifierResultElapsedMs).toBeNull();
      expect(archiveHints).toMatchObject({ evalTotal: 3, elapsedMs: { count: 3 }, classifierAuthMissingCount: 1 });
      expect(archiveHints.byOutcome.some(([outcome, count]) => outcome === "bad_response" && count === 1)).toBe(true);
      expect(graftPreflight).toMatchObject({ byOutcome: [["bad_response", 1]], elapsedMs: { count: 1 }, classifierAuthMissingCount: 1 });
      expect(cli([]).match(/classifier auth missing=1/g)).toHaveLength(2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 15000);
  it("distinguishes archive waits, synchronous preflight, and background work", () => {
    const hint = (outcome: Extract<AcmMetricEvent, { event: "archive_hints_eval" }>["outcome"],
      elapsedMs: number, validCandidates?: number) => makeRecord({ event: "archive_hints_eval", outcome,
        elapsedMs, leafIdBeforeUser: null, promptChars: 10, selectedHints: [],
        ...(validCandidates !== undefined ? { validCandidates } : {}) });
    const preflight = (outcome: Extract<AcmMetricEvent, { event: "graft_preflight" }>["outcome"],
      elapsedMs: number, forceRoot: boolean, checkedSameThread: boolean, continuesAnchorProb?: number) =>
      makeRecord({ event: "graft_preflight", outcome, elapsedMs, forceRoot, checkedSameThread,
        droppedUserCount: 0, candidateDroppedRefs: [],
        ...(continuesAnchorProb !== undefined ? { continuesAnchorProb } : {}) });
    const records = [
      hint("skipped_disabled", 0), hint("cache_hit", 0), hint("budget_empty", 3, 2),
      hint("hit", 500, 3), hint("timeout", 1000, 3), hint("below_threshold", -1, 2),
      preflight("allowed", 40, false, true, 0), preflight("no_classifier", 2, false, true),
      preflight("fast_pass", 0, true, false),
      makeRecord({ event: "ambient_jev_eval", trigger: "turn_tag", outcome: "tagged", elapsedMs: 300 }),
    ];
    const summary = summarizeAcmTelemetry(records, { days: null, dir: null, parseErrors: 0 });
    expect(summary.archiveHints).toMatchObject({ evalTotal: 6, candidateWaitCount: 3,
      candidateWaitElapsedMs: { count: 2, min: 500, max: 1000 }, elapsedMs: { count: 5 } });
    expect(summary.graftPreflight).toMatchObject({ total: 3, forceRootCount: 1, sameThreadRequestedCount: 2,
      sameThreadScoredCount: 1, elapsedMs: { count: 3, min: 0, max: 40 },
      classifierResultElapsedMs: { count: 1, avg: 40 } });
    expect(summary.ambientJev).toMatchObject({ total: 1, byOutcome: [["tagged", 1]], elapsedMs: { count: 1, sum: 300 } });
    const report = formatAcmTelemetryReport(summary);
    expect(report).toContain("Candidate classifier waits: 3/6");
    expect(report).toContain("Below threshold: unknown=1");
    const rejected = { ...hint("below_threshold", 100, 2), belowReason: "evidence" as const };
    const grouped = summarizeAcmTelemetry([...records, rejected, rejected], { days: null, dir: null, parseErrors: 0 });
    expect(grouped.archiveHints.belowReasons).toEqual([["evidence", 2], ["unknown", 1]]);
    expect(report).toContain("waited eval elapsed (n=2)");
    expect(report).toContain("forceRoot=1/3 | same-thread requested=2/3, scored=1/3");
    expect(report).toContain("Ambient Jev (background): turn_tag=1 | outcomes: tagged=1 | background elapsed (n=1)");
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

  it("summarizes archive_hints_shadow_eval outcomes and live-miss disagreements", () => {
    const records: AcmMetricRecord[] = [
      makeRecord({
        event: "archive_hints_shadow_eval",
        promptVersion: "kw-2q-v1",
        outcome: "would_hit",
        elapsedMs: 420,
        evalRunId: "r1",
        leafIdBeforeUser: "u1",
        promptChars: 6,
        liveOutcome: "below_threshold",
        liveSelectedTips: [],
        classifierProvider: "typesafe",
        classifierModel: "azure-decision-1",
        threshold: 0.7,
        queryTermCount: 1,
        matchedRefs: [{ ref: "L526", tip: "L711", matchedTerms: 1 }],
        scores: { link: 0.92, extra: 0.85 },
        gateScore: 0.85,
        wouldSelectRefs: [{ ref: "L526", tip: "L711", score: 0.85 }],
      }),
      makeRecord({
        event: "archive_hints_shadow_eval",
        promptVersion: "kw-2q-v1",
        outcome: "no_keyword_match",
        elapsedMs: 1.5,
        evalRunId: "r2",
        leafIdBeforeUser: "u2",
        promptChars: 2,
        liveOutcome: "below_threshold",
        liveSelectedTips: [],
        classifierProvider: "typesafe",
        classifierModel: "azure-decision-1",
        threshold: 0.7,
        queryTermCount: 0,
        matchedRefs: [],
        wouldSelectRefs: [],
      }),
    ];
    const summary = summarizeAcmTelemetry(records, { days: null, dir: null, parseErrors: 0 });
    expect(summary.archiveHints.shadowTotal).toBe(2);
    expect(summary.archiveHints.shadowWouldHitCount).toBe(1);
    expect(summary.archiveHints.shadowDisagreementWithLiveCount).toBe(1);
    const rendered = formatAcmTelemetryReport(summary);
    expect(rendered).toContain("Shadow evals (2):");
    expect(rendered).toContain("would_hit=1, live_missed_disagreements=1");
  });
});
