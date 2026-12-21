import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KimiDesktopProvider } from "../dist/providers/kimi-provider.js";
import { DelegateOrchestrator } from "../dist/providers/registry.js";
import { GlobalUiMutex } from "../dist/providers/ui-mutex.js";
import { StateStore } from "../dist/state-store.js";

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

test("Gemini StateStore auto-retires conversation slot after maxTasksPerSlot (2-3 tasks)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-rotate-gemini-"));
  try {
    const store = new StateStore({ stateDir: tmpDir, maxTasksPerSlot: 2 });
    const mount = path.join(tmpDir, "proj");
    // New conversation completed task 1 -> registered with task_count = 1
    const reg = store.registerSlot({
      conv_id: "conv-1",
      mount_path: mount,
      project_name: "proj",
      status: "idle",
      task_count: 1,
    });
    assert.equal(reg.status, "idle");
    assert.equal(reg.task_count, 1);

    // Task 2 reuses conv-1 -> task_count becomes 2
    const slot2 = store.acquireSlot(mount, "t2");
    assert.ok(slot2);
    assert.equal(slot2.conv_id, "conv-1");
    assert.equal(slot2.task_count, 2);

    // Releasing after task 2 auto-retires conv-1 because task_count (2) >= maxTasksPerSlot (2)
    store.releaseSlot("conv-1", "idle");
    const slotsAfter = store.getPoolSlots(mount);
    assert.equal(slotsAfter[0].status, "retired");

    // Task 3 gets null -> LocalCore will automatically invoke new_chat!
    const slot3 = store.acquireSlot(mount, "t3");
    assert.equal(slot3, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("KimiDesktopProvider auto-rotates to a fresh dialog after maxTasksPerConversation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-rotate-kimi-"));
  const wsDir = path.join(tmpDir, "workspace");
  fs.mkdirSync(wsDir, { recursive: true });

  const calls = [];
  let convSeq = 0;
  const mockWorker = {
    async call(action, payload) {
      calls.push({ action, payload });
      if (action === "ensure_ready") {
        return { running: true, a11yEnabled: true, inWorkMode: true, isGenerating: false, needsApproval: false, approvalButtons: [], conversationTitle: "", permissionMode: "默认" };
      }
      if (action === "dispatch_task") {
        convSeq++;
        return { dispatched: true, workspace: wsDir, conversationTitle: `ws Conv #${convSeq}` };
      }
      if (action === "followup_task") {
        return { dispatched: true, conversationTitle: payload.conversationTitle };
      }
      return { running: true, a11yEnabled: true, inWorkMode: true, isGenerating: false, needsApproval: false, approvalButtons: [], conversationTitle: `ws Conv #${convSeq}`, permissionMode: "默认" };
    },
    dispose() {},
  };

  try {
    const provider = new KimiDesktopProvider({
      uiMutex: new GlobalUiMutex(),
      worker: mockWorker,
      maxTasksPerConversation: 2,
      stateDir: tmpDir,
    });

    // Task 1: brand new dialog (taskCount = 1)
    const t1 = await provider.dispatch({ provider: "kimi", workspace: wsDir, prompt: "task 1" });
    assert.equal(t1.conversation_task_count, 1);
    assert.equal(t1.conversation_title, "ws Conv #1");
    fs.writeFileSync(t1.result_file, "r1", "utf8");
    fs.writeFileSync(t1.done_file, "", "utf8");

    // Task 2: reuses Conv #1 (taskCount = 2, no rotation)
    const t2 = await provider.dispatch({ provider: "kimi", workspace: wsDir, prompt: "task 2" });
    assert.equal(t2.conversation_task_count, 2);
    assert.equal(t2.rotated_new_chat, false);
    assert.equal(t2.conversation_title, "ws Conv #1");
    fs.writeFileSync(t2.result_file, "r2", "utf8");
    fs.writeFileSync(t2.done_file, "", "utf8");

    // Task 3: hits limit (2) -> auto-rotates to fresh Conv #2 (taskCount = 1, rotated_new_chat = true)
    const t3 = await provider.dispatch({ provider: "kimi", workspace: wsDir, prompt: "task 3" });
    assert.equal(t3.conversation_task_count, 1);
    assert.equal(t3.rotated_new_chat, true);
    assert.equal(t3.conversation_title, "ws Conv #2");

    const uiActions = calls.filter((c) => c.action === "dispatch_task" || c.action === "followup_task").map((c) => c.action);
    assert.deepEqual(uiActions, ["dispatch_task", "followup_task", "dispatch_task"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("StateStore supports arbitrary large limits (e.g. 50) and 0 for unlimited", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dd-rotate-unlim-"));
  try {
    const store = new StateStore({ stateDir: tmpDir, maxTasksPerSlot: 0 });
    const mount = path.join(tmpDir, "proj");
    store.registerSlot({
      conv_id: "conv-unlim",
      mount_path: mount,
      project_name: "proj",
      status: "idle",
      task_count: 100,
    });
    const leased = store.acquireSlot(mount, "t101");
    assert.ok(leased);
    assert.equal(leased.task_count, 101);
    store.releaseSlot("conv-unlim", "idle");
    assert.equal(store.getPoolSlots(mount)[0].status, "idle");

    // Override with large positive limit (50): 101 >= 50 retires it immediately
    const leasedWith50 = store.acquireSlot(mount, "t102", 50);
    assert.equal(leasedWith50, null);
    assert.equal(store.getPoolSlots(mount)[0].status, "retired");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
