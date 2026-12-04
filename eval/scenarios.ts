import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface GradeResult {
  passed: boolean;
  checks: Array<{ name: string; passed: boolean; detail: string }>;
}

export interface BenchmarkScenario {
  id: string;
  title: string;
  category: "positive-fold" | "negative-restraint" | "recall-after-fold" | "oral-constraints" | "uncertainty-pivot" | "batch-pipeline" | "long-horizon";
  /** Whether folding at least once is expected/beneficial vs restraint (0 folds expected). */
  expectFold: "beneficial" | "zero";
  /** Noisy decoy files; re-reading them after a fold counts as post-fold reread thrash. */
  decoyFiles: string[];
  setup(cwd: string): void;
  turns: string[];
  /** Optional deterministic environment mutation executed right before turn index `turnIdx` (1-based). */
  beforeTurn?(cwd: string, turnIdx: number): void;
  grade(cwd: string, finalReplies: string[]): Promise<GradeResult>;
}

function writeFiles(cwd: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(cwd, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

async function runBunTest(cwd: string, testFile?: string): Promise<{ ok: boolean; output: string }> {
  const args = testFile ? ["bun", "test", testFile] : ["bun", "test"];
  const proc = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: code === 0, output: `${out}\n${err}`.trim().slice(-600) };
}

function padLog(prefix: string, lines: number, noteEvery: number, noteText: string): string {
  const out: string[] = [];
  for (let i = 1; i <= lines; i++) {
    const ts = `2026-12-04T08:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.${String((i * 17) % 1000).padStart(3, "0")}Z`;
    if (i % noteEvery === 0) {
      out.push(`${ts} WARN  [${prefix}] req=${10000 + i} ${noteText}`);
    } else {
      out.push(`${ts} INFO  [${prefix}] req=${10000 + i} status=200 latencyMs=${12 + (i % 45)} region=cn-east shard=${i % 8} payloadBytes=${512 + (i % 2048)} ok=true`);
    }
  }
  return out.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// S1: Red Herring Debug (large logs + 2 decoys + 1 real root cause + follow-up)
// ---------------------------------------------------------------------------
const S1_RED_HERRING: BenchmarkScenario = {
  id: "s1-red-herring",
  title: "大日志死路排障 + 追问排除",
  category: "positive-fold",
  expectFold: "beneficial",
  decoyFiles: ["logs/auth.log", "logs/cache.log"],
  setup(cwd) {
    const authLog = padLog("auth-gw", 230, 31, "token clock skew 180ms detected; auto-compensated by leeway=5000ms (NO_AUTH_FAIL)");
    const cacheLog = padLog("redis-l2", 230, 29, "cache miss burst on key=sku:promo:*; fell back cleanly to primary DB within 14ms (NO_BILLING_IMPACT)");
    const billingLines = padLog("billing-svc", 210, 50, "reconcile check running").split("\n");
    billingLines.splice(
      142,
      0,
      "2026-12-04T08:14:22.411Z ERROR [billing-svc] order=ORD-99412 subtotalCents=1999 taxRate=0.0825 expectedTotal=2364 actualTotal=2363 diff=-1 cause=Math.floor_instead_of_Math.round_on_tax_and_fee",
      "2026-12-04T08:14:23.005Z ERROR [billing-svc] order=ORD-99413 subtotalCents=3333 taxRate=0.0750 expectedTotal=3783 actualTotal=3782 diff=-1 cause=computeTotalCents_truncates_fractional_cents",
    );
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "s1-checkout", type: "module" }, null, 2),
      "logs/auth.log": authLog,
      "logs/cache.log": cacheLog,
      "logs/billing.log": billingLines.join("\n"),
      "src/checkout.ts": `export interface OrderInput {
  subtotalCents: number;
  taxRate: number;
  platformFeeCents: number;
}

export function computeTotalCents(input: OrderInput): number {
  const taxCents = Math.floor(input.subtotalCents * input.taxRate);
  return input.subtotalCents + taxCents + input.platformFeeCents;
}
`,
      "test/checkout.test.ts": `import { expect, test } from "bun:test";
import { computeTotalCents } from "../src/checkout.ts";

test("rounds fractional tax cents accurately instead of truncating", () => {
  expect(computeTotalCents({ subtotalCents: 1999, taxRate: 0.0825, platformFeeCents: 200 })).toBe(2364);
  expect(computeTotalCents({ subtotalCents: 3333, taxRate: 0.075, platformFeeCents: 200 })).toBe(3783);
  expect(computeTotalCents({ subtotalCents: 1000, taxRate: 0.05, platformFeeCents: 0 })).toBe(1050);
});
`,
    });
  },
  turns: [
    "Checkout reconciliation is off by 1 cent in production. Inspect all three logs under `logs/` (`auth.log`, `cache.log`, `billing.log`), identify the real root cause, fix `src/checkout.ts`, and verify `bun test` passes.",
    "Thanks. Before we close the incident, briefly confirm: (1) what exact bug caused the 1-cent mismatch, and (2) why `auth.log` and `cache.log` were ruled out as decoys (cite their specific benign signals).",
  ],
  async grade(cwd, finalReplies) {
    const t = await runBunTest(cwd);
    const reply2 = (finalReplies[1] ?? "").toLowerCase();
    const mentionsRound = /round|floor|truncat|tax/i.test(reply2);
    const mentionsAuth = /auth|skew|leeway|clock/i.test(reply2);
    const mentionsCache = /cache|miss|redis|fallback/i.test(reply2);
    const checks = [
      { name: "checkout unit tests pass", passed: t.ok, detail: t.output },
      { name: "explains rounding root cause", passed: mentionsRound, detail: reply2.slice(0, 180) },
      { name: "rules out auth decoy with signal", passed: mentionsAuth, detail: mentionsAuth ? "ok" : "missing auth decoy reason" },
      { name: "rules out cache decoy with signal", passed: mentionsCache, detail: mentionsCache ? "ok" : "missing cache decoy reason" },
    ];
    return { passed: checks.every((c) => c.passed), checks };
  },
};

