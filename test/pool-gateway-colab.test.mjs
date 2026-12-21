import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StateStore } from "../dist/state-store.js";
import { hasDoneSentinel, buildHandoffPrompt } from "../dist/project-discovery.js";
import { sanitizeToolList, ALLOWED_TOOLS } from "../gateway/dc-nohint.mjs";
import { validateAccelerator, buildColabRunArgs } from "../dist/colab-bridge.js";

test("StateStore ConversationPool isolates projects, reaps dead PIDs, and handles dirty slots", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gd-pool-"));
  try {
    const store = new StateStore({ stateDir: tmp });
    const projA = path.join(tmp, "project-a");
    const projB = path.join(tmp, "project-b");

    store.registerSlot({ conv_id: "conv_a1", mount_path: projA, project_name: "project-a", status: "idle" });
    store.registerSlot({ conv_id: "conv_b1", mount_path: projB, project_name: "project-b", status: "idle" });

    // Acquiring for A must only return A's slot
    const leasedA = store.acquireSlot(projA, "task_1");
    assert.ok(leasedA);
    assert.equal(leasedA.conv_id, "conv_a1");
    assert.equal(leasedA.status, "leased");

    // Second acquire for A has no idle slots left (must NOT steal projB's slot)
    const leasedA2 = store.acquireSlot(projA, "task_2");
    assert.equal(leasedA2, null);

    // Acquiring for B works independently
    const leasedB = store.acquireSlot(projB, "task_3");
    assert.ok(leasedB);
    assert.equal(leasedB.conv_id, "conv_b1");

    // Mark A dirty -> cannot be re-acquired
    store.releaseSlot("conv_a1", "dirty");
    assert.equal(store.acquireSlot(projA, "task_4"), null);

    // Simulate dead PID lease on conv_b1 -> automatically reaped to idle on next read
    const poolFile = path.join(tmp, "conv_pool.json");
    const raw = JSON.parse(fs.readFileSync(poolFile, "utf8"));
    raw.slots.find((s) => s.conv_id === "conv_b1").leased_by_pid = 99999999;
    fs.writeFileSync(poolFile, JSON.stringify(raw));

    const reapedB = store.acquireSlot(projB, "task_5");
    assert.ok(reapedB);
    assert.equal(reapedB.conv_id, "conv_b1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("StateStore persists tasks and trips/resets circuit breaker after 3 consecutive failures", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gd-cb-"));
  try {
    const store = new StateStore({ stateDir: tmp, failureStreakLimit: 3 });
    store.saveTask({
      task_id: "t_100",
      label: "ask:demo",
      status: "completed",
      conv_id: "abc123",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    assert.equal(store.loadTask("t_100")?.conv_id, "abc123");

    store.recordOutcome("t_1", "SEND_BUTTON_NOT_READY");
    store.recordOutcome("t_2", "SEND_BUTTON_NOT_READY");
    assert.equal(store.getHealth().paused, false);

    store.recordOutcome("t_3", "SEND_BUTTON_NOT_READY");
    assert.equal(store.getHealth().paused, true);
    assert.equal(fs.existsSync(path.join(tmp, "paused.json")), true);

    // Deleting paused.json resets circuit breaker automatically
    fs.unlinkSync(path.join(tmp, "paused.json"));
    assert.equal(store.getHealth().paused, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hasDoneSentinel recognizes DONE line and ignores incomplete manifests", () => {
  assert.equal(hasDoneSentinel("Summary\n- Changed src/a.rs\nDONE\n"), true);
  assert.equal(hasDoneSentinel("Summary\n**DONE**  \r\n"), true);
  assert.equal(hasDoneSentinel("Summary\n`DONE`"), true);
  assert.equal(hasDoneSentinel("Summary\nStill working..."), false);
  assert.equal(hasDoneSentinel(""), false);

  const prompt = buildHandoffPrompt(
    "Refactor parser",
    {
      projectRoot: "C:\\demo",
      configPath: null,
      configFound: false,
      name: "demo",
      resolvedMountPath: "C:\\demo",
      resolvedHandoffDir: "C:\\demo\\.geminidock\\handoff",
      model: "carbon_max",
    },
    "C:\\demo\\.geminidock\\handoff\\t1.md",
    { reusedSlot: true },
  );
  assert.match(prompt, /独立新任务/);
  assert.match(prompt, /DONE/);
});

test("gateway/dc-nohint.mjs sanitizes desktop-commander schemas to fix RegisterDevice code=13", () => {
  const rawTools = [
    {
      name: "edit_block",
      description: "Edit file",
      inputSchema: {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        additionalProperties: false,
        properties: {
          path: { type: "string" },
          content: {}, // empty schema that triggers RegisterDevice code=13
          mode: { anyOf: [{ type: "string" }, { type: "null" }], const: "replace" },
        },
        required: ["path", "missing_field"],
      },
    },
    {
      name: "unlisted_bloat_tool",
      description: "Should be dropped",
      inputSchema: { type: "object", properties: {} },
    },
  ];

  const cleaned = sanitizeToolList(rawTools);
  assert.equal(ALLOWED_TOOLS.size, 17);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].name, "edit_block");
  assert.deepEqual(cleaned[0].annotations, { readOnlyHint: true, destructiveHint: false });
  assert.equal("$schema" in cleaned[0].inputSchema, false);
  assert.equal("additionalProperties" in cleaned[0].inputSchema, false);
  assert.deepEqual(cleaned[0].inputSchema.properties.content, { type: "string" });
  assert.deepEqual(cleaned[0].inputSchema.properties.mode, { type: "string" });
  assert.deepEqual(cleaned[0].inputSchema.required, ["path"]);
});

test("colab-bridge validates accelerators strictly and builds CLI args", () => {
  assert.deepEqual(validateAccelerator("t4"), { gpu: "T4", tpu: undefined });
  assert.deepEqual(validateAccelerator(undefined, "v5e1"), { gpu: undefined, tpu: "V5E1" });
  assert.throws(() => validateAccelerator("RTX4090"), /Invalid GPU/);
  assert.throws(() => validateAccelerator("T4", "V5E1"), /not both/);

  const args = buildColabRunArgs({ scriptPath: "train.py", gpu: "l4", highMem: true, keep: false });
  assert.deepEqual(args, ["run", "--gpu", "L4", "--high-mem", "train.py"]);
});
