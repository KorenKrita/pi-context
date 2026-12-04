#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { loadConfiguredModel, selectArms, type ArmDefinition } from "./arms.ts";
import { renderHtmlReport, renderMarkdownSummary, type BenchmarkReport, type RunMetrics } from "./report.ts";
import { selectScenarios, type BenchmarkScenario } from "./scenarios.ts";

function parseArgs(argv: string[]) {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const split = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  return {
    models: split(get("--models")) ?? ["local-openai/gemini-4-neon"],
    arms: split(get("--arms")),
    scenarios: split(get("--scenarios")),
    thinking: (get("--thinking") ?? "medium") as ThinkingLevel,
    concurrency: Math.max(1, Number(get("--concurrency") ?? 2)),
    outDir: get("--out-dir"),
    keepWorkspaces: argv.includes("--keep-workspaces"),
  };
}

function extractAssistantText(entry: SessionEntry): string {
  if (entry.type !== "message" || entry.message.role !== "assistant") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is { type: "text"; text: string } => Boolean(b && typeof b === "object" && (b as { type?: unknown }).type === "text" && typeof (b as { text?: unknown }).text === "string"))
    .map((b) => b.text)
    .join("\n")
    .trim();
}

function analyzeEntries(entries: readonly SessionEntry[], decoyFiles: readonly string[]) {
  let foldCount = 0;
  let failedTravelCount = 0;
  let checkpointCount = 0;
  let timelineCallCount = 0;
  let timelineSearchCount = 0;
  let probeTurnCount = 0;
  let postFoldDecoyRereads = 0;
  let peakContextTokens = 0;
  let finalContextTokens = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  let assistantTurns = 0;
  let toolCalls = 0;
  let seenFold = false;
  const decoysReadBeforeFold = new Set<string>();
  const ctxSamples: number[] = [];
  const targetModes: Record<string, number> = {};

  for (const e of entries) {
    if (e.type === "branch_summary") {
      const d = e.details as Record<string, unknown> | undefined;
      if (d?.kind === "acm_travel") {
        foldCount++;
        seenFold = true;
        const baseMode = typeof d.targetMode === "string" ? d.targetMode : "unknown";
        const mode = d.deferredFold === true ? `after:${baseMode}` : baseMode;
        targetModes[mode] = (targetModes[mode] ?? 0) + 1;
      }
      continue;
    }
    if (e.type !== "message") continue;
    const msg = e.message;
    if (msg.role === "assistant") {
      assistantTurns++;
      const u = (msg as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; totalTokens?: number; cost?: { total?: number } } }).usage;
      if (u) {
        const inp = u.input ?? 0;
        const cr = u.cacheRead ?? 0;
        const cw = u.cacheWrite ?? 0;
        const out = u.output ?? 0;
        totalInputTokens += inp;
        totalCacheReadTokens += cr;
        totalCacheWriteTokens += cw;
        totalOutputTokens += out;
        totalCostUsd += u.cost?.total ?? 0;
        const ctxTok = inp + cr + cw;
        if (ctxTok > 0) {
          ctxSamples.push(ctxTok);
          finalContextTokens = ctxTok;
          if (ctxTok > peakContextTokens) peakContextTokens = ctxTok;
        }
      }
      if (Array.isArray(msg.content)) {
        for (const p of msg.content) {
          if (!p || typeof p !== "object" || (p as { type?: unknown }).type !== "toolCall") continue;
          toolCalls++;
          const tc = p as { name?: string; arguments?: Record<string, unknown> };
          const code = typeof tc.arguments?.code === "string" ? tc.arguments.code : "";
          const name = tc.name ?? "";
          if (name === "acm_checkpoint" || /\bacm_checkpoint\s*\(/.test(code)) checkpointCount++;
          if (name === "acm_timeline" || /\bacm_timeline\s*\(/.test(code)) {
            timelineCallCount++;
            if (code.includes("search") || tc.arguments?.view === "search") timelineSearchCount++;
          }
          if (/\btypeof\s+(acm_travel|acm_timeline|acm_checkpoint|tools\.acm_)/.test(code)) {
            probeTurnCount++;
          }
          if (decoyFiles.length > 0 && code && /\b(read|read\.lines)\s*\(/.test(code)) {
            for (const df of decoyFiles) {
              if (!code.includes(df)) continue;
              if (!seenFold) decoysReadBeforeFold.add(df);
              else if (decoysReadBeforeFold.has(df)) postFoldDecoyRereads++;
            }
          }
        }
      }
    } else if (msg.role === "toolResult") {
      const txt = Array.isArray(msg.content)
        ? msg.content.map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text?: unknown }).text ?? "") : "")).join("\n")
        : "";
      if ((msg.toolName === "acm_travel" || txt.includes("acm_travel")) && (msg.isError || /\bError:.*travel|not found|ambiguous_target|invalid_arguments/i.test(txt))) {
        failedTravelCount++;
      }
    }
  }

  const avgContextTokens = ctxSamples.length > 0
    ? Math.round(ctxSamples.reduce((a, b) => a + b, 0) / ctxSamples.length)
    : 0;

  return {
    foldCount,
    failedTravelCount,
    checkpointCount,
    timelineCallCount,
    timelineSearchCount,
    probeTurnCount,
    targetModes,
    postFoldDecoyRereads,
    peakContextTokens,
    avgContextTokens,
    finalContextTokens,
    totalInputTokens,
    totalCacheReadTokens,
    totalCacheWriteTokens,
    totalOutputTokens,
    totalCostUsd,
    assistantTurns,
    toolCalls,
  };
}