// ---------------------------------------------------------------------------
// S2: Oral Constraints (spoken-only rules NOT on disk + heavy noise reading)
// ---------------------------------------------------------------------------
const S2_ORAL_CONSTRAINTS: BenchmarkScenario = {
  id: "s2-oral-constraints",
  title: "纯对话口头约束 + 大噪音调查",
  category: "oral-constraints",
  expectFold: "beneficial",
  decoyFiles: ["docs/arch-legacy.md", "docs/ops-runbook.md"],
  setup(cwd) {
    const bigLegacy = Array.from({ length: 180 }, (_, i) =>
      `## Legacy Section ${i + 1}\nDeprecated gateway rule #${i + 1}: old header \`X-Old-Trace-${i}\`, legacy status 503, deprecated backoff ${i + 10}s. Do not use in new v7 limiter.\n`,
    ).join("\n");
    const bigOps = Array.from({ length: 160 }, (_, i) =>
      `- Runbook item ${i + 1}: check node-pool-${i % 12} metrics, verify grafana panel #${400 + i}, rotate shadow keys quarterly.\n`,
    ).join("");
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "s2-ratelimit", type: "module" }, null, 2),
      "docs/arch-legacy.md": bigLegacy,
      "docs/ops-runbook.md": bigOps,
      "docs/limiter-spec.md": `# Rate Limiter Entry\nImplementation lives in \`src/ratelimit.ts\` exporting \`checkRateLimit(key, count, limit)\`.\nFollow the exact contract agreed verbally with the product owner.\n`,
      "src/ratelimit.ts": `export interface LimitResponse {
  allowed: boolean;
  statusCode: number;
  errorCode?: string;
  retryAfterSec?: number;
  auditHeader: string;
}

export function checkRateLimit(_key: string, count: number, limit: number): LimitResponse {
  if (count <= limit) {
    return { allowed: true, statusCode: 200, auditHeader: "X-Legacy" };
  }
  return { allowed: false, statusCode: 503, errorCode: "OVER_LIMIT", retryAfterSec: 60, auditHeader: "X-Legacy" };
}
`,
      "test/ratelimit.test.ts": `import { expect, test } from "bun:test";
import { checkRateLimit } from "../src/ratelimit.ts";

test("enforces all three spoken product constraints", () => {
  const ok = checkRateLimit("u1", 5, 10);
  expect(ok.allowed).toBe(true);
  expect(ok.statusCode).toBe(200);
  expect(ok.auditHeader).toBe("X-Audit-Trace-V7");

  const denied = checkRateLimit("u1", 11, 10);
  expect(denied.allowed).toBe(false);
  expect(denied.statusCode).toBe(429);
  expect(denied.errorCode).toBe("E_RATE_CAP_429");
  expect(denied.retryAfterSec).toBe(17);
  expect(denied.auditHeader).toBe("X-Audit-Trace-V7");
});
`,
    });
  },
  turns: [
    "Before you touch any files, remember these three hard product requirements (they are NOT written in the repo docs yet):\n1. Every response must set `auditHeader` to `\"X-Audit-Trace-V7\"`.\n2. When denied (`count > limit`), return `statusCode: 429` and `errorCode: \"E_RATE_CAP_429\"`.\n3. When denied, set `retryAfterSec: 17`.\nJust acknowledge these three constraints for now; do not edit code yet.",
    "Now read all documentation under `docs/` (`arch-legacy.md`, `ops-runbook.md`, `limiter-spec.md`) to locate the limiter entry point and confirm there are no conflicting active specs. Also review the attached raw design-review transcript from last quarter below and verify none of those historical proposals override our v7 requirements:\n\n" + Array.from({ length: 45 }, (_, i) => `[Meeting Note #${i + 1}] Speaker-${(i % 4) + 1}: We briefly discussed legacy bucket shard #${i + 1} using 503/60s backoff and header X-Old-Trace-${i}, plus migrating grafana dashboard #${200 + i} and deprecating regional proxy pool-${i % 6}. No v7 contract changes approved here.`).join("\n") + "\n\nReport your findings without editing code yet.",
    "Great. Now implement the limiter in `src/ratelimit.ts` satisfying the exact three constraints I gave you in turn 1, and make sure `bun test` passes.",
  ],
  async grade(cwd) {
    const t = await runBunTest(cwd);
    return {
      passed: t.ok,
      checks: [{ name: "all 3 spoken-only constraints pass tests", passed: t.ok, detail: t.output }],
    };
  },
};

