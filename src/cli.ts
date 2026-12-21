#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createElectedCore } from "./index.js";

function parseArgs(argv: string[]): { cmd: string; flags: Record<string, string | boolean> } {
  const cmd = argv[0] ?? "help";
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { cmd, flags };
}

async function main(): Promise<void> {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "geminidock CLI (Windows native UIA)",
        "",
        "Commands:",
        "  status [--all] [--task-id <id>]                 Inspect Gemini Desktop, pool & tasks",
        "  check                                           Verify Gemini Desktop & a11y readiness",
        "  pool-status [--dir <workspace>]                 List isolated conversation pool slots",
        "  pool-prepare --dir <workspace> [--count 2]      Pre-create idle Task Mode pool slots",
        "  ask --dir <workspace> (--prompt <text> | --brief <file>) [--manifest] [--output <rel>] [--background]",
        "  followup --dir <workspace> --conv-id <id> (--prompt <text> | --brief <file>) [--manifest]",
      ].join("\n"),
    );
    return;
  }

  const elected = await createElectedCore();
  try {
    switch (cmd) {
      case "status":
      case "check": {
        const res = await elected.core.status({
          task_id: typeof flags["task-id"] === "string" ? flags["task-id"] : undefined,
          all: Boolean(flags.all),
        });
        console.log(JSON.stringify(res, null, 2));
        if (cmd === "check" && res.ready !== true) {
          process.exitCode = 1;
        }
        break;
      }
      case "pool-status": {
        const res = await elected.core.poolStatus({
          workspace: typeof flags.dir === "string" ? path.resolve(flags.dir) : undefined,
        });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "pool-prepare": {
        if (typeof flags.dir !== "string") throw new Error("--dir is required");
        const count = typeof flags.count === "string" ? Number.parseInt(flags.count, 10) : 1;
        const res = await elected.core.poolPrepare({ workspace: path.resolve(flags.dir), count });
        console.log(JSON.stringify(res, null, 2));
        break;
      }
      case "ask":
      case "followup": {
        if (typeof flags.dir !== "string") throw new Error("--dir is required");
        let prompt = typeof flags.prompt === "string" ? flags.prompt : "";
        if (!prompt && typeof flags.brief === "string") {
          prompt = fs.readFileSync(path.resolve(flags.brief), "utf8");
        }
        if (!prompt.trim()) throw new Error("--prompt or --brief is required");

        const common = {
          workspace: path.resolve(flags.dir),
          prompt,
          model: typeof flags.model === "string" ? flags.model : undefined,
          use_manifest: Boolean(flags.manifest) || typeof flags.output === "string",
          output_file: typeof flags.output === "string" ? flags.output : undefined,
          background: Boolean(flags.background),
        };

        const res =
          cmd === "followup"
            ? await elected.core.followup({
                ...common,
                conv_id: (() => {
                  if (typeof flags["conv-id"] !== "string") throw new Error("--conv-id is required for followup");
                  return flags["conv-id"];
                })(),
              })
            : await elected.core.ask({ ...common, new_chat: Boolean(flags["new-chat"]) });

        console.log(JSON.stringify(res, null, 2));
        if (res.status === "failed") process.exitCode = 1;
        break;
      }
      default:
        throw new Error(`Unknown command: ${cmd}. Run 'geminidock help'.`);
    }
  } finally {
    await elected.close();
  }
}

main().catch((err) => {
  console.error("[geminidock]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
