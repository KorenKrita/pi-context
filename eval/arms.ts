import { homedir } from "node:os";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { ModelRuntime, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createPiCodemodeExtension } from "../../pi-codemode/src/index.ts";
import { ACM_CODEMODE_TOOL_ADAPTERS, createIdealAcmExtension } from "../src/ideal.ts";

export type ArmId = "off" | "acm";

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
  acm: {
    id: "acm",
    label: "ACM (Pure Dao Ultimate)",
    description:
      "Pure Dao guidance prioritizing context cleanliness, zero gauge, free-form summary, zero-lookup targeting (\"turn\", \"root\", active-path quote), and direct codemode globals.",
    createExtensions: () => [createIdealAcmExtension(), makeCodemodeFactory(true)],
  },
};

export function selectArms(ids?: readonly string[]): ArmDefinition[] {
  const keys = ids && ids.length > 0 ? ids : ["off", "acm"];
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