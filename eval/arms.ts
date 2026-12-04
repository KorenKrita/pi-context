import { homedir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { ModelRuntime, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createPiCodemodeExtension } from "../../pi-codemode/src/index.ts";
import registerLegacyAcmExtension from "../src/index.ts";
import {
  ACM_CODEMODE_TOOL_ADAPTERS,
  createDaoStructuredAcmExtension,
  createIdealAcmExtension,
} from "../src/ideal.ts";

export type ArmId = "off" | "ideal-dao" | "dao-structured" | "legacy-full";

export interface ArmDefinition {
  id: ArmId;
  label: string;
  description: string;
  createExtensions(): ExtensionFactory[];
}

function makeCodemodeFactory(withAcmAdapters: boolean): ExtensionFactory {
  return createPiCodemodeExtension({
    settings: {
      codemode: {
        snapshots: "off",
        ...(withAcmAdapters ? { toolAdapters: [...ACM_CODEMODE_TOOL_ADAPTERS] } : {}),
      },
    },
  }) as unknown as ExtensionFactory;
}

export const ARMS: Record<ArmId, ArmDefinition> = {
  off: {
    id: "off",
    label: "Off (Codemode Baseline)",
    description: "No ACM extension; pure pi-codemode execution plane.",
    createExtensions: () => [makeCodemodeFactory(false)],
  },
  "ideal-dao": {
    id: "ideal-dao",
    label: "Ideal Dao (Zero Gauge + Freeform)",
    description: "PR #15 pure Dao guidance, zero tool_result gauge, free-form summary acm_travel, full engineering safety.",
    createExtensions: () => [createIdealAcmExtension(), makeCodemodeFactory(true)],
  },
  "dao-structured": {
    id: "dao-structured",
    label: "Dao + Lightweight 3+4 Handoff",
    description: "PR #15 pure Dao guidance, zero gauge, Fable PR #21 lightweight structured handoff (goal/state/next + 4 optional).",
    createExtensions: () => [createDaoStructuredAcmExtension(), makeCodemodeFactory(true)],
  },
  "legacy-full": {
    id: "legacy-full",
    label: "Legacy 9/23 Full (9KB CORE + Gauge + 7-Slot)",
    description: "Full 2026-09-23 pi-context: 9KB CORE, dual-needle gauge on every tool result, strict 7-slot schema.",
    createExtensions: () => [registerLegacyAcmExtension, makeCodemodeFactory(true)],
  },
};

export function selectArms(ids?: readonly string[]): ArmDefinition[] {
  const keys = ids && ids.length > 0 ? ids : ["off", "ideal-dao", "dao-structured", "legacy-full"];
  return keys.map((k) => {
    const found = ARMS[k as ArmId];
    if (!found) throw new Error(`Unknown arm "${k}". Available: ${Object.keys(ARMS).join(", ")}`);
    return found;
  });
}

export async function loadConfiguredModel(modelSpec: string, agentDir = join(homedir(), ".pi/agent")): Promise<{
  modelRuntime: ModelRuntime;
  model: Model<any>;
}> {
  const slash = modelSpec.indexOf("/");
  if (slash <= 0 || slash === modelSpec.length - 1) {
    throw new Error(`Model spec must be "provider/modelId", got "${modelSpec}"`);
  }
  const provider = modelSpec.slice(0, slash);
  const modelId = modelSpec.slice(slash + 1);
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
  });
  const model = modelRuntime.getModel(provider, modelId);
  if (!model) {
    throw new Error(`Model "${modelSpec}" not found in ${join(agentDir, "models.json")}`);
  }
  return { modelRuntime, model };
}