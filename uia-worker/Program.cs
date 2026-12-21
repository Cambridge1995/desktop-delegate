using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

namespace GeminiDock.UiaWorker
{
    class SelectorRule
    {
        public string ControlTypeName;
        public List<string> ClassContains = new List<string>();
        public List<string> NameExact = new List<string>();
        public List<string> NameContains = new List<string>();
        public string AutomationIdPrefix;
        public string SelectedClass;
        public string BlankClass;
        public List<string> UnselectedNameExact = new List<string>();
        public string LanguageClassPrefix;
    }

    class NativeDialogConfig
    {
        public string ClassName = "#32770";
        public List<string> TitleContains = new List<string>();
        public string PathEditAutomationId = "1152";
        public string ConfirmButtonAutomationId = "1";
        public List<string> ConfirmButtonNameExact = new List<string>();
    }

    class SelectorsConfig
    {
        public string ProcessName = "Gemini";
        public string WindowClassName = "Chrome_WidgetWin_1";
        public List<string> WindowTitleExact = new List<string> { "Gemini" };
        public string RootWebAreaAutomationId = "RootWebArea";
        public int MinHealthyDescendants = 25;

        public SelectorRule ChatButton;
        public SelectorRule TaskButton;
        public SelectorRule SelectorButton;
        public SelectorRule CarbonOption;
        public SelectorRule ThinkingLevelMenuItem;
        public SelectorRule ThinkingLevelHigh;

        public SelectorRule FolderChipButton;
        public SelectorRule FolderClearButton;
        public SelectorRule FolderRecentList;
        public SelectorRule FolderRecentItem;
        public SelectorRule FolderAddButton;
        public NativeDialogConfig NativeDialog = new NativeDialogConfig();

        public SelectorRule SidebarConvLink;
        public SelectorRule ConfirmAllowButton;

        public SelectorRule NewChatLink;
        public SelectorRule TempChatButton;
        public SelectorRule PromptEdit;
        public SelectorRule SendButton;
        public SelectorRule StopButton;

        public SelectorRule ResponseContainer;
        public SelectorRule CodeBlockContainer;
        public SelectorRule CodeContentContainer;
        public SelectorRule CopyReplyButton;
    }

    class Program
    {
        [DllImport("user32.dll")]
        static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        static readonly IntPtr HWND_BOTTOM = new IntPtr(1);
        const uint SWP_NOSIZE = 0x0001;
        const uint SWP_NOMOVE = 0x0002;
        const uint SWP_NOACTIVATE = 0x0010;

        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);

        delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        static extern bool EnumChildWindows(IntPtr hParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out IntPtr lpdwResult);

        static void WakeOccludedRenderers(IntPtr mainHwnd)
        {
            EnumChildWindows(mainHwnd, (ch, l) =>
            {
                var cls = new StringBuilder(128);
                GetClassName(ch, cls, cls.Capacity);
                if (cls.ToString() == "Chrome_RenderWidgetHostHWND")
                {
                    IntPtr res;
                    // WM_GETOBJECT (0x003D) with OBJID_CLIENT (-4) nudges occluded Chromium renderer to expose UIA tree without stealing focus
                    SendMessageTimeout(ch, 0x003D, IntPtr.Zero, new IntPtr(-4), 2, 500, out res);
                }
                return true;
            }, IntPtr.Zero);
        }

        static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
        static SelectorsConfig Cfg;
        static string LastMountedExactPath = null;

