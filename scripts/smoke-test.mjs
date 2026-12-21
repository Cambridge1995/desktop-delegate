#!/usr/bin/env node
/**
 * End-to-end smoke test for geminidock-win against a live Gemini Windows Desktop instance.
 * Usage: node scripts/smoke-test.mjs [--live-ask]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalCore } from "../dist/core.js";

const liveAsk = process.argv.includes("--live-ask");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "geminidock-smoke-"));

const core = new LocalCore();
try {
  console.log("[smoke] 1. Checking Gemini Desktop status...");
  const st = await core.status();
  console.log("  status:", JSON.stringify({ ready: st.ready, mode: st.mode, model: st.model, elapsed_ms: st.elapsed_ms }));
  if (!st.ready) {
    throw new Error(`Gemini Desktop not ready: ${st.error_code ?? "UNKNOWN"} ${st.error_message ?? ""}`);
  }

  console.log("[smoke] 2. Initializing temporary project config...");
  const initRes = await core.initProject({ workspace: tmp, name: "smoke-demo" });
  console.log("  init:", JSON.stringify(initRes));

  console.log("[smoke] 3. Locking Carbon model...");
  const modelRes = await core.setModel({ model: "carbon_max" });
  console.log("  setModel:", JSON.stringify(modelRes));

  if (liveAsk) {
    console.log("[smoke] 4. Running live Task Mode + delivery manifest ask...");
    const askRes = await core.ask({
      workspace: tmp,
      prompt: "Read .geminidock/project.json and report the project name in the delivery manifest.",
      use_manifest: true,
      new_chat: true,
    });
    console.log("  ask:", JSON.stringify(askRes, null, 2));
  } else {
    console.log("[smoke] 4. Skipping live prompt send (pass --live-ask to test full Task Mode dispatch).");
  }

  console.log("[smoke] PASS");
} finally {
  await core.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}
