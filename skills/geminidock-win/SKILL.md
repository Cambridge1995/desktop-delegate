---
name: geminidock-win
description: Dispatch independent coding, refactoring, testing, or repo-wide analysis tasks to the local Windows Gemini Desktop app (Task Mode + Carbon) in the background via MCP or CLI, using isolated project conversation pools and DONE-terminated delivery manifests.
---

# Using Local Windows Gemini Desktop as a Sub-Agent

Use `geminidock-win` MCP tools (`gemini_ask`, `gemini_followup`, `gemini_wait`, `gemini_status`, `gemini_pool_status`, `gemini_pool_prepare`) to delegate heavy local codebase work to official Gemini Windows Desktop in Task Mode.

## Startup & Launching Rule
- **Do NOT spawn `Gemini.exe` directly from an Agent sub-shell** (`Start-Process` / `child_process`): Electron inherits the parent Agent's shell environment and Job Object, which causes `GEMINI_PAGE_NOT_LOADED` (top bar loads, main `gemini.google.com` WebView stalls).
- Always let the user launch Gemini Desktop via their patched Desktop/Start Menu shortcut (already configured with `--force-renderer-accessibility --disable-backgrounding-occluded-windows`), or delegate via `explorer.exe` to the shortcut if needed.

## Collaboration & Delivery Manifest Contract

1. **Always pass `workspace`**: `geminidock-win` walks upwards from `workspace` to find `.geminidock/project.json` and mounts the resolved project root into Task Mode automatically.
2. **Prefer `use_manifest: true` (or explicit `output_file`)**: Gemini Task Mode can directly edit authorized project files and write a structured delivery manifest (ending with `DONE` on the last line) under `.geminidock/handoff/<task_id>.md`.
3. **Single-writer lock**: Do not concurrently edit the same target files while Gemini is executing a task; wait for the manifest `DONE` receipt, then run local build/test (`cargo check`, `npm test`, etc.) and `git commit`.
4. **Never retry on `MAYBE_SENT`**: If a send returns `MAYBE_SENT`, inspect the conversation or `gemini_status(task_id=...)` first to avoid duplicate dispatch.
5. **Follow up in the same conversation**: Use `gemini_followup(conv_id, workspace, prompt)` for revisions, test fixes, or incremental additions instead of starting from scratch.
