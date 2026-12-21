#!/usr/bin/env node
/**
 * Google Colab Headless GPU MCP Bridge for Windows (Node.js / TypeScript).
 * Aligns with hejingzhouai/geminidock colab_mcp_bridge.py:
 * - Wraps official `google-colab-cli` (headless OAuth keyring mode, no browser tab required)
 * - Strictly validates GPU/TPU names to avoid silent fallback to A100
 * - Exposes 6 core headless tools: colab_headless_status, colab_gpu_run,
 *   colab_session_new, colab_session_exec, colab_session_stop, colab_file_op
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

export const VALID_GPUS = new Set(["T4", "L4", "G4", "A100", "H100"]);
export const VALID_TPUS = new Set(["V5E1", "V6E1"]);

export function validateAccelerator(gpu?: string, tpu?: string): { gpu?: string; tpu?: string } {
  const g = gpu?.trim().toUpperCase();
  const t = tpu?.trim().toUpperCase();
  if (g && t) {
    throw new Error("Specify either 'gpu' or 'tpu', not both.");
  }
  if (g && !VALID_GPUS.has(g)) {
    throw new Error(`Invalid GPU '${gpu}'. Allowed values: ${Array.from(VALID_GPUS).join(", ")}`);
  }
  if (t && !VALID_TPUS.has(t)) {
    throw new Error(`Invalid TPU '${tpu}'. Allowed values: ${Array.from(VALID_TPUS).join(", ")}`);
  }
  return { gpu: g || undefined, tpu: t || undefined };
}

export function locateColabCli(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GEMINIDOCK_COLAB_CLI_BIN?.trim();
  if (override) return override;

  const home = os.homedir();
  const winCandidate = path.join(home, ".geminidock", "colab-mcp", ".cli-venv", "Scripts", "colab.exe");
  if (fs.existsSync(winCandidate)) return winCandidate;

  return "colab";
}

export function buildColabRunArgs(opts: {
  scriptPath: string;
  gpu?: string;
  tpu?: string;
  highMem?: boolean;
  keep?: boolean;
  extraArgs?: string[];
}): string[] {
  const acc = validateAccelerator(opts.gpu, opts.tpu);
  const args = ["run"];
  if (acc.gpu) args.push("--gpu", acc.gpu);
  if (acc.tpu) args.push("--tpu", acc.tpu);
  if (opts.highMem) args.push("--high-mem");
  if (opts.keep) args.push("--keep");
  args.push(opts.scriptPath);
  if (opts.extraArgs?.length) args.push(...opts.extraArgs);
  return args;
}

async function execColab(
  args: string[],
  options?: { timeoutSec?: number; env?: Record<string, string> },
): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
  const bin = locateColabCli();
  const timeoutMs = Math.max(5, Math.min(3600, options?.timeoutSec ?? 300)) * 1000;

  return await new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...(options?.env ?? {}) },
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({
        ok: false,
        exitCode: -1,
        stdout,
        stderr: `Failed to spawn '${bin}': ${err.message}. Run scripts/setup-colab.ps1 first.`,
      });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        stderr += `\nTimed out after ${timeoutMs / 1000}s`;
      }
      resolve({
        ok: !timedOut && code === 0,
        exitCode: code ?? -1,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
      });
    });
  });
}

function toText(obj: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] };
}

async function main(): Promise<void> {
  const server = new McpServer({
    name: "geminidock-colab",
    version: "0.2.0",
  });

  server.tool(
    "colab_headless_status",
    "Check headless google-colab-cli installation, active Google account (whoami), running sessions, and compute unit usage.",
    {},
    async () => {
      const bin = locateColabCli();
      const [whoami, sessions, usage] = await Promise.all([
        execColab(["whoami"], { timeoutSec: 20 }),
        execColab(["sessions"], { timeoutSec: 20 }),
        execColab(["usage"], { timeoutSec: 20 }),
      ]);
      return toText({
        cli_bin: bin,
        whoami,
        sessions,
        usage,
      });
    },
  );

  server.tool(
    "colab_gpu_run",
    "Run a one-shot headless script or inline Python code on Google Colab CPU/GPU/TPU (auto-destroys VM unless keep=true).",
    {
      code: z.string().optional().describe("Inline Python code to execute."),
      script_path: z.string().optional().describe("Local path to a .py script to execute."),
      gpu: z.string().optional().describe("GPU type: T4, L4, G4, A100, or H100."),
      tpu: z.string().optional().describe("TPU type: V5E1 or V6E1."),
      high_mem: z.boolean().optional().default(false),
      keep: z.boolean().optional().default(false),
      timeout_sec: z.number().int().min(10).max(3600).optional().default(600),
    },
    async (args) => {
      let tempFile: string | null = null;
      let targetScript = args.script_path?.trim();
      try {
        if (!targetScript) {
          if (!args.code?.trim()) {
            throw new Error("Either 'code' or 'script_path' is required.");
          }
          tempFile = path.join(os.tmpdir(), `geminidock-colab-${Date.now()}.py`);
          fs.writeFileSync(tempFile, args.code, "utf8");
          targetScript = tempFile;
        }
        const cliArgs = buildColabRunArgs({
          scriptPath: targetScript,
          gpu: args.gpu,
          tpu: args.tpu,
          highMem: args.high_mem,
          keep: args.keep,
        });
        return toText(await execColab(cliArgs, { timeoutSec: args.timeout_sec }));
      } finally {
        if (tempFile && fs.existsSync(tempFile)) {
          fs.unlinkSync(tempFile);
        }
      }
    },
  );

  server.tool(
    "colab_session_new",
    "Create a named persistent Google Colab headless runtime session.",
    {
      session: z.string().min(1).describe("Unique session name (e.g. gpu1)."),
      gpu: z.string().optional().describe("GPU type: T4, L4, G4, A100, or H100."),
      tpu: z.string().optional().describe("TPU type: V5E1 or V6E1."),
      high_mem: z.boolean().optional().default(false),
    },
    async (args) => {
      const acc = validateAccelerator(args.gpu, args.tpu);
      const cliArgs = ["new", "-s", args.session];
      if (acc.gpu) cliArgs.push("--gpu", acc.gpu);
      if (acc.tpu) cliArgs.push("--tpu", acc.tpu);
      if (args.high_mem) cliArgs.push("--high-mem");
      return toText(await execColab(cliArgs, { timeoutSec: 180 }));
    },
  );

  server.tool(
    "colab_session_exec",
    "Execute Python code or a local .py/.ipynb file inside an existing persistent Colab session.",
    {
      session: z.string().min(1),
      code: z.string().optional(),
      file_path: z.string().optional(),
      timeout_sec: z.number().int().min(10).max(3600).optional().default(600),
    },
    async (args) => {
      const cliArgs = ["exec", "-s", args.session];
      if (args.file_path?.trim()) {
        cliArgs.push("-f", args.file_path.trim());
      } else if (args.code?.trim()) {
        cliArgs.push("-c", args.code);
      } else {
        throw new Error("Either 'code' or 'file_path' is required.");
      }
      return toText(await execColab(cliArgs, { timeoutSec: args.timeout_sec }));
    },
  );

  server.tool(
    "colab_session_stop",
    "Stop and release a named Colab session or all active sessions to prevent compute-unit leakage.",
    {
      session: z.string().optional(),
      all: z.boolean().optional().default(false),
    },
    async (args) => {
      const cliArgs = args.all
        ? ["stop", "--all"]
        : ["stop", "-s", (() => {
            if (!args.session?.trim()) throw new Error("Specify 'session' or set all=true.");
            return args.session.trim();
          })()];
      return toText(await execColab(cliArgs, { timeoutSec: 60 }));
    },
  );

  server.tool(
    "colab_file_op",
    "List, upload, download, remove remote files or install packages inside a persistent Colab session.",
    {
      session: z.string().min(1),
      action: z.enum(["ls", "upload", "download", "rm", "install"]),
      local_path: z.string().optional(),
      remote_path: z.string().optional(),
      packages: z.array(z.string()).optional(),
    },
    async (args) => {
      let cliArgs: string[];
      switch (args.action) {
        case "ls":
          cliArgs = ["ls", "-s", args.session, args.remote_path || "/content"];
          break;
        case "upload":
          if (!args.local_path) throw new Error("local_path is required for upload");
          cliArgs = ["upload", "-s", args.session, args.local_path, ...(args.remote_path ? [args.remote_path] : [])];
          break;
        case "download":
          if (!args.remote_path || !args.local_path) throw new Error("remote_path and local_path are required for download");
          cliArgs = ["download", "-s", args.session, args.remote_path, args.local_path];
          break;
        case "rm":
          if (!args.remote_path) throw new Error("remote_path is required for rm");
          cliArgs = ["rm", "-s", args.session, args.remote_path];
          break;
        case "install":
          if (!args.packages?.length) throw new Error("packages array is required for install");
          cliArgs = ["install", "-s", args.session, ...args.packages];
          break;
      }
      return toText(await execColab(cliArgs, { timeoutSec: 300 }));
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
if (isMain) {
  main().catch((err) => {
    console.error("[geminidock-colab] Fatal:", err);
    process.exit(1);
  });
}
