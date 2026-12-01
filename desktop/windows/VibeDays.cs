using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class VibeDaysProgram
{
    [STAThread]
    private static int Main(string[] args)
    {
        // The replacement runs outside the old job, but cannot start a service
        // until that owner has exited (including its bounded quit watchdog).
        if (args.Length >= 2 && args[0] == "--wait-for-exit") {
            int pid;
            if (!Int32.TryParse(args[1], out pid) || pid <= 0) return 1;
            try { using (var previous = Process.GetProcessById(pid)) if (!previous.WaitForExit(10000)) return 1; }
            catch (ArgumentException) { /* The old owner already exited. */ }
            var remaining = new string[args.Length - 2]; Array.Copy(args, 2, remaining, 0, remaining.Length); args = remaining;
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var context = new TrayApplication(args)) Application.Run(context);
        return Environment.ExitCode;
    }
}

// No Form, console, browser embedding or application taskbar button is created.
internal sealed class TrayApplication : ApplicationContext
{
    private readonly NotifyIcon icon = new NotifyIcon();
    private readonly TrayIcons trayIcons;
    private readonly ContextMenuStrip menu = new ContextMenuStrip();
    private readonly ToolStripMenuItem status = new ToolStripMenuItem();
    private readonly ToolStripMenuItem open = new ToolStripMenuItem();
    private readonly ToolStripMenuItem configuration = new ToolStripMenuItem();
    private readonly ToolStripMenuItem pauseWork = new ToolStripMenuItem();
    private readonly ToolStripMenuItem restart = new ToolStripMenuItem();
    private readonly ToolStripMenuItem quit = new ToolStripMenuItem();
    private readonly JavaScriptSerializer json = new JavaScriptSerializer();
    private readonly ConcurrentQueue<string> events = new ConcurrentQueue<string>();
    private readonly BlockingCollection<string> commands = new BlockingCollection<string>();
    private readonly Timer pump = new Timer();
    private readonly HashSet<string> leases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
    private string root, requestPath, lease, runtimeRoot, sourceId;
    // Start in English until the worker verifies the saved language and installed Chinese fonts.
    private bool chinese = false;
    private bool workPaused;
    private bool selfTest, selfTestMenu, selfTestRestart, restartLaunch, restarting, started, stopping, reused, error, disposed, scriptVersionWarning;
    private int shutdownAttempts;
    private Process worker;
    private string phase = "starting";
    private IntPtr processJob;
    private Stopwatch quitClock;

