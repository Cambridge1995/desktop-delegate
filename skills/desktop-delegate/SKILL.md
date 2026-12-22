---
name: desktop-delegate
description: Dispatch independent coding, refactoring, testing, or repo-wide analysis tasks in parallel to local Windows Electron AI desktop apps (Gemini Desktop Task Mode + Carbon, Kimi Desktop Work Mode, and extensible harnesses) via the `desktop-delegate` stdio MCP server, with automatic dialog rotation, local Handoff files, and approval safety guards.
---

# Using `desktop-delegate` Multi-Desktop MCP

Use `desktop-delegate` MCP tools (`delegate_providers`, `delegate_dispatch`, `delegate_dispatch_batch`, `delegate_status`, `delegate_wait`, `delegate_read_result`, `delegate_followup`) to delegate heavy local codebase or research work concurrently to **Gemini Desktop (Task Mode)** and **Kimi Desktop (Work Mode)**. Legacy `gemini_*` tools remain available for backward compatibility.

- **Local install path**: `D:\.project\desktop-delegate`
- **Runtime state directory**: `~/.delegate/state/` (persists Gemini conversation pools, Kimi workspace dialog rotation counts, and task metadata; override via `DELEGATE_STATE_DIR`).

## Parallel Dispatch & Dialog Rotation

1. **Simultaneous multi-app dispatch**: Use `delegate_dispatch_batch` to assign different tasks to `gemini` and `kimi` in one call. A global transient UI mutex serializes only the ~1–2s UI submission window; execution and `delegate_wait(task_ids=[...])` run fully in parallel.
2. **Automatic dialog rotation**: Both Gemini and Kimi rotate to a fresh conversation automatically after **3 tasks** by default to avoid context bloat. Override per call with `max_tasks_per_conversation` (any positive integer, or `0` for unlimited) or globally via `DELEGATE_MAX_TASKS_PER_CONVERSATION`. Pass `new_chat: true` to force immediate rotation.
3. **Model selection**: Kimi respects whatever model is currently selected in Kimi Desktop (not hardcoded); pass `model` or set `KIMI_DEFAULT_MODEL` only when you explicitly want to switch. Gemini defaults to Carbon Task Mode.

## Startup & Safety Boundaries

- **Gemini Desktop launch**: Do **NOT** spawn `Gemini.exe` directly from an Agent sub-shell (`Start-Process` / `child_process`), as Electron inherits the Job Object and stalls WebView loading. Launch via the Desktop/Start Menu shortcut patched with `--force-renderer-accessibility --disable-backgrounding-occluded-windows`.
- **Kimi Desktop launch**: Runs silently with `--force-renderer-accessibility --hidden --start-minimized` and preserves clipboard & foreground focus.
- **High-risk approval guard**: If Kimi Work pops up a permission approval dialog (e.g. destructive commands / file deletion), `desktop-delegate` **never auto-clicks Allow** and immediately halts with `needs_approval` for human confirmation.
- **Single-writer lock**: Do not concurrently edit the same files while Gemini or Kimi is executing a task. Wait for `DONE` (`delegate_wait`), read results via `delegate_read_result`, then run local verification (`npm test`, `cargo check`, etc.) and `git commit`.
- **Follow-ups**: Use `delegate_followup(task_id, prompt)` to continue in the same Gemini or Kimi conversation without losing context.
