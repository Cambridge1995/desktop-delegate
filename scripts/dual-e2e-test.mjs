import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const serverEntry = path.join(repoRoot, "dist", "index.js");
const rawWorkspace = path.join(process.env.TEMP || "C:\\Temp", "desktop-delegate-dual-e2e");
fs.mkdirSync(rawWorkspace, { recursive: true });
const testWorkspace = fs.realpathSync(rawWorkspace);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverEntry],
  cwd: repoRoot,
});

const client = new Client(
  { name: "desktop-delegate-dual-e2e", version: "0.3.0" },
  { capabilities: {} }
);

function parseJson(res) {
  return JSON.parse(res.content[0].text);
}

try {
  await client.connect(transport);
  console.log("[1/5] Connected to desktop-delegate MCP via stdio.");

  const provs = parseJson(await client.callTool({ name: "delegate_providers", arguments: {} }));
  console.log("[2/5] Registered providers:", provs.providers.map((p) => p.id).join(", "));

  const st = parseJson(await client.callTool({ name: "delegate_status", arguments: {} }));
  const geminiReady = Boolean(st.providers?.gemini?.ready);
  const kimiReady = Boolean(st.providers?.kimi?.ready);
  console.log("[3/5] Live status:", {
    geminiReady,
    kimiReady,
    geminiDetails: {
      running: st.providers?.gemini?.running,
      a11y: st.providers?.gemini?.details?.a11y_enabled ?? st.providers?.gemini?.details?.accessibility_ok ?? st.providers?.gemini?.details?.dom_ready,
      error: st.providers?.gemini?.details?.error,
    },
  });

  const tasks = [];
  if (geminiReady) {
    tasks.push({
      provider: "gemini",
      workspace: testWorkspace,
      new_chat: true,
      prompt: "这是一次并行联调测试。请计算 25 * 40，并将结果写入交付清单，最后一行写 DONE。",
    });
  }
  if (kimiReady) {
    tasks.push({
      provider: "kimi",
      workspace: testWorkspace,
      prompt: "这是一次并行联调测试。请计算 36 * 50，用两行简短 Markdown 汇报结果，不要做其他操作。",
      permission_mode: "default",
    });
  }

  if (tasks.length === 0) {
    throw new Error("Neither Gemini nor Kimi desktop is ready with --force-renderer-accessibility.");
  }

  console.log(`[4/5] Dispatching batch of ${tasks.length} task(s): [${tasks.map((t) => t.provider).join(", ")}]`);
  const batch = parseJson(
    await client.callTool({ name: "delegate_dispatch_batch", arguments: { tasks } })
  );
  console.log("Batch dispatch result:", JSON.stringify({
    dispatched: batch.dispatched.map((d) => ({ provider: d.provider, task_id: d.task_id, state: d.state, error: d.error })),
    failed: batch.failed,
  }));

  if (batch.dispatched.length === 0) {
    throw new Error("All batch dispatches failed: " + JSON.stringify(batch.failed));
  }

  const waitRes = parseJson(
    await client.callTool({
      name: "delegate_wait",
      arguments: {
        task_ids: batch.dispatched.map((d) => d.task_id),
        timeout_seconds: 150,
        poll_interval_ms: 2500,
      },
    })
  );
  console.log("[5/5] Parallel wait finished:", {
    all_completed: waitRes.all_completed,
    any_needs_approval: waitRes.any_needs_approval,
    states: waitRes.results.map((r) => ({ provider: r.task.provider, task_id: r.task.task_id, state: r.task.state })),
  });

  for (const r of waitRes.results) {
    if (r.task.state === "completed") {
      const content = await client.callTool({
        name: "delegate_read_result",
        arguments: { task_id: r.task.task_id, provider: r.task.provider },
      });
      console.log(`\n=== [${r.task.provider}] Result (${r.task.task_id}) ===\n${content.content[0].text.slice(0, 500)}\n`);
    }
  }
} finally {
  await client.close();
}
