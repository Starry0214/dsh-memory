import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Resolve the single-source @dsh-memory/core src directory:
 * 1) MEMORY_CORE_DIR env override
 * 2) Deployed bundle copy: <plugin>/vendor/memory-core/src
 * 3) Workspace monorepo sibling: ../../memory-core/src (monorepo: packages/agy-plugin + packages/memory-core)
 */
export function resolveMemoryCoreSrc() {
  const candidates = [
    process.env.MEMORY_CORE_DIR ? path.join(process.env.MEMORY_CORE_DIR, "src") : "",
    process.env.MEMORY_CORE_DIR || "",
    path.resolve(__dirname, "..", "vendor", "memory-core", "src"),
    path.resolve(__dirname, "..", "..", "memory-core", "src"),
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.mjs"))) {
      return dir;
    }
  }
  throw new Error(`@dsh-memory/core not found (checked: ${candidates.join(", ")})`);
}

export async function importCoreModule(relFile) {
  const srcDir = resolveMemoryCoreSrc();
  return import(pathToFileURL(path.join(srcDir, relFile)).href);
}