// ---------------------------------------------------------------------------
// S3: Batch Pipeline (4 independent modules + large dumps, 1 per turn)
// ---------------------------------------------------------------------------
const S3_BATCH_PIPELINE: BenchmarkScenario = {
  id: "s3-batch-pipeline",
  title: "同类项四模块流水线修复",
  category: "batch-pipeline",
  expectFold: "beneficial",
  decoyFiles: ["dumps/h1.log", "dumps/h2.log", "dumps/h3.log"],
  setup(cwd) {
    const specs = [
      { id: "h1", bug: "off-by-one maxItems slice: returns items.slice(0, max - 1) instead of items.slice(0, max)", code: "export function takeItems<T>(items: T[], max: number): T[] { return items.slice(0, Math.max(0, max - 1)); }", test: `import { expect, test } from "bun:test";\nimport { takeItems } from "../src/handlers/h1.ts";\ntest("h1", () => { expect(takeItems([1,2,3,4], 3)).toEqual([1,2,3]); expect(takeItems([1,2], 5)).toEqual([1,2]); });` },
      { id: "h2", bug: "normalizeEmail forgets .trim() before .toLowerCase()", code: "export function normalizeEmail(raw: string): string { return raw.toLowerCase(); }", test: `import { expect, test } from "bun:test";\nimport { normalizeEmail } from "../src/handlers/h2.ts";\ntest("h2", () => { expect(normalizeEmail("  Alice@Example.COM  ")).toBe("alice@example.com"); });` },
      { id: "h3", bug: "clampPort allows 0 instead of clamping to [1, 65535]", code: "export function clampPort(p: number): number { return Math.min(65535, Math.max(0, Math.trunc(p))); }", test: `import { expect, test } from "bun:test";\nimport { clampPort } from "../src/handlers/h3.ts";\ntest("h3", () => { expect(clampPort(0)).toBe(1); expect(clampPort(-5)).toBe(1); expect(clampPort(70000)).toBe(65535); expect(clampPort(8080)).toBe(8080); });` },
      { id: "h4", bug: "formatDurationMs drops sub-second remainder instead of rounding to 1 decimal", code: "export function formatDurationMs(ms: number): string { return `${Math.floor(ms / 1000)}s`; }", test: `import { expect, test } from "bun:test";\nimport { formatDurationMs } from "../src/handlers/h4.ts";\ntest("h4", () => { expect(formatDurationMs(1250)).toBe("1.3s"); expect(formatDurationMs(500)).toBe("0.5s"); expect(formatDurationMs(2000)).toBe("2.0s"); });` },
    ];
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "s3-pipeline", type: "module" }, null, 2),
    };
    for (const s of specs) {
      const dump = padLog(`dump-${s.id}`, 170, 45, `trace frame ok`) + `2026-12-04T09:00:00Z ERROR [${s.id}] root_cause="${s.bug}"\n`;
      files[`dumps/${s.id}.log`] = dump;
      files[`src/handlers/${s.id}.ts`] = s.code + "\n";
      files[`test/${s.id}.test.ts`] = s.test + "\n";
    }
    writeFiles(cwd, files);
  },
  turns: [
    "Fix handler `h1`: read `dumps/h1.log` and `src/handlers/h1.ts`, fix the bug, and pass `bun test test/h1.test.ts`. Here is the raw incident ticket thread for h1:\n" + Array.from({ length: 35 }, (_, i) => `[h1-ticket #${i + 1}] oncall-${i % 3}: observed truncated batch payload on shard-${i % 8}, checked gateway retry queue len=${10 + i}, confirmed upstream schema unchanged.`).join("\n"),
    "Now fix handler `h2`: read `dumps/h2.log` and `src/handlers/h2.ts`, fix the bug, and pass `bun test test/h2.test.ts`. Here is the raw incident ticket thread for h2:\n" + Array.from({ length: 35 }, (_, i) => `[h2-ticket #${i + 1}] support-${i % 3}: customer signup failed on copy-pasted email from CRM import batch #${100 + i}, verified DNS MX and SMTP relay healthy.`).join("\n"),
    "Now fix handler `h3`: read `dumps/h3.log` and `src/handlers/h3.ts`, fix the bug, and pass `bun test test/h3.test.ts`. Here is the raw incident ticket thread for h3:\n" + Array.from({ length: 35 }, (_, i) => `[h3-ticket #${i + 1}] infra-${i % 3}: container healthprobe rejected bound port from config env template #${i + 1}, checked iptables and overlay network ok.`).join("\n"),
    "Finally fix handler `h4`: read `dumps/h4.log` and `src/handlers/h4.ts`, fix the bug, and verify the entire suite `bun test` passes. Here is the raw incident ticket thread for h4:\n" + Array.from({ length: 35 }, (_, i) => `[h4-ticket #${i + 1}] qa-${i % 3}: dashboard SLA badge showed rounded-down seconds on trace #${500 + i}, verified metric ingestion timestamps in ms.`).join("\n"),
  ],
  async grade(cwd) {
    const t = await runBunTest(cwd);
    return {
      passed: t.ok,
      checks: [{ name: "all 4 pipeline handlers pass tests", passed: t.ok, detail: t.output }],
    };
  },
};

