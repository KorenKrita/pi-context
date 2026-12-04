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
  postFoldDecoyRereads: number;
  peakContextTokens: number;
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

function fmtNum(n: number): string {
  return n.toLocaleString("en-US");
}

function fmtK(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n);
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderMarkdownSummary(report: BenchmarkReport): string {
  const lines: string[] = [
    `# ACM Standardized Benchmark Report (${report.runId})`,
    "",
    `- Models: ${report.models.join(", ")}`,
    `- Arms: ${report.arms.join(", ")}`,
    `- Scenarios: ${report.scenarios.join(", ")}`,
    "",
    "## Per-Run Matrix",
    "",
    "| Model | Arm | Scenario | Pass | Restraint | Folds (Fail) | Ckpt / TL | Decoy Reread | Peak Ctx | Total Prompt (In+CR+CW) | Cost ($) | Calls | Time |",
    "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];
  for (const r of report.results) {
    const totPrompt = r.totalInputTokens + r.totalCacheReadTokens + r.totalCacheWriteTokens;
    lines.push(
      `| ${r.model} | ${r.arm} | ${r.scenarioId} | ${r.taskPass ? "PASS" : "FAIL"} | ${r.expectFold === "zero" ? (r.restraintPass ? "OK(0)" : "OVERFOLD") : "-"} | ${r.foldCount} (${r.failedTravelCount}) | ${r.checkpointCount}/${r.timelineCallCount} | ${r.postFoldDecoyRereads} | ${fmtK(r.peakContextTokens)} | ${fmtK(totPrompt)} | $${r.totalCostUsd.toFixed(4)} | ${r.toolCalls} | ${(r.wallMs / 1000).toFixed(1)}s |`,
    );
  }

  lines.push("", "## Aggregate by (Model, Arm)", "", "| Model | Arm | Pass Rate | Positive Folds | Neg Restraint | Avg Peak Ctx | Total Prompt Tokens | Total Cost ($) | Avg Time |", "|---|---|---:|---:|---:|---:|---:|---:|---:|");
  for (const model of report.models) {
    for (const arm of report.arms) {
      const rows = report.results.filter((r) => r.model === model && r.arm === arm);
      if (rows.length === 0) continue;
      const passCnt = rows.filter((r) => r.taskPass).length;
      const posFolds = rows.filter((r) => r.expectFold === "beneficial").reduce((s, r) => s + r.foldCount, 0);
      const negRows = rows.filter((r) => r.expectFold === "zero");
      const negOk = negRows.length === 0 ? "-" : `${negRows.filter((r) => r.restraintPass).length}/${negRows.length}`;
      const avgPeak = Math.round(rows.reduce((s, r) => s + r.peakContextTokens, 0) / rows.length);
      const totPrompt = rows.reduce((s, r) => s + r.totalInputTokens + r.totalCacheReadTokens + r.totalCacheWriteTokens, 0);
      const totCost = rows.reduce((s, r) => s + r.totalCostUsd, 0);
      const avgMs = rows.reduce((s, r) => s + r.wallMs, 0) / rows.length;
      lines.push(
        `| ${model} | ${arm} | ${passCnt}/${rows.length} | ${posFolds} | ${negOk} | ${fmtK(avgPeak)} | ${fmtK(totPrompt)} | $${totCost.toFixed(4)} | ${(avgMs / 1000).toFixed(1)}s |`,
      );
    }
  }
  return lines.join("\n") + "\n";
}

export function renderHtmlReport(report: BenchmarkReport): string {
  const aggRows: Array<{
    model: string;
    arm: ArmId;
    passRate: string;
    posFolds: number;
    negOk: string;
    avgPeak: number;
    totPrompt: number;
    totCost: number;
    avgSec: number;
  }> = [];
  for (const model of report.models) {
    for (const arm of report.arms) {
      const rows = report.results.filter((r) => r.model === model && r.arm === arm);
      if (rows.length === 0) continue;
      const passCnt = rows.filter((r) => r.taskPass).length;
      const posFolds = rows.filter((r) => r.expectFold === "beneficial").reduce((s, r) => s + r.foldCount, 0);
      const negRows = rows.filter((r) => r.expectFold === "zero");
      aggRows.push({
        model,
        arm,
        passRate: `${passCnt}/${rows.length}`,
        posFolds,
        negOk: negRows.length === 0 ? "—" : `${negRows.filter((r) => r.restraintPass).length}/${negRows.length}`,
        avgPeak: Math.round(rows.reduce((s, r) => s + r.peakContextTokens, 0) / rows.length),
        totPrompt: rows.reduce((s, r) => s + r.totalInputTokens + r.totalCacheReadTokens + r.totalCacheWriteTokens, 0),
        totCost: rows.reduce((s, r) => s + r.totalCostUsd, 0),
        avgSec: rows.reduce((s, r) => s + r.wallMs, 0) / rows.length / 1000,
      });
    }
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ACM Benchmark — ${esc(report.runId)}</title>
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
  .wrap { max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; overflow-x: auto; }
  h1 { margin: 0 0 4px; font-size: 18px; }
  h2 { margin: 0 0 10px; font-size: 14px; color: var(--muted); }
  .meta { color: var(--muted); font-size: 12px; }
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
    <h1>ACM Standardized Benchmark</h1>
    <div class="meta">Run: ${esc(report.runId)} · ${esc(report.createdAt)} · Models: ${esc(report.models.join(", "))} · Arms: ${esc(report.arms.join(", "))}</div>
  </div>
  <div class="card">
    <h2>汇总对比（按 Model × Arm）</h2>
    <table>
      <thead><tr><th>Model</th><th>Arm</th><th>任务通过</th><th>正例折次</th><th>负例克制</th><th>均峰值 Ctx</th><th>累计输入 Tokens</th><th>费用 ($)</th><th>均耗时</th></tr></thead>
      <tbody>
        ${aggRows.map((a) => `<tr><td class="mono">${esc(a.model)}</td><td class="mono">${esc(a.arm)}</td><td>${esc(a.passRate)}</td><td class="mono">${a.posFolds}</td><td>${esc(a.negOk)}</td><td class="mono">${fmtK(a.avgPeak)}</td><td class="mono">${fmtNum(a.totPrompt)}</td><td class="mono">$${a.totCost.toFixed(4)}</td><td class="mono">${a.avgSec.toFixed(1)}s</td></tr>`).join("")}
      </tbody>
    </table>
  </div>
  <div class="card">
    <h2>逐题明细</h2>
    <table>
      <thead><tr><th>Model</th><th>Arm</th><th>Scenario</th><th>Pass</th><th>Folds(Fail)</th><th>Ckpt/TL</th><th>Reread</th><th>Peak Ctx</th><th>Prompt Tok</th><th>Cost</th><th>Calls</th><th>Time</th><th>Error</th></tr></thead>
      <tbody>
        ${report.results.map((r) => {
          const totPrompt = r.totalInputTokens + r.totalCacheReadTokens + r.totalCacheWriteTokens;
          return `<tr><td class="mono">${esc(r.model)}</td><td class="mono">${esc(r.arm)}</td><td class="mono">${esc(r.scenarioId)}</td><td class="${r.taskPass ? "pass" : "fail"}">${r.taskPass ? "PASS" : "FAIL"}</td><td class="mono">${r.foldCount} (${r.failedTravelCount})</td><td class="mono">${r.checkpointCount}/${r.timelineCallCount}</td><td class="mono">${r.postFoldDecoyRereads}</td><td class="mono">${fmtK(r.peakContextTokens)}</td><td class="mono">${fmtK(totPrompt)}</td><td class="mono">$${r.totalCostUsd.toFixed(4)}</td><td class="mono">${r.toolCalls}</td><td class="mono">${(r.wallMs / 1000).toFixed(1)}s</td><td>${esc(r.protocolError ?? "")}</td></tr>`;
        }).join("")}
      </tbody>
    </table>
  </div>
</div>
</body>
</html>`;
}