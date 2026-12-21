import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compareVersionsDesc, locateGeminiExecutable } from "../dist/gemini-locator.js";

test("compareVersionsDesc sorts semantic versions numerically descending", () => {
  const versions = ["1.9.0", "1.29.2", "1.30.0", "1.29.10", "2.0.0"];
  versions.sort(compareVersionsDesc);
  assert.deepEqual(versions, ["2.0.0", "1.30.0", "1.29.10", "1.29.2", "1.9.0"]);
});

test("locateGeminiExecutable selects highest semver app-* directory under LOCALAPPDATA", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gd-loc-"));
  try {
    const base = path.join(tmp, "Google", "Gemini");
    for (const dir of ["app-1.9.0", "app-1.29.2", "app-1.30.1", "app-not-a-ver"]) {
      const full = path.join(base, dir);
      fs.mkdirSync(full, { recursive: true });
      fs.writeFileSync(path.join(full, "Gemini.exe"), "stub");
    }

    const found = locateGeminiExecutable({ env: { LOCALAPPDATA: tmp } });
    assert.ok(found);
    assert.equal(found.version, "1.30.1");
    assert.equal(found.source, "localappdata_scan");
    assert.equal(found.executablePath, path.join(base, "app-1.30.1", "Gemini.exe"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("locateGeminiExecutable honors GEMINIDOCK_GEMINI_EXE override", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gd-ovr-"));
  try {
    const customDir = path.join(tmp, "app-9.9.9");
    fs.mkdirSync(customDir, { recursive: true });
    const exe = path.join(customDir, "Gemini.exe");
    fs.writeFileSync(exe, "stub");

    const found = locateGeminiExecutable({ env: { GEMINIDOCK_GEMINI_EXE: exe } });
    assert.ok(found);
    assert.equal(found.source, "env_override");
    assert.equal(found.executablePath, exe);
    assert.equal(found.version, "9.9.9");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