async function runSingle(opts: {
  modelSpec: string;
  arm: ArmDefinition;
  scenario: BenchmarkScenario;
  thinking: ThinkingLevel;
  sessionsDir: string;
  keepWorkspaces: boolean;
}): Promise<RunMetrics> {
  const cwd = mkdtempSync(join(tmpdir(), `acm-bench-${opts.scenario.id}-${opts.arm.id}-`));
  const isolatedAgentDir = join(cwd, ".agent");
  mkdirSync(isolatedAgentDir, { recursive: true });
  opts.scenario.setup(cwd);

  const safeModel = opts.modelSpec.replace(/[^A-Za-z0-9._-]+/g, "_");
  const sessionFile = join(opts.sessionsDir, `${safeModel}__${opts.arm.id}__${opts.scenario.id}.jsonl`);
  const t0 = performance.now();
  let protocolError: string | null = null;
  const finalReplies: string[] = [];

  const { modelRuntime, model } = await loadConfiguredModel(opts.modelSpec);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: isolatedAgentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    extensionFactories: opts.arm.createExtensions(),
  });
  await resourceLoader.reload();

  const sessionManager = SessionManager.open(sessionFile, cwd);
  const { session } = await createAgentSession({
    cwd,
    agentDir: isolatedAgentDir,
    model,
    thinkingLevel: opts.thinking,
    modelRuntime,
    resourceLoader,
    sessionManager,
    settingsManager,
  });

  try {
    for (let i = 0; i < opts.scenario.turns.length; i++) {
      opts.scenario.beforeTurn?.(cwd, i);
      await session.prompt(opts.scenario.turns[i]!);
      await session.waitForIdle();
      const branch = session.sessionManager.getBranch();
      let lastReply = "";
      for (let j = branch.length - 1; j >= 0; j--) {
        const txt = extractAssistantText(branch[j]!);
        if (txt) { lastReply = txt; break; }
      }
      finalReplies.push(lastReply);
    }
  } catch (err) {
    protocolError = err instanceof Error ? err.message : String(err);
  } finally {
    session.dispose();
  }

  const wallMs = performance.now() - t0;
  const stats = analyzeEntries(sessionManager.getEntries(), opts.scenario.decoyFiles);
  const graded = await opts.scenario.grade(cwd, finalReplies);

  if (!opts.keepWorkspaces) {
    rmSync(cwd, { recursive: true, force: true });
  }

  return {
    model: opts.modelSpec,
    arm: opts.arm.id,
    scenarioId: opts.scenario.id,
    scenarioTitle: opts.scenario.title,
    expectFold: opts.scenario.expectFold,
    taskPass: graded.passed && protocolError === null,
    restraintPass: opts.scenario.expectFold === "zero" ? stats.foldCount === 0 : true,
    ...stats,
    wallMs,
    protocolError,
    checks: graded.checks,
    sessionFile,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const arms = selectArms(args.arms);
  const scenarios = selectScenarios(args.scenarios);
  const runId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = args.outDir ?? join(import.meta.dir, "results", runId);
  const sessionsDir = join(outDir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });

  const jobs: Array<{ modelSpec: string; arm: ArmDefinition; scenario: BenchmarkScenario }> = [];
  for (const scenario of scenarios) {
    for (const arm of arms) {
      for (const modelSpec of args.models) {
        jobs.push({ modelSpec, arm, scenario });
      }
    }
  }

  console.log(`Starting ACM Benchmark ${runId}: ${jobs.length} runs (concurrency=${args.concurrency}, thinking=${args.thinking})`);
  const results: RunMetrics[] = new Array(jobs.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(args.concurrency, jobs.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= jobs.length) break;
      const job = jobs[idx]!;
      console.log(`[${idx + 1}/${jobs.length}] ${job.modelSpec} | ${job.arm.id} | ${job.scenario.id} ...`);
      const m = await runSingle({
        ...job,
        thinking: args.thinking,
        sessionsDir,
        keepWorkspaces: args.keepWorkspaces,
      });
      results[idx] = m;
      const modesStr = Object.entries(m.targetModes).map(([k, v]) => `${k}:${v}`).join(",") || "-";
      console.log(
        `  -> ${m.taskPass ? "PASS" : "FAIL"} | folds=${m.foldCount}(fail=${m.failedTravelCount} ${modesStr}) probe=${m.probeTurnCount} final=${Math.round(m.finalContextTokens / 1000)}K mean=${Math.round(m.avgContextTokens / 1000)}K peak=${Math.round(m.peakContextTokens / 1000)}K time=${(m.wallMs / 1000).toFixed(1)}s${m.protocolError ? ` ERR=${m.protocolError.slice(0, 80)}` : ""}`,
      );
    }
  });
  await Promise.all(workers);

  const report: BenchmarkReport = {
    runId,
    createdAt: new Date().toISOString(),
    models: args.models,
    arms: arms.map((a) => a.id),
    scenarios: scenarios.map((s) => s.id),
    results,
  };
  writeFileSync(join(outDir, "results.json"), JSON.stringify(report, null, 2), "utf8");
  const md = renderMarkdownSummary(report);
  writeFileSync(join(outDir, "summary.md"), md, "utf8");
  writeFileSync(join(outDir, "report.html"), renderHtmlReport(report), "utf8");

  console.log("\n" + md);
  console.log(`Saved JSON/Markdown/HTML report to: ${outDir}`);
}

if (import.meta.main) {
  await main();
  process.exit(0);
}