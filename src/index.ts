#!/usr/bin/env node
import path from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { LocalCore, type GeminiDockCore } from "./core.js";
import { RemoteCore } from "./remote.js";
import { ControlPlaneServer } from "./server.js";

function toToolText(payload: unknown): { content: Array<{ type: "text"; text: string }> } {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

export async function createElectedCore(options?: {
  port?: number;
  tokenPath?: string;
  localCore?: LocalCore;
}): Promise<{
  role: "owner" | "remote";
  core: GeminiDockCore;
  close: () => Promise<void>;
}> {
  const local = options?.localCore ?? new LocalCore();
  const controlPlane = new ControlPlaneServer(local, {
    port: options?.port,
    tokenPath: options?.tokenPath,
  });

  const isOwner = await controlPlane.tryStart();
  if (isOwner) {
    return {
      role: "owner",
      core: local,
      close: async () => {
        await controlPlane.close();
        await local.close();
      },
    };
  }

  await local.close();
  const remote = new RemoteCore({
    port: options?.port,
    tokenPath: options?.tokenPath,
  });
  return {
    role: "remote",
    core: remote,
    close: async () => undefined,
  };
}

async function main(): Promise<void> {
  const elected = await createElectedCore();
  const core = elected.core;

  const server = new McpServer({
    name: "geminidock-win",
    version: "0.2.0",
  });

  server.tool(
    "gemini_status",
    "Check Gemini Windows Desktop status, privilege/a11y health, Task Mode, active model, mounted folder, pool & queue stats, or inspect a persisted task_id.",
    {
      task_id: z.string().optional().describe("Optional task_id to inspect persisted state and delivery manifest."),
      all: z.boolean().optional().describe("Include recent persisted tasks when task_id is omitted."),
    },
    async (args) => {
      const res = await core.status(args);
      return toToolText({ role: elected.role, ...res });
    },
  );

  server.tool(
    "gemini_init_project",
    "Initialize <workspace>/.geminidock/project.json safely without overwriting existing config.",
    {
      workspace: z.string().min(1).describe("Absolute path to the target project workspace root."),
      name: z.string().optional().describe("Optional display name for the project."),
    },
    async (args) => toToolText(await core.initProject(args)),
  );

  server.tool(
    "gemini_mount_project",
    "Discover .geminidock/project.json upwards from workspace, enforce Task Mode, and mount the resolved project folder in Gemini Desktop.",
    {
      workspace: z.string().min(1).describe("Absolute path to the project workspace (or any subdirectory)."),
      new_chat: z.boolean().optional().describe("Start a fresh conversation before mounting."),
    },
    async (args) => toToolText(await core.mountProject(args)),
  );

  server.tool(
    "gemini_set_model",
    "Verify and lock Gemini Desktop to Carbon (and highest thinking level when available).",
    {
      model: z.string().optional().default("carbon_max").describe("Target model profile (default: carbon_max)."),
    },
    async (args) => toToolText(await core.setModel(args)),
  );

  server.tool(
    "gemini_ask",
    "Enforce Task Mode, lease isolated project pool slot, auto-mount workspace, lock Carbon, and dispatch prompt with draft guard, MAYBE_SENT protection, tool-card auto-confirm, and DONE manifest loop.",
    {
      prompt: z.string().min(1).describe("Task instruction or prompt for Gemini Desktop."),
      workspace: z.string().min(1).describe("Absolute path to the project workspace (or any subdirectory)."),
      model: z.string().optional().describe("Optional model profile override."),
      new_chat: z.boolean().optional().describe("Force a brand new conversation instead of reusing an idle project pool slot."),
      use_manifest: z.boolean().optional().describe("Instruct Gemini Task Mode to edit files directly and write a DONE-terminated delivery manifest."),
      output_file: z.string().optional().describe("Relative path inside project root for the delivery manifest (implies use_manifest=true)."),
      background: z.boolean().optional().describe("If true, return task_id immediately after 2.5s health probe without blocking."),
      wait_seconds: z.number().min(5).max(45).optional().describe("Sync wait cap in seconds (5-45, default 45)."),
      allow_overwrite_draft: z.boolean().optional().describe("Allow overwriting an unsent user draft in the composer (default false)."),
      auto_confirm: z.boolean().optional().describe("Automatically approve standard tool confirmation cards in leased tasks (default true)."),
    },
    async (args) => toToolText(await core.ask(args)),
  );

  server.tool(
    "gemini_followup",
    "Continue an existing Gemini Desktop conversation (conv_id) for the target workspace with full Task Mode, confirmation, and manifest support.",
    {
      conv_id: z.string().min(1).describe("Existing conversation ID (/app/<conv_id>) to continue."),
      workspace: z.string().min(1).describe("Absolute path to the project workspace."),
      prompt: z.string().min(1).describe("Follow-up instruction."),
      model: z.string().optional().describe("Optional model profile override."),
      use_manifest: z.boolean().optional().describe("Enable DONE delivery manifest loop."),
      output_file: z.string().optional().describe("Relative path for delivery manifest."),
      background: z.boolean().optional().describe("Return task_id immediately after 2.5s probe."),
      wait_seconds: z.number().min(5).max(45).optional().describe("Sync wait cap in seconds (5-45)."),
      allow_overwrite_draft: z.boolean().optional().describe("Allow overwriting unsent draft (default false)."),
      auto_confirm: z.boolean().optional().describe("Auto-approve tool confirmation cards (default true)."),
    },
    async (args) => toToolText(await core.followup(args)),
  );

  server.tool(
    "gemini_wait",
    "Poll a long-running task_id returned by gemini_ask or gemini_followup (up to 45s per call).",
    {
      task_id: z.string().min(1).describe("Task ID returned by gemini_ask / gemini_followup."),
      timeout_seconds: z.number().min(5).max(45).optional().default(40).describe("Soft wait duration in seconds (5-45)."),
    },
    async (args) => toToolText(await core.wait(args)),
  );

  server.tool(
    "gemini_read_last",
    "Read the latest model response from the current Gemini Desktop conversation without side effects.",
    {},
    async () => toToolText(await core.readLast()),
  );

  server.tool(
    "gemini_pool_status",
    "Inspect multi-project isolated conversation pool slots and circuit breaker health.",
    {
      workspace: z.string().optional().describe("Optional workspace path to filter pool slots for a specific project."),
    },
    async (args) => toToolText(await core.poolStatus(args)),
  );

  server.tool(
    "gemini_pool_prepare",
    "Pre-create idle Task Mode conversation slots mounted to a project workspace for zero-popup background reuse.",
    {
      workspace: z.string().min(1).describe("Absolute path to the project workspace."),
      count: z.number().int().min(1).max(4).optional().default(1).describe("Target number of idle slots for this project (1-4)."),
    },
    async (args) => toToolText(await core.poolPrepare(args)),
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    await elected.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
if (isMain) {
  main().catch((err) => {
    console.error("[geminidock-win] Fatal error:", err);
    process.exit(1);
  });
}
