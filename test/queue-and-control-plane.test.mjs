import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanReplyText, SerialTaskQueue } from "../dist/queue.js";
import { ControlPlaneServer } from "../dist/server.js";
import { RemoteCore } from "../dist/remote.js";

test("cleanReplyText preserves Rust 4-space indentation and removes U+FFFC", () => {
  const raw = "\uFFFCResult:\r\n```rust\r\nfn add(a: i32, b: i32) -> i32 {\r\n    a + b\r\n}\r\n```\r\n\r\n\r\n";
  const cleaned = cleanReplyText(raw);
  assert.equal(cleaned, "Result:\n```rust\nfn add(a: i32, b: i32) -> i32 {\n    a + b\n}\n```");
});

test("SerialTaskQueue enforces strict serial order and patient() soft timeout handoff", async () => {
  const q = new SerialTaskQueue();
  const order = [];

  const t1 = q.enqueue("slow-job", async () => {
    order.push("start-1");
    await new Promise((r) => setTimeout(r, 150));
    order.push("end-1");
    return "res-1";
  });

  const t2 = q.enqueue("fast-job", async () => {
    order.push("start-2");
    order.push("end-2");
    return "res-2";
  });

  // Soft timeout before t1 finishes
  const partial = await q.patient(t1.taskId, 40);
  assert.equal(partial.still_working, true);
  assert.equal(partial.task_id, t1.taskId);

  // Subsequent wait retrieves final result without cancelling
  const final1 = await q.patient(t1.taskId, 1000);
  assert.equal(final1.still_working, false);
  assert.equal(final1.status, "completed");
  assert.equal(final1.result, "res-1");

  const final2 = await q.patient(t2.taskId, 1000);
  assert.equal(final2.status, "completed");
  assert.equal(final2.result, "res-2");

  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
});

test("ControlPlaneServer + RemoteCore: 3 concurrent clients elect 1 Owner and 2 Remotes sharing 1 queue", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gd-cp-"));
  const tokenPath = path.join(tmp, "token");
  const testPort = 18788 + Math.floor(Math.random() * 1000);

  let callSeq = 0;
  const q = new SerialTaskQueue();
  const fakeCore = {
    async status() {
      return { ready: true, seq: ++callSeq, queue: q.getStats() };
    },
    async initProject(a) {
      return { created: true, workspace: a.workspace };
    },
    async mountProject(a) {
      return { mounted: true, workspace: a.workspace };
    },
    async setModel(a) {
      return { model: a.model ?? "carbon_max" };
    },
    async ask(a) {
      const { taskId } = q.enqueue("ask", async () => {
        await new Promise((r) => setTimeout(r, 40));
        return { reply_text: `echo:${a.prompt}` };
      });
      return await q.patient(taskId, 2000);
    },
    async wait(a) {
      return await q.patient(a.task_id, 2000);
    },
    async readLast() {
      return { text: "last" };
    },
  };

  const s1 = new ControlPlaneServer(fakeCore, { port: testPort, tokenPath });
  const s2 = new ControlPlaneServer(fakeCore, { port: testPort, tokenPath });
  const s3 = new ControlPlaneServer(fakeCore, { port: testPort, tokenPath });

  try {
    const [b1, b2, b3] = await Promise.all([s1.tryStart(), s2.tryStart(), s3.tryStart()]);
    const owners = [b1, b2, b3].filter(Boolean);
    assert.equal(owners.length, 1, "Exactly 1 server must win Owner election");

    const r1 = new RemoteCore({ port: testPort, tokenPath });
    const r2 = new RemoteCore({ port: testPort, tokenPath });

    const h1 = await r1.health();
    assert.equal(h1.ok, true);
    assert.equal(h1.role, "owner");

    const [a1, a2] = await Promise.all([
      r1.ask({ prompt: "from-remote-1", workspace: tmp }),
      r2.ask({ prompt: "from-remote-2", workspace: tmp }),
    ]);

    assert.equal(a1.status, "completed");
    assert.equal(a1.result.reply_text, "echo:from-remote-1");
    assert.equal(a2.status, "completed");
    assert.equal(a2.result.reply_text, "echo:from-remote-2");

    // Unauthorized request must be rejected with 401
    const unauth = await fetch(`http://127.0.0.1:${testPort}/health`, {
      headers: { "x-geminidock-token": "wrong-token" },
    });
    assert.equal(unauth.status, 401);
  } finally {
    await Promise.all([s1.close(), s2.close(), s3.close()]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
