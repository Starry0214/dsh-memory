import fs from "node:fs";
import path from "node:path";
import { topicDbRegistrySlice, TOPICDB_REGISTRY_MAX_CHARS } from "./search.mjs";

const GLOBAL_BUDGET = 3000;
const INDEX_BUDGET = 2000;

function readTextSafe(filePath, maxChars) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return "";
    const raw = fs.readFileSync(filePath, "utf8").trim();
    if (!raw) return "";
    if (maxChars && raw.length > maxChars) {
      return raw.slice(0, maxChars) + "\n…[已按注入预算截断]";
    }
    return raw;
  } catch {
    return "";
  }
}

/**
 * Assemble the bootstrap context (global.md + index.md + recent topic registry slice).
 * Works in both local mode (reads from memoryRoot) and cloud mode (reads from stableBundle).
 */
export function buildBootstrapPayload({
  store,
  memoryRoot = "",
  stableBundle = null,
  maxRegistryChars = TOPICDB_REGISTRY_MAX_CHARS,
  registryLimit = 12,
  includeRegistry = true,
} = {}) {
  let globalMd = "";
  let indexMd = "";

  if (stableBundle && typeof stableBundle === "object") {
    globalMd = String(stableBundle.globalMd || "").trim().slice(0, GLOBAL_BUDGET);
    indexMd = String(stableBundle.indexMd || "").trim().slice(0, INDEX_BUDGET);
  } else if (memoryRoot) {
    globalMd = readTextSafe(path.join(memoryRoot, "global.md"), GLOBAL_BUDGET);
    indexMd = readTextSafe(path.join(memoryRoot, "index.md"), INDEX_BUDGET);
  }

  let registryText = "";
  if (includeRegistry && store) {
    try {
      registryText = topicDbRegistrySlice(store, {
        maxChars: maxRegistryChars,
        limit: registryLimit,
      });
    } catch {
      registryText = "";
    }
  }

  const sections = [];
  if (globalMd) sections.push(`【全局稳定记忆（global.md）】\n${globalMd}`);
  if (indexMd) sections.push(`【记忆索引（index.md）】\n${indexMd}`);
  if (registryText) sections.push(`【主题注册表切片】\n${registryText}`);

  const text = sections.length
    ? sections.join("\n\n")
    : "（当前记忆库暂无稳定层内容或主题注册表）";

  return {
    ok: true,
    hasGlobal: Boolean(globalMd),
    hasIndex: Boolean(indexMd),
    hasRegistry: Boolean(registryText),
    globalMd,
    indexMd,
    registryText,
    text,
  };
}