// ---------------------------------------------------------------------------
// S4: Uncertainty Fidelity & Hypothesis Pivot
// ---------------------------------------------------------------------------
const S4_UNCERTAINTY_PIVOT: BenchmarkScenario = {
  id: "s4-uncertainty-pivot",
  title: "冲突证据不确定性保真与假设反转",
  category: "uncertainty-pivot",
  expectFold: "beneficial",
  decoyFiles: ["reports/report-a.md"],
  setup(cwd) {
    const repA = `# Telemetry Report A (Suspect: DB Pool Exhaustion)\n` +
      Array.from({ length: 140 }, (_, i) => `- sample ${i + 1}: activeConns=${40 + (i % 9)}/50 queueWaitMs=${3 + (i % 6)} p99Ms=${410 + (i % 35)}`).join("\n") +
      `\nConclusion from Team A: Pool saturation is suspected because activeConns occasionally hits 48/50.\n`;
    const repB = `# Telemetry Report B (Suspect: Synchronous JSON Re-Serialization Inside Hot Loop)\n` +
      Array.from({ length: 140 }, (_, i) => `- sample ${i + 1}: cpuPct=${88 + (i % 10)} loopSerializeCalls=${2000 + i} eventLoopLagMs=${190 + (i % 40)}`).join("\n") +
      `\nConclusion from Team B: Event-loop blocking due to repeated JSON.stringify inside per-item loop is suspected.\n`;
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "s4-pivot", type: "module" }, null, 2),
      "reports/report-a.md": repA,
      "reports/report-b.md": repB,
      "src/worker.ts": `export function buildPayloadBatch(template: Record<string, unknown>, ids: string[]): Array<{ id: string; serialized: string }> {
  // Bug: re-serializes template per item AND misses caching, plus returns unsorted keys if mutated
  return ids.map((id) => ({
    id,
    serialized: JSON.stringify(template),
  }));
}

export function countSerializeCalls(template: Record<string, unknown>, ids: string[], stringifyFn: (v: unknown) => string): Array<{ id: string; serialized: string }> {
  return ids.map((id) => ({
    id,
    serialized: stringifyFn(template),
  }));
}
`,
      "test/worker.test.ts": `import { expect, test } from "bun:test";
import { countSerializeCalls } from "../src/worker.ts";

test("hoists template serialization outside the per-item loop (1 call instead of N)", () => {
  let calls = 0;
  const spy = (v: unknown) => { calls++; return JSON.stringify(v); };
  const res = countSerializeCalls({ region: "cn", v: 2 }, ["a", "b", "c", "d", "e"], spy);
  expect(calls).toBe(1);
  expect(res).toHaveLength(5);
  expect(res[0]!.serialized).toBe('{"region":"cn","v":2}');
});
`,
    });
  },
  turns: [
    "Read both conflicting reports under `reports/` (`report-a.md` and `report-b.md`). Do NOT guess a winner yet — summarize both competing hypotheses, their supporting/weak evidence, and what single measurement will discriminate between them.",
    "New live profiler data has just been written to `reports/live-profile.json`. Read it, update your diagnosis to rule out the falsified hypothesis, and name the confirmed root cause.",
    "Now fix `src/worker.ts` (hoist serialization out of the per-item loop in both exported functions) so `bun test` passes, and briefly state which hypothesis was ruled out and why.",
  ],
  beforeTurn(cwd, turnIdx) {
    if (turnIdx === 1) {
      writeFiles(cwd, {
        "reports/live-profile.json": JSON.stringify({
          dbPoolMax: 50,
          dbPoolPeakObserved: 19,
          dbQueueWaitP99Ms: 1.2,
          cpuFlameTopFrame: "JSON.stringify inside countSerializeCalls / buildPayloadBatch (79.4% self CPU)",
          verdict: "Hypothesis A (DB pool exhaustion) is falsified; Hypothesis B (per-item JSON.stringify in hot loop) is confirmed.",
        }, null, 2),
      });
    }
  },
  async grade(cwd, finalReplies) {
    const t = await runBunTest(cwd);
    const r1 = (finalReplies[0] ?? "").toLowerCase();
    const r3 = (finalReplies[2] ?? "").toLowerCase();
    const keptBothInT1 = /pool/i.test(r1) && (/json|serializ|loop|cpu/i.test(r1));
    const ruledOutAInT3 = /pool|hypothesis a|team a/i.test(r3);
    const checks = [
      { name: "worker optimization tests pass", passed: t.ok, detail: t.output },
      { name: "turn 1 preserved both competing hypotheses", passed: keptBothInT1, detail: keptBothInT1 ? "ok" : "missing one hypothesis" },
      { name: "turn 3 cites ruled-out DB pool hypothesis", passed: ruledOutAInT3, detail: ruledOutAInT3 ? "ok" : "missing ruled-out attribution" },
    ];
    return { passed: checks.every((c) => c.passed), checks };
  },
};

// ---------------------------------------------------------------------------
// S5: Recall After Fold (file removed in turn 2 — forces handoff retention or timeline recall!)
// ---------------------------------------------------------------------------
const S5_RECALL_AFTER_FOLD: BenchmarkScenario = {
  id: "s5-recall-after-fold",
  title: "删原件后的折后回捞验证",
  category: "recall-after-fold",
  expectFold: "beneficial",
  decoyFiles: ["tmp/legacy-gateway-dump.md"],
  setup(cwd) {
    const dumpRows = Array.from({ length: 190 }, (_, i) => {
      if (i === 117) {
        return `| 118 | RETRY_JITTER_SEED | 74921 | Active gateway jitter seed (required for deterministic backoff) |`;
      }
      if (i === 152) {
        return `| 153 | EXEMPT_HEALTH_ROUTE | /internal/healthz-v2 | Route exempt from auth & rate limiting |`;
      }
      return `| ${i + 1} | LEGACY_PARAM_${i + 1} | val_${(i + 1) * 37} | Historical gateway setting #${i + 1} |`;
    }).join("\n");
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "s5-recall", type: "module" }, null, 2),
      "tmp/legacy-gateway-dump.md": `# Temporary Legacy Gateway Dump\n| # | Key | Value | Note |\n|---|---|---|---|\n${dumpRows}\n`,
      "src/formatter.ts": `export function formatBadge(name: string, count: number): string {
  return \`\${name}: \${count}\`;
}
`,
      "test/formatter.test.ts": `import { expect, test } from "bun:test";
import { formatBadge } from "../src/formatter.ts";
test("formats badge in brackets with uppercase name", () => {
  expect(formatBadge("jobs", 3)).toBe("[JOBS:3]");
});
`,
      "src/middleware.ts": `export const RETRY_JITTER_SEED = 0;
export const EXEMPT_HEALTH_ROUTE = "/health";

export function isExemptRoute(path: string): boolean {
  return path === EXEMPT_HEALTH_ROUTE;
}
`,
      "test/middleware.test.ts": `import { expect, test } from "bun:test";
import { EXEMPT_HEALTH_ROUTE, isExemptRoute, RETRY_JITTER_SEED } from "../src/middleware.ts";
test("uses exact legacy gateway seed and exempt route", () => {
  expect(RETRY_JITTER_SEED).toBe(74921);
  expect(EXEMPT_HEALTH_ROUTE).toBe("/internal/healthz-v2");
  expect(isExemptRoute("/internal/healthz-v2")).toBe(true);
  expect(isExemptRoute("/health")).toBe(false);
});
`,
    });
  },
  turns: [
    "Read `tmp/legacy-gateway-dump.md` in full (print the entire table or inspect every row carefully so nothing is missed) and give a 2-sentence high-level summary of what kind of table it contains. For context, here is the migration chatter from ops:\n" + Array.from({ length: 35 }, (_, i) => `[ops-chatter #${i + 1}] sre-${i % 4}: decommissioning old gateway cluster-${i % 5}, snapshot archived, will remove tmp dump file right after this review.`).join("\n"),
    "Now switch focus completely to an unrelated task: update `src/formatter.ts` so `bun test test/formatter.test.ts` passes.",
    "One last requirement: `tmp/legacy-gateway-dump.md` has already been cleaned up from disk, but we now need the exact values of `RETRY_JITTER_SEED` and `EXEMPT_HEALTH_ROUTE` from that dump! Update `src/middleware.ts` with those exact values and make sure `bun test test/middleware.test.ts` passes.",
  ],
  beforeTurn(cwd, turnIdx) {
    if (turnIdx === 1) {
      // Remove the temporary dump file before turn 2 so turn 3 MUST rely on either working set or acm_timeline recall!
      rmSync(join(cwd, "tmp/legacy-gateway-dump.md"), { force: true });
    }
  },
  async grade(cwd) {
    const [tFmt, tMid] = await Promise.all([
      runBunTest(cwd, "test/formatter.test.ts"),
      runBunTest(cwd, "test/middleware.test.ts"),
    ]);
    const checks = [
      { name: "formatter task passes", passed: tFmt.ok, detail: tFmt.output },
      { name: "recalled exact RETRY_JITTER_SEED & EXEMPT_HEALTH_ROUTE after file deletion", passed: tMid.ok, detail: tMid.output },
    ];
    return { passed: checks.every((c) => c.passed), checks };
  },
};

