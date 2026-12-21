# desktop-delegate

> 前身为 `geminidock-win`，现已全面升级为 **可扩展的 Windows 原生 UIA 多 Electron 桌面端 MCP 代理平台**。

通过标准 **stdio MCP Server** + **Windows 原生 UI Automation (UIA)** + **本地文件 Handoff 协议**，将已登录的本地 Electron AI 桌面端（目前原生支持 **Gemini 桌面端** 与 **Kimi 桌面端**，并支持横向扩展 **Codex / ZCode / Claude / DeepSeek** 等任意 Electron 桌面端）变为可被主控 Agent **并发调度** 的后台子 Agent 集群。

---

## 核心架构特性

1. **零逆向 / 零抓包 / 零 Token 提取**：仅使用官方无障碍参数 `--force-renderer-accessibility` + Windows 系统自带 `.NET Framework 4.x UIAutomationClient`。
2. **双层并发调度引擎（派发不打架、执行真并行）**：
   - **全局瞬时 UI 互斥锁（`GlobalUiMutex`）**：仅在“挂载目录 + 输入 Prompt + 点击发送”的 1~2 秒瞬间串行，杜绝多桌面端抢占剪贴板、焦点或 `#32770` 文件夹弹窗。
   - **按 Provider 独立执行队列**：提交完成后立即释放 UI 锁，Gemini（Task Mode + Carbon）与 Kimi（Work Mode）**在后台真正并发执行不同任务**。
3. **安全边界守卫**：检测到高危命令/删除文件等权限审批弹窗时，**绝不自动点击允许**，立即返回 `needs_approval` 状态交由人工确认。
4. **100% 向后兼容**：保留全部原有 `gemini_*` MCP 工具与 CLI 能力。

---

## 已接入与可扩展的桌面端 Provider

| Provider ID | 目标桌面端 | 传输层 | 状态 |
| :--- | :--- | :--- | :--- |
| `gemini` | Gemini Windows Desktop（Task Mode + Carbon + 会话池） | `bin/UiaWorker.exe` | ✅ 已实测验证 |
| `kimi` | Kimi Windows Desktop（Work Mode + 剪贴板保护 + 审批守卫） | `bin/KimiUiaWorker.exe` | ✅ 已实测验证 |
| `codex` / `zcode` / `claude` / `deepseek` | 任意 Electron / Chromium 桌面端 | 实现 `DesktopProvider` 接口即可接入 | 🧩 插件化预留 |

---

## 统一 MCP 工具（推荐）

- `delegate_providers` — 列出所有已注册桌面端适配器及能力矩阵
- `delegate_dispatch` — 向指定 `provider`（`gemini` / `kimi`）派发单个后台任务
- `delegate_dispatch_batch` — **一次调用同时给多个桌面端派发不同任务，后台真正并行执行**
- `delegate_status` — 查询全部/指定桌面端或指定 `task_id` 实时状态与审批弹窗状态
- `delegate_wait` — 支持单任务等待，或**并行等待多个 `task_ids` 全部完成**
- `delegate_read_result` — 按 `task_id` 自动路由，无损读回对应 Handoff Markdown 结果
- `delegate_followup` — 自动路由回原桌面端会话继续追问

---

## 构建与测试

```powershell
npm install
npm run build      # 编译 bin/UiaWorker.exe + bin/KimiUiaWorker.exe + dist/
npm test           # 运行全部单元测试
node scripts/dual-e2e-test.mjs  # 真实双端并行 stdio MCP 联调
```

---

## `mcp_config.json` 配置示例

```json
{
  "mcpServers": {
    "desktop-delegate": {
      "command": "node",
      "args": ["D:\\.project\\desktop-delegate\\dist\\index.js"]
    }
  }
}
```
*(若尚未重命名本地目录，路径暂填 `D:\\.project\\geminidock-win\\dist\\index.js`。)*

---

## 如何横向扩展新的 Electron 桌面端（3 步）

1. **测绘 UIA 选择器**：带 `--force-renderer-accessibility` 启动目标 Electron 桌面端，将关键控件名称外置到 `config/providers/<name>.json`。
2. **实现 `DesktopProvider` 适配器**：新增 `src/providers/<name>-provider.ts`，实现 `src/providers/types.ts` 中的 `DesktopProvider` 接口（派发瞬间通过 `this.uiMutex.runExclusive(...)` 保护）。
3. **注册到编排器**：在 `src/index.ts` 中调用 `orchestrator.register(new MyProvider({ uiMutex: orchestrator.uiMutex }))`，立即自动获得 `delegate_dispatch_batch` 跨端并行与 `delegate_wait` 并发等待能力。
