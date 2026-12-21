# Gemini Windows 桌面端 UIA 实机测绘手册（Phase 0）

> **测绘日期**：2026-12-21  
> **目标应用**：官方 Gemini Windows 桌面端（Electron 45+，普通用户权限 + `--force-renderer-accessibility`）  
> **隐私声明**：本文档已严格脱敏，不包含任何个人账号、邮箱、历史对话标题或本机绝对路径。  
> **关联配置**：[../config/selectors.json](../config/selectors.json)

---

## 一、窗口与进程启动关键事实

1. **主窗口定位**：
   - `ControlType`: `Window`
   - `ClassName`: `Chrome_WidgetWin_1`
   - `Name`: `Gemini`（排除隐藏的辅助窗口 `Google Gemini` / `Chrome_WidgetWin_0`）
   - `RootWebArea`: `[Document] AutomationId='RootWebArea'`（启动并展开无障碍后，后代节点数约 `130+`；未开启无障碍时仅约 `14` 个外框节点；高权限 UIPI 错配时仅 `1` 个空 `Pane`）。
2. **启动上下文约束（重要实测发现）**：
   - 必须通过**普通交互式用户上下文**（如 `Start-Process` 或独立 `scripts/start-gemini-a11y.cmd`）启动 `Gemini.exe --force-renderer-accessibility`；
   - 通过 WMI (`Win32_Process.Create`) 脱离会话环境拉起的实例虽能创建窗口，但其 `RootWebArea` 可能保持空节点状态，无法展开 DOM UIA 树。
3. **零依赖编译路径（Windows 自带 `.NET Framework 4.x`）**：
   - 编译器：`%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`
   - 原生 UIA 引用库（系统自带，无需安装 .NET SDK）：
     - `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationClient.dll`
     - `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\WPF\UIAutomationTypes.dll`
     - `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\WPF\WindowsBase.dll`

---

## 二、核心控件 UIA 测绘表

### 2.1 模式切换（对话模式 / 任务模式）

| 逻辑角色 | ControlType | ClassName / 特征 | 中文 Name | 支持 Patterns | 实测行为 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 对话模式按钮 | `Button` | `gem-segmented-button-action` | `对话` | `Toggle`, `ScrollItem` | `ToggleState = On/Off` |
| **任务模式按钮（强制）** | `Button` | `gem-segmented-button-action` | `任务` | `Toggle`, `ScrollItem` | `ToggleState = Off -> On` 后立即切入 Task Mode，输入框占位变为 `描述任务`，并出现 `folder-chip` 按钮 |

### 2.2 模型选择器与 `Carbon` 最高思考模式（T0.1）

| 逻辑角色 | ControlType | ClassName / 特征 | 中文 Name | 支持 Patterns | 实测行为 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 模型选择器主按钮 | `Button` | `input-area-switch` | `打开模式选择器，当前模式为“Carbon”` | `ExpandCollapse`, `ScrollItem` | `Expand()` 展开一级 `[Menu]`；按钮文案直接反映当前模型名 |
| 一级下拉菜单容器 | `Menu` | `ng-star-inserted`（动态 `Aid=ng-menu-*`） | `""` | `Invoke`, `Selection` | 展开后出现在 `RootWebArea` 末尾 |
| Carbon 选项 | `RadioButton` | `selected`（选中时含该类） | `代码和复杂工作 Carbon`（选中时前缀 `已选中 `） | `Invoke`, `Value`, `SelectionItem` | 检查 `SelectionItemPattern.IsSelected`；未选中时 `Invoke()` |
| 思考等级子菜单入口 | `MenuItem` | `ng-star-inserted` | `思考等级` | `ExpandCollapse`, `ScrollItem` | **重要差异**：仅在**对话模式**菜单中出现；当前版本**任务模式**菜单仅含 氦 / Neon / Carbon 三项，无此子菜单 |
| 最高思考档位（二级） | `RadioButton` | `selected`（选中时含该类） | `高 超级详尽`（其余为 `低 快速、高效`、`中 深度适中`） | `Invoke`, `Value`, `SelectionItem` | 对 `思考等级` 调用 `Expand()` 后出现；`Invoke()` 选中 |

> **自适应策略**：`set_model(carbon_max)` 展开模式选择器后，先确保 `Carbon` 的 `SelectionItemPattern.IsSelected == true`，再检测是否存在 `思考等级` 子菜单——存在则展开并选中最高档（`高 超级详尽` / `High`），不存在（当前 Task Mode 默认行为）则直接收起菜单并标记为 `default_task_mode`。

### 2.3 任务模式本地文件夹挂载与原生对话框（T0.2 & T0.3）

| 逻辑角色 | ControlType | ClassName / AutomationId | 中文 Name | 支持 Patterns | 实测行为 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 文件夹挂载芯片（未挂载） | `Button` | `Cls='folder-chip'` | `文件夹` | `ExpandCollapse`, `ScrollItem` | `Expand()` 展开已连接目录列表与“添加新文件夹”入口 |
| 文件夹挂载芯片（已挂载） | `Button` | `Cls='folder-chip has-selection'` | `<目录基名>`（如 `my-project`） | `ExpandCollapse`, `ScrollItem` | 挂载成功后类名变为 `folder-chip has-selection`，`Name` 即当前挂载目录基名 |
| 移除已挂载目录按钮 | `Button` | `Cls='clear-folder-button ...'` | `移除附加的文件夹` | `Invoke`, `ScrollItem` | 挂载后紧邻芯片出现 |
| 目录搜索框 | `ComboBox` | `Aid='connect-folder-0-search-input'`, `Cls='search-input ...'` | `搜索文件夹` | `Value`, `ExpandCollapse`, `Text` | 展开 `folder-chip` 后出现 |
| 已连接目录列表 | `List` | `Aid='connect-folder-0-listbox'`, `Cls='connect-folder-list ...'` | `搜索文件夹` | `Selection`, `Value` | 包含历史已授权的本地目录 |
| 历史目录列表项 | `ListItem` | `Cls='folder-menu-item ...'` | `<目录基名> <完整本地路径>` | `Invoke`, `SelectionItem` | **零弹窗快路径**：若目标规范路径已在此列表中，直接 `Invoke()` 即可后台静默切换 |
| 添加新文件夹按钮 | `Button` | `Cls='add-folder-item'` | `添加新文件夹` | `Invoke`, `ScrollItem` | `Invoke()` 弹出 Windows 原生 `#32770` 目录选择对话框 |
| **系统目录对话框** | `Window` | `Cls='#32770'`（Gemini 主窗口子窗口） | `选择文件夹`（英文 `Select Folder`） | `Window`, `Transform` | 模态目录选择窗口 |
| **对话框路径输入框** | `Edit` | `Aid='1152'`, `Cls='Edit'` | `文件夹:` | `Value`, `Text` | **跨语言通用 `Aid='1152'`**；支持 `ValuePattern.SetValue(resolvedPath)` |
| **对话框确认按钮** | `Button` | `Aid='1'`, `Cls='Button'` | `选择文件夹` | `Invoke` | **跨语言通用 `Aid='1'`**；`Invoke()` 完成挂载并关闭弹窗 |

> **焦点恢复注意项**：必须在调用 `add-folder-item.Invoke()` **之前**捕获原前台窗口 `GetForegroundWindow()`，待 `#32770` 关闭后再尝试 `SetForegroundWindow(prevFg)` 恢复原焦点。

### 2.4 会话控制、静默收发与回复提取（T0.4）

| 逻辑角色 | ControlType | ClassName / AutomationId | 中文 Name | 支持 Patterns | 实测行为 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 发起新对话 | `Hyperlink` | `Cls='side-nav-sparkle-button'` 或侧栏列表项 | `发起新对话` / `Gemini – 发起新对话` | `Invoke`, `Value` | `Invoke()` 开启全新对话 |
| 开启临时对话 | `Button` | 顶栏/底栏图标按钮 | `开启临时对话` | `Invoke` | `Invoke()` 开启临时会话 |
| 提示词输入框 | `Edit` | `Cls='ql-editor ... new-input-ui'` | `为 Gemini 输入提示` | `Value`, `Text` | 支持后台 `ValuePattern.SetValue()` 并可回读校验，不抢焦点、不占剪贴板 |
| 发送按钮 | `Button` | `mdc-icon-button` | `发送` | `Invoke` | 输入框写入非空文本后出现，支持后台 `Invoke()` |
| 生成中停止按钮 | `Button` | `mdc-icon-button` | `停止回答` | `Invoke` | 生成期间持续存在，生成完毕后消失；可作为 `is_generating` 的权威信号 |
| **模型回复正文容器** | `Group` | `Aid` 前缀 `model-response-message-content`，`Cls` 含 `markdown-main-panel` | `""` | `ScrollItem` | **精准回复边界**：多轮对话时取最后一个匹配容器，彻底避开侧边栏与底部免责声明 |
| 代码块外层容器 | `Group` | `Cls` 含 `code-block` | `""` | `Invoke`, `ScrollItem` | 内部包含语言标题、下载/复制按钮与源码容器 |
| **代码块源码容器** | `Group` | `Cls` 含 `code-container`，且含 `language-<lang>` | `代码段` | `ScrollItem` | 拼接其下所有 `[Text]` 子节点 `Name`，**100% 保留原始缩进（如 Rust 4 空格）与换行**，无多余拆行或按钮杂音 |
| 回复完成态动作按钮 | `Button` | `mdc-icon-button` | `复制`（另有 `答得好` / `答得不好` / `显示更多选项`） | `Invoke` | 回答完全结束后出现于回复容器下方 |

---

## 三、Phase 0 端到端实测验证结论

- [x] **T0.1**：测绘一级模型菜单与二级 `思考等级` 菜单，确认任务模式与对话模式的菜单差异。
- [x] **T0.2**：后台静默 `Toggle` 切入任务模式，测绘 `folder-chip` 与已连接目录列表快路径。
- [x] **T0.3**：通过 `add-folder-item` 触发 `#32770` 目录选择框，使用跨语言 `Aid='1152'` + `Aid='1'` 成功全自动挂载项目目录，`folder-chip` 状态更新为 `has-selection`。
- [x] **T0.4**：任务模式下后台发送提示并实测读取挂载目录文件与 Rust 代码块，验证 `停止回答` 生命周期、`model-response-message-content` 精准边界及 `code-container` 缩进无损提取。
- [x] **T0.5**：全部核心选择器 0 个 `unknown`，已外置至 [config/selectors.json](../config/selectors.json)。
