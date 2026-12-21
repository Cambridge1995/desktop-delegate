# GeminiDock-Win

[![Windows CI](https://github.com/Cambridge1995/geminidock-win/actions/workflows/ci.yml/badge.svg)](https://github.com/Cambridge1995/geminidock-win/actions/workflows/ci.yml)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0%20(No%20Claude)-red.svg)](LICENSE)

**把 Windows 官方 Gemini 桌面端（Task Mode + Carbon）封装为后台静默、多项目隔离的标准 MCP Server 与 CLI 子代理。**

> 零反代 · 零抓包 · 零二进制修改 · Windows 自带 `.NET Framework 4.x` 原生 UIA · 多项目会话池 · 任务交付清单闭环 · 可选 `desktop-commander` 回环网关 & Colab 无头 GPU 扩展

---

## 核心特性

- **100% 合规 Windows 原生 UIA**：仅通过官方放行的辅助功能参数 `--force-renderer-accessibility` 与 Windows 原生 UI Automation (`UiaWorker.exe`) 驱动已登录的官方 `Gemini.exe`（Electron 45+），全程不碰 CDP、不抢焦点、不占剪贴板。
- **零外部 SDK 门槛**：`UiaWorker.exe` 由 Windows 10/11 系统自带的 `.NET Framework 4.x` (`csc.exe` + `WPF\UIAutomationClient.dll`) 一键编译，单次热态 `status` 耗时 `< 20ms`，内置高权限 UIPI 错配检测（`ELEVATED_PRIVILEGE_MISMATCH`）。
- **强制任务模式 + 自动锁定 Carbon**：自动切入 Task Mode、校验并锁定 `Carbon` 模型（存在思考等级子菜单时自动切最高档）。
- **多项目自动发现与会话池隔离**：
  - 向上递归自动发现业务项目根 `<project-root>/.geminidock/project.json`（零全局硬编码路径）；
  - 优先通过已连接目录列表**零弹窗快路径**切换，新目录自动填写跨语言 `#32770` 对话框（`Aid=1152` / `Aid=1`）并恢复焦点；
  - 内置 `conv_pool.json` 多项目隔离会话池（自动回收死 PID 租约），支持同对话追问（`gemini_followup`）。
- **任务交付清单直写闭环与护栏**：
  - 启用 `use_manifest: true` 或指定 `output_file` 后，Gemini Task Mode 直接修改授权文件并将交付结果落盘至 `.geminidock/handoff/<task_id>.md`（末行 `DONE` 哨兵 + 中途停顿自动续跑）；
  - 内置 **45s `patient()` 防 60s MCP 超时**、`background: true` 异步派发、**输入框草稿保护（`ql-blank`）**、**`MAYBE_SENT` 防重发**、**工具确认卡自动放行**与**连续 3 次失败熔断器**。
- **单主多从控制面**：多窗口并发接入时自动在 `127.0.0.1:8788`（支持 `GEMINIDOCK_PORT`）选举 1 个 Owner，其余自动降级为 RemoteCore 代理，共享同一串行任务队列。
- **可选扩展**：
  - **`desktop-commander` 本地回环网关**（`scripts/setup-mcp.ps1`）：内置 17 工具 JSON Schema 清洗器（`gateway/dc-nohint.mjs`），修复 Google `RegisterDevice code=13`；
  - **Google Colab 无头 GPU 桥接**（`scripts/setup-colab.ps1` + `dist/colab-bridge.js`）：包装官方 `google-colab-cli`，提供 `T4/L4/G4/A100/H100/V5E1/V6E1` 无头算力 MCP 工具。

---

## 环境要求

- **Windows 10 / 11（64 位）**（系统自带 `.NET Framework 4.x`）
- **Node.js 22+**
- 已安装并登录官方 **Google Gemini Windows 桌面端**（`%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe`），且账号已开通 **任务模式（Task Mode）**

---

## 快速上手

### 1. 克隆与构建

```powershell
git clone https://github.com/Cambridge1995/geminidock-win.git
cd geminidock-win
npm install
npm run build
npm test
```

### 2. 以普通权限 + 无障碍参数启动 Gemini 桌面端

```cmd
scripts\start-gemini-a11y.cmd
```

> **重要**：请务必在**普通用户权限**下启动 `Gemini.exe`。若以管理员权限启动，Windows UIPI 会拦截普通权限进程访问 UIA 树（`gemini_status` 会返回 `ELEVATED_PRIVILEGE_MISMATCH`）。

### 3. 一键接入宿主 Agent 并为现有快捷方式追加无障碍参数

```powershell
# 自动幂等接入 Antigravity / Cursor / Claude Code（自动备份 .bak）、安装 Skill，
# 并自动为桌面/开始菜单/任务栏中现有的 Gemini 快捷方式追加 --force-renderer-accessibility（加 -SkipShortcuts 可跳过，不添加开机自启）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-agent.ps1 -Agent all

# 若同时需要 Colab 无头 GPU MCP，追加 -IncludeColab
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-agent.ps1 -Agent antigravity -IncludeColab

# 如需单独还原快捷方式修改：
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-a11y-shortcuts.ps1 -Uninstall

# 运行全项环境体检
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\doctor.ps1
```

重启宿主客户端（Antigravity / Cursor / Claude Code）即可生效。

---

## 业务项目配置（`.geminidock/project.json`）

在任意业务项目根目录放置 `.geminidock/project.json`（或调用 `gemini_init_project` 自动生成），参考 [config/project.example.json](config/project.example.json)：

```json
{
  "version": 1,
  "name": "my-rust-engine",
  "mount_path": ".",
  "handoff_dir": ".geminidock/handoff",
  "mode": "task",
  "model": "carbon_max",
  "notes": "Gemini Task Mode edits authorized files and writes DONE delivery manifests."
}
```

---

## MCP 工具一览（10 工具）

| 工具名 | 核心参数 | 说明 |
| :--- | :--- | :--- |
| `gemini_status` | `task_id?`, `all?` | 检查桌面端运行态、权限/无障碍、当前模式/模型/挂载目录、队列与会话池，或按 `task_id` 读取持久化状态与交付清单 |
| `gemini_init_project` | `workspace`, `name?` | 在业务项目根幂等生成 `.geminidock/project.json`（不覆盖已有文件） |
| `gemini_mount_project` | `workspace`, `new_chat?` | 向上自动发现项目配置 → 切入 Task Mode → 自动挂载本地目录 |
| `gemini_set_model` | `model?` | 校验并锁定 `Carbon`（存在思考等级子菜单时自动选最高档） |
| `gemini_ask` | `prompt`, `workspace`, `use_manifest?`, `output_file?`, `background?`, `wait_seconds?`, `new_chat?` | 一站式派活：租用隔离会话槽 → Task Mode → 自动挂载 → Carbon → 草稿保护 + `MAYBE_SENT` + 确认卡自动放行 + `DONE` 自动续跑 |
| `gemini_followup` | `conv_id`, `workspace`, `prompt`, `use_manifest?`, `output_file?`, `background?` | 按 `conv_id` 零弹窗切回已有对话继续追问或补改 |
| `gemini_wait` | `task_id`, `timeout_seconds?` | 轮询长思考任务（每次最多 45s，防 60s 客户端超时） |
| `gemini_read_last` | 无 | 无副作用读取当前会话最新一条完整回复（保留代码块语言标签与缩进） |
| `gemini_pool_status` | `workspace?` | 查看多项目隔离会话池槽位与熔断器状态 |
| `gemini_pool_prepare` | `workspace`, `count?` | 为目标项目预建 1–4 个空闲 Task Mode 复用槽位 |

---

## 独立 CLI 与可选扩展

```powershell
# 独立 CLI（也可通过 npm link 全局使用 `geminidock`）
node dist/cli.js status
node dist/cli.js pool-status
node dist/cli.js ask --dir C:\path\to\project --brief examples\brief-template.md --manifest

# 可选扩展 1：desktop-commander 本地回环网关（17 工具 Schema 清洗）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-mcp.ps1

# 可选扩展 2：Google Colab 无头 GPU 算力桥接（需先安装 uv）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\setup-colab.ps1 -HeadlessOnly
```

---

## 中英文选择器扩展

全部 UIA 控件定位规则外置在 [config/selectors.json](config/selectors.json)，优先使用语言无关的 `AutomationId` / `ClassName`，并内置简体中文与英文双语匹配。如遇 Gemini 前端改版，仅需更新 `config/selectors.json`，无需修改代码。

---

## 致谢

本项目的设计理念、多项目会话池、交付清单 `DONE` 哨兵、`desktop-commander` 17 工具 Schema 清洗与 Colab 无头 GPU 扩展均深受原版 macOS 开源项目 **[hejingzhouai/geminidock](https://github.com/hejingzhouai/geminidock)** 的启发，在此致以诚挚感谢。

---

## 合规与免责声明

- 本项目仅调用官方公开的辅助功能启动参数（`--force-renderer-accessibility`）与 Windows 原生 UI Automation API，**绝不修改客户端二进制、绝不绕过安全机制、绝不窃取或代理账号凭据**。
- 仅用于个人合法登录的桌面端正常使用额度；前端 UI 改版可能导致选择器暂时失效，使用风险由使用者自行承担。
- 许可协议：**[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)**（`LicenseRef-MITNC-1.0`）——除 Anthropic, PBC 及其关联/控股实体、爬虫与训练/评测管线外，其余所有个人与企业均享有完整 MIT 许可（可自由使用、修改、分发与商用）。
