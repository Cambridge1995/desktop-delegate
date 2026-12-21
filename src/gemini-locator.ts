import fs from "node:fs";
import path from "node:path";

export interface GeminiExecutableInfo {
  executablePath: string;
  version: string;
  source: "env_override" | "localappdata_scan";
}

/**
 * Parse a semantic version string (e.g. "1.29.2" or "app-1.29.2") into numeric segments.
 */
export function parseSemverSegments(input: string): number[] {
  const cleaned = input.replace(/^app-/i, "").trim();
  if (!/^\d+(\.\d+)*$/.test(cleaned)) {
    return [];
  }
  return cleaned.split(".").map((n) => Number.parseInt(n, 10));
}

/**
 * Compare two version strings descending (b before a if b > a).
 */
export function compareVersionsDesc(a: string, b: string): number {
  const segA = parseSemverSegments(a);
  const segB = parseSemverSegments(b);
  const len = Math.max(segA.length, segB.length);
  for (let i = 0; i < len; i++) {
    const va = segA[i] ?? 0;
    const vb = segB[i] ?? 0;
    if (va !== vb) return vb - va;
  }
  return b.localeCompare(a);
}

/**
 * Dynamically locate the latest official Gemini.exe without hardcoded drive letters or versions.
 */
export function locateGeminiExecutable(options?: {
  env?: NodeJS.ProcessEnv;
  fsModule?: Pick<typeof fs, "existsSync" | "readdirSync" | "statSync">;
}): GeminiExecutableInfo | null {
  const env = options?.env ?? process.env;
  const f = options?.fsModule ?? fs;

  const override = env.GEMINIDOCK_GEMINI_EXE?.trim();
  if (override) {
    const resolved = path.resolve(override);
    if (f.existsSync(resolved)) {
      const parentDir = path.basename(path.dirname(resolved));
      const ver = parentDir.replace(/^app-/i, "");
      return {
        executablePath: resolved,
        version: ver || "override",
        source: "env_override",
      };
    }
    return null;
  }

  const localAppData = env.LOCALAPPDATA?.trim();
  if (!localAppData) return null;

  const geminiBase = path.join(localAppData, "Google", "Gemini");
  if (!f.existsSync(geminiBase)) return null;

  const entries = f.readdirSync(geminiBase);
  const candidates: Array<{ dirName: string; version: string; exePath: string }> = [];

  for (const name of entries) {
    if (!/^app-\d+(\.\d+)*$/i.test(name)) continue;
    const fullDir = path.join(geminiBase, name);
    try {
      if (!f.statSync(fullDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const exePath = path.join(fullDir, "Gemini.exe");
    if (f.existsSync(exePath)) {
      candidates.push({
        dirName: name,
        version: name.replace(/^app-/i, ""),
        exePath,
      });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareVersionsDesc(a.version, b.version));
  const best = candidates[0];
  return {
    executablePath: best.exePath,
    version: best.version,
    source: "localappdata_scan",
  };
}
