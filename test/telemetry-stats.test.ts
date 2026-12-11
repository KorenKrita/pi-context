import { describe, expect, it } from "bun:test";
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
});