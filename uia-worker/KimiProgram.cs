using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

namespace KimiUiaWorker
{
    internal static class Win32
    {
        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr GetDlgItem(IntPtr hDlg, int nIDDlgItem);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, string lParam);

        [DllImport("user32.dll")]
        public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        public const int SW_SHOWNOACTIVATE = 4;
        public const int SW_SHOWMINNOACTIVE = 7;
        public const uint WM_SETTEXT = 0x000C;
        public const uint BM_CLICK = 0x00F5;
    }

    internal class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };

        private static readonly string[] WorkTabNames = { "Work" };
        private static readonly string[] NewTaskNames = { "新建任务", "New Task" };
        private static readonly string[] SendNames = { "发送", "Send" };
        private static readonly string[] StopNames = { "停止", "停止生成", "Stop" };
        private static readonly string[] SelectProjectNames = { "选择项目", "Select Project" };
        private static readonly string[] ModelPickerNames = { "选择模型", "Select Model" };
        private static readonly string[] MoreModelsNames = { "更多模型", "More Models" };
        private static readonly string[] UseExistingFolderNames = { "使用现有文件夹", "Use existing folder", "Open folder" };
        private static readonly string[] PermissionChipNames = { "全自动", "默认", "手动批准", "Auto", "Default", "Manual" };
        private static readonly string[] ApprovalExactOrPrefix = { "允许", "批准", "同意", "确认执行", "拒绝", "始终允许", "仅本次允许", "Allow", "Approve", "Deny", "Reject" };

        [STAThread]
        private static void Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                if (string.IsNullOrWhiteSpace(line)) continue;
                var resp = HandleLine(line);
                Console.Out.WriteLine(Json.Serialize(resp));
                Console.Out.Flush();
            }
        }

        private static Dictionary<string, object> HandleLine(string line)
        {
            string id = "";
            try
            {
                var req = Json.Deserialize<Dictionary<string, object>>(line);
                if (req == null) return Err("", "Invalid JSON request");
                id = GetStr(req, "id", "");
                string action = GetStr(req, "action", "");
                var payload = req.ContainsKey("payload") ? req["payload"] as Dictionary<string, object> : new Dictionary<string, object>();
                if (payload == null) payload = new Dictionary<string, object>();

                switch (action)
                {
                    case "ping":
                        return Ok(id, new Dictionary<string, object> { { "pong", true } });
                    case "ensure_ready":
                        return Ok(id, EnsureReady(payload));
                    case "probe_status":
                        return Ok(id, ProbeStatus());
                    case "dispatch_task":
                        return Ok(id, DispatchTask(payload));
                    case "followup_task":
                        return Ok(id, FollowupTask(payload));
                    default:
                        return Err(id, "Unknown action: " + action);
                }
            }
            catch (Exception ex)
            {
                return Err(id, ex.Message);
            }
        }

        private static Dictionary<string, object> Ok(string id, object data)
        {
            return new Dictionary<string, object>
            {
                { "id", id },
                { "ok", true },
                { "data", data }
            };
        }

        private static Dictionary<string, object> Err(string id, string error)
        {
            return new Dictionary<string, object>
            {
                { "id", id },
                { "ok", false },
                { "error", error }
            };
        }

        private static string GetStr(Dictionary<string, object> d, string key, string defVal)
        {
            if (d != null && d.ContainsKey(key) && d[key] != null) return Convert.ToString(d[key]);
            return defVal;
        }

        private static bool GetBool(Dictionary<string, object> d, string key, bool defVal)
        {
            if (d != null && d.ContainsKey(key) && d[key] != null)
            {
                try { return Convert.ToBoolean(d[key]); } catch { }
            }
            return defVal;
        }

        private static string ResolveKimiExe()
        {
            string envPath = Environment.GetEnvironmentVariable("KIMI_DESKTOP_EXE");
            if (!string.IsNullOrWhiteSpace(envPath) && File.Exists(envPath)) return envPath;

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string candidate = Path.Combine(localAppData, "Programs", "kimi-desktop", "Kimi.exe");
            if (File.Exists(candidate)) return candidate;

            throw new Exception("Kimi.exe not found at " + candidate + ". Set KIMI_DESKTOP_EXE if installed elsewhere.");
        }

        private static HashSet<uint> GetKimiPids()
        {
            var pids = new HashSet<uint>();
            foreach (var p in Process.GetProcessesByName("Kimi"))
            {
                try { pids.Add((uint)p.Id); } catch { }
            }
            return pids;
        }

        private static IntPtr FindKimiMainWindow()
        {
            var pids = GetKimiPids();
            if (pids.Count == 0) return IntPtr.Zero;

            IntPtr exact = IntPtr.Zero;
            IntPtr fallback = IntPtr.Zero;
            Win32.EnumWindows((hWnd, lParam) =>
            {
                uint pid;
                Win32.GetWindowThreadProcessId(hWnd, out pid);
                if (pids.Contains(pid))
                {
                    var sbClass = new StringBuilder(256);
                    Win32.GetClassName(hWnd, sbClass, sbClass.Capacity);
                    if (sbClass.ToString() == "Chrome_WidgetWin_1")
                    {
                        var sbTitle = new StringBuilder(256);
                        Win32.GetWindowText(hWnd, sbTitle, sbTitle.Capacity);
                        string title = sbTitle.ToString();
                        if (title == "Kimi")
                        {
                            exact = hWnd;
                            return false;
                        }
                        if (title != "Kimi Launcher" && !string.IsNullOrEmpty(title) && fallback == IntPtr.Zero)
                        {
                            fallback = hWnd;
                        }
                    }
                }
                return true;
            }, IntPtr.Zero);

            return exact != IntPtr.Zero ? exact : fallback;
        }

        private static IntPtr FindKimiFolderDialog()
        {
            var pids = GetKimiPids();
            if (pids.Count == 0) return IntPtr.Zero;

            IntPtr found = IntPtr.Zero;
            Win32.EnumWindows((hWnd, lParam) =>
            {
                uint pid;
                Win32.GetWindowThreadProcessId(hWnd, out pid);
                if (pids.Contains(pid))
                {
                    var sbClass = new StringBuilder(256);
                    Win32.GetClassName(hWnd, sbClass, sbClass.Capacity);
                    if (sbClass.ToString() == "#32770")
                    {
                        found = hWnd;
                        return false;
                    }
                }
                return true;
            }, IntPtr.Zero);

            return found;
        }

        private static AutomationElement FindRootWebArea(AutomationElement root)
        {
            if (root == null) return null;
            var cond = new PropertyCondition(AutomationElement.AutomationIdProperty, "RootWebArea");
            return root.FindFirst(TreeScope.Descendants, cond);
        }

        private static AutomationElement FindButtonByNames(AutomationElement root, string[] names)
        {
            if (root == null) return null;
            var btnCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
            var btns = root.FindAll(TreeScope.Descendants, btnCond);
            foreach (AutomationElement b in btns)
            {
                try
                {
                    string n = b.Current.Name ?? "";
                    foreach (var target in names)
                    {
                        if (string.Equals(n, target, StringComparison.OrdinalIgnoreCase)) return b;
                    }
                }
                catch { }
            }
            return null;
        }

        private static AutomationElement FindMenuItemByNames(AutomationElement root, string[] names)
        {
            if (root == null) return null;
            var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem);
            var items = root.FindAll(TreeScope.Descendants, cond);
            foreach (AutomationElement it in items)
            {
                try
                {
                    string n = it.Current.Name ?? "";
                    foreach (var target in names)
                    {
                        if (string.Equals(n, target, StringComparison.OrdinalIgnoreCase)) return it;
                    }
                }
                catch { }
            }
            return null;
        }

        private static AutomationElement FindComposerEdit(AutomationElement root)
        {
            if (root == null) return null;
            var editCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit);
            var edits = root.FindAll(TreeScope.Descendants, editCond);
            foreach (AutomationElement e in edits)
            {
                try
                {
                    string cls = e.Current.ClassName ?? "";
                    if (cls.Contains("composer-editor")) return e;
                }
                catch { }
            }
            return edits.Count > 0 ? edits[0] : null;
        }

        private static Dictionary<string, object> EnsureReady(Dictionary<string, object> payload)
        {
            bool autoRestart = GetBool(payload, "autoRestart", false);
            string exePath = ResolveKimiExe();
            IntPtr hwnd = FindKimiMainWindow();

            if (hwnd == IntPtr.Zero)
            {
                LaunchKimi(exePath);
                hwnd = WaitForKimiReady(18000);
            }
            else
            {
                var root = AutomationElement.FromHandle(hwnd);
                var webArea = FindRootWebArea(root);
                if (webArea == null)
                {
                    if (!autoRestart)
                    {
                        return new Dictionary<string, object>
                        {
                            { "ready", false },
                            { "a11yEnabled", false },
                            { "hwnd", "0x" + hwnd.ToInt64().ToString("X") },
                            { "message", "Kimi.exe is running without --force-renderer-accessibility. Restart Kimi with --force-renderer-accessibility or pass autoRestart=true." }
                        };
                    }
                    foreach (var p in Process.GetProcessesByName("Kimi"))
                    {
                        try { p.Kill(); } catch { }
                    }
                    Thread.Sleep(1500);
                    LaunchKimi(exePath);
                    hwnd = WaitForKimiReady(18000);
                }
            }

            if (hwnd == IntPtr.Zero)
            {
                throw new Exception("Timed out waiting for Kimi main window.");
            }

            Win32.ShowWindow(hwnd, Win32.SW_SHOWMINNOACTIVE);
            var status = ProbeStatus();
            status["ready"] = (bool)status["a11yEnabled"];
            status["exePath"] = exePath;
            return status;
        }

        private static void LaunchKimi(string exePath)
        {
            var psi = new ProcessStartInfo
            {
                FileName = exePath,
                Arguments = "--force-renderer-accessibility --hidden --start-minimized",
                UseShellExecute = true
            };
            Process.Start(psi);
        }

        private static IntPtr WaitForKimiReady(int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            IntPtr hwnd = IntPtr.Zero;
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                hwnd = FindKimiMainWindow();
                if (hwnd != IntPtr.Zero)
                {
                    try
                    {
                        var root = AutomationElement.FromHandle(hwnd);
                        if (FindRootWebArea(root) != null)
                        {
                            return hwnd;
                        }
                    }
                    catch { }
                }
                Thread.Sleep(400);
            }
            return hwnd;
        }

        private static Dictionary<string, object> ProbeStatus()
        {
            IntPtr hwnd = FindKimiMainWindow();
            if (hwnd == IntPtr.Zero)
            {
                return new Dictionary<string, object>
                {
                    { "running", false },
                    { "a11yEnabled", false },
                    { "inWorkMode", false },
                    { "isGenerating", false },
                    { "needsApproval", false },
                    { "approvalButtons", new List<string>() },
                    { "conversationTitle", "" },
                    { "permissionMode", "" }
                };
            }

            var root = AutomationElement.FromHandle(hwnd);
            var webArea = FindRootWebArea(root);
            if (webArea == null)
            {
                return new Dictionary<string, object>
                {
                    { "running", true },
                    { "a11yEnabled", false },
                    { "hwnd", "0x" + hwnd.ToInt64().ToString("X") },
                    { "inWorkMode", false },
                    { "isGenerating", false },
                    { "needsApproval", false },
                    { "approvalButtons", new List<string>() },
                    { "conversationTitle", "" },
                    { "permissionMode", "" }
                };
            }

            bool inWorkMode = false;
            var tabCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
            var tabs = webArea.FindAll(TreeScope.Descendants, tabCond);
            foreach (AutomationElement t in tabs)
            {
                try
                {
                    string n = t.Current.Name ?? "";
                    string cls = t.Current.ClassName ?? "";
                    if (WorkTabNames.Contains(n))
                    {
                        if (cls.Contains("is-active") || cls.Contains("active"))
                        {
                            inWorkMode = true;
                        }
                        else
                        {
                            object patObj;
                            if (t.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj))
                            {
                                inWorkMode = ((SelectionItemPattern)patObj).Current.IsSelected;
                            }
                        }
                    }
                }
                catch { }
            }

            bool isGenerating = false;
            string conversationTitle = "";
            string permissionMode = "";
            string currentModel = "";
            var approvalButtons = new List<string>();

            var btnCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
            var btns = webArea.FindAll(TreeScope.Descendants, btnCond);
            foreach (AutomationElement b in btns)
            {
                try
                {
                    string n = (b.Current.Name ?? "").Trim();
                    string cls = b.Current.ClassName ?? "";

                    if (cls.Contains("send-btn") && cls.Contains("stop"))
                    {
                        isGenerating = true;
                    }
                    else if (StopNames.Contains(n) && cls.Contains("send-btn"))
                    {
                        isGenerating = true;
                    }

                    if (cls.Contains("conv-title-chip") && !string.IsNullOrEmpty(n))
                    {
                        conversationTitle = n;
                    }

                    if (cls.Contains("foot-chip-tooltip-trigger") && PermissionChipNames.Contains(n))
                    {
                        permissionMode = n;
                    }

                    if (cls.Contains("model-picker-trigger") || ModelPickerNames.Contains(n))
                    {
                        currentModel = ReadElementChildTexts(b);
                    }

                    // Safety boundary: detect permission/confirmation approval buttons without clicking them!
                    if (!cls.Contains("foot-chip") && !cls.Contains("nav-item") && !string.IsNullOrEmpty(n))
                    {
                        bool isApproval = false;
                        foreach (var kw in ApprovalExactOrPrefix)
                        {
                            if (string.Equals(n, kw, StringComparison.OrdinalIgnoreCase) ||
                                (n.Length <= 16 && n.StartsWith(kw, StringComparison.OrdinalIgnoreCase) && n != "手动批准"))
                            {
                                isApproval = true;
                                break;
                            }
                        }
                        if (isApproval && b.Current.IsEnabled && !b.Current.IsOffscreen)
                        {
                            approvalButtons.Add(n);
                        }
                    }
                }
                catch { }
            }

            return new Dictionary<string, object>
            {
                { "running", true },
                { "a11yEnabled", true },
                { "hwnd", "0x" + hwnd.ToInt64().ToString("X") },
                { "minimized", Win32.IsIconic(hwnd) },
                { "inWorkMode", inWorkMode },
                { "isGenerating", isGenerating },
                { "needsApproval", approvalButtons.Count > 0 },
                { "approvalButtons", approvalButtons },
                { "conversationTitle", conversationTitle },
                { "permissionMode", permissionMode },
                { "currentModel", currentModel }
            };
        }

        private static string ReadElementChildTexts(AutomationElement el)
        {
            var parts = new List<string>();
            try
            {
                var walker = TreeWalker.RawViewWalker;
                var c = walker.GetFirstChild(el);
                while (c != null)
                {
                    try
                    {
                        string cn = (c.Current.Name ?? "").Trim();
                        if (!string.IsNullOrEmpty(cn)) parts.Add(cn);
                    }
                    catch { }
                    c = walker.GetNextSibling(c);
                }
            }
            catch { }
            return string.Join(" ", parts);
        }

        private static string NormalizeModelToken(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return "";
            var sb = new StringBuilder();
            foreach (char ch in raw.ToLowerInvariant())
            {
                if (char.IsLetterOrDigit(ch) || ch == '.') sb.Append(ch);
            }
            string s = sb.ToString();
            if (s.StartsWith("kimi")) s = s.Substring(4);
            if (s.StartsWith("k") && s.Length > 1 && char.IsDigit(s[1])) s = s.Substring(1);
            return s;
        }

        private static void SetModelIfRequested(AutomationElement webArea, string requestedModel)
        {
            if (string.IsNullOrWhiteSpace(requestedModel)) return;
            if (string.Equals(requestedModel.Trim(), "keep", StringComparison.OrdinalIgnoreCase)) return;

            string normTarget = NormalizeModelToken(requestedModel);
            if (string.IsNullOrEmpty(normTarget)) return;

            AutomationElement pickerBtn = FindButtonByNames(webArea, ModelPickerNames);
            if (pickerBtn == null) return;

            string currentText = ReadElementChildTexts(pickerBtn);
            if (NormalizeModelToken(currentText).Contains(normTarget))
            {
                // Already on requested model; skip expanding menu
                return;
            }

            object epObj;
            if (!pickerBtn.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out epObj)) return;
            var ep = (ExpandCollapsePattern)epObj;
            ep.Expand();
            Thread.Sleep(500);

            if (TryClickMatchingModelOption(webArea, normTarget)) return;

            AutomationElement moreBtn = FindButtonByNames(webArea, MoreModelsNames);
            if (moreBtn != null)
            {
                object moreEp;
                if (moreBtn.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out moreEp))
                {
                    ((ExpandCollapsePattern)moreEp).Expand();
                    Thread.Sleep(450);
                    if (TryClickMatchingModelOption(webArea, normTarget)) return;
                }
            }

            try { ep.Collapse(); } catch { }
        }

        private static bool TryClickMatchingModelOption(AutomationElement webArea, string normTarget)
        {
            var btnCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
            var btns = webArea.FindAll(TreeScope.Descendants, btnCond);
            foreach (AutomationElement b in btns)
            {
                try
                {
                    string cls = b.Current.ClassName ?? "";
                    if (!cls.Contains("model-option")) continue;
                    string n = b.Current.Name ?? "";
                    if (NormalizeModelToken(n).Contains(normTarget))
                    {
                        object ipObj;
                        if (b.TryGetCurrentPattern(InvokePattern.Pattern, out ipObj))
                        {
                            ((InvokePattern)ipObj).Invoke();
                            Thread.Sleep(350);
                            return true;
                        }
                    }
                }
                catch { }
            }
            return false;
        }

        private static void EnsureWorkMode(AutomationElement webArea)
        {
            var tabCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.TabItem);
            var tabs = webArea.FindAll(TreeScope.Descendants, tabCond);
            foreach (AutomationElement t in tabs)
            {
                try
                {
                    string n = t.Current.Name ?? "";
                    if (WorkTabNames.Contains(n))
                    {
                        string cls = t.Current.ClassName ?? "";
                        if (!cls.Contains("is-active"))
                        {
                            object patObj;
                            if (t.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj))
                            {
                                ((SelectionItemPattern)patObj).Select();
                                Thread.Sleep(400);
                            }
                        }
                        return;
                    }
                }
                catch { }
            }
        }

        private static void MountFolder(AutomationElement webArea, string folderPath)
        {
            if (string.IsNullOrWhiteSpace(folderPath)) return;
            string fullPath = Path.GetFullPath(folderPath);
            if (!Directory.Exists(fullPath))
            {
                Directory.CreateDirectory(fullPath);
            }

            // Find the project selector button in composer-foot (either "选择项目" or already-selected folder chip)
            AutomationElement projBtn = FindButtonByNames(webArea, SelectProjectNames);
            if (projBtn == null)
            {
                // Fallback: look for foot-chip button with min-w-0 shrink! inside composer-foot
                var btnCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
                var btns = webArea.FindAll(TreeScope.Descendants, btnCond);
                foreach (AutomationElement b in btns)
                {
                    try
                    {
                        string cls = b.Current.ClassName ?? "";
                        if (cls.Contains("foot-chip") && cls.Contains("min-w-0"))
                        {
                            projBtn = b;
                            break;
                        }
                    }
                    catch { }
                }
            }

            if (projBtn == null)
            {
                throw new Exception("Could not find project/folder selector button in Kimi Work.");
            }

            object epObj;
            if (!projBtn.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out epObj))
            {
                throw new Exception("Project selector button does not support ExpandCollapsePattern.");
            }

            ((ExpandCollapsePattern)epObj).Expand();
            Thread.Sleep(500);

            AutomationElement useFolderItem = null;
            for (int i = 0; i < 10; i++)
            {
                useFolderItem = FindMenuItemByNames(webArea, UseExistingFolderNames);
                if (useFolderItem != null) break;
                Thread.Sleep(150);
            }
            if (useFolderItem == null)
            {
                throw new Exception("Could not find '使用现有文件夹' menu item.");
            }

            ((InvokePattern)useFolderItem.GetCurrentPattern(InvokePattern.Pattern)).Invoke();

            // Wait for Windows #32770 folder picker dialog
            IntPtr dlgHwnd = IntPtr.Zero;
            for (int i = 0; i < 40; i++)
            {
                Thread.Sleep(150);
                dlgHwnd = FindKimiFolderDialog();
                if (dlgHwnd != IntPtr.Zero) break;
            }
            if (dlgHwnd == IntPtr.Zero)
            {
                throw new Exception("Folder picker dialog (#32770) did not appear.");
            }

            Thread.Sleep(250);
            IntPtr editHwnd = Win32.GetDlgItem(dlgHwnd, 1152);
            IntPtr okHwnd = Win32.GetDlgItem(dlgHwnd, 1);
            if (editHwnd == IntPtr.Zero || okHwnd == IntPtr.Zero)
            {
                throw new Exception("Could not locate Edit(1152) or OK(1) controls in folder dialog.");
            }

            Win32.SendMessage(editHwnd, Win32.WM_SETTEXT, IntPtr.Zero, fullPath);
            Thread.Sleep(150);
            Win32.PostMessage(okHwnd, Win32.BM_CLICK, IntPtr.Zero, IntPtr.Zero);

            // Wait for dialog to close
            for (int i = 0; i < 30; i++)
            {
                Thread.Sleep(150);
                if (FindKimiFolderDialog() == IntPtr.Zero) break;
            }
            Thread.Sleep(450);
        }

        private static void SetPermissionModeIfRequested(AutomationElement webArea, string mode)
        {
            if (string.IsNullOrWhiteSpace(mode)) return;
            string targetLabel = null;
            switch (mode.Trim().ToLowerInvariant())
            {
                case "manual": targetLabel = "手动批准"; break;
                case "default": targetLabel = "默认"; break;
                case "auto": targetLabel = "全自动"; break;
                default: return;
            }

            AutomationElement permBtn = FindButtonByNames(webArea, PermissionChipNames);
            if (permBtn == null) return;
            if (string.Equals(permBtn.Current.Name, targetLabel, StringComparison.OrdinalIgnoreCase)) return;

            object epObj;
            if (permBtn.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out epObj))
            {
                ((ExpandCollapsePattern)epObj).Expand();
                Thread.Sleep(450);
                var radioCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.RadioButton);
                var radios = webArea.FindAll(TreeScope.Descendants, radioCond);
                foreach (AutomationElement r in radios)
                {
                    try
                    {
                        string rn = r.Current.Name ?? "";
                        if (rn.StartsWith(targetLabel, StringComparison.OrdinalIgnoreCase))
                        {
                            object ipObj;
                            if (r.TryGetCurrentPattern(InvokePattern.Pattern, out ipObj))
                            {
                                ((InvokePattern)ipObj).Invoke();
                                Thread.Sleep(300);
                                return;
                            }
                        }
                    }
                    catch { }
                }
            }
        }

        private static void PasteAndSend(AutomationElement webArea, string prompt)
        {
            var edit = FindComposerEdit(webArea);
            if (edit == null) throw new Exception("Composer Edit box not found.");

            string savedClip = null;
            bool hadText = false;
            try
            {
                if (Clipboard.ContainsText())
                {
                    hadText = true;
                    savedClip = Clipboard.GetText();
                }
            }
            catch { }

            try
            {
                Clipboard.SetText(prompt);
                edit.SetFocus();
                Thread.Sleep(150);
                SendKeys.SendWait("^a^v");
                Thread.Sleep(350);

                AutomationElement sendBtn = null;
                for (int i = 0; i < 12; i++)
                {
                    sendBtn = FindButtonByNames(webArea, SendNames);
                    if (sendBtn != null && sendBtn.Current.IsEnabled) break;
                    Thread.Sleep(150);
                }

                if (sendBtn == null || !sendBtn.Current.IsEnabled)
                {
                    throw new Exception("Send button is not enabled after pasting prompt.");
                }

                ((InvokePattern)sendBtn.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
            }
            finally
            {
                try
                {
                    if (hadText && savedClip != null) Clipboard.SetText(savedClip);
                    else Clipboard.Clear();
                }
                catch { }
            }
        }

        private static Dictionary<string, object> DispatchTask(Dictionary<string, object> payload)
        {
            string workspace = GetStr(payload, "workspace", "");
            string prompt = GetStr(payload, "prompt", "");
            string permissionMode = GetStr(payload, "permissionMode", "");
            string model = GetStr(payload, "model", "");
            bool newTask = GetBool(payload, "newTask", true);

            if (string.IsNullOrWhiteSpace(prompt))
            {
                throw new Exception("prompt is required.");
            }

            IntPtr hwnd = FindKimiMainWindow();
            if (hwnd == IntPtr.Zero)
            {
                EnsureReady(new Dictionary<string, object> { { "autoRestart", false } });
                hwnd = FindKimiMainWindow();
            }
            if (hwnd == IntPtr.Zero) throw new Exception("Kimi window not found.");

            var root = AutomationElement.FromHandle(hwnd);
            var webArea = FindRootWebArea(root);
            if (webArea == null)
            {
                throw new Exception("Kimi accessibility tree is not active. Restart Kimi with --force-renderer-accessibility.");
            }

            IntPtr prevFg = Win32.GetForegroundWindow();
            try
            {
                Win32.ShowWindow(hwnd, Win32.SW_SHOWNOACTIVATE);
                Thread.Sleep(350);

                EnsureWorkMode(webArea);

                if (newTask)
                {
                    var newTaskBtn = FindButtonByNames(webArea, NewTaskNames);
                    if (newTaskBtn != null)
                    {
                        ((InvokePattern)newTaskBtn.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                        Thread.Sleep(500);
                    }
                }

                if (!string.IsNullOrWhiteSpace(workspace))
                {
                    MountFolder(webArea, workspace);
                }

                if (!string.IsNullOrWhiteSpace(permissionMode))
                {
                    SetPermissionModeIfRequested(webArea, permissionMode);
                }

                if (!string.IsNullOrWhiteSpace(model))
                {
                    SetModelIfRequested(webArea, model);
                }

                PasteAndSend(webArea, prompt);
                Thread.Sleep(1200);

                string convTitle = "";
                try
                {
                    var st = ProbeStatus();
                    convTitle = GetStr(st, "conversationTitle", "");
                }
                catch { }

                return new Dictionary<string, object>
                {
                    { "dispatched", true },
                    { "workspace", string.IsNullOrWhiteSpace(workspace) ? "" : Path.GetFullPath(workspace) },
                    { "conversationTitle", convTitle }
                };
            }
            finally
            {
                Win32.ShowWindow(hwnd, Win32.SW_SHOWMINNOACTIVE);
                if (prevFg != IntPtr.Zero && prevFg != hwnd)
                {
                    Win32.SetForegroundWindow(prevFg);
                }
            }
        }

        private static Dictionary<string, object> FollowupTask(Dictionary<string, object> payload)
        {
            string prompt = GetStr(payload, "prompt", "");
            string conversationTitle = GetStr(payload, "conversationTitle", "");
            string model = GetStr(payload, "model", "");

            if (string.IsNullOrWhiteSpace(prompt))
            {
                throw new Exception("prompt is required.");
            }

            IntPtr hwnd = FindKimiMainWindow();
            if (hwnd == IntPtr.Zero) throw new Exception("Kimi window not found.");
            var root = AutomationElement.FromHandle(hwnd);
            var webArea = FindRootWebArea(root);
            if (webArea == null) throw new Exception("Kimi accessibility tree is not active.");

            IntPtr prevFg = Win32.GetForegroundWindow();
            try
            {
                Win32.ShowWindow(hwnd, Win32.SW_SHOWNOACTIVATE);
                Thread.Sleep(350);
                EnsureWorkMode(webArea);

                // If conversationTitle is specified and does not match current title, try switching in sidebar
                if (!string.IsNullOrWhiteSpace(conversationTitle))
                {
                    var st = ProbeStatus();
                    string curTitle = GetStr(st, "conversationTitle", "");
                    if (!curTitle.Contains(conversationTitle))
                    {
                        var btnCond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button);
                        var btns = webArea.FindAll(TreeScope.Descendants, btnCond);
                        foreach (AutomationElement b in btns)
                        {
                            try
                            {
                                string cls = b.Current.ClassName ?? "";
                                string n = b.Current.Name ?? "";
                                if (cls.Contains("conversation-main") && (n == conversationTitle || conversationTitle.Contains(n)))
                                {
                                    ((InvokePattern)b.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
                                    Thread.Sleep(600);
                                    break;
                                }
                            }
                            catch { }
                        }
                    }
                }

                if (!string.IsNullOrWhiteSpace(model))
                {
                    SetModelIfRequested(webArea, model);
                }

                PasteAndSend(webArea, prompt);
                Thread.Sleep(800);

                return new Dictionary<string, object>
                {
                    { "dispatched", true },
                    { "conversationTitle", conversationTitle }
                };
            }
            finally
            {
                Win32.ShowWindow(hwnd, Win32.SW_SHOWMINNOACTIVE);
                if (prevFg != IntPtr.Zero && prevFg != hwnd)
                {
                    Win32.SetForegroundWindow(prevFg);
                }
            }
        }
    }
}
