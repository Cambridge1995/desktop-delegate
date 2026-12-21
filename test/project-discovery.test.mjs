import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildHandoffPrompt,
  discoverProject,
  initProjectConfig,
  resolveManifestPath,
  validateSafeLocalDirectory,
} from "../dist/project-discovery.js";

test("validateSafeLocalDirectory rejects UNC paths, drive roots, and Windows system directories", () => {
  assert.equal(validateSafeLocalDirectory("\\\\server\\share\\repo").valid, false);
  assert.equal(validateSafeLocalDirectory("C:\\").valid, false);
  assert.equal(validateSafeLocalDirectory("C:\\Windows").valid, false);
  assert.equal(validateSafeLocalDirectory("C:\\Windows\\System32").valid, false);
  assert.equal(validateSafeLocalDirectory("C:\\Program Files\\Something").valid, false);
  assert.equal(validateSafeLocalDirectory(os.tmpdir()).valid, true);
});

test("discoverProject walks upwards from nested subdir to find .geminidock/project.json", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gd-proj-"));
  try {
    const initRes = initProjectConfig(tmp, "demo-rust-app");
    assert.equal(initRes.created, true);
    assert.equal(fs.existsSync(initRes.configPath), true);

    // Idempotent second init does not overwrite
    const initAgain = initProjectConfig(tmp, "should-not-overwrite");
    assert.equal(initAgain.created, false);
    assert.equal(initAgain.config.name, "demo-rust-app");

    const nested = path.join(tmp, "crates", "core", "src");
    fs.mkdirSync(nested, { recursive: true });

    const discovered = discoverProject(nested);
    assert.equal(discovered.configFound, true);
    assert.equal(discovered.name, "demo-rust-app");
    assert.equal(discovered.projectRoot.toLowerCase(), path.resolve(tmp).toLowerCase());
    assert.equal(discovered.resolvedMountPath.toLowerCase(), path.resolve(tmp).toLowerCase());
    assert.equal(discovered.model, "carbon_max");

    // Delivery manifest resolution & prompt contract
    const manifestPath = resolveManifestPath(discovered, "task_123");
    assert.ok(manifestPath.endsWith(path.join(".geminidock", "handoff", "task_123.md")));

    const prompt = buildHandoffPrompt("Fix borrow checker issue", discovered, manifestPath);
    assert.match(prompt, /Fix borrow checker issue/);
    assert.match(prompt, /\.geminidock\/handoff\/task_123\.md/);

    // Reject path traversal outside project root
    assert.throws(() => resolveManifestPath(discovered, "task_123", "..\\..\\escape.md"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverProject falls back to workspace root when no config exists", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gd-fallback-"));
  try {
    const discovered = discoverProject(tmp);
    assert.equal(discovered.configFound, false);
    assert.equal(discovered.configPath, null);
    assert.equal(discovered.resolvedMountPath.toLowerCase(), path.resolve(tmp).toLowerCase());
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