        static int Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);

            string selectorsPath = null;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--selectors" && i + 1 < args.Length)
                {
                    selectorsPath = args[++i];
                }
            }
            if (string.IsNullOrEmpty(selectorsPath))
            {
                string exeDir = AppDomain.CurrentDomain.BaseDirectory;
                string candidate = Path.GetFullPath(Path.Combine(exeDir, "..", "config", "selectors.json"));
                if (File.Exists(candidate)) selectorsPath = candidate;
            }

            try
            {
                Cfg = LoadSelectors(selectorsPath);
            }
            catch (Exception ex)
            {
                WriteResponse(null, false, null, "SELECTORS_LOAD_ERROR", ex.Message);
                return 1;
            }

            string line;
            while ((line = Console.ReadLine()) != null)
            {
                line = line.TrimStart('\uFEFF');
                if (string.IsNullOrWhiteSpace(line)) continue;
                string id = null;
                try
                {
                    var req = Json.Deserialize<Dictionary<string, object>>(line);
                    if (req == null)
                    {
                        WriteResponse(null, false, null, "INVALID_JSON", "Request must be a JSON object");
                        continue;
                    }
                    id = GetStr(req, "id");
                    string cmd = (GetStr(req, "cmd") ?? "").Trim().ToLowerInvariant();
                    var p = GetDict(req, "params") ?? new Dictionary<string, object>();

                    switch (cmd)
                    {
                        case "ping":
                            WriteResponse(id, true, new Dictionary<string, object> {
                                { "pong", true },
                                { "selectors_path", selectorsPath ?? "" }
                            });
                            break;
                        case "status":
                            HandleStatus(id);
                            break;
                        case "ensure_task_mode":
                            HandleEnsureTaskMode(id);
                            break;
                        case "set_model":
                            HandleSetModel(id, GetStr(p, "model") ?? "carbon_max");
                            break;
                        case "mount_folder":
                            HandleMountFolder(id, GetStr(p, "path"));
                            break;
                        case "new_chat":
                            HandleNewChat(id, GetBool(p, "temporary", false));
                            break;
                        case "list_conversations":
                            HandleListConversations(id);
                            break;
                        case "select_conversation":
                            HandleSelectConversation(id, GetStr(p, "conv_id"));
                            break;
                        case "inspect_draft":
                            HandleInspectDraft(id, GetBool(p, "include_text", false));
                            break;
                        case "confirm_tool_card":
                            HandleConfirmToolCard(id);
                            break;
                        case "send_prompt":
                            HandleSendPrompt(id, GetStr(p, "prompt"), GetBool(p, "allow_overwrite_draft", false));
                            break;
                        case "poll_reply":
                            HandlePollReply(id);
                            break;
                        case "exit":
                            WriteResponse(id, true, new Dictionary<string, object> { { "bye", true } });
                            return 0;
                        default:
                            WriteResponse(id, false, null, "UNKNOWN_COMMAND", "Unknown command: " + cmd);
                            break;
                    }
                }
                catch (Exception ex)
                {
                    WriteResponse(id, false, null, "WORKER_EXCEPTION", ex.GetType().Name + ": " + ex.Message);
                }
            }
            return 0;
        }

        static void WriteResponse(string id, bool ok, object data, string errorCode = null, string errorMessage = null)
        {
            var resp = new Dictionary<string, object>
            {
                { "id", id },
                { "ok", ok }
            };
            if (ok)
            {
                resp["data"] = data;
            }
            else
            {
                resp["error"] = new Dictionary<string, object>
                {
                    { "code", errorCode ?? "ERROR" },
                    { "message", errorMessage ?? "Unknown error" }
                };
            }
            Console.WriteLine(Json.Serialize(resp));
            Console.Out.Flush();
        }

        #region Selector Loading

        static SelectorsConfig LoadSelectors(string path)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path))
                throw new FileNotFoundException("selectors.json not found at: " + (path ?? "<null>"));

            string raw = File.ReadAllText(path, Encoding.UTF8);
            var root = Json.Deserialize<Dictionary<string, object>>(raw);
            var cfg = new SelectorsConfig();

            var win = GetDict(root, "window");
            if (win != null)
            {
                cfg.ProcessName = GetStr(win, "processName") ?? cfg.ProcessName;
                cfg.WindowClassName = GetStr(win, "className") ?? cfg.WindowClassName;
                cfg.WindowTitleExact = GetStrList(win, "titleExact");
                cfg.RootWebAreaAutomationId = GetStr(win, "rootWebAreaAutomationId") ?? cfg.RootWebAreaAutomationId;
                cfg.MinHealthyDescendants = GetInt(win, "minHealthyDescendants", cfg.MinHealthyDescendants);
            }

            var mode = GetDict(root, "mode");
            cfg.ChatButton = ParseRule(GetDict(mode, "chatButton"));
            cfg.TaskButton = ParseRule(GetDict(mode, "taskButton"));

            var model = GetDict(root, "model");
            cfg.SelectorButton = ParseRule(GetDict(model, "selectorButton"));
            cfg.CarbonOption = ParseRule(GetDict(model, "carbonOption"));
            cfg.ThinkingLevelMenuItem = ParseRule(GetDict(model, "thinkingLevelMenuItem"));
            cfg.ThinkingLevelHigh = ParseRule(GetDict(model, "thinkingLevelHigh"));

            var folder = GetDict(root, "folder");
            cfg.FolderChipButton = ParseRule(GetDict(folder, "chipButton"));
            cfg.FolderClearButton = ParseRule(GetDict(folder, "clearButton"));
            cfg.FolderRecentList = ParseRule(GetDict(folder, "recentList"));
            cfg.FolderRecentItem = ParseRule(GetDict(folder, "recentItem"));
            cfg.FolderAddButton = ParseRule(GetDict(folder, "addFolderButton"));
            var nd = GetDict(folder, "nativeDialog");
            if (nd != null)
            {
                cfg.NativeDialog.ClassName = GetStr(nd, "className") ?? "#32770";
                cfg.NativeDialog.TitleContains = GetStrList(nd, "titleContains");
                cfg.NativeDialog.PathEditAutomationId = GetStr(nd, "pathEditAutomationId") ?? "1152";
                cfg.NativeDialog.ConfirmButtonAutomationId = GetStr(nd, "confirmButtonAutomationId") ?? "1";
                cfg.NativeDialog.ConfirmButtonNameExact = GetStrList(nd, "confirmButtonNameExact");
            }

            var chat = GetDict(root, "chat");
            cfg.NewChatLink = ParseRule(GetDict(chat, "newChatLink"));
            cfg.TempChatButton = ParseRule(GetDict(chat, "tempChatButton"));
            cfg.PromptEdit = ParseRule(GetDict(chat, "promptEdit"));
            cfg.SendButton = ParseRule(GetDict(chat, "sendButton"));
            cfg.StopButton = ParseRule(GetDict(chat, "stopButton"));

            var sidebar = GetDict(root, "sidebar");
            cfg.SidebarConvLink = ParseRule(GetDict(sidebar, "conversationLink"));

            var conf = GetDict(root, "confirmation");
            cfg.ConfirmAllowButton = ParseRule(GetDict(conf, "allowButton"));

            var reply = GetDict(root, "reply");
            cfg.ResponseContainer = ParseRule(GetDict(reply, "responseContainer"));
            cfg.CodeBlockContainer = ParseRule(GetDict(reply, "codeBlockContainer"));
            cfg.CodeContentContainer = ParseRule(GetDict(reply, "codeContentContainer"));
            cfg.CopyReplyButton = ParseRule(GetDict(reply, "copyReplyButton"));

            return cfg;
        }

        static SelectorRule ParseRule(Dictionary<string, object> d)
        {
            var r = new SelectorRule();
            if (d == null) return r;
            r.ControlTypeName = GetStr(d, "controlType");
            r.ClassContains = GetStrList(d, "classContains");
            r.NameExact = GetStrList(d, "nameExact");
            r.NameContains = GetStrList(d, "nameContains");
            r.AutomationIdPrefix = GetStr(d, "automationIdPrefix");
            r.SelectedClass = GetStr(d, "selectedClass");
            r.BlankClass = GetStr(d, "blankClass");
            r.UnselectedNameExact = GetStrList(d, "unselectedNameExact");
            r.LanguageClassPrefix = GetStr(d, "languageClassPrefix");
            return r;
        }

        #endregion

        #region Window & Element Helpers

        class GeminiContext
        {
            public Process Process;
            public IntPtr WindowHandle;
            public AutomationElement Window;
            public AutomationElement RootWebArea;
            public bool ElevatedMismatch;
        }

        static GeminiContext AcquireGemini(out string errCode, out string errMsg)
        {
            errCode = null;
            errMsg = null;
            var procs = Process.GetProcessesByName(Cfg.ProcessName);
            if (procs.Length == 0)
            {
                errCode = "GEMINI_NOT_RUNNING";
                errMsg = "Gemini desktop process is not running. Launch it with --force-renderer-accessibility.";
                return null;
            }

            // Detect elevated privilege mismatch (UIPI) via MainModule access check
            bool anyElevated = false;
            IntPtr foundHwnd = IntPtr.Zero;
            Process foundProc = null;

            foreach (var p in procs)
            {
                try
                {
                    var _ = p.MainModule; // Throws Win32Exception(5) if target is elevated and we are normal
                }
                catch (Win32Exception ex)
                {
                    if (ex.NativeErrorCode == 5) anyElevated = true;
                }
                catch { }

                if (p.MainWindowHandle != IntPtr.Zero && IsWindowVisible(p.MainWindowHandle))
                {
                    var cls = new StringBuilder(128);
                    GetClassName(p.MainWindowHandle, cls, cls.Capacity);
                    var title = new StringBuilder(256);
                    GetWindowText(p.MainWindowHandle, title, title.Capacity);
                    if (cls.ToString() == Cfg.WindowClassName &&
                        (Cfg.WindowTitleExact.Count == 0 || Cfg.WindowTitleExact.Contains(title.ToString())))
                    {
                        foundHwnd = p.MainWindowHandle;
                        foundProc = p;
                        break;
                    }
                }
            }

            if (foundHwnd == IntPtr.Zero)
            {
                // Fallback EnumWindows across all Gemini PIDs
                var pidSet = new HashSet<uint>(procs.Select(x => (uint)x.Id));
                EnumWindows((h, l) =>
                {
                    uint pid;
                    GetWindowThreadProcessId(h, out pid);
                    if (!pidSet.Contains(pid) || !IsWindowVisible(h)) return true;
                    var cls = new StringBuilder(128);
                    GetClassName(h, cls, cls.Capacity);
                    var title = new StringBuilder(256);
                    GetWindowText(h, title, title.Capacity);
                    if (cls.ToString() == Cfg.WindowClassName &&
                        (Cfg.WindowTitleExact.Count == 0 || Cfg.WindowTitleExact.Contains(title.ToString())))
                    {
                        foundHwnd = h;
                        foundProc = procs.FirstOrDefault(x => x.Id == (int)pid);
                        return false;
                    }
                    return true;
                }, IntPtr.Zero);
            }

            if (anyElevated && foundHwnd == IntPtr.Zero)
            {
                errCode = "ELEVATED_PRIVILEGE_MISMATCH";
                errMsg = "Gemini.exe is running with Administrator privileges (UIPI blocked). Restart Gemini.exe with normal user privileges and --force-renderer-accessibility.";
                return null;
            }

            if (foundHwnd == IntPtr.Zero)
            {
                errCode = "WINDOW_NOT_FOUND";
                errMsg = "Gemini process is running, but main visible window was not found.";
                return null;
            }

            var win = AutomationElement.FromHandle(foundHwnd);
            if (anyElevated)
            {
                errCode = "ELEVATED_PRIVILEGE_MISMATCH";
                errMsg = "Gemini.exe is running with Administrator privileges (UIPI blocked). Restart Gemini.exe with normal user privileges and --force-renderer-accessibility.";
                return null;
            }

            AutomationElement doc = null;
            bool sawTopBarOnly = false;
            for (int attempt = 0; attempt < 2; attempt++)
            {
                var docs = win.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.AutomationIdProperty, Cfg.RootWebAreaAutomationId));
                sawTopBarOnly = false;
                foreach (AutomationElement candidate in docs)
                {
                    string url = "";
                    try
                    {
                        object vp;
                        if (candidate.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
                        {
                            url = ((ValuePattern)vp).Current.Value ?? "";
                        }
                    }
                    catch { }

                    if (url.IndexOf("gemini.google.com", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        doc = candidate;
                        break;
                    }
                    if (url.StartsWith("app://bundle/", StringComparison.OrdinalIgnoreCase))
                    {
                        sawTopBarOnly = true;
                        continue;
                    }
                    if (doc == null) doc = candidate;
                }
                if (doc != null) break;
                if (attempt == 0)
                {
                    WakeOccludedRenderers(foundHwnd);
                    Thread.Sleep(400);
                }
            }

            if (doc == null)
            {
                if (sawTopBarOnly)
                {
                    errCode = "GEMINI_PAGE_NOT_LOADED";
                    errMsg = "Gemini top_bar is visible, but main https://gemini.google.com/app WebView has not finished loading (check network/proxy or open Gemini via your Desktop shortcut).";
                    return null;
                }
                // Check if UIPI blocked (only 1 child pane)
                var children = win.FindAll(TreeScope.Children, Condition.TrueCondition);
                if (children.Count <= 1)
                {
                    errCode = "ELEVATED_PRIVILEGE_MISMATCH";
                    errMsg = "Gemini window UIA tree is blocked by UIPI (only 1 pane visible). Restart Gemini.exe with normal user privileges.";
                    return null;
                }
                errCode = "A11Y_NOT_ENABLED";
                errMsg = "RootWebArea not found. Ensure Gemini.exe was started with --force-renderer-accessibility in a normal interactive user session.";
                return null;
            }

            return new GeminiContext
            {
                Process = foundProc,
                WindowHandle = foundHwnd,
                Window = win,
                RootWebArea = doc,
                ElevatedMismatch = false
            };
        }

        static ControlType ToControlType(string name)
        {
            if (string.IsNullOrEmpty(name)) return null;
            switch (name)
            {
                case "Button": return ControlType.Button;
                case "Edit": return ControlType.Edit;
                case "RadioButton": return ControlType.RadioButton;
                case "MenuItem": return ControlType.MenuItem;
                case "Menu": return ControlType.Menu;
                case "List": return ControlType.List;
                case "ListItem": return ControlType.ListItem;
                case "Hyperlink": return ControlType.Hyperlink;
                case "Group": return ControlType.Group;
                case "Text": return ControlType.Text;
                case "ComboBox": return ControlType.ComboBox;
                case "Window": return ControlType.Window;
                default: return null;
            }
        }

        static bool MatchesRule(AutomationElement el, SelectorRule rule, bool useCached)
        {
            if (el == null || rule == null) return false;
            try
            {
                string name = (useCached ? el.Cached.Name : el.Current.Name) ?? "";
                string cls = (useCached ? el.Cached.ClassName : el.Current.ClassName) ?? "";
                string aid = (useCached ? el.Cached.AutomationId : el.Current.AutomationId) ?? "";

                if (!string.IsNullOrEmpty(rule.AutomationIdPrefix))
                {
                    if (!aid.StartsWith(rule.AutomationIdPrefix, StringComparison.OrdinalIgnoreCase))
                        return false;
                }

                bool classOk = rule.ClassContains.Count == 0 ||
                    rule.ClassContains.Any(c => cls.IndexOf(c, StringComparison.OrdinalIgnoreCase) >= 0);

                bool nameOk = true;
                if (rule.NameExact.Count > 0)
                {
                    nameOk = rule.NameExact.Any(n => name.Equals(n, StringComparison.OrdinalIgnoreCase));
                }
                else if (rule.NameContains.Count > 0)
                {
                    nameOk = rule.NameContains.Any(n => name.IndexOf(n, StringComparison.OrdinalIgnoreCase) >= 0);
                }

                // If both classContains and name rules are specified, require BOTH when class is present,
                // except for folderChipButton where name changes dynamically (so NameExact/Contains are empty).
                return classOk && nameOk;
            }
            catch
            {
                return false;
            }
        }

        static AutomationElement FindFirstByRule(AutomationElement root, SelectorRule rule)
        {
            var ct = ToControlType(rule.ControlTypeName);
            Condition cond = ct != null
                ? (Condition)new PropertyCondition(AutomationElement.ControlTypeProperty, ct)
                : Condition.TrueCondition;

            var cr = new CacheRequest();
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ClassNameProperty);
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.Add(AutomationElement.IsEnabledProperty);
            cr.TreeScope = TreeScope.Element;

            using (cr.Activate())
            {
                var matches = root.FindAll(TreeScope.Descendants, cond);
                foreach (AutomationElement el in matches)
                {
                    if (MatchesRule(el, rule, true)) return el;
                }
            }
            return null;
        }

        static List<AutomationElement> FindAllByRule(AutomationElement root, SelectorRule rule)
        {
            var list = new List<AutomationElement>();
            var ct = ToControlType(rule.ControlTypeName);
            Condition cond = ct != null
                ? (Condition)new PropertyCondition(AutomationElement.ControlTypeProperty, ct)
                : Condition.TrueCondition;

            var cr = new CacheRequest();
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ClassNameProperty);
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.ControlTypeProperty);
            cr.TreeScope = TreeScope.Element;

            using (cr.Activate())
            {
                var matches = root.FindAll(TreeScope.Descendants, cond);
                foreach (AutomationElement el in matches)
                {
                    if (MatchesRule(el, rule, true)) list.Add(el);
                }
            }
            return list;
        }

        static string ExtractModelNameFromButton(string btnName)
        {
            if (string.IsNullOrEmpty(btnName)) return "unknown";
            // Chinese: 打开模式选择器，当前模式为“Carbon”
            var mCn = Regex.Match(btnName, "“([^”]+)”");
            if (mCn.Success) return mCn.Groups[1].Value;
            // English fallback: Open mode selector, current mode is "Carbon" or Carbon
            var mEn = Regex.Match(btnName, "\"([^\"]+)\"");
            if (mEn.Success) return mEn.Groups[1].Value;
            if (btnName.IndexOf("Carbon", StringComparison.OrdinalIgnoreCase) >= 0) return "Carbon";
            if (btnName.IndexOf("Neon", StringComparison.OrdinalIgnoreCase) >= 0) return "Neon";
            return btnName;
        }

        static string ExtractConvIdFromUrl(string url)
        {
            if (string.IsNullOrEmpty(url)) return null;
            var m = Regex.Match(url, @"/app/([a-zA-Z0-9_-]+)");
            return m.Success ? m.Groups[1].Value : null;
        }

        static string GetCurrentConvId(AutomationElement rootWebArea)
        {
            try
            {
                object vp;
                if (rootWebArea.TryGetCurrentPattern(ValuePattern.Pattern, out vp))
                {
                    return ExtractConvIdFromUrl(((ValuePattern)vp).Current.Value);
                }
            }
            catch { }
            return null;
        }

        static bool ReadDraftState(AutomationElement rootWebArea, bool includeText, out int draftLen, out string draftText)
        {
            draftLen = 0;
            draftText = "";
            var edit = FindFirstByRule(rootWebArea, Cfg.PromptEdit);
            if (edit == null) return false;
            string cls = edit.Current.ClassName ?? "";
            string blankCls = string.IsNullOrEmpty(Cfg.PromptEdit.BlankClass) ? "ql-blank" : Cfg.PromptEdit.BlankClass;
            if (cls.IndexOf(blankCls, StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return false;
            }
            object vpObj;
            if (edit.TryGetCurrentPattern(ValuePattern.Pattern, out vpObj))
            {
                string val = (((ValuePattern)vpObj).Current.Value ?? "").Trim();
                if (val.Length > 0)
                {
                    draftLen = val.Length;
                    if (includeText) draftText = val;
                    return true;
                }
            }
            return false;
        }

        #endregion

        #region Command Handlers

        static void HandleStatus(string id)
        {
            var sw = Stopwatch.StartNew();
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null)
            {
                sw.Stop();
                WriteResponse(id, true, new Dictionary<string, object> {
                    { "ready", false },
                    { "error_code", errCode },
                    { "error_message", errMsg },
                    { "elapsed_ms", sw.ElapsedMilliseconds }
                });
                return;
            }

            // Single cached sweep of Buttons under RootWebArea for <200ms performance
            var cr = new CacheRequest();
            cr.Add(AutomationElement.NameProperty);
            cr.Add(AutomationElement.ClassNameProperty);
            cr.Add(AutomationElement.AutomationIdProperty);
            cr.Add(AutomationElement.IsEnabledProperty);
            cr.Add(TogglePattern.Pattern);
            cr.Add(TogglePattern.ToggleStateProperty);
            cr.TreeScope = TreeScope.Element;

            string mode = "unknown";
            string model = "unknown";
            string mountedFolder = null;
            bool hasFolderChip = false;
            bool isGenerating = false;
            bool confirmationPending = false;
            int buttonCount = 0;

            using (cr.Activate())
            {
                var buttons = ctx.RootWebArea.FindAll(TreeScope.Descendants,
                    new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
                buttonCount = buttons.Count;

                foreach (AutomationElement b in buttons)
                {
                    if (MatchesRule(b, Cfg.TaskButton, true))
                    {
                        object tp;
                        if (b.TryGetCachedPattern(TogglePattern.Pattern, out tp) &&
                            ((TogglePattern)tp).Cached.ToggleState == ToggleState.On)
                        {
                            mode = "task";
                        }
                    }
                    else if (MatchesRule(b, Cfg.ChatButton, true))
                    {
                        object tp;
                        if (b.TryGetCachedPattern(TogglePattern.Pattern, out tp) &&
                            ((TogglePattern)tp).Cached.ToggleState == ToggleState.On && mode == "unknown")
                        {
                            mode = "chat";
                        }
                    }
                    else if (MatchesRule(b, Cfg.SelectorButton, true))
                    {
                        model = ExtractModelNameFromButton(b.Cached.Name);
                    }
                    else if (MatchesRule(b, Cfg.FolderChipButton, true))
                    {
                        hasFolderChip = true;
                        string cls = b.Cached.ClassName ?? "";
                        if (!string.IsNullOrEmpty(Cfg.FolderChipButton.SelectedClass) &&
                            cls.IndexOf(Cfg.FolderChipButton.SelectedClass, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            mountedFolder = b.Cached.Name;
                        }
                    }
                    else if (MatchesRule(b, Cfg.StopButton, true))
                    {
                        isGenerating = true;
                    }
                    else if (Cfg.ConfirmAllowButton != null && MatchesRule(b, Cfg.ConfirmAllowButton, true) && b.Cached.IsEnabled)
                    {
                        confirmationPending = true;
                    }
                }
            }

            if (mode == "unknown" && hasFolderChip)
            {
                mode = "task";
            }

            string convId = GetCurrentConvId(ctx.RootWebArea);
            int draftLen;
            string dummyText;
            bool hasDraft = ReadDraftState(ctx.RootWebArea, false, out draftLen, out dummyText);

            sw.Stop();
            bool healthy = buttonCount >= 5;
            WriteResponse(id, true, new Dictionary<string, object> {
                { "ready", healthy },
                { "pid", ctx.Process != null ? ctx.Process.Id : 0 },
                { "button_count", buttonCount },
                { "conv_id", convId },
                { "mode", mode },
                { "model", model },
                { "mounted_folder", mountedFolder },
                { "last_mounted_exact_path", LastMountedExactPath },
                { "is_generating", isGenerating },
                { "confirmation_pending", confirmationPending },
                { "composer_has_draft", hasDraft },
                { "composer_draft_len", draftLen },
                { "elapsed_ms", sw.ElapsedMilliseconds }
            });
        }

        static bool EnsureTaskModeInternal(GeminiContext ctx, out string errCode, out string errMsg)
        {
            errCode = null;
            errMsg = null;
            var taskBtn = FindFirstByRule(ctx.RootWebArea, Cfg.TaskButton);
            if (taskBtn == null)
            {
                // Once a Task Mode conversation has started, the Chat/Task toggle hides while folder-chip remains visible.
                if (FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton) != null)
                {
                    return true;
                }
                errCode = "TASK_BUTTON_NOT_FOUND";
                errMsg = "Could not locate Task Mode toggle button.";
                return false;
            }
            object pat;
            if (!taskBtn.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
            {
                errCode = "TOGGLE_PATTERN_UNSUPPORTED";
                errMsg = "Task Mode button does not support TogglePattern.";
                return false;
            }
            var tp = (TogglePattern)pat;
            if (tp.Current.ToggleState != ToggleState.On)
            {
                tp.Toggle();
                for (int i = 0; i < 15; i++)
                {
                    Thread.Sleep(200);
                    if (tp.Current.ToggleState == ToggleState.On) break;
                }
                // Wait for folder-chip to mount into DOM
                for (int i = 0; i < 15; i++)
                {
                    if (FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton) != null) break;
                    Thread.Sleep(200);
                }
            }
            if (tp.Current.ToggleState != ToggleState.On)
            {
                errCode = "TASK_MODE_SWITCH_FAILED";
                errMsg = "Failed to switch Gemini desktop into Task Mode.";
                return false;
            }
            return true;
        }

        static void HandleEnsureTaskMode(string id)
        {
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            if (!EnsureTaskModeInternal(ctx, out errCode, out errMsg))
            {
                WriteResponse(id, false, null, errCode, errMsg);
                return;
            }
            WriteResponse(id, true, new Dictionary<string, object> { { "mode", "task" } });
        }

        static void HandleSetModel(string id, string targetModel)
        {
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            var selBtn = FindFirstByRule(ctx.RootWebArea, Cfg.SelectorButton);
            if (selBtn == null)
            {
                WriteResponse(id, false, null, "MODEL_SELECTOR_NOT_FOUND", "Could not locate model selector button.");
                return;
            }

            // Idempotent zero-popup fast-path: in Task Mode (folder-chip present), if model is already Carbon,
            // do NOT expand the dropdown menu (avoids bringing Gemini window forward or stealing focus).
            string currentModel = ExtractModelNameFromButton(selBtn.Current.Name);
            bool inTaskMode = FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton) != null;
            if (inTaskMode && currentModel.Equals("Carbon", StringComparison.OrdinalIgnoreCase))
            {
                WriteResponse(id, true, new Dictionary<string, object> {
                    { "model", currentModel },
                    { "thinking_level", "default_task_mode" },
                    { "skipped", true }
                });
                return;
            }

            object epObj;
            if (!selBtn.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out epObj))
            {
                WriteResponse(id, false, null, "EXPAND_UNSUPPORTED", "Model selector does not support ExpandCollapsePattern.");
                return;
            }
            var ep = (ExpandCollapsePattern)epObj;
            if (ep.Current.ExpandCollapseState != ExpandCollapseState.Expanded)
            {
                ep.Expand();
                Thread.Sleep(450);
            }

            // Ensure Carbon is selected
            var carbonItem = FindFirstByRule(ctx.RootWebArea, Cfg.CarbonOption);
            if (carbonItem == null)
            {
                try { ep.Collapse(); } catch { }
                WriteResponse(id, false, null, "CARBON_OPTION_NOT_FOUND", "Carbon model option not found in model menu.");
                return;
            }

            object spObj;
            bool isSelected = carbonItem.TryGetCurrentPattern(SelectionItemPattern.Pattern, out spObj) &&
                              ((SelectionItemPattern)spObj).Current.IsSelected;
            if (!isSelected)
            {
                object invObj;
                if (carbonItem.TryGetCurrentPattern(InvokePattern.Pattern, out invObj))
                    ((InvokePattern)invObj).Invoke();
                else if (spObj != null)
                    ((SelectionItemPattern)spObj).Select();
                Thread.Sleep(500);
            }

            // Re-expand if menu closed after selecting Carbon, to check Thinking Level submenu
            string thinkingLevel = "default_task_mode";
            if (ep.Current.ExpandCollapseState != ExpandCollapseState.Expanded)
            {
                ep.Expand();
                Thread.Sleep(450);
            }

            var thinkMenu = FindFirstByRule(ctx.RootWebArea, Cfg.ThinkingLevelMenuItem);
            if (thinkMenu != null)
            {
                object tepObj;
                if (thinkMenu.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out tepObj))
                {
                    ((ExpandCollapsePattern)tepObj).Expand();
                    Thread.Sleep(450);
                    var highItem = FindFirstByRule(ctx.RootWebArea, Cfg.ThinkingLevelHigh);
                    if (highItem != null)
                    {
                        object hspObj;
                        bool highSel = highItem.TryGetCurrentPattern(SelectionItemPattern.Pattern, out hspObj) &&
                                       ((SelectionItemPattern)hspObj).Current.IsSelected;
                        if (!highSel)
                        {
                            object hinvObj;
                            if (highItem.TryGetCurrentPattern(InvokePattern.Pattern, out hinvObj))
                                ((InvokePattern)hinvObj).Invoke();
                            else if (hspObj != null)
                                ((SelectionItemPattern)hspObj).Select();
                            Thread.Sleep(450);
                        }
                        thinkingLevel = "high";
                    }
                }
            }

            // Ensure menu is collapsed cleanly
            try
            {
                if (ep.Current.ExpandCollapseState == ExpandCollapseState.Expanded)
                    ep.Collapse();
            }
            catch { }

            string finalModel = ExtractModelNameFromButton(selBtn.Current.Name);
            WriteResponse(id, true, new Dictionary<string, object> {
                { "model", finalModel },
                { "thinking_level", thinkingLevel }
            });
        }

        static void HandleMountFolder(string id, string rawPath)
        {
            if (string.IsNullOrWhiteSpace(rawPath))
            {
                WriteResponse(id, false, null, "INVALID_PATH", "Folder path is required.");
                return;
            }
            string fullPath = Path.GetFullPath(rawPath).TrimEnd('\\', '/');
            if (!Directory.Exists(fullPath))
            {
                WriteResponse(id, false, null, "PATH_NOT_FOUND", "Directory does not exist: " + fullPath);
                return;
            }
            string baseName = Path.GetFileName(fullPath);

            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            if (!EnsureTaskModeInternal(ctx, out errCode, out errMsg))
            {
                WriteResponse(id, false, null, errCode, errMsg);
                return;
            }

            var chip = FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton);
            if (chip == null)
            {
                WriteResponse(id, false, null, "FOLDER_CHIP_NOT_FOUND", "Folder chip button not found in Task Mode.");
                return;
            }

            string chipCls = chip.Current.ClassName ?? "";
            string chipName = chip.Current.Name ?? "";
            bool alreadySelected = !string.IsNullOrEmpty(Cfg.FolderChipButton.SelectedClass) &&
                                   chipCls.IndexOf(Cfg.FolderChipButton.SelectedClass, StringComparison.OrdinalIgnoreCase) >= 0;

            // If Gemini refreshed/disconnected and lost has-selection, invalidate cached path immediately
            if (!alreadySelected)
            {
                LastMountedExactPath = null;
            }

            if (alreadySelected &&
                chipName.Equals(baseName, StringComparison.OrdinalIgnoreCase) &&
                (string.IsNullOrEmpty(LastMountedExactPath) ||
                 string.Equals(LastMountedExactPath, fullPath, StringComparison.OrdinalIgnoreCase)))
            {
                LastMountedExactPath = fullPath;
                WriteResponse(id, true, new Dictionary<string, object> {
                    { "mounted", true },
                    { "already_mounted", true },
                    { "method", "idempotent_skip" },
                    { "folder_name", chipName },
                    { "path", fullPath }
                });
                return;
            }

            // Expand folder chip menu
            var ep = (ExpandCollapsePattern)chip.GetCurrentPattern(ExpandCollapsePattern.Pattern);
            if (ep.Current.ExpandCollapseState != ExpandCollapseState.Expanded)
            {
                ep.Expand();
                Thread.Sleep(500);
            }

            // Fast path: check recent connected folder list (zero dialog!)
            var recentItems = FindAllByRule(ctx.RootWebArea, Cfg.FolderRecentItem);
            foreach (var item in recentItems)
            {
                string itemName = item.Current.Name ?? "";
                if (itemName.IndexOf(fullPath, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    object invObj;
                    if (item.TryGetCurrentPattern(InvokePattern.Pattern, out invObj))
                        ((InvokePattern)invObj).Invoke();
                    else
                    {
                        object spObj;
                        if (item.TryGetCurrentPattern(SelectionItemPattern.Pattern, out spObj))
                            ((SelectionItemPattern)spObj).Select();
                    }

                    // Verify folder-chip actually transitioned to has-selection + baseName (handles silent disconnect)
                    bool fastVerified = false;
                    for (int t = 0; t < 12; t++)
                    {
                        Thread.Sleep(250);
                        var chipCheck = FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton);
                        if (chipCheck != null)
                        {
                            string c = chipCheck.Current.ClassName ?? "";
                            string n = chipCheck.Current.Name ?? "";
                            if (c.IndexOf(Cfg.FolderChipButton.SelectedClass, StringComparison.OrdinalIgnoreCase) >= 0 &&
                                n.Equals(baseName, StringComparison.OrdinalIgnoreCase))
                            {
                                fastVerified = true;
                                break;
                            }
                        }
                    }

                    if (fastVerified)
                    {
                        LastMountedExactPath = fullPath;
                        WriteResponse(id, true, new Dictionary<string, object> {
                            { "mounted", true },
                            { "already_mounted", false },
                            { "method", "recent_list_fast_path" },
                            { "folder_name", baseName },
                            { "path", fullPath }
                        });
                        return;
                    }
                    // If recent-list click did not stick (e.g. stale disconnect), fall through to #32770 re-mount!
                    try
                    {
                        var chipRe = FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton);
                        if (chipRe != null)
                        {
                            var epRe = (ExpandCollapsePattern)chipRe.GetCurrentPattern(ExpandCollapsePattern.Pattern);
                            if (epRe.Current.ExpandCollapseState != ExpandCollapseState.Expanded)
                            {
                                epRe.Expand();
                                Thread.Sleep(450);
                            }
                        }
                    }
                    catch { }
                    break;
                }
            }

            // Dialog path: save foreground window BEFORE triggering native #32770 dialog
            IntPtr prevFg = GetForegroundWindow();
            var addBtn = FindFirstByRule(ctx.RootWebArea, Cfg.FolderAddButton);
            if (addBtn == null)
            {
                try { ep.Collapse(); } catch { }
                WriteResponse(id, false, null, "ADD_FOLDER_BUTTON_NOT_FOUND", "Could not locate Add New Folder button.");
                return;
            }

            ((InvokePattern)addBtn.GetCurrentPattern(InvokePattern.Pattern)).Invoke();

            // Wait up to 5 seconds for #32770 dialog
            AutomationElement dlg = null;
            for (int i = 0; i < 25; i++)
            {
                Thread.Sleep(200);
                var subWins = ctx.Window.FindAll(TreeScope.Children,
                    new PropertyCondition(AutomationElement.ClassNameProperty, Cfg.NativeDialog.ClassName));
                if (subWins.Count > 0) { dlg = subWins[0]; break; }
                var topWins = AutomationElement.RootElement.FindAll(TreeScope.Children,
                    new PropertyCondition(AutomationElement.ClassNameProperty, Cfg.NativeDialog.ClassName));
                if (topWins.Count > 0) { dlg = topWins[0]; break; }
            }

            if (dlg == null)
            {
                WriteResponse(id, false, null, "FOLDER_DIALOG_TIMEOUT", "Native #32770 folder selection dialog did not appear.");
                return;
            }

            var pathEdit = dlg.FindFirst(TreeScope.Descendants, new AndCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Edit),
                new PropertyCondition(AutomationElement.AutomationIdProperty, Cfg.NativeDialog.PathEditAutomationId)));
            if (pathEdit == null)
            {
                WriteResponse(id, false, null, "DIALOG_EDIT_NOT_FOUND", "Path Edit control (Aid=1152) not found in folder dialog.");
                return;
            }
            ((ValuePattern)pathEdit.GetCurrentPattern(ValuePattern.Pattern)).SetValue(fullPath);
            Thread.Sleep(200);

            var okBtn = dlg.FindFirst(TreeScope.Descendants, new AndCondition(
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button),
                new PropertyCondition(AutomationElement.AutomationIdProperty, Cfg.NativeDialog.ConfirmButtonAutomationId)));
            if (okBtn == null)
            {
                WriteResponse(id, false, null, "DIALOG_CONFIRM_NOT_FOUND", "Confirm button (Aid=1) not found in folder dialog.");
                return;
            }
            ((InvokePattern)okBtn.GetCurrentPattern(InvokePattern.Pattern)).Invoke();

            // Wait for dialog to close, push Gemini back behind active apps, & restore focus
            Thread.Sleep(500);
            if (prevFg != IntPtr.Zero && prevFg != ctx.WindowHandle)
            {
                SetWindowPos(ctx.WindowHandle, HWND_BOTTOM, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
                SetForegroundWindow(prevFg);
            }

            // Verify folder-chip updated
            bool verified = false;
            string verifiedName = "";
            for (int i = 0; i < 20; i++)
            {
                var chipAfter = FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton);
                if (chipAfter != null)
                {
                    string c = chipAfter.Current.ClassName ?? "";
                    string n = chipAfter.Current.Name ?? "";
                    if (c.IndexOf(Cfg.FolderChipButton.SelectedClass, StringComparison.OrdinalIgnoreCase) >= 0 &&
                        n.Equals(baseName, StringComparison.OrdinalIgnoreCase))
                    {
                        verified = true;
                        verifiedName = n;
                        break;
                    }
                }
                Thread.Sleep(200);
            }

            if (!verified)
            {
                WriteResponse(id, false, null, "MOUNT_VERIFY_FAILED", "Folder dialog confirmed, but folder chip did not reflect '" + baseName + "'.");
                return;
            }

            LastMountedExactPath = fullPath;
            WriteResponse(id, true, new Dictionary<string, object> {
                { "mounted", true },
                { "already_mounted", false },
                { "method", "native_dialog" },
                { "folder_name", verifiedName },
                { "path", fullPath }
            });
        }

        static void HandleNewChat(string id, bool temporary)
        {
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            var rule = temporary ? Cfg.TempChatButton : Cfg.NewChatLink;
            var el = FindFirstByRule(ctx.RootWebArea, rule);
            if (el == null)
            {
                WriteResponse(id, false, null, "NEW_CHAT_NOT_FOUND", "Could not locate new chat control.");
                return;
            }
            ((InvokePattern)el.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
            Thread.Sleep(500);
            WriteResponse(id, true, new Dictionary<string, object> {
                { "temporary", temporary },
                { "triggered", true }
            });
        }

        static void HandleListConversations(string id)
        {
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            var items = new List<Dictionary<string, object>>();
            var links = FindAllByRule(ctx.RootWebArea, Cfg.SidebarConvLink);
            foreach (var link in links)
            {
                try
                {
                    object vp;
                    if (!link.TryGetCurrentPattern(ValuePattern.Pattern, out vp)) continue;
                    string url = ((ValuePattern)vp).Current.Value ?? "";
                    string cid = ExtractConvIdFromUrl(url);
                    if (string.IsNullOrEmpty(cid)) continue;
                    items.Add(new Dictionary<string, object> {
                        { "conv_id", cid },
                        { "url", url }
                    });
                }
                catch { }
            }

            WriteResponse(id, true, new Dictionary<string, object> {
                { "current_conv_id", GetCurrentConvId(ctx.RootWebArea) },
                { "conversations", items }
            });
        }

        static void HandleSelectConversation(string id, string targetConvId)
        {
            if (string.IsNullOrWhiteSpace(targetConvId))
            {
                WriteResponse(id, false, null, "INVALID_CONV_ID", "conv_id is required.");
                return;
            }
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            string current = GetCurrentConvId(ctx.RootWebArea);
            if (string.Equals(current, targetConvId, StringComparison.OrdinalIgnoreCase))
            {
                WriteResponse(id, true, new Dictionary<string, object> {
                    { "conv_id", current },
                    { "already_selected", true }
                });
                return;
            }

            var links = FindAllByRule(ctx.RootWebArea, Cfg.SidebarConvLink);
            AutomationElement matched = null;
            foreach (var link in links)
            {
                try
                {
                    object vp;
                    if (!link.TryGetCurrentPattern(ValuePattern.Pattern, out vp)) continue;
                    string cid = ExtractConvIdFromUrl(((ValuePattern)vp).Current.Value ?? "");
                    if (string.Equals(cid, targetConvId, StringComparison.OrdinalIgnoreCase))
                    {
                        matched = link;
                        break;
                    }
                }
                catch { }
            }

            if (matched == null)
            {
                WriteResponse(id, false, null, "CONV_NOT_FOUND", "Conversation not found in sidebar: " + targetConvId);
                return;
            }

            ((InvokePattern)matched.GetCurrentPattern(InvokePattern.Pattern)).Invoke();
            for (int i = 0; i < 15; i++)
            {
                Thread.Sleep(200);
                if (string.Equals(GetCurrentConvId(ctx.RootWebArea), targetConvId, StringComparison.OrdinalIgnoreCase))
                {
                    WriteResponse(id, true, new Dictionary<string, object> {
                        { "conv_id", targetConvId },
                        { "already_selected", false }
                    });
                    return;
                }
            }

            WriteResponse(id, false, null, "CONV_SWITCH_TIMEOUT", "Clicked sidebar link, but URL did not switch to " + targetConvId);
        }

        static void HandleInspectDraft(string id, bool includeText)
        {
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            int draftLen;
            string draftText;
            bool hasDraft = ReadDraftState(ctx.RootWebArea, includeText, out draftLen, out draftText);
            var res = new Dictionary<string, object> {
                { "composer_has_draft", hasDraft },
                { "composer_draft_len", draftLen }
            };
            if (includeText) res["composer_draft_text"] = draftText;
            WriteResponse(id, true, res);
        }

        static void HandleConfirmToolCard(string id)
        {
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            var btn = Cfg.ConfirmAllowButton != null ? FindFirstByRule(ctx.RootWebArea, Cfg.ConfirmAllowButton) : null;
            if (btn == null || !btn.Current.IsEnabled)
            {
                WriteResponse(id, true, new Dictionary<string, object> {
                    { "clicked", false }
                });
                return;
            }

            string btnName = btn.Current.Name ?? "";
            object inv;
            if (btn.TryGetCurrentPattern(InvokePattern.Pattern, out inv))
            {
                ((InvokePattern)inv).Invoke();
                Thread.Sleep(300);
                WriteResponse(id, true, new Dictionary<string, object> {
                    { "clicked", true },
                    { "button_name", btnName }
                });
                return;
            }

            WriteResponse(id, true, new Dictionary<string, object> {
                { "clicked", false },
                { "button_name", btnName }
            });
        }

        static void HandleSendPrompt(string id, string prompt, bool allowOverwriteDraft)
        {
            if (string.IsNullOrWhiteSpace(prompt))
            {
                WriteResponse(id, false, null, "EMPTY_PROMPT", "Prompt cannot be empty.");
                return;
            }

            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            if (!allowOverwriteDraft)
            {
                int draftLen;
                string dummy;
                if (ReadDraftState(ctx.RootWebArea, false, out draftLen, out dummy))
                {
                    WriteResponse(id, false, null, "COMPOSER_HAS_DRAFT",
                        "Composer contains an unsent draft (" + draftLen + " chars). Refusing to overwrite without allow_overwrite_draft=true.");
                    return;
                }
            }

            var edit = FindFirstByRule(ctx.RootWebArea, Cfg.PromptEdit);
            if (edit == null)
            {
                WriteResponse(id, false, null, "PROMPT_EDIT_NOT_FOUND", "Could not locate prompt input Edit control.");
                return;
            }

            var vp = (ValuePattern)edit.GetCurrentPattern(ValuePattern.Pattern);
            vp.SetValue(prompt);
            Thread.Sleep(250);

            string readback = (vp.Current.Value ?? "").Trim();
            if (readback.Length == 0)
            {
                vp.SetValue(prompt);
                Thread.Sleep(250);
                readback = (vp.Current.Value ?? "").Trim();
            }

            AutomationElement sendBtn = null;
            for (int i = 0; i < 15; i++)
            {
                sendBtn = FindFirstByRule(ctx.RootWebArea, Cfg.SendButton);
                if (sendBtn != null && sendBtn.Current.IsEnabled) break;
                Thread.Sleep(150);
            }

            if (sendBtn == null || !sendBtn.Current.IsEnabled)
            {
                WriteResponse(id, false, null, "SEND_BUTTON_NOT_READY", "Send button did not become enabled after writing prompt.");
                return;
            }

            ((InvokePattern)sendBtn.GetCurrentPattern(InvokePattern.Pattern)).Invoke();

            // Verify submission (either composer returns to ql-blank or stopButton appears); otherwise emit MAYBE_SENT
            bool confirmed = false;
            string blankCls = string.IsNullOrEmpty(Cfg.PromptEdit.BlankClass) ? "ql-blank" : Cfg.PromptEdit.BlankClass;
            for (int i = 0; i < 15; i++)
            {
                Thread.Sleep(200);
                try
                {
                    if (FindFirstByRule(ctx.RootWebArea, Cfg.StopButton) != null)
                    {
                        confirmed = true;
                        break;
                    }
                    string clsAfter = edit.Current.ClassName ?? "";
                    if (clsAfter.IndexOf(blankCls, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        confirmed = true;
                        break;
                    }
                }
                catch
                {
                    confirmed = true;
                    break;
                }
            }

            if (!confirmed)
            {
                WriteResponse(id, false, null, "MAYBE_SENT",
                    "MAYBE_SENT: Send was invoked, but composer did not clear within 3s. Do NOT auto-retry to prevent duplicate dispatch.");
                return;
            }

            WriteResponse(id, true, new Dictionary<string, object> {
                { "sent", true },
                { "conv_id", GetCurrentConvId(ctx.RootWebArea) },
                { "prompt_chars", prompt.Length },
                { "readback_chars", readback.Length }
            });
        }

        static void HandlePollReply(string id)
        {
            string errCode, errMsg;
            var ctx = AcquireGemini(out errCode, out errMsg);
            if (ctx == null) { WriteResponse(id, false, null, errCode, errMsg); return; }

            bool isGenerating = FindFirstByRule(ctx.RootWebArea, Cfg.StopButton) != null;
            bool hasCopyBtn = FindFirstByRule(ctx.RootWebArea, Cfg.CopyReplyButton) != null;
            var confirmBtn = Cfg.ConfirmAllowButton != null ? FindFirstByRule(ctx.RootWebArea, Cfg.ConfirmAllowButton) : null;
            bool confirmationPending = confirmBtn != null && confirmBtn.Current.IsEnabled;

            string mountedFolder = null;
            var chip = FindFirstByRule(ctx.RootWebArea, Cfg.FolderChipButton);
            if (chip != null)
            {
                string chipCls = chip.Current.ClassName ?? "";
                if (!string.IsNullOrEmpty(Cfg.FolderChipButton.SelectedClass) &&
                    chipCls.IndexOf(Cfg.FolderChipButton.SelectedClass, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    mountedFolder = chip.Current.Name;
                }
            }

            var containers = FindAllByRule(ctx.RootWebArea, Cfg.ResponseContainer);
            string replyId = null;
            string replyText = "";

            if (containers.Count > 0)
            {
                var latest = containers[containers.Count - 1];
                replyId = latest.Current.AutomationId;
                replyText = ExtractMarkdownFromContainer(latest);
            }

            WriteResponse(id, true, new Dictionary<string, object> {
                { "conv_id", GetCurrentConvId(ctx.RootWebArea) },
                { "mounted_folder", mountedFolder },
                { "is_generating", isGenerating },
                { "confirmation_pending", confirmationPending },
                { "has_copy_button", hasCopyBtn },
                { "reply_count", containers.Count },
                { "reply_id", replyId },
                { "text", replyText }
            });
        }

        static string ExtractMarkdownFromContainer(AutomationElement container)
        {
            var sb = new StringBuilder();
            WalkReplyNode(container, sb, false);
            return sb.ToString().Trim();
        }

        static void WalkReplyNode(AutomationElement node, StringBuilder sb, bool insideCode)
        {
            if (node == null) return;
            var walker = TreeWalker.ControlViewWalker;
            var child = walker.GetFirstChild(node);
            while (child != null)
            {
                try
                {
                    var ct = child.Current.ControlType;
                    string cls = child.Current.ClassName ?? "";
                    string name = child.Current.Name ?? "";

                    if (ct == ControlType.Button)
                    {
                        // Skip UI action buttons like "下载代码" / "复制代码"
                    }
                    else if (!insideCode && Cfg.CodeBlockContainer.ClassContains.Any(c => cls.IndexOf(c, StringComparison.OrdinalIgnoreCase) >= 0))
                    {
                        // Find inner code-container
                        var codeBox = FindFirstByRule(child, Cfg.CodeContentContainer);
                        if (codeBox != null)
                        {
                            string lang = ExtractLanguageFromClass(codeBox.Current.ClassName ?? "");
                            var codeSb = new StringBuilder();
                            WalkReplyNode(codeBox, codeSb, true);
                            if (sb.Length > 0 && sb[sb.Length - 1] != '\n') sb.Append('\n');
                            sb.Append("```").Append(lang).Append('\n');
                            sb.Append(codeSb.ToString().TrimEnd('\r', '\n')).Append('\n');
                            sb.Append("```\n");
                        }
                    }
                    else if (ct == ControlType.Text)
                    {
                        sb.Append(name);
                    }
                    else
                    {
                        int before = sb.Length;
                        WalkReplyNode(child, sb, insideCode);
                        if (!insideCode && sb.Length > before &&
                            (ct == ControlType.Group || ct == ControlType.ListItem) &&
                            sb[sb.Length - 1] != '\n')
                        {
                            sb.Append('\n');
                        }
                    }
                }
                catch { }
                child = walker.GetNextSibling(child);
            }
        }

        static string ExtractLanguageFromClass(string cls)
        {
            string prefix = Cfg.CodeContentContainer.LanguageClassPrefix ?? "language-";
            foreach (var token in cls.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries))
            {
                if (token.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                {
                    return token.Substring(prefix.Length);
                }
            }
            return "";
        }

        #endregion

        #region JSON Helpers

        static Dictionary<string, object> GetDict(Dictionary<string, object> d, string key)
        {
            if (d == null || !d.ContainsKey(key)) return null;
            return d[key] as Dictionary<string, object>;
        }

        static string GetStr(Dictionary<string, object> d, string key)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return null;
            return d[key].ToString();
        }

        static bool GetBool(Dictionary<string, object> d, string key, bool fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            bool b;
            return bool.TryParse(d[key].ToString(), out b) ? b : fallback;
        }

        static int GetInt(Dictionary<string, object> d, string key, int fallback)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return fallback;
            int v;
            return int.TryParse(d[key].ToString(), out v) ? v : fallback;
        }

        static List<string> GetStrList(Dictionary<string, object> d, string key)
        {
            var res = new List<string>();
            if (d == null || !d.ContainsKey(key) || d[key] == null) return res;
            var arr = d[key] as IEnumerable;
            if (arr != null && !(d[key] is string))
            {
                foreach (var item in arr)
                {
                    if (item != null) res.Add(item.ToString());
                }
            }
            return res;
        }

        #endregion
    }
}
