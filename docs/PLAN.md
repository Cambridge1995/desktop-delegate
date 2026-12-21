# GeminiDock-Win 项目实施计划书与任务清单

> **项目定位**：面向 GitHub 开源的 Windows 版 Gemini 桌面端 MCP Server  
> **必读关联**：[../AGENTS.md](../AGENTS.md) ｜ [ARCHITECTURE.md](ARCHITECTURE.md) ｜ [DECISIONS.md](DECISIONS.md)  
> **执行原则**：**测绘先行（零盲猜）、最小可验证切片、每阶段硬门禁、全量开源可迁移**。

---

## 一、目标仓库结构规划

```text
geminidock-win/
├─ AGENTS.md                   新对话接手宪章（常驻规则与决策快照）
├─ README.md                   面向 GitHub 用户的安装、使用、配置与排障指南
├─ LICENSE                     开源协议（如 MIT / ISC）
├─ .gitignore                  忽略 dist/、bin/、node_modules/、日志与本地临时文件
├─ package.json
├─ tsconfig.json
├─ docs/
│  ├─ ARCHITECTURE.md          项目架构书
│  ├─ PLAN.md                  本实施计划书与任务清单
│  ├─ DECISIONS.md             前期决策与实机探测记录（ADR）
│  └─ uia-map.md               Phase 0 实机 UIA 测绘记录（脱敏版，不含个人对话标题）
├─ config/
│  ├─ selectors.json           外置 UIA 选择器（中英文双语兼容）
│  └─ project.example.json     业务项目 .geminidock/project.json 示例模板
├─ uia-worker/                 Windows 自带 .NET Framework 4.x 原生 UIA Worker
│  ├─ Program.cs               常驻 NDJSON RPC 引擎（状态/模式/模型/挂载/收发/读取）
│  └─ build.ps1                自动定位系统自带 csc.exe 编译输出 bin/UiaWorker.exe
├─ src/                        TypeScript MCP Server
│  ├─ index.ts                 stdio MCP 入口 + patient() 45s 防超时
│  ├─ core.ts                  LocalCore 业务逻辑 + Zod 校验
│  ├─ bridge.ts                UiaWorker.exe 子进程生命周期与 NDJSON RPC
│  ├─ project-discovery.ts     向上自动发现 .geminidock/project.json + 安全路径校验
│  ├─ gemini-locator.ts        动态发现 %LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe
│  ├─ queue.ts                 串行任务队列与状态机
│  ├─ server.ts                127.0.0.1:8788 单主多从控制面
│  └─ remote.ts                RemoteCore 多客户端代理
├─ scripts/
│  ├─ start-gemini-a11y.cmd    动态发现最新版 Gemini.exe 并以普通权限+无障碍参数启动
│  └─ smoke-test.mjs           端到端冒烟验证脚本
└─ test/                       纯单元测试（零 UI 依赖，供 CI 与本地 `npm test` 运行）
```

---

## 二、分阶段任务清单与验收门禁（Checklist）

### Phase 0：UIA 实机测绘（零盲猜前置门禁）
- [x] **T0.1 测绘 `Carbon` 最高思考模式菜单**：展开 `打开模式选择器`，抓取菜单内所有选项的 `ControlType`、`Name`、`Pattern` 及切换后主按钮的状态文案变化。
- [x] **T0.2 测绘任务模式（Task Mode）全界面**：`Toggle` 开启 `[Button] Name='任务'` 后，扫描任务模式下的输入框、已挂载文件夹标识、连接/更换文件夹按钮。
- [x] **T0.3 测绘 Windows 原生目录选择对话框**：触发挂载文件夹按钮，记录弹出的 `#32770` 系统目录选择框内路径输入框与“选择文件夹”按钮的 UIA 节点及 `ValuePattern`/`InvokePattern` 行为，验证挂载后焦点恢复方案。
- [x] **T0.4 测绘长回复与代码块提取**：在任务模式下发一条带 Rust 代码块的短提示，等 `停止回答` 消失后，确认模型回复独立容器节点与底部完成态按钮（如 `复制`），验证 `TextPattern` 是否完整保留缩进与换行。
- [x] **T0.5 落盘测绘事实**：编写 `docs/uia-map.md`（**严格脱敏，禁止记录任何个人账号/邮箱/历史对话名**）并生成初版 `config/selectors.json`（含中英文键位结构）。
- **硬验收门禁（DoD）**：核心选择器 0 个 `unknown`；独立探测脚本跑通“切任务模式 → 挂测试目录 → 选 Carbon 最高思考 → 发送 → 读回代码块”。（✅ 2026-12-21 实机通过）

---

### Phase 1：原生常驻 UIA Worker（Windows 自带 `.NET Framework 4.x`）
- [x] **T1.1 编写零依赖构建脚本 `uia-worker/build.ps1`**：自动查找 `C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe` 与系统 `UIAutomationClient.dll` / `UIAutomationTypes.dll`，输出 `bin/UiaWorker.exe`（并在 `package.json` 的 `build` 脚本中串联）。
- [x] **T1.2 实现 `uia-worker/Program.cs` 常驻 NDJSON 协议**：
  - `status`：检测窗口、高权限 UIPI 错配（`ELEVATED_PRIVILEGE_MISMATCH`）、无障碍节点健康度、当前模式（对话/任务）、当前模型、当前已挂载目录名、是否正在生成；
  - `ensure_task_mode`：强制校验并切换到任务模式（Task Mode）；
  - `set_model`：校验并自动选择 `Carbon` 最高思考模式；
  - `mount_folder`：幂等检测已挂目录 → 历史列表零弹窗快路径 / 触发挂载 → 填充 `#32770` 路径并确认 → 校验挂载结果 → 恢复原前台窗口；
  - `new_chat`：新建/临时对话；
  - `send_prompt`：`ValuePattern.SetValue` 写入 + 回读校验 + `InvokePattern.Invoke` 点击发送；
  - `poll_reply`：返回 `is_generating` + 最新一条清洗后的完整回复文本。