    internal TrayApplication(string[] args)
    {
        trayIcons = new TrayIcons(icon); icon.Visible = true; icon.ContextMenuStrip = menu;
        status.Enabled = false;
        menu.Items.Add(status); menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(open); menu.Items.Add(configuration); menu.Items.Add(pauseWork); menu.Items.Add(new ToolStripSeparator()); menu.Items.Add(restart); menu.Items.Add(quit);
        open.Click += delegate { Send("open"); }; configuration.Click += delegate { Send("open-config"); }; pauseWork.Click += delegate { Send(workPaused ? "resume" : "pause"); }; restart.Click += delegate { RequestRestart(); }; quit.Click += delegate { RequestQuit(); };
        icon.MouseClick += delegate(object sender, MouseEventArgs value) { if (value.Button == MouseButtons.Left) Send("open"); };
        ApplyLanguage(); SetStatus("starting", L("正在启动…", "Starting…"));
        try {
            // Contain the tray before starting any process: every worker/helper
            // inherits the job from birth, without a spawn/assignment race.
            processJob = CreateJobObject(IntPtr.Zero, null);
            // Explicit breakaway is reserved for browser/editor dispatch and
            // the replacement tray waiting for this owner to exit.
            // Ordinary workers and their model/Git children remain contained.
            var limits = new JobLimits(); limits.Basic.LimitFlags = 0x2800;
            if (processJob == IntPtr.Zero || !SetInformationJobObject(processJob, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))) || !AssignProcessToJobObject(processJob, Process.GetCurrentProcess().Handle)) throw new InvalidOperationException("Cannot contain desktop processes.");
            for (int i = 0; i < args.Length; i++) {
                if (args[i] == "--request" && i + 1 < args.Length) requestPath = Path.GetFullPath(args[++i]);
                else if (args[i] == "--self-test") selfTest = true;
                else if (args[i] == "--self-test-menu") selfTestMenu = true;
                else if (args[i] == "--self-test-restart") selfTestRestart = true;
                else if (args[i] == "--restart") restartLaunch = true;
                else if (args[i] == "--source" && i + 1 < args.Length) sourceId = args[++i];
                else throw new ArgumentException("Unsupported launcher argument.");
            }
            if (selfTest && requestPath == null || (selfTestMenu || selfTestRestart) && !selfTest || sourceId != null && !ValidSource(sourceId)) throw new ArgumentException("Self-test requires an isolated launch request.");
            root = FindRoot(AppDomain.CurrentDomain.BaseDirectory);
            SetRuntime(Path.Combine(root, ".local"));
        } catch { Fail(L("启动程序不完整", "The launcher installation is incomplete")); }
        pump.Interval = 40;
        pump.Tick += delegate { Tick(); }; pump.Start();
    }

    private string L(string zh, string en) { return chinese ? zh : en; }
    private void ApplyLanguage() {
        open.Text = L("打开日记", "Open diary"); configuration.Text = L("打开配置文件", "Open configuration file"); restart.Text = L("重启服务", "Restart service"); quit.Text = L("退出服务", "Quit service");
        pauseWork.Text = workPaused ? L("恢复后台任务", "Resume background work") : L("暂停后台任务", "Pause background work");
    }
    private static bool ValidSource(string value) { return System.Text.RegularExpressions.Regex.IsMatch(value, "^[a-z][a-z0-9-]{0,79}$"); }
    private static string FindRoot(string start) {
        var directory = new DirectoryInfo(start);
        while (directory != null) {
            if (File.Exists(Path.Combine(directory.FullName, "app", "desktop-controller.mjs"))) return directory.FullName;
            directory = directory.Parent;
        }
        throw new FileNotFoundException();
    }
    private static string Quote(string value) {
        var text = new StringBuilder("\""); int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { text.Append('\\', slashes * 2 + 1); text.Append(c); }
            else { text.Append('\\', slashes); text.Append(c); }
            slashes = 0;
        }
        text.Append('\\', slashes * 2); text.Append('"'); return text.ToString();
    }
    private Dictionary<string, object> ReadRequest() {
        if (requestPath == null) return new Dictionary<string, object>();
        var file = new FileInfo(requestPath);
        if (!file.Exists || file.Length > 131072) throw new InvalidDataException();
        var request = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(requestPath, Encoding.UTF8));
        object supplied;
        if (request == null) throw new InvalidDataException();
        if (request.TryGetValue("controller", out supplied) && !String.Equals(Path.GetFullPath(Convert.ToString(supplied)), Path.Combine(root, "app", "desktop-controller.mjs"), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        if (request.TryGetValue("runtimeRoot", out supplied)) SetRuntime(Convert.ToString(supplied));
        if (request.TryGetValue("sourceId", out supplied)) { sourceId = Convert.ToString(supplied); if (!ValidSource(sourceId)) throw new InvalidDataException(); }
        return request;
    }
    private bool SupportedNode(string selected) {
        try {
            using (var probe = new Process()) {
                probe.StartInfo = new ProcessStartInfo(selected, "--version") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = root };
                probe.Start();
                if (!probe.WaitForExit(3000)) { probe.Kill(); return false; }
                string version = probe.StandardOutput.ReadToEnd().Trim().TrimStart('v'); int major;
                return probe.ExitCode == 0 && Int32.TryParse(version.Split('.')[0], out major) && major >= 24;
            }
        } catch { return false; }
    }
    private string FindNode(Dictionary<string, object> request) {
        var candidates = new List<string> { Path.Combine(root, "runtime", "node.exe") }; object supplied;
        if (request.TryGetValue("node", out supplied)) {
            string selected = Convert.ToString(supplied);
            if (!Path.IsPathRooted(selected)) throw new InvalidDataException();
            candidates.Add(selected);
        }
        foreach (string directory in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator)) {
            try { if (directory.Trim().Length > 0) candidates.Add(Path.Combine(directory.Trim().Trim('"'), "node.exe")); } catch (ArgumentException) { }
        }
        candidates.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "node", "bin", "node.exe"));
        var checkedPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (string candidate in candidates) if (checkedPaths.Add(candidate) && File.Exists(candidate) && SupportedNode(candidate)) return Path.GetFullPath(candidate);
        throw new FileNotFoundException("Node.js 24+");
    }
    private void BeginWorker() {
        try {
            var request = ReadRequest(); string node = FindNode(request);
            string arguments = Quote(Path.Combine(root, "app", "desktop-controller.mjs"));
            if (requestPath != null) arguments += " --request " + Quote(requestPath);
            worker = new Process();
            worker.StartInfo = new ProcessStartInfo(node, arguments) { WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8 };
            worker.StartInfo.EnvironmentVariables["VIBEDAYS_NATIVE_PID"] = Process.GetCurrentProcess().Id.ToString();
            worker.StartInfo.EnvironmentVariables["VIBEDAYS_DESKTOP_UI"] = "windows-tray";
            if (restartLaunch) {
                worker.StartInfo.EnvironmentVariables["VIBEDAYS_DESKTOP_RESTART"] = "1";
                worker.StartInfo.EnvironmentVariables["VIBEDAYS_DESKTOP_SOURCE"] = sourceId ?? "";
            }
            worker.OutputDataReceived += delegate(object sender, DataReceivedEventArgs line) { if (line.Data != null && line.Data.Length <= 16384) events.Enqueue(line.Data); };
            worker.ErrorDataReceived += delegate { /* Raw diagnostics stay out of native notifications. */ };
            worker.Start(); worker.BeginOutputReadLine(); worker.BeginErrorReadLine();
            var owned = worker;
            var commandSender = new System.Threading.Thread(delegate() {
                foreach (string command in commands.GetConsumingEnumerable()) {
                    try { owned.StandardInput.WriteLine(command); owned.StandardInput.Flush(); }
                    catch { if (!stopping) events.Enqueue("{\"type\":\"status\",\"state\":\"error\"}"); }
                }
            }); commandSender.IsBackground = true; commandSender.Start();
        } catch {
            if (!WorkerRunning() && worker != null) { worker.Dispose(); worker = null; }
            Fail(L("启动失败", "Startup failed"));
            if (selfTest && !WorkerRunning()) Finish(1);
        }
    }
    private void SetRuntime(string value) {
        if (String.IsNullOrWhiteSpace(value) || !Path.IsPathRooted(value)) throw new InvalidDataException();
        string selected = Path.GetFullPath(value), allowed = Path.Combine(root, ".local") + Path.DirectorySeparatorChar;
        if (!selected.StartsWith(allowed, StringComparison.OrdinalIgnoreCase) && !String.Equals(selected, allowed.TrimEnd(Path.DirectorySeparatorChar), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        if (runtimeRoot != null && !String.Equals(runtimeRoot, selected, StringComparison.OrdinalIgnoreCase) && !String.Equals(runtimeRoot, Path.Combine(root, ".local"), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
        string current = Path.Combine(root, ".local");
        var components = new List<string> { "" };
        components.AddRange(selected.Substring(current.Length).Split(new [] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries));
        foreach (string component in components) {
            if (component.Length > 0) current = Path.Combine(current, component);
            if (Directory.Exists(current) && (File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
        }
        Directory.CreateDirectory(selected); runtimeRoot = selected;
        lease = Path.Combine(selected, "native-tray-" + Process.GetCurrentProcess().Id + ".json");
        if (File.Exists(lease) && (File.GetAttributes(lease) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
        File.WriteAllText(lease, json.Serialize(new { version = 1, pid = Process.GetCurrentProcess().Id, startedAt = Process.GetCurrentProcess().StartTime.ToUniversalTime().ToString("o"), application = "vibedays-native-tray" }), new UTF8Encoding(false));
        leases.Add(lease);
    }
    private void Receive(string line) {
        Dictionary<string, object> value;
        try { value = json.Deserialize<Dictionary<string, object>>(line); } catch { return; }
        if (value == null) return; object item;
        string type = value.TryGetValue("type", out item) ? Convert.ToString(item) : "";
        if (type == "locale") { chinese = value.TryGetValue("locale", out item) && Convert.ToString(item) == "zh"; ApplyLanguage(); return; }
        if (type == "runtime") { try { if (value.TryGetValue("runtimeRoot", out item)) SetRuntime(Convert.ToString(item)); if (value.TryGetValue("sourceId", out item)) { string selected = Convert.ToString(item); if (!ValidSource(selected)) throw new InvalidDataException(); sourceId = selected; } } catch { Fail(L("配置路径无效", "Invalid configuration location")); } return; }
        if (type == "reused") { reused = true; return; }
        if (type == "service-control") { if (value.TryGetValue("action", out item)) { if (Convert.ToString(item) == "restart") RequestRestart(); else if (Convert.ToString(item) == "quit") RequestQuit(); } return; }
        if (type == "launch") { LaunchExternal(value); return; }
        if (type == "exit") { if (value.TryGetValue("code", out item) && Convert.ToInt32(item) != 0) error = true; return; }
        if (type != "status") return;
        string state = value.TryGetValue("state", out item) ? Convert.ToString(item) : "running";
        string message = value.TryGetValue("message", out item) ? Convert.ToString(item) : L("正在运行", "Running");
        if (stopping && state != "stopped") return;
        if (state == "error") { Fail(message); return; }
        if (value.TryGetValue("script_version_warning", out item) && item is bool) {
            bool versionWarning = (bool)item;
            trayIcons.SetWarning(versionWarning);
            if (versionWarning && !scriptVersionWarning && !selfTest) {
                icon.BalloonTipTitle = "VibeDays"; icon.BalloonTipText = message;
                icon.BalloonTipIcon = ToolTipIcon.Warning; icon.ShowBalloonTip(5000);
            }
            scriptVersionWarning = versionWarning;
        }
        workPaused = state == "paused"; ApplyLanguage();
        SetStatus(state, message);
        if (state == "draining") { RequestQuit(); }
        if (selfTest && (state == "running" || state == "attention")) { if(selfTestRestart) { selfTestRestart=false; restart.PerformClick(); return; } if(selfTestMenu) { selfTestMenu=false; open.PerformClick(); configuration.PerformClick(); pauseWork.PerformClick(); Send("resume"); } RequestQuit(); }
    }
    private bool WorkerRunning() { try { return worker != null && !worker.HasExited; } catch { return false; } }
    private void Tick() {
        if (!stopping) trayIcons.Tick();
        if (!started) { started = true; if (root != null) BeginWorker(); else if (selfTest) Finish(1); }
        string line; while (events.TryDequeue(out line)) Receive(line);
        if (worker != null && !WorkerRunning()) {
            worker.WaitForExit(); while (events.TryDequeue(out line)) Receive(line);
            int code = worker.ExitCode; worker.Dispose(); worker = null;
            if (stopping || reused || selfTest) { Finish(code); return; }
            Fail(L("本地服务已停止", "The local service stopped"));
        }
    }
    private void SetStatus(string nextPhase, string message) {
        phase = nextPhase; string brief = (message ?? "").Replace('\r', ' ').Replace('\n', ' ');
        if (brief.Length > 180) brief = brief.Substring(0, 180);
        status.Text = "VibeDays · " + brief;
        string tooltip = "VibeDays · " + brief; icon.Text = tooltip.Length > 63 ? tooltip.Substring(0, 63) : tooltip;
    }
    private void Fail(string reason) {
        if (stopping) return;
        error = true; stopping = false; quit.Enabled = true; restart.Enabled = true; configuration.Enabled = WorkerRunning(); open.Enabled = WorkerRunning(); pauseWork.Enabled = WorkerRunning();
        string help = L("请调用 VibeDays Skill，由 Agent 处理。", "Invoke the VibeDays Skill so an Agent can help.");
        SetStatus("error", L("需要 Agent 处理", "Agent attention required"));
        if (!selfTest) { icon.BalloonTipTitle = "VibeDays"; icon.BalloonTipText = help; icon.BalloonTipIcon = ToolTipIcon.Warning; icon.ShowBalloonTip(5000); }
        if (selfTest && WorkerRunning()) RequestQuit();
    }
    private void Send(string command) {
        if (!WorkerRunning()) { Fail(L("本地服务未运行", "The local service is unavailable")); return; }
        commands.Add("{\"command\":\"" + command + "\"}");
    }
    private void LaunchExternal(Dictionary<string, object> value) {
        object item; string id = value.TryGetValue("id", out item) ? Convert.ToString(item) : ""; Guid parsed;
        if (!Guid.TryParse(id, out parsed)) return;
        bool ok = false;
        try {
            string action = Convert.ToString(value["action"]), target = Convert.ToString(value["target"]), executable, arguments;
            Uri address;
            if (stopping) throw new InvalidOperationException();
            if (action == "browser" && Uri.TryCreate(target, UriKind.Absolute, out address) && address.Scheme == "http" && address.Host == "127.0.0.1") {
                string browser = value.TryGetValue("browser", out item) ? Convert.ToString(item) : "system";
                if (browser == "system") {
                    executable = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "rundll32.exe");
                    arguments = "url.dll,FileProtocolHandler " + Quote(target);
                } else {
                    string expected = browser == "chrome" ? "chrome.exe" : browser == "edge" ? "msedge.exe" : browser == "firefox" ? "firefox.exe" : null;
                    executable = value.TryGetValue("executable", out item) ? Convert.ToString(item) : null;
                    if (expected == null || String.IsNullOrEmpty(executable) || !Path.IsPathRooted(executable) || !File.Exists(executable) || !String.Equals(Path.GetFileName(executable), expected, StringComparison.OrdinalIgnoreCase)) throw new InvalidOperationException();
                    arguments = Quote(target);
                }
            } else if (action == "editor" && (String.Equals(Path.GetFullPath(target), Path.Combine(runtimeRoot, "user-configuration.json"), StringComparison.OrdinalIgnoreCase) || String.Equals(Path.GetFullPath(target), Path.Combine(runtimeRoot, "desktop-settings.json"), StringComparison.OrdinalIgnoreCase))) {
                executable = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "notepad.exe"); arguments = Quote(target);
            } else throw new InvalidOperationException();
            var startup = new StartupInfo(); startup.Size = Marshal.SizeOf(typeof(StartupInfo)); ProcessInfo created;
            ok = CreateProcess(executable, new StringBuilder(Quote(executable) + " " + arguments), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, root, ref startup, out created);
            if (ok) { CloseHandle(created.Thread); CloseHandle(created.Process); }
        } catch { }
        commands.Add(json.Serialize(new { command = "native-result", id, ok }));
    }
    private void RequestRestart() {
        if (stopping || reused || root == null) return;
        try {
            string executable = Application.ExecutablePath;
            string arguments = "--wait-for-exit " + Process.GetCurrentProcess().Id + " --restart";
            if (sourceId != null) arguments += " --source " + Quote(sourceId);
            // Only isolated self-tests retain their synthetic controller request.
            // Public launch requests are consumed/deleted by the facade.
            if (selfTest) arguments += " --self-test --request " + Quote(requestPath);
            var startup = new StartupInfo(); startup.Size = Marshal.SizeOf(typeof(StartupInfo)); ProcessInfo created;
            if (!CreateProcess(executable, new StringBuilder(Quote(executable) + " " + arguments), IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, root, ref startup, out created)) throw new InvalidOperationException();
            CloseHandle(created.Thread); CloseHandle(created.Process);
            restarting = true; RequestQuit();
        } catch { Fail(L("重启失败", "Restart failed")); }
    }
    private void RequestQuit() {
        if (stopping) return;
        stopping = true; shutdownAttempts++; open.Enabled = false; configuration.Enabled = false; pauseWork.Enabled = false; restart.Enabled = false; quit.Enabled = false;
        quitClock = Stopwatch.StartNew();
        var watchdog = new System.Threading.Thread(delegate() {
            // Reserve 100 ms for process teardown inside the 2000 ms budget.
            int remaining; while ((remaining = 1900 - (int)quitClock.ElapsedMilliseconds) > 0) System.Threading.Thread.Sleep(remaining);
            // No filesystem, pipe, UI callback, worker acknowledgement or retry
            // may postpone this deadline. Killing this job includes this tray.
            if (processJob != IntPtr.Zero) TerminateJobObject(processJob, 0);
            Environment.Exit(0);
        }); watchdog.IsBackground = true; watchdog.Start();
        if (!WorkerRunning()) { Finish(error ? 1 : 0); return; }
        SetStatus("draining", restarting ? L("正在重启…", "Restarting…") : L("正在退出…", "Quitting…"));
        Send("shutdown"); WriteReport(0);
    }
    private void WriteReport(int code) {
        if (selfTest && runtimeRoot != null) {
            try { File.WriteAllText(Path.Combine(runtimeRoot, "native-self-test.json"), json.Serialize(new { nativePid = Process.GetCurrentProcess().Id, restartLaunch, menuItems = new [] { open.Text, configuration.Text, pauseWork.Text, restart.Text, quit.Text }, visibleWindows = VisibleWindowCount(), actions = new [] { "open", "open-config", "shutdown" }, shutdownAttempts, phase, workerExitCode = code, quitStartedAt = DateTime.UtcNow.ToString("o"), shutdownBudgetMs = 2000 }), new UTF8Encoding(false)); } catch { }
        }
    }
    private void Finish(int code) {
        if (disposed) return;
        WriteReport(code);
        Environment.ExitCode = code; Dispose(); ExitThread(); Environment.Exit(code);
    }
    protected override void Dispose(bool disposing) {
        if (disposed) return; disposed = true;
        if (disposing) {
            pump.Stop(); pump.Dispose(); icon.Visible = false; trayIcons.Dispose(); icon.Dispose(); menu.Dispose();
            foreach (string file in leases) { try { File.Delete(file); } catch { } }
        }
        base.Dispose(disposing);
    }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] private struct JobLimits { public BasicLimits Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits information, uint length);
    [DllImport("kernel32.dll")] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] private static extern bool TerminateJobObject(IntPtr job, uint code);
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] private struct StartupInfo {
        public int Size; public string Reserved, Desktop, Title; public int X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short Show, ReservedSize; public IntPtr ReservedBytes, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool CreateProcess(string executable, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string directory, ref StartupInfo startup, out ProcessInfo process);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    private delegate bool WindowVisitor(IntPtr handle, IntPtr argument);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowVisitor visitor, IntPtr argument);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);
    private static int VisibleWindowCount() {
        int count = 0; uint current = (uint)Process.GetCurrentProcess().Id;
        EnumWindows(delegate(IntPtr handle, IntPtr argument) { uint pid; GetWindowThreadProcessId(handle, out pid); if(pid == current && IsWindowVisible(handle))count++; return true; }, IntPtr.Zero);
        return count;
    }
}
