# desktop-delegate

> 本项目由原 `geminidock-win` 正式更名升级而来，现已演进为 **可扩展的 Windows 原生 UIA 多 Electron 桌面端 MCP 代理平台**，已原生支持 **Gemini 桌面端（Task Mode + Carbon）** 与 **Kimi 桌面端（Work 模式）** 并行任务调度，并预留插件架构以横向扩展 **Codex / ZCode / Claude / DeepSeek** 等任意 Electron 桌面端。

仓库地址：https://github.com/Cambridge1995/desktop-delegate

---

## 本次重大更新（新增 Kimi 桌面端控制与多端并行架构）

1. **新增普通 Kimi 桌面端（Work 模式）原生 UIA 控制**：
   - 仅使用官方无障碍参数 `--force-renderer-accessibility --hidden --start-minimized` + Windows 原生 `.NET Framework 4.x UIAutomationClient`（`bin/KimiUiaWorker.exe`），**不提取 Token、不抓包、不逆向私有接口**。
   - **静默最小化与剪贴板保护**：全程以 `SW_SHOWMINNOACTIVE` 后台运行，粘贴发送瞬间自动备份/恢复剪贴板与原前台窗口，自动通过原生 `#32770` 文件夹选择框静默挂载任意本地工作目录。
   - **本地文件 Handoff 协议**：约定 `.kimi-task/<task_id>/result.md` + `DONE` 标记文件，支持多轮追问（`round-N/result.md`），无损回传大段 Markdown 与代码结果。
   - **高危操作安全边界**：检测到权限审批弹窗（如执行高危命令/删除文件弹出 `允许` / `批准` / `确认执行` / `拒绝` 等按钮）时，**绝不自动点击允许**，立即返回 `needs_approval` 状态交由人工确认。
   - **不写死模型**：默认完全沿用你在 Kimi 桌面端手动选定的当前模型（如 `K3.2 Flash`、`K3.1 Pro` 或未来新模型），同时保留按需通过 `model` 参数或 `KIMI_DEFAULT_MODEL` 环境变量动态切换的能力。
2. **Gemini + Kimi 双端并行调度（派发不打架、执行真并行）**：
   - **全局瞬时 UI 互斥锁（`GlobalUiMutex`）**：仅在“挂载目录 + 粘贴 Prompt + 发送”的 ~1–2 秒内串行，杜绝多桌面端抢占剪贴板、焦点或目录选择弹窗。
   - **按 Provider 独立执行队列**：提交后立即释放 UI 锁，Gemini 与 Kimi 在后台**同时并发执行不同任务**，并支持 `delegate_wait` 并行等待全部结果。
3. **自动对话轮换（防止上下文过长导致思维退化）**：
   - Gemini 与 Kimi 均内置持久化任务计数，默认每个对话框承载 **3 个 task** 后自动开启全新对话框并重新挂载目录。
   - 支持灵活调整：通过 `DELEGATE_MAX_TASKS_PER_CONVERSATION` 环境变量或单次调用参数 `max_tasks_per_conversation` 设置为**任意正整数**（如 `2`、`5`、`10`、`50`），设为 **`0`** 表示无限制（不自动切换）。
4. **100% 向后兼容**：完整保留原有 `gemini_*` MCP 工具、会话池、`geminidock` CLI 与 `geminidock-colab` 桥接。

---

## 已接入与可扩展的桌面端 Provider

| Provider ID | 目标桌面端 | 原生 Worker | 状态 |
| :--- | :--- | :--- | :--- |
| `gemini` | Gemini Windows Desktop（Task Mode + Carbon + 会话池） | `bin/UiaWorker.exe` | ✅ 已实测验证 |
| `kimi` | Kimi Windows Desktop（Work Mode + 剪贴板保护 + 审批守卫） | `bin/KimiUiaWorker.exe` | ✅ 已实测验证 |
| `codex` / `zcode` / `claude` / `deepseek` | 任意 Electron / Chromium 桌面端 | 实现 `DesktopProvider` 接口即可接入 | 🧩 插件化预留 |

---

## 统一 MCP 工具（推荐）

| 工具名 | 说明 |
| :--- | :--- |
| `delegate_providers` | 列出所有已注册桌面端适配器及能力矩阵 |
| `delegate_dispatch` | 向指定 `provider`（`gemini` / `kimi`）派发单个后台任务 |
| `delegate_dispatch_batch` | **一次调用同时给 Gemini 和 Kimi 派发不同任务，后台真正并行执行** |
| `delegate_status` | 查询全部/指定桌面端或指定 `task_id` 实时状态、队列与审批弹窗状态 |
| `delegate_wait` | 等待单个 `task_id` 或**并行等待多个 `task_ids` 全部完成**（遇审批弹窗立即中断上报） |
| `delegate_read_result` | 按 `task_id` 自动路由，无损读回对应 Handoff Markdown 结果 |
| `delegate_followup` | 自动路由回原 Gemini 或 Kimi 会话继续追问 |

---

## 快速构建与测试

```powershell
npm install
npm run build                    # 编译 bin/UiaWorker.exe + bin/KimiUiaWorker.exe + dist/
npm test                         # 运行全部 21 项单元测试
node scripts/dual-e2e-test.mjs   # 真实 Gemini + Kimi 双端并行 stdio MCP 联调
```

---

## `mcp_config.json` 配置示例

```json
{
  "mcpServers": {
    "desktop-delegate": {
      "command": "node",
      "args": ["D:\\.project\\desktop-delegate\\dist\\index.js"],
      "env": {
        "DELEGATE_MAX_TASKS_PER_CONVERSATION": "3"
      }
    }
  }
}
```

- `DELEGATE_MAX_TASKS_PER_CONVERSATION`：可选，默认 `3`（任意正整数，设为 `0` 表示不自动轮换）。
- `DELEGATE_STATE_DIR`：可选，默认 `~/.delegate/state/`（存放会话池、对话轮换计数与任务记录）。
- `KIMI_DEFAULT_MODEL`：可选，默认留空（尊重 Kimi 桌面端当前手动选择的模型）。

---

## 如何横向扩展新的 Electron 桌面端（3 步）

1. **测绘 UIA 选择器**：带 `--force-renderer-accessibility` 启动目标 Electron 桌面端，将关键控件名称外置到 `config/providers/<name>.json`。
2. **实现 `DesktopProvider` 适配器**：新增 `src/providers/<name>-provider.ts`，实现 `src/providers/types.ts` 中的 `DesktopProvider` 接口（派发瞬间通过 `this.uiMutex.runExclusive(...)` 保护）。
3. **注册到编排器**：在 `src/index.ts` 中调用 `orchestrator.register(new MyProvider({ uiMutex: orchestrator.uiMutex }))`，立即自动获得 `delegate_dispatch_batch` 跨端并行与 `delegate_wait` 并发等待能力。
