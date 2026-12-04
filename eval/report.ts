import type { ArmId } from "./arms.ts";

export interface RunMetrics {
  model: string;
  arm: ArmId;
  scenarioId: string;
  scenarioTitle: string;
  expectFold: "beneficial" | "zero";
  taskPass: boolean;
  restraintPass: boolean;
  foldCount: number;
  failedTravelCount: number;
  checkpointCount: number;
  timelineCallCount: number;
  timelineSearchCount: number;
  probeTurnCount: number;
  targetModes: Record<string, number>;
  postFoldDecoyRereads: number;
  peakContextTokens: number;
  avgContextTokens: number;
  finalContextTokens: number;
  totalInputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  assistantTurns: number;
  toolCalls: number;
  wallMs: number;
  protocolError: string | null;
  checks: Array<{ name: string; passed: boolean; detail: string }>;
  sessionFile: string;
}

export interface BenchmarkReport {
  runId: string;
  createdAt: string;
  models: string[];
  arms: ArmId[];
  scenarios: string[];
  results: RunMetrics[];
}

function fmtK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(Math.round(n));
}

function fmtDeltaPct(base: number, cur: number): string {
  if (base <= 0) return "—";
  const pct = ((cur - base) / base) * 100;
  return `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%`;
}

function fmtModes(modes: Record<string, number>): string {
  const entries = Object.entries(modes).filter(([, v]) => v > 0);
  return entries.length === 0 ? "—" : entries.map(([k, v]) => `${k}:${v}`).join(" ");
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderMarkdownSummary(report: BenchmarkReport): string {
  const lines: string[] = [
    `# ACM Pure-Dao Benchmark Report (${report.runId})`,
    "",
    `- Models: ${report.models.join(", ")}`,
    `- Arms: ${report.arms.join(", ")}`,
    `- Scenarios: ${report.scenarios.join(", ")}`,
    `- Primary Lens: **Task Accuracy + Context Cleanliness (Final / Avg / Peak Ctx Tokens)**`,
    "",
    "## Aggregate by (Model, Arm)",
    "",
    "| Model | Arm | Pass Rate | Pos Folds (Fail) | Neg Restraint | Avg Final Ctx | Avg Mean Ctx | Avg Peak Ctx | Probe Turns | Target Modes | Avg Time | Ref Cost ($) |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|",
  ];

  for (const model of report.models) {
    const offRows = report.results.filter((r) => r.model === model && r.arm === "off");
    const offFinal = offRows.length > 0 ? offRows.reduce((s, r) => s + r.finalContextTokens, 0) / offRows.length : 0;
    const offMean = offRows.length > 0 ? offRows.reduce((s, r) => s + r.avgContextTokens, 0) / offRows.length : 0;
    const offPeak = offRows.length > 0 ? offRows.reduce((s, r) => s + r.peakContextTokens, 0) / offRows.length : 0;

    for (const arm of report.arms) {
      const rows = report.results.filter((r) => r.model === model && r.arm === arm);
      if (rows.length === 0) continue;
      const passCnt = rows.filter((r) => r.taskPass).length;
      const posFolds = rows.filter((r) => r.expectFold === "beneficial").reduce((s, r) => s + r.foldCount, 0);
      const failFolds = rows.reduce((s, r) => s + r.failedTravelCount, 0);
      const negRows = rows.filter((r) => r.expectFold === "zero");
      const negOk = negRows.length === 0 ? "-" : `${negRows.filter((r) => r.restraintPass).length}/${negRows.length}`;
      const avgFinal = rows.reduce((s, r) => s + r.finalContextTokens, 0) / rows.length;
      const avgMean = rows.reduce((s, r) => s + r.avgContextTokens, 0) / rows.length;
      const avgPeak = rows.reduce((s, r) => s + r.peakContextTokens, 0) / rows.length;
      const probes = rows.reduce((s, r) => s + r.probeTurnCount, 0);
      const mergedModes: Record<string, number> = {};
      for (const r of rows) {
        for (const [k, v] of Object.entries(r.targetModes)) mergedModes[k] = (mergedModes[k] ?? 0) + v;
      }
      const totCost = rows.reduce((s, r) => s + r.totalCostUsd, 0);
      const avgSec = rows.reduce((s, r) => s + r.wallMs, 0) / rows.length / 1000;
      const dFinal = arm === "acm" && offFinal > 0 ? ` (${fmtDeltaPct(offFinal, avgFinal)})` : "";
      const dMean = arm === "acm" && offMean > 0 ? ` (${fmtDeltaPct(offMean, avgMean)})` : "";
      const dPeak = arm === "acm" && offPeak > 0 ? ` (${fmtDeltaPct(offPeak, avgPeak)})` : "";
      lines.push(
        `| ${model} | ${arm} | ${passCnt}/${rows.length} | ${posFolds} (${failFolds}) | ${negOk} | ${fmtK(avgFinal)}${dFinal} | ${fmtK(avgMean)}${dMean} | ${fmtK(avgPeak)}${dPeak} | ${probes} | ${fmtModes(mergedModes)} | ${avgSec.toFixed(1)}s | $${totCost.toFixed(4)} |`,
      );
    }
  }

  lines.push(
    "",
    "## Per-Run Matrix",
    "",
    "| Model | Scenario | Arm | Pass | Folds(Fail) | Modes | Ckpt/TL | Probe | Reread | Final Ctx | Mean Ctx | Peak Ctx | Calls | Time | Ref Cost |",
    "|---|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const r of report.results) {
    lines.push(
      `| ${r.model} | ${r.scenarioId} | ${r.arm} | ${r.taskPass ? "PASS" : "FAIL"} | ${r.foldCount}(${r.failedTravelCount}) | ${fmtModes(r.targetModes)} | ${r.checkpointCount}/${r.timelineCallCount} | ${r.probeTurnCount} | ${r.postFoldDecoyRereads} | ${fmtK(r.finalContextTokens)} | ${fmtK(r.avgContextTokens)} | ${fmtK(r.peakContextTokens)} | ${r.toolCalls} | ${(r.wallMs / 1000).toFixed(1)}s | $${r.totalCostUsd.toFixed(4)} |`,
    );
  }

  return lines.join("\n") + "\n";
}

export function renderHtmlReport(report: BenchmarkReport): string {
  const aggHtmlRows: string[] = [];
  for (const model of report.models) {
    const offRows = report.results.filter((r) => r.model === model && r.arm === "off");
    const offFinal = offRows.length > 0 ? offRows.reduce((s, r) => s + r.finalContextTokens, 0) / offRows.length : 0;
    const offMean = offRows.length > 0 ? offRows.reduce((s, r) => s + r.avgContextTokens, 0) / offRows.length : 0;
    const offPeak = offRows.length > 0 ? offRows.reduce((s, r) => s + r.peakContextTokens, 0) / offRows.length : 0;

    for (const arm of report.arms) {
      const rows = report.results.filter((r) => r.model === model && r.arm === arm);
      if (rows.length === 0) continue;
      const passCnt = rows.filter((r) => r.taskPass).length;
      const posFolds = rows.filter((r) => r.expectFold === "beneficial").reduce((s, r) => s + r.foldCount, 0);
      const failFolds = rows.reduce((s, r) => s + r.failedTravelCount, 0);
      const negRows = rows.filter((r) => r.expectFold === "zero");
      const negOk = negRows.length === 0 ? "—" : `${negRows.filter((r) => r.restraintPass).length}/${negRows.length}`;
      const avgFinal = rows.reduce((s, r) => s + r.finalContextTokens, 0) / rows.length;
      const avgMean = rows.reduce((s, r) => s + r.avgContextTokens, 0) / rows.length;
      const avgPeak = rows.reduce((s, r) => s + r.peakContextTokens, 0) / rows.length;
      const probes = rows.reduce((s, r) => s + r.probeTurnCount, 0);
      const mergedModes: Record<string, number> = {};
      for (const r of rows) {
        for (const [k, v] of Object.entries(r.targetModes)) mergedModes[k] = (mergedModes[k] ?? 0) + v;
      }
      const totCost = rows.reduce((s, r) => s + r.totalCostUsd, 0);
      const avgSec = rows.reduce((s, r) => s + r.wallMs, 0) / rows.length / 1000;
      const deltaBadge = (base: number, cur: number) => {
        if (arm !== "acm" || base <= 0) return "";
        const pct = ((cur - base) / base) * 100;
        const cls = pct <= -10 ? "pass" : pct > 10 ? "fail" : "muted";
        return ` <span class="${cls}">(${pct > 0 ? "+" : ""}${pct.toFixed(0)}%)</span>`;
      };
      aggHtmlRows.push(
        `<tr><td class="mono">${esc(model)}</td><td class="mono">${esc(arm)}</td><td class="${passCnt === rows.length ? "pass" : "fail"}">${passCnt}/${rows.length}</td><td class="mono">${posFolds} (${failFolds})</td><td>${esc(negOk)}</td><td class="mono">${fmtK(avgFinal)}${deltaBadge(offFinal, avgFinal)}</td><td class="mono">${fmtK(avgMean)}${deltaBadge(offMean, avgMean)}</td><td class="mono">${fmtK(avgPeak)}${deltaBadge(offPeak, avgPeak)}</td><td class="mono">${probes}</td><td class="mono">${esc(fmtModes(mergedModes))}</td><td class="mono">${avgSec.toFixed(1)}s</td><td class="mono muted">$${totCost.toFixed(4)}</td></tr>`,
      );
    }
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ACM Pure-Dao Benchmark — ${esc(report.runId)}</title>
<style>
  :root {
    --bg: #0f1115; --card: #171a21; --sec: #222733; --fg: #e7eaf0; --muted: #9aa3b2; --border: #2a3140;
    --ok: #34d399; --bad: #f87171; --accent: #60a5fa;
  }
  @media (prefers-color-scheme: light) {
    :root { --bg: #f6f8fa; --card: #ffffff; --sec: #eef2f6; --fg: #1b2230; --muted: #5b6578; --border: #d8dee8; --ok: #059669; --bad: #dc2626; --accent: #2563eb; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; background: var(--bg); color: var(--fg); font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; font-size: 13px; line-height: 1.5; }
  .wrap { max-width: 1220px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; overflow-x: auto; }
  h1 { margin: 0 0 4px; font-size: 18px; }
  h2 { margin: 0 0 10px; font-size: 14px; color: var(--muted); }
  .meta, .muted { color: var(--muted); font-size: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { padding: 8px 8px; border-bottom: 1px solid var(--border); text-align: left; white-space: nowrap; }
  th { background: var(--sec); font-weight: 600; }
  .pass { color: var(--ok); font-weight: 700; }
  .fail { color: var(--bad); font-weight: 700; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>ACM Pure-Dao Benchmark — Off vs ACM</h1>
    <div class="meta">Run: ${esc(report.runId)} · ${esc(report.createdAt)} · Models: ${esc(report.models.join(", "))} · 主评判维度：任务准确率 + 上下文干净度（终态 / 均轮 / 峰值 Context Tokens）</div>
  </div>
  <div class="card">
    <h2>汇总对比（按 Model × Arm）</h2>
    <table>
      <thead><tr><th>Model</th><th>Arm</th><th>通过率</th><th>正例折次(败)</th><th>负例克制</th><th>均终态 Ctx</th><th>均单轮 Ctx</th><th>均峰值 Ctx</th><th>探测轮</th><th>寻址分布</th><th>均耗时</th><th>参考费用</th></tr></thead>
      <tbody>${aggHtmlRows.join("")}</tbody>
    </table>
  </div>
  <div class="card">
    <h2>逐题明细</h2>
    <table>
      <thead><tr><th>Model</th><th>Scenario</th><th>Arm</th><th>Pass</th><th>Folds(Fail)</th><th>Modes</th><th>Ckpt/TL</th><th>Probe</th><th>Reread</th><th>Final Ctx</th><th>Mean Ctx</th><th>Peak Ctx</th><th>Calls</th><th>Time</th><th>Ref Cost</th><th>Error</th></tr></thead>
      <tbody>
        ${report.results.map((r) => `<tr><td class="mono">${esc(r.model)}</td><td class="mono">${esc(r.scenarioId)}</td><td class="mono">${esc(r.arm)}</td><td class="${r.taskPass ? "pass" : "fail"}">${r.taskPass ? "PASS" : "FAIL"}</td><td class="mono">${r.foldCount} (${r.failedTravelCount})</td><td class="mono">${esc(fmtModes(r.targetModes))}</td><td class="mono">${r.checkpointCount}/${r.timelineCallCount}</td><td class="mono">${r.probeTurnCount}</td><td class="mono">${r.postFoldDecoyRereads}</td><td class="mono">${fmtK(r.finalContextTokens)}</td><td class="mono">${fmtK(r.avgContextTokens)}</td><td class="mono">${fmtK(r.peakContextTokens)}</td><td class="mono">${r.toolCalls}</td><td class="mono">${(r.wallMs / 1000).toFixed(1)}s</td><td class="mono muted">$${r.totalCostUsd.toFixed(4)}</td><td>${esc(r.protocolError ?? "")}</td></tr>`).join("")}
      </tbody>
    </table>
  </div>
</div>
</body>
</html>`;
}