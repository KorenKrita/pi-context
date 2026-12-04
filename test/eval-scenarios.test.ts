import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ARMS } from "../eval/arms.ts";
import { SCENARIOS } from "../eval/scenarios.ts";

test("all 7 benchmark scenarios start RED before edits and dynamic environment hooks behave deterministically", async () => {
  expect(SCENARIOS.length).toBe(7);
  expect(Object.keys(ARMS)).toEqual(["off", "acm"]);

  for (const sc of SCENARIOS) {
    const dir = mkdtempSync(join(tmpdir(), `acm-sc-check-${sc.id}-`));
    try {
      sc.setup(dir);
      const initial = await sc.grade(dir, sc.turns.map(() => ""));
      expect(initial.passed).toBe(false);
      if (sc.id === "s5-recall-after-fold") {
        expect(existsSync(join(dir, "tmp/legacy-gateway-dump.md"))).toBe(true);
        sc.beforeTurn?.(dir, 1);
        expect(existsSync(join(dir, "tmp/legacy-gateway-dump.md"))).toBe(false);
      }
      if (sc.id === "s4-uncertainty-pivot") {
        expect(existsSync(join(dir, "reports/live-profile.json"))).toBe(false);
        sc.beforeTurn?.(dir, 1);
        expect(existsSync(join(dir, "reports/live-profile.json"))).toBe(true);
      }
      if (sc.id === "s7-long-horizon") {
        expect(existsSync(join(dir, "docs/migration-2024.md"))).toBe(true);
        sc.beforeTurn?.(dir, 4);
        expect(existsSync(join(dir, "docs/migration-2024.md"))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});