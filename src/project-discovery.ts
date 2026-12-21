import fs from "node:fs";
import path from "node:path";

export interface ProjectConfig {
  version: number;
  name: string;
  mount_path: string;
  handoff_dir?: string;
  mode?: "task";
  model?: string;
  notes?: string;
}

export interface DiscoveredProject {
  projectRoot: string;
  configPath: string | null;
  configFound: boolean;
  name: string;
  resolvedMountPath: string;
  resolvedHandoffDir: string;
  model: string;
  notes?: string;
}

const SENSITIVE_SYSTEM_DIRS = [
  "windows",
  "program files",
  "program files (x86)",
  "programdata",
  "system volume information",
  "$recycle.bin",
];

/**
 * Validate that a directory path is a safe local folder (no UNC paths, no drive roots, no OS system folders).
 */
export function validateSafeLocalDirectory(dirPath: string): { valid: boolean; reason?: string; normalized?: string } {
  if (!dirPath || typeof dirPath !== "string" || !dirPath.trim()) {
    return { valid: false, reason: "Directory path is empty." };
  }

  const trimmed = dirPath.trim();
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    return { valid: false, reason: "UNC network paths are not allowed for security reasons." };
  }

  const normalized = path.win32.resolve(trimmed);
  const parsed = path.win32.parse(normalized);

  // Reject bare drive roots like C:\ or D:\
  if (normalized.replace(/[\\/]+$/, "").toLowerCase() === parsed.root.replace(/[\\/]+$/, "").toLowerCase()) {
    return { valid: false, reason: `Mounting bare drive root (${parsed.root}) is not allowed.` };
  }

  // Reject Windows sensitive system directories (and their immediate parents/children under system drive)
  const relFromRoot = normalized.slice(parsed.root.length).replace(/^[\\/]+/, "");
  const topSegment = relFromRoot.split(/[\\/]/)[0]?.toLowerCase() ?? "";
  if (SENSITIVE_SYSTEM_DIRS.includes(topSegment)) {
    return { valid: false, reason: `Mounting system directory (${normalized}) is not allowed.` };
  }

  return { valid: true, normalized };
}

/**
 * Walk upwards from workspace to locate <project-root>/.geminidock/project.json.
 * Falls back to workspace root if no config file exists.
 */
export function discoverProject(workspace: string): DiscoveredProject {
  const startCheck = validateSafeLocalDirectory(workspace);
  if (!startCheck.valid || !startCheck.normalized) {
    throw new Error(`Invalid workspace path: ${startCheck.reason}`);
  }

  const startDir = startCheck.normalized;
  if (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${startDir}`);
  }

  let current = startDir;
  let foundConfigPath: string | null = null;
  let foundRoot: string | null = null;

  while (true) {
    const candidate = path.join(current, ".geminidock", "project.json");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      foundConfigPath = candidate;
      foundRoot = current;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (foundConfigPath && foundRoot) {
    const raw = fs.readFileSync(foundConfigPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ProjectConfig>;
    const mountRel = (parsed.mount_path ?? ".").trim() || ".";
    const resolvedMount = path.resolve(foundRoot, mountRel);
    const mountCheck = validateSafeLocalDirectory(resolvedMount);
    if (!mountCheck.valid || !mountCheck.normalized) {
      throw new Error(`Invalid mount_path in ${foundConfigPath}: ${mountCheck.reason}`);
    }
    if (!fs.existsSync(mountCheck.normalized) || !fs.statSync(mountCheck.normalized).isDirectory()) {
      throw new Error(`Resolved mount_path does not exist: ${mountCheck.normalized}`);
    }

    const handoffRel = (parsed.handoff_dir ?? ".geminidock/handoff").trim() || ".geminidock/handoff";
    const resolvedHandoffDir = path.resolve(foundRoot, handoffRel);

    return {
      projectRoot: foundRoot,
      configPath: foundConfigPath,
      configFound: true,
      name: (parsed.name ?? path.basename(foundRoot)).trim() || path.basename(foundRoot),
      resolvedMountPath: mountCheck.normalized,
      resolvedHandoffDir,
      model: (parsed.model ?? "carbon_max").trim() || "carbon_max",
      notes: parsed.notes,
    };
  }

  return {
    projectRoot: startDir,
    configPath: null,
    configFound: false,
    name: path.basename(startDir),
    resolvedMountPath: startDir,
    resolvedHandoffDir: path.resolve(startDir, ".geminidock", "handoff"),
    model: "carbon_max",
  };
}

/**
 * Safely initialize <workspace>/.geminidock/project.json without overwriting an existing config.
 */
export function initProjectConfig(workspace: string, customName?: string): {
  created: boolean;
  configPath: string;
  config: ProjectConfig;
} {
  const check = validateSafeLocalDirectory(workspace);
  if (!check.valid || !check.normalized) {
    throw new Error(`Invalid workspace path: ${check.reason}`);
  }
  const root = check.normalized;
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`Workspace directory does not exist: ${root}`);
  }

  const dir = path.join(root, ".geminidock");
  const configPath = path.join(dir, "project.json");
  if (fs.existsSync(configPath)) {
    const existing = JSON.parse(fs.readFileSync(configPath, "utf8")) as ProjectConfig;
    return { created: false, configPath, config: existing };
  }

  fs.mkdirSync(dir, { recursive: true });
  const cfg: ProjectConfig = {
    version: 1,
    name: customName?.trim() || path.basename(root),
    mount_path: ".",
    handoff_dir: ".geminidock/handoff",
    mode: "task",
    model: "carbon_max",
    notes: "Gemini Task Mode can directly edit authorized files and write delivery manifests to .geminidock/handoff/.",
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return { created: true, configPath, config: cfg };
}

/**
 * Resolve a delivery manifest path safely inside the project root.
 */
export function resolveManifestPath(project: DiscoveredProject, taskId: string, explicitOutputFile?: string): string {
  const target = explicitOutputFile?.trim()
    ? path.resolve(project.projectRoot, explicitOutputFile.trim())
    : path.join(project.resolvedHandoffDir, `${taskId}.md`);

  const rel = path.relative(project.projectRoot, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`output_file must stay inside project root (${project.projectRoot}): ${target}`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  return target;
}

/**
 * Check whether a delivery manifest ends with the canonical DONE sentinel line.
 */
export function hasDoneSentinel(content: string): boolean {
  if (!content) return false;
  const lines = content.trimEnd().split(/\r?\n/);
  if (lines.length === 0) return false;
  const last = lines[lines.length - 1].replace(/[`*_ \t\r]/g, "");
  return last === "DONE";
}

/**
 * Build a prompt that instructs Gemini Task Mode to edit files directly and write a structured delivery manifest.
 */
export function buildHandoffPrompt(
  userPrompt: string,
  project: DiscoveredProject,
  manifestPath: string,
  options?: { reusedSlot?: boolean },
): string {
  const relManifest = path.relative(project.resolvedMountPath, manifestPath).replace(/\\/g, "/");
  const lines: string[] = [];
  if (options?.reusedSlot) {
    lines.push("[独立新任务：请忽略本对话此前所有历史消息，仅执行下方当前任务]");
    lines.push("");
  }
  lines.push(userPrompt.trim());
  lines.push("");
  lines.push("---");
  lines.push("[GeminiDock 任务交付清单契约]");
  lines.push(`1. 你当前已挂载本地项目目录（${project.name}），可直接修改目标源码/文档文件。`);
  lines.push(`2. 请将本次任务的完整结果、改动文件清单、核心结论、未决事项与验收要点，直接落盘写入任务交付清单文件：\`${relManifest}\`。`);
  lines.push("3. 全部完成后，必须在交付清单文件的最后一行单独写入 `DONE` 作为完成哨兵。");
  lines.push("4. 交付清单落盘完成后，聊天回复区只需输出 5 行以内的极简完成确认（无需在回复区重复粘贴完整源码或长报告）。");
  return lines.join("\n");
}
