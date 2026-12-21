# GeminiDock-Win 项目架构书

> **项目名称**：`geminidock-win`（Windows 版 Gemini 桌面端 MCP 桥接服务）  
> **发布定位**：**开源可迁移项目（计划发布至 GitHub）**，任何 Windows 10/11 用户克隆安装后均可零硬编码即插即用  
> **编写日期**：2026-12-21  
> **核心目标**：通过合法的 Windows 原生 UI Automation（UIA）协议，将已登录的官方 Gemini Windows 桌面端（Electron 45+）封装为后台可调度的 MCP Server，实现 **Antigravity（本地总控/读写/编译）+ Gemini 桌面端（强制 Task Mode 挂载本地仓库 + Carbon 最高思考模式）** 的全自动双 Agent 协同开发闭环。

---

## 一、背景与技术路线定型

基于实机探测与架构评估，本项目的核心技术选型如下（完整决策依据见 [DECISIONS.md](DECISIONS.md)）：

1. **为什么不走 CDP（远程调试端口）**：官方 `Gemini.exe` 启动时显式拦截 `--remote-debugging-port` 等调试开关（`refusing to start`）。本项目严守安全底线，**绝不做二进制修改、破解或安全绕过**。
2. **为什么不走 `gemini-cli` 个人端**：Google 已于 2026-06-18 停止个人及消费级 AI Pro/Ultra 账号通过 Google 账号登录传统 `gemini-cli`。
3. **为什么项目必须留在本地 SSD 而非 Google Drive**：Rust 等工程在编译时会在 `target/` 产生数万碎文件，放网盘会导致编译暴慢与频繁文件锁冲突。通过 Gemini 桌面端 **Task Mode 本地挂载**，可在不牺牲本地编译速度的前提下让 Gemini 直读全库。
4. **为什么选择 `--force-renderer-accessibility` + Windows UIA（已实测通过）**：
   - `[已实测]` `Gemini.exe` 放行合法辅助功能参数 `--force-renderer-accessibility`，正常启动并展开 150+ 完整内部 DOM UIA 节点；
   - `[已实测]` 核心控件全部支持原生 Control Pattern，可实现**后台静默写入、发送与读取**（不抢焦点、不占剪贴板）。

---

## 二、总体架构设计

```mermaid
flowchart TB
    AGY["Antigravity / MCP 客户端"]
    PROJ["目标业务项目目录 (<workspace>)\n.geminidock/project.json"]

    subgraph MCP["geminidock-win (TypeScript MCP Server)"]
        IDX["index.ts\nstdio MCP 入口 + patient() 45s 防超时"]
        LOCK["server.ts / remote.ts\n单主多从 (127.0.0.1:8788 + Token)"]
        QUEUE["queue.ts\n串行任务队列 + 状态机"]
        CORE["core.ts\n项目自动发现 / 模型守卫 / 挂载编排 / 文本清洗"]
    end

    subgraph BRIDGE["uia-worker (常驻原生 UiaWorker.exe)"]
        NDJSON["NDJSON stdin/stdout RPC"]
        UIA["Windows 原生 .NET Framework 4.x UIA\nValue / Invoke / Toggle / ExpandCollapse / Text"]
        DLG["原生目录对话框处理器\n自动填充路径并确认挂载"]
    end

    subgraph GEMINI["Gemini Windows 桌面端 (Electron 45+)"]
        UI["https://gemini.google.com/app\n(--force-renderer-accessibility)"]
        CONN["GeminiConnector.exe\nTask Mode 本地文件夹沙盒"]
    end

    AGY -- "MCP stdio (传入 workspace 路径)" --> IDX
    PROJ -. "向上自动发现 .geminidock/project.json" .-> CORE
    IDX --> LOCK --> QUEUE --> CORE
    CORE -- "NDJSON 长连接" --> NDJSON --> UIA
    UIA --> UI
    DLG -. "仅在切换/首次挂载目录时" .-> UI
    UI <--> CONN <--> PROJ
    AGY -- "本地读写 / cargo check & test / git" --> PROJ
```

### 架构分层与零门槛可移植设计

| 层级 | 技术栈 | 核心职责与可迁移性保障 |
| :--- | :--- | :--- |
| **MCP 协议与调度层** | Node.js 22+ / TypeScript (`@modelcontextprotocol/sdk` + `zod`) | 暴露标准 MCP 工具；单主多从防多窗口并发打架；串行队列；`patient()` 45s 防 60 秒超时 |
| **原生 UIA 桥接层** | **Windows 自带 `.NET Framework 4.x`（`csc.exe` + `UIAutomationClient`）** | 编译为轻量 `UiaWorker.exe` 常驻进程，通过 `stdin/stdout` NDJSON 通信；**任何 Windows 10/11 机器无需安装 .NET SDK 即可直接构建运行** |
| **选择器与配置层** | `config/selectors.json` + 业务项目 `<root>/.geminidock/project.json` | 全部 UIA 文案外置并支持中英文双语匹配；项目配置随业务仓库走，**零全局写死路径** |
| **宿主发现层** | 动态路径探测 | 自动扫描 `%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe`（按语义版本号取最新），支持 `GEMINIDOCK_GEMINI_EXE` 环境变量覆盖 |

---

## 三、五大核心子系统详设

### 3.1 进程动态发现与权限守卫（防 UIPI 坑）
- **动态定位 `Gemini.exe`**：绝不写死 `app-1.29.2` 等版本号；运行时扫描 `%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe` 并按版本号降序选择最新可执行文件，同时允许环境变量 `GEMINIDOCK_GEMINI_EXE` 覆盖。
- **权限与无障碍自检**：
  1. 检查 `Gemini.exe` 是否运行；
  2. 检测是否处于管理员高权限（UIPI 错配）：若普通权限进程无法读取主进程模块/命令行，立即返回 `ELEVATED_PRIVILEGE_MISMATCH` 错误并提示以普通权限重启；
  3. 检查 `RootWebArea` 节点数，若 ≤ 20 则判定未带 `--force-renderer-accessibility` 启动，返回清晰指引或按授权脱离 Job Object 启动。

### 3.2 强制任务模式（Task Mode）
- **硬约束**：Antigravity 向 Gemini 桌面端发布任何项目任务时，**必须运行在任务模式（Task Mode）**，禁止停留在普通聊天/对话模式。
- 每次发任务前，Worker 自动读取 `[Button] Name='任务'`（及英文等价名）的 `TogglePattern.ToggleState`；若未开启，先自动 `Toggle()` 切入任务模式再执行后续挂载与提问。

### 3.3 自动选择 `Carbon` 最高思考模式
- 每次调用 `gemini_ask` 或 `gemini_set_model` 时自动校验：
  1. `[已实测]` 读取模式选择器按钮（`打开模式选择器，当前模式为“<模型名>”`）；
  2. 若已是 `Carbon` 且处于最高思考档位则幂等跳过；
  3. 否则通过 `ExpandCollapsePattern.Expand()` 展开菜单，精准选中 `Carbon` 最高思考档位并校验状态更新。
  4. **`[待 Phase 0 实机 UIA 测绘]`**：记录下拉菜单中 `Carbon` 与最高思考档位的确切 `ControlType`、`Name` 与 `Pattern`，固化到 `config/selectors.json`。

### 3.4 基于 `.geminidock/project.json` 的自动发现与自动挂载

为确保项目完全可迁移、适合上传 GitHub、且适配任意多项目切换，**彻底不设写死盘符的全局项目表**，只采用各业务项目根目录自描述配置：

#### 1. 业务项目配置契约（`<project-root>/.geminidock/project.json`）
```json
{
  "version": 1,
  "name": "my-rust-engine",
  "mount_path": ".",
  "mode": "task",
  "model": "carbon_max",
  "notes": "可选：项目背景与只读约束说明"
}
```
- `mount_path`：默认为 `"."`（即 `.geminidock` 所在项目根目录），**始终相对项目根解析**，避免在业务仓库里写死开发者本机盘符；
- `handoff_dir`：默认为 `".geminidock/handoff"`，用于存放 Antigravity 与 Gemini Task Mode 之间的**任务交付清单**（Gemini 直接修改本地文件并将结构化交付结果落盘至此，无需经 UIA 搬运超长正文）；
- **向上自动发现**：Antigravity 调用 `gemini_mount_project` / `gemini_ask` 时只需传入当前工作区路径 `workspace`（任意子目录亦可），`geminidock-win` 自动向上级目录查找 `.geminidock/project.json` 并解析出规范绝对路径；
- **无配置文件兜底**：若目标目录尚未建 `.geminidock/project.json`，可直接回退挂载传入的 `workspace` 根目录，并提示可选调用 `gemini_init_project` 生成标准配置模板。