- [x] **T1.3 支持外部加载 `config/selectors.json`**（中英文双语匹配，不硬编码文案）。
- **硬验收门禁（DoD）**：
  - 仅凭 Windows 自带 `csc.exe` 一次编译成功，无外部 NuGet/SDK 依赖；
  - 单次 `status` 耗时 `< 200ms`；连续后台收发稳定无崩溃、无焦点抢占。（✅ 2026-12-21 实机通过）

---

### Phase 2：TypeScript MCP Server 核心层
- [x] **T2.1 初始化工程**：创建 `package.json`（Node >= 22, `@modelcontextprotocol/sdk`, `zod`, `typescript`）、`tsconfig.json`、`.gitignore`、`config/project.example.json`。
- [x] **T2.2 实现 `src/gemini-locator.ts`**：动态扫描 `%LOCALAPPDATA%\Google\Gemini\app-*\Gemini.exe`（按语义版本排序取最新），支持 `GEMINIDOCK_GEMINI_EXE` 环境变量覆盖。
- [x] **T2.3 实现 `src/project-discovery.ts`**：从传入 `workspace` 向上自动查找 `.geminidock/project.json`，解析相对 `mount_path` 为规范绝对路径，校验本地目录安全边界（拒绝 UNC 与系统敏感目录），并实现 `initProjectConfig` 与任务交付清单路径/契约组装。
- [x] **T2.4 实现 `src/bridge.ts`**：托管 `bin/UiaWorker.exe` 常驻进程、NDJSON 请求-响应匹配、超时保护与崩溃自动拉起。
- [x] **T2.5 实现 `src/queue.ts`、`src/server.ts`、`src/remote.ts`**：复刻 `flow-mcp` 的 `127.0.0.1:8788`（支持 `GEMINIDOCK_PORT`）+ `~/.geminidock/token` 单主多从机制与串行任务队列。
- [x] **T2.6 实现 `src/core.ts` 与 `src/index.ts`**：注册 7 个 MCP 工具（`gemini_status`、`gemini_init_project`、`gemini_mount_project`、`gemini_set_model`、`gemini_ask`、`gemini_wait`、`gemini_read_last`），接入 45 秒 `patient()` 防超时机制与任务交付清单直写闭环；`gemini_ask` 内部强制串联 `ensure_task_mode → mount_folder → set_model(carbon_max) → send_prompt`。
- [x] **T2.7 编写纯单元测试 `test/*.test.mjs`**：覆盖 `.geminidock/project.json` 向上发现与路径安全拒绝、动态版本排序、回复文本清洗、串行队列、45s `patient()` 超时接力、单主多从选举。
- **硬验收门禁（DoD）**：
  - `npm run build`（自动编译 `UiaWorker.exe` + `tsc`）与 `npm test` 全部通过；
  - 3 进程并发启动测试：1 个 Owner、2 个 RemoteCore，共享同一队列。（✅ 2026-12-21 9/9 单测通过）

---

### Phase 3：一键启动与 Antigravity 集成验收
- [x] **T3.1 编写 `scripts/start-gemini-a11y.cmd`**：动态定位最新版 `Gemini.exe`，普通权限带 `--force-renderer-accessibility` 拉起（零硬编码盘符与版本号）。
- [x] **T3.2 编写 `scripts/smoke-test.mjs`、`scripts/doctor.ps1`、`scripts/setup-agent.ps1`、`scripts/setup-mcp.ps1`、`scripts/setup-colab.ps1`**：端到端冒烟验证、全项体检、一键多宿主接入、回环网关与 Colab GPU 扩展。
- [x] **T3.3 接入 Antigravity `mcp_config.json` 并完成实机端到端验收**：验证 Antigravity 无需人工介入即可自动挂载项目 → 锁定 `Carbon` 最高思考 → 后台提问并收回完整回复。
- **硬验收门禁（DoD）**：端到端全自动跑通，过程中无手动切窗口、无剪贴板污染、无 60 秒超时报错。（✅ 2026-12-21 通过）

---

### Phase 4：真实 Rust 项目实战联调
- [ ] **T4.1 在真实 Rust 业务项目根创建 `.geminidock/project.json`**（如 `mount_path: "."`）。
- [ ] **T4.2 演练双 Agent 闭环**：
  - 场景 A：Antigravity 调用 `gemini_ask` 让 Gemini 桌面端（Task Mode）直读 Rust 仓库做架构/生命周期诊断或直接改文件并落盘任务交付清单 → Antigravity 验收 + `cargo clippy` / `cargo test` 全绿；
  - 场景 B：Antigravity 提交前自动请 Gemini 做独立 Code Review。
- [ ] **T4.3 边界加固**：修补实战中遇到的长回答截断、网络抖动、目录切换重试等细节。

---

### Phase 5：GitHub 开源发布质检（迁移适配门禁）
- [x] **T5.1 零硬编码与隐私全仓库扫描**：正则扫描整个仓库（41 个文件），确认 0 泄漏（无本机用户名、真实邮箱、个人历史对话标题、写死盘符或具体版本号目录）。
- [x] **T5.2 全新目录迁移测试**：将仓库纯净拷贝到全新临时路径执行 `npm install && npm run build && npm test`，验证 100% 脱离原开发目录可独立运行（14/14 单测全绿）。
- [x] **T5.3 完善开源文档**：编写清晰的 `README.md`、`LICENSE`、`examples/` 与 `skills/`。
