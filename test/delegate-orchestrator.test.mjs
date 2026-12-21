import test from "node:test";
import assert from "node:assert/strict";
import { DelegateOrchestrator } from "../dist/providers/registry.js";
import { GlobalUiMutex } from "../dist/providers/ui-mutex.js";

function createMockProvider(id, options = {}) {
  const tasks = new Map();
  let seq = 0;
  return {
    descriptor: {
      id,
      displayName: `Mock ${id}`,
      description: `Mock provider ${id}`,
      capabilities: {
        workspaceMount: true,
        fileHandoff: true,
        followup: true,
        approvalGuard: true,
        silentBackground: true,
        transport: "electron-uia",
      },
    },
    ownsTask(taskId) {
      return tasks.has(taskId);
    },
    async status(taskId) {
      return {
        provider: id,
        displayName: `Mock ${id}`,
        running: true,
        ready: true,
        is_generating: false,
        needs_approval: Boolean(options.needsApproval),
        approval_buttons: options.needsApproval ? ["允许"] : [],
        active_task_id: null,
        queued_task_ids: [],
        task: taskId ? tasks.get(taskId) : undefined,
      };
    },
    async dispatch(req) {
      return options.uiMutex.runExclusive(`${id}:dispatch`, async () => {
        if (options.dispatchLog) options.dispatchLog.push(`start:${id}`);
        await new Promise((r) => setTimeout(r, options.dispatchMs ?? 25));
        if (options.dispatchLog) options.dispatchLog.push(`end:${id}`);
        const taskId = req.task_id ?? `${id}-${++seq}`;
        const rec = {
          task_id: taskId,
          provider: id,
          workspace: req.workspace,
          state: "running",
          round: 1,
          created_at: new Date().toISOString(),
        };
        tasks.set(taskId, rec);
        return rec;
      });
    },
    async followup(req) {
      const rec = tasks.get(req.task_id);
      if (!rec) throw new Error("not found");
      rec.round += 1;
      rec.state = "running";
      return { ...rec };
    },
    async wait(taskId) {
      const rec = tasks.get(taskId);
      await new Promise((r) => setTimeout(r, options.execMs ?? 40));
      if (options.needsApproval) {
        rec.state = "needs_approval";
        return { task: { ...rec }, timed_out: false, needs_approval: true };
      }
      rec.state = "completed";
      rec.completed_at = new Date().toISOString();
      return {
        task: { ...rec },
        timed_out: false,
        needs_approval: false,
        result_preview: `result from ${id}`,
      };
    },
    async readResult(taskId) {
      return {
        task_id: taskId,
        provider: id,
        result_file: `/tmp/${taskId}.md`,
        done_exists: true,
        content: `content:${id}:${taskId}`,
      };
    },
  };
}

test("GlobalUiMutex strictly serializes transient UI dispatch windows", async () => {
  const mutex = new GlobalUiMutex();
  const events = [];

  await Promise.all([
    mutex.runExclusive("gemini", async () => {
      events.push("gemini:in");
      await new Promise((r) => setTimeout(r, 30));
      events.push("gemini:out");
    }),
    mutex.runExclusive("kimi", async () => {
      events.push("kimi:in");
      await new Promise((r) => setTimeout(r, 15));
      events.push("kimi:out");
    }),
  ]);

  assert.deepEqual(events, ["gemini:in", "gemini:out", "kimi:in", "kimi:out"]);
});

test("DelegateOrchestrator dispatches batch to gemini + kimi and waits concurrently", async () => {
  const orch = new DelegateOrchestrator();
  const dispatchLog = [];
  orch.register(createMockProvider("gemini", { uiMutex: orch.uiMutex, dispatchLog, dispatchMs: 20, execMs: 80 }));
  orch.register(createMockProvider("kimi", { uiMutex: orch.uiMutex, dispatchLog, dispatchMs: 20, execMs: 80 }));

  const providers = orch.listProviders().map((p) => p.id).sort();
  assert.deepEqual(providers, ["gemini", "kimi"]);

  const batch = await orch.dispatchBatch([
    { provider: "gemini", workspace: "C:\\tmp\\w1", prompt: "task A" },
    { provider: "kimi", workspace: "C:\\tmp\\w2", prompt: "task B" },
  ]);

  assert.equal(batch.failed.length, 0);
  assert.equal(batch.dispatched.length, 2);
  // Dispatch UI steps were strictly serialized
  assert.deepEqual(dispatchLog, ["start:gemini", "end:gemini", "start:kimi", "end:kimi"]);

  // Concurrent wait across both providers should take ~80ms, not 160ms
  const t0 = Date.now();
  const waited = await orch.wait({
    task_ids: batch.dispatched.map((t) => t.task_id),
  });
  const elapsed = Date.now() - t0;

  assert.equal(waited.all_completed, true);
  assert.equal(waited.any_needs_approval, false);
  assert.ok(elapsed < 150, `Expected concurrent wait < 150ms, got ${elapsed}ms`);

  const r1 = await orch.readResult({ task_id: batch.dispatched[0].task_id });
  const r2 = await orch.readResult({ task_id: batch.dispatched[1].task_id });
  assert.equal(r1.provider, "gemini");
  assert.equal(r2.provider, "kimi");
  assert.match(r1.content, /^content:gemini:/);
  assert.match(r2.content, /^content:kimi:/);
});

test("DelegateOrchestrator surfaces needs_approval without auto-approving", async () => {
  const orch = new DelegateOrchestrator();
  orch.register(createMockProvider("kimi", { uiMutex: orch.uiMutex, needsApproval: true, execMs: 10 }));

  const task = await orch.dispatch({
    provider: "kimi",
    workspace: "C:\\tmp\\w3",
    prompt: "risky task",
  });
  const waited = await orch.wait({ task_id: task.task_id });
  assert.equal(waited.all_completed, false);
  assert.equal(waited.any_needs_approval, true);
  assert.equal(waited.results[0].task.state, "needs_approval");
});
