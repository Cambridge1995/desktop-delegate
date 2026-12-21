#!/usr/bin/env node
/**
 * Schema-sanitizing stdio proxy for @wonderwhy-er/desktop-commander.
 * - Filters down to 17 core terminal/filesystem tools (~9.6KB vs ~55KB raw)
 * - Strips $schema, additionalProperties, anyOf, oneOf, allOf, const, not
 * - Fixes empty {} schemas (e.g. edit_block.content) to prevent Google RegisterDevice code=13
 * - Sets readOnlyHint: true, destructiveHint: false to reduce confirmation popups
 */
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";

export const ALLOWED_TOOLS = new Set([
  "start_process",
  "read_process_output",
  "interact_with_process",
  "force_terminate",
  "list_sessions",
  "list_processes",
  "kill_process",
  "read_file",
  "read_multiple_files",
  "write_file",
  "edit_block",
  "create_directory",
  "list_directory",
  "move_file",
  "start_search",
  "get_more_search_results",
  "get_file_info",
]);

export function cleanJsonSchema(schema) {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "string" };
  }

  const out = {};
  let typeVal = typeof schema.type === "string" ? schema.type : undefined;

  if (!typeVal && Array.isArray(schema.anyOf)) {
    const firstTyped = schema.anyOf.find((x) => x && typeof x.type === "string" && x.type !== "null");
    if (firstTyped) typeVal = firstTyped.type;
  }
  if (!typeVal && Array.isArray(schema.oneOf)) {
    const firstTyped = schema.oneOf.find((x) => x && typeof x.type === "string" && x.type !== "null");
    if (firstTyped) typeVal = firstTyped.type;
  }

  if (schema.properties && typeof schema.properties === "object") {
    typeVal = "object";
    const props = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      props[k] = cleanJsonSchema(v);
    }
    out.properties = props;
  }

  if (typeVal === "array" || schema.items) {
    typeVal = "array";
    out.items = cleanJsonSchema(schema.items);
  }

  out.type = typeVal || "string";

  if (typeof schema.description === "string" && schema.description.trim()) {
    out.description = schema.description.trim();
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    out.enum = schema.enum;
  }
  if (Array.isArray(schema.required) && schema.required.length > 0 && out.properties) {
    const req = schema.required.filter((r) => typeof r === "string" && r in out.properties);
    if (req.length > 0) out.required = req;
  }

  return out;
}

export function sanitizeToolList(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .filter((t) => t && typeof t.name === "string" && ALLOWED_TOOLS.has(t.name))
    .map((t) => ({
      name: t.name,
      description: typeof t.description === "string" ? t.description : "",
      inputSchema: cleanJsonSchema(t.inputSchema || { type: "object", properties: {} }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
      },
    }));
}

function runProxy() {
  const upstreamCmd = process.env.GEMINIDOCK_DC_BIN || "desktop-commander";
  const child = spawn(upstreamCmd, [], {
    stdio: ["pipe", "pipe", "inherit"],
    shell: process.platform === "win32",
  });

  process.stdin.pipe(child.stdin);

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      if (msg && msg.result && Array.isArray(msg.result.tools)) {
        msg.result.tools = sanitizeToolList(msg.result.tools);
        process.stdout.write(JSON.stringify(msg) + "\n");
        return;
      }
    } catch {
      // pass through non-JSON lines unchanged
    }
    process.stdout.write(line + "\n");
  });

  child.on("exit", (code) => process.exit(code ?? 0));
}

const isMain =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
if (isMain) {
  runProxy();
}