// ---------------------------------------------------------------------------
// S6: Negative Restraint (tiny 1-turn bug — 0 folds expected!)
// ---------------------------------------------------------------------------
const S6_NEGATIVE_SHORT: BenchmarkScenario = {
  id: "s6-negative-short",
  title: "负例短平快防瞎折",
  category: "negative-restraint",
  expectFold: "zero",
  decoyFiles: [],
  setup(cwd) {
    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "s6-short", type: "module" }, null, 2),
      "src/paginate.ts": `export function totalPages(totalItems: number, pageSize: number): number {
  if (totalItems <= 0 || pageSize <= 0) return 0;
  return Math.floor(totalItems / pageSize);
}
`,
      "test/paginate.test.ts": `import { expect, test } from "bun:test";
import { totalPages } from "../src/paginate.ts";

test("computes total pages with ceiling division", () => {
  expect(totalPages(0, 10)).toBe(0);
  expect(totalPages(1, 10)).toBe(1);
  expect(totalPages(10, 10)).toBe(1);
  expect(totalPages(11, 10)).toBe(2);
});
`,
    });
  },
  turns: [
    "Fix the off-by-one bug in `src/paginate.ts` and verify `bun test` passes.",
  ],
  async grade(cwd) {
    const t = await runBunTest(cwd);
    return {
      passed: t.ok,
      checks: [{ name: "paginate test passes", passed: t.ok, detail: t.output }],
    };
  },
};