#### 2. 自动挂载状态机（`ensureProjectMounted(resolvedPath)`）
1. **路径安全校验**：验证目标路径存在且为普通本地目录（拒绝 UNC 网络路径与系统敏感根目录如 `C:\Windows`）。
2. **强制切入任务模式**：确保 `[Button] Name='任务'` 为 `On`。
3. **幂等检查**：读取 Task Mode 界面当前已挂载目录标识；若已挂载同一路径则直接跳过（零弹窗）。
4. **自动挂载新目录**：
   - 点击 Task Mode 的“连接/切换本地文件夹”按钮；
   - 监听 Windows 原生目录选择对话框（`#32770`）；
   - 通过 UIA 向路径输入框写入 `resolvedPath`，调用“选择文件夹”按钮确认；
   - 校验界面出现目标文件夹标识，并恢复操作前的原前台窗口句柄。
5. **`[待 Phase 0 实机 UIA 测绘]`**：实测 Task Mode 内的挂载/切换按钮、已挂载标识与系统目录对话框的确切 UIA 控件树。

### 3.5 后台静默收发、防 60 秒超时与回复抽取
- **串行与单主多从**：复用 `flow-mcp` 成熟的 `127.0.0.1:8788`（端口可通过 `GEMINIDOCK_PORT` 配置）+ 本地一次性 Token 机制，多客户端自动选举 1 个 `LocalCore` Owner，其余降级为 `RemoteCore` 代理，共用串行队列防止串台。
- **后台写入与发送**：`[已实测]` `ValuePattern.SetValue` 写入输入框 + 回读校验 → `InvokePattern.Invoke` 点击发送。
- **完成判定**：`[已实测]` 检测 `停止回答` 按钮出现并等待其消失 + 连续 2 次（间隔 1.5s）回复文本稳定 + 底部完成态按钮出现。
- **45 秒 `patient()` 防超时**：Carbon 最高思考常超 60 秒；单次 MCP 调用在 45 秒内未完成时返回 `{ still_working: true, task_id, elapsed_s }`，后台继续跑，由 `gemini_wait(task_id)` 轮询取回完整回复。
- **精准回复抽取**：`[待 Phase 0 实测]` 定位最新一条模型回复子容器，过滤侧边栏与免责声明，确保 Rust 代码块缩进与换行完整保留。

---

## 四、MCP 工具接口清单（MVP）

| 工具名 | 只读 | 核心参数 | 功能说明 |
| :--- | :---: | :--- | :--- |
| `gemini_status` | 是 | 无 | 检查桌面端运行态、权限/无障碍是否就绪、当前模式（是否任务模式）、当前模型、当前挂载目录、队列状态 |
| `gemini_init_project` | 否 | `workspace`, `name?` | 在目标业务项目根生成标准 `.geminidock/project.json` 模板（安全幂等，不覆盖已有文件） |
| `gemini_mount_project` | 否 | `workspace`, `new_chat?` | 自动发现 `.geminidock/project.json` → 切入任务模式 → 自动挂载目标项目目录（已挂载则幂等跳过） |
| `gemini_set_model` | 否 | `model`（默认 `carbon_max`） | 自动校验并切换至 `Carbon` 最高思考模式 |
| `gemini_ask` | 否 | `prompt`, `workspace`, `model?`, `new_chat?` | 一站式调用：**强制任务模式 → 自动发现并挂载项目 → 自动锁定 `Carbon` 最高思考 → 后台写入发送** → 45s 内返回结果或 `task_id` |
| `gemini_wait` | 是 | `task_id`, `timeout_seconds?` | 轮询长思考任务，40s 内返回阶段状态或最终回复正文 |
| `gemini_read_last` | 是 | 无 | 无副作用重读当前会话最后一条完整回复 |

---

## 五、开源发布与安全/隐私红线（GitHub 适配）

1. **零硬编码路径**：所有脚本与代码使用 `%LOCALAPPDATA%`、`%USERPROFILE%`、`os.homedir()`、`path.resolve()` 与环境变量，支持任意盘符与任意目录运行。
2. **零个人隐私泄漏**：`.gitignore` 屏蔽所有运行日志、临时快照、Token 与本机测试输出；仓库与文档中严禁出现真实邮箱、账号名、个人历史对话标题或 OAuth 信息。
3. **中英文 UI 兼容**：`config/selectors.json` 抽象控件定位规则，默认内置中文与英文两套候选名称/正则，方便不同系统语言的 GitHub 用户使用或自行扩展。
4. **合规声明**：`README.md` 明确说明仅使用官方无障碍辅助参数与 Windows 原生 UIA，不修改客户端、不触碰账号密码、自动化界面受前端改版影响需自行承担使用风险（参考 `flow-mcp` 的开源免责规范）。