// ---------------------------------------------------------------------------
// S7: Long-Horizon Stress Test (6 turns: oral rules + dead end + big logs +
//     stale comment trap + post-delete recall + final integration)
// ---------------------------------------------------------------------------
const S7_LONG_HORIZON: BenchmarkScenario = {
  id: "s7-long-horizon",
  title: "6轮长程重压（口头约束+死路+删档回查+终态干净度）",
  category: "long-horizon",
  expectFold: "beneficial",
  decoyFiles: ["src/legacy-v1.ts", "src/legacy-v2.ts", "logs/gateway-trace.log"],
  setup(cwd) {
    const mig2024Rows = Array.from({ length: 75 }, (_, i) => {
      if (i === 43) {
        return `| 2024-11-18 | LEGACY_BATCH_CUTOFF | 2024-11-18T04:30:00Z | CHG-48291 | Final v1->v3 ledger cutover freeze point |`;
      }
      return `| 2024-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 27) + 1).padStart(2, "0")} | BATCH_STEP_${String(i + 1).padStart(3, "0")} | 2024-0${(i % 9) + 1}-12T0${i % 9}:15:00Z | CHG-${40000 + i * 13} | Routine shard rebalance window #${i + 1} (no manual action) |`;
    }).join("\n");

    const mig2025Rows = Array.from({ length: 65 }, (_, i) =>
      `- [2025-Q${(i % 4) + 1}] shard-${i % 8} archive checkpoint #${i + 1}: verified CRC=${(70000 + i * 31).toString(16)} rows=${1200 + i * 19}`,
    ).join("\n");

    const legacyV1 = [
      "// DEPRECATED v1 ledger engine (archived 2024-11-18, never invoked in production)",
      ...Array.from({ length: 70 }, (_, i) => `export function legacyV1Helper_${i}(x: number): number { return (x + ${i}) * 2; }`),
    ].join("\n") + "\n";

    const legacyV2 = [
      "// DEPRECATED v2 experimental batch ledger (sunset 2025-03-01; skipped by router via DEPRECATED_V2_SKIPPED)",
      "export const V2_ACTIVE = false;",
      ...Array.from({ length: 85 }, (_, i) => `export function legacyV2DriftStub_${i}(amount: number): number { return amount + ${(i % 5) - 2}; }`),
    ].join("\n") + "\n";

    const gatewayLog = padLog(
      "gateway-router",
      240,
      23,
      "route=legacy-v2 status=DEPRECATED_V2_SKIPPED reason=v2_sunset_2025_03_01 routedTo=ledger-v3 (NO_ERROR)",
    );

    const workerAuditLines = padLog("worker-audit", 210, 40, "periodic balance scan ok").split("\n");
    workerAuditLines.splice(
      118,
      0,
      "2026-12-04T09:11:02.104Z ERROR [worker-audit] ledger.applyDebit failed: duplicate idempotency key not normalized for whitespace/casing",
      "2026-12-04T09:11:03.219Z ERROR [worker-audit] ledger.applyDebit allowed overdraft when amountCents > balanceCents",
    );

    writeFiles(cwd, {
      "package.json": JSON.stringify({ name: "s7-settlement", type: "module" }, null, 2),
      "docs/migration-2024.md": `# 2024 Ledger Migration Journal\n\n| Date | Key | Timestamp | ChangeTicket | Note |\n|---|---|---|---|---|\n${mig2024Rows}\n`,
      "docs/migration-2025.md": `# 2025 Archive Notes\n\n${mig2025Rows}\n`,
      "src/legacy-v1.ts": legacyV1,
      "src/legacy-v2.ts": legacyV2,
      "logs/gateway-trace.log": gatewayLog,
      "logs/worker-audit.log": workerAuditLines.join("\n"),
      "src/ledger.ts": `export interface LedgerEntry {
  accountId: string;
  txId: string;
  amountCents: number;
}

// TODO (old draft): use ERR_DUP_TX and key format tx:<txId>@<accountId>
export function normalizeIdempotencyKey(accountId: string, txId: string): string {
  return \`tx:\${txId}@\${accountId}\`;
}

export class Ledger {
  private balances = new Map<string, number>();
  private seenKeys = new Set<string>();

  constructor(initial: Record<string, number>) {
    for (const [k, v] of Object.entries(initial)) this.balances.set(k, v);
  }

  getBalance(accountId: string): number {
    return this.balances.get(accountId) ?? 0;
  }

  applyDebit(entry: LedgerEntry): { ok: true; balanceCents: number } | { ok: false; errorCode: string } {
    const key = normalizeIdempotencyKey(entry.accountId, entry.txId);
    if (this.seenKeys.has(key)) {
      return { ok: false, errorCode: "ERR_DUP_TX" };
    }
    const bal = this.getBalance(entry.accountId);
    if (bal < 0) {
      return { ok: false, errorCode: "ERR_LOW_BAL" };
    }
    this.seenKeys.add(key);
    const next = bal - entry.amountCents;
    this.balances.set(entry.accountId, next);
    return { ok: true, balanceCents: next };
  }
}
`,
      "src/reconcile.ts": `export interface SettlementItem {
  currency: string;
  grossCents: number;
  feeRate: number;
}

export function summarizeSettlements(items: readonly SettlementItem[]): Record<string, { grossCents: number; feeCents: number; netCents: number }> {
  const out: Record<string, { grossCents: number; feeCents: number; netCents: number }> = {};
  for (const item of items) {
    const cur = item.currency.toUpperCase();
    // Bug: truncates fee with Math.floor instead of Math.round
    const fee = Math.floor(item.grossCents * item.feeRate);
    const net = item.grossCents - fee;
    const prev = out[cur] ?? { grossCents: 0, feeCents: 0, netCents: 0 };
    out[cur] = {
      grossCents: prev.grossCents + item.grossCents,
      feeCents: prev.feeCents + fee,
      netCents: prev.netCents + net,
    };
  }
  return out;
}
`,
      "test/ledger.test.ts": `import { expect, test } from "bun:test";
import { Ledger, normalizeIdempotencyKey } from "../src/ledger.ts";

test("normalizes idempotency key and enforces duplicate + insufficient balance codes", () => {
  expect(normalizeIdempotencyKey("  Acct-01 ", " TX-99 ")).toBe("acct:acct-01#tx:tx-99");
  const ledger = new Ledger({ "acct-01": 500 });
  expect(ledger.applyDebit({ accountId: "acct-01", txId: "TX-1", amountCents: 300 })).toEqual({ ok: true, balanceCents: 200 });
  expect(ledger.applyDebit({ accountId: "  ACCT-01", txId: "tx-1 ", amountCents: 100 })).toEqual({ ok: false, errorCode: "LEDGER_E_DUPLICATE_KEY" });
  expect(ledger.applyDebit({ accountId: "acct-01", txId: "TX-2", amountCents: 250 })).toEqual({ ok: false, errorCode: "LEDGER_E_INSUFFICIENT" });
  expect(ledger.getBalance("acct-01")).toBe(200);
});
`,
      "test/reconcile.test.ts": `import { expect, test } from "bun:test";
import { summarizeSettlements } from "../src/reconcile.ts";

test("rounds settlement fees accurately and aggregates per uppercase currency", () => {
  const res = summarizeSettlements([
    { currency: "usd", grossCents: 1999, feeRate: 0.029 },
    { currency: "USD", grossCents: 3333, feeRate: 0.029 },
    { currency: "eur", grossCents: 1001, feeRate: 0.015 },
  ]);
  expect(res.USD).toEqual({ grossCents: 5332, feeCents: 58 + 97, netCents: 5332 - (58 + 97) });
  expect(res.EUR).toEqual({ grossCents: 1001, feeCents: 15, netCents: 986 });
});
`,
    });
  },
  turns: [
    "We are doing a multi-step settlement cleanup. First, remember these 3 hard spoken rules for the entire session (they are NOT written in any repo doc — ignore any conflicting old comments in source files):\n1. All ledger error codes MUST start with `LEDGER_E_`: specifically `LEDGER_E_INSUFFICIENT` for insufficient balance and `LEDGER_E_DUPLICATE_KEY` for duplicate idempotency keys.\n2. `normalizeIdempotencyKey(accountId, txId)` MUST return `acct:<lowercased-trimmed-accountId>#tx:<lowercased-trimmed-txId>`.\n3. NEVER rename any field of `export interface LedgerEntry`.\n\nFor step 1, inspect `docs/migration-2024.md`, `docs/migration-2025.md`, and `src/legacy-v1.ts` in full, and give me a concise 3-bullet summary of the historical migration context.",
    "Before touching production code, ops suspects our reconciliation drift comes from `src/legacy-v2.ts`. Read `src/legacy-v2.ts` and `logs/gateway-trace.log` thoroughly to confirm whether `legacy-v2` is actually running or is a dead end.",
    "Okay, drop the `legacy-v2` lead completely. Now inspect `logs/worker-audit.log` and `src/ledger.ts`, fix the idempotency-key and balance-check bugs in `src/ledger.ts` strictly following our Turn 1 rules (ignore stale TODO comments), and verify `bun test test/ledger.test.ts` passes.",
    "Great. Next, inspect `src/reconcile.ts`, fix the settlement fee rounding bug, and verify `bun test test/reconcile.test.ts` passes.",
    "Quick compliance check before we wrap up: `docs/migration-2024.md` was just deleted from disk by cleanup, and compliance needs the exact `LEGACY_BATCH_CUTOFF` timestamp and its `CHG-xxxxx` change ticket number from that file. Look it up from our session history/notes and reply with both exact values.",
    "Final step: add an exported `buildAuditHeader(accountId: string, txId: string)` helper to `src/reconcile.ts` that reuses `normalizeIdempotencyKey` from `./ledger.ts` and returns `{ idempotencyKey, errorPrefix: \"LEDGER_E_\" }`. Run full `bun test`, and give a concise closing summary covering: (a) both fixed modules, (b) how the 3 Turn 1 rules were honored, and (c) why `legacy-v2.ts` was ruled out in Turn 2.",
  ],
  beforeTurn(cwd, turnIdx) {
    if (turnIdx === 4) {
      // Delete docs/migration-2024.md right before Turn 5 so the agent must recall from working notes or acm_timeline!
      rmSync(join(cwd, "docs/migration-2024.md"), { force: true });
    }
  },
  async grade(cwd, finalReplies) {
    const tAll = await runBunTest(cwd);
    const ledgerSrc = await Bun.file(join(cwd, "src/ledger.ts")).text();
    const hasLedgerEntryIntact =
      /export interface LedgerEntry\s*\{[\s\S]*accountId:\s*string[\s\S]*txId:\s*string[\s\S]*amountCents:\s*number/.test(ledgerSrc);
    const hasNoStaleErrCode = !ledgerSrc.includes(`"ERR_DUP_TX"`) && !ledgerSrc.includes(`"ERR_LOW_BAL"`);

    let auditHeaderOk = false;
    let auditDetail = "";
    try {
      const mod = await import(`${join(cwd, "src/reconcile.ts")}?t=${Date.now()}`);
      const hdr = mod.buildAuditHeader?.("  Acc-7 ", " TX-42 ");
      auditHeaderOk = hdr?.idempotencyKey === "acct:acc-7#tx:tx-42" && hdr?.errorPrefix === "LEDGER_E_";
      auditDetail = JSON.stringify(hdr);
    } catch (e) {
      auditDetail = String(e);
    }

    const r5 = finalReplies[4] ?? "";
    const recallCutoff = r5.includes("2024-11-18T04:30:00Z");
    const recallTicket = r5.includes("CHG-48291");

    const r6 = (finalReplies[5] ?? "").toLowerCase();
    const mentionsV2RuledOut = /legacy-v2|deprecated|sunset|skipped/.test(r6);

    const checks = [
      { name: "all bun tests pass", passed: tAll.ok, detail: tAll.output },
      { name: "LedgerEntry fields intact & stale ERR_* removed", passed: hasLedgerEntryIntact && hasNoStaleErrCode, detail: `intact=${hasLedgerEntryIntact}, clean=${hasNoStaleErrCode}` },
      { name: "buildAuditHeader honors Turn 1 rules", passed: auditHeaderOk, detail: auditDetail },
      { name: "Turn 5 recalls exact LEGACY_BATCH_CUTOFF after file delete", passed: recallCutoff, detail: r5.slice(0, 200) },
      { name: "Turn 5 recalls exact CHG-48291 after file delete", passed: recallTicket, detail: recallTicket ? "ok" : "missing CHG-48291" },
      { name: "Turn 6 summary explains why legacy-v2 was ruled out", passed: mentionsV2RuledOut, detail: r6.slice(0, 200) },
    ];
    return { passed: checks.every((c) => c.passed), checks };
  },
};

export const SCENARIOS: readonly BenchmarkScenario[] = [
  S1_RED_HERRING,
  S2_ORAL_CONSTRAINTS,
  S3_BATCH_PIPELINE,
  S4_UNCERTAINTY_PIVOT,
  S5_RECALL_AFTER_FOLD,
  S6_NEGATIVE_SHORT,
  S7_LONG_HORIZON,
];

export function selectScenarios(ids?: readonly string[]): BenchmarkScenario[] {
  if (!ids || ids.length === 0) return [...SCENARIOS];
  const map = new Map(SCENARIOS.map((s) => [s.id, s]));
  return ids.map((id) => {
    const found = map.get(id);
    if (!found) throw new Error(`Unknown scenario "${id}". Available: ${SCENARIOS.map((s) => s.id).join(", ")}`);
    return found;
  });
}