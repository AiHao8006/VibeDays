using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

// Owns the exact SVG-derived icon resources. All NotifyIcon changes stay on the
// native UI thread; system events only request a refresh for the next UI tick.
internal sealed class TrayIcons : IDisposable
{
    private readonly NotifyIcon target;
    private readonly Func<bool> readLightBackground;
    private readonly Func<Size> readSize;
    private Icon current;
    private int dirty = 1, lastCheck;
    private bool disposed, warning, lastWarning;
    internal bool LightBackground { get; private set; }
    internal Size Size { get; private set; }

    internal TrayIcons(NotifyIcon target)
        : this(target, ReadLightBackground, ReadSize) { }

    internal TrayIcons(NotifyIcon target, Func<bool> readLightBackground, Func<Size> readSize)
    {
        this.target = target; this.readLightBackground = readLightBackground; this.readSize = readSize;
        Refresh();
        SystemEvents.UserPreferenceChanged += PreferencesChanged;
        SystemEvents.DisplaySettingsChanged += DisplayChanged;
    }

    // The taskbar follows the Windows/system mode, independently of app mode.
    internal static bool ResolveLightBackground(object systemUsesLightTheme, bool highContrast, Color textColor)
    {
        if (!highContrast && systemUsesLightTheme is int) return (int)systemUsesLightTheme != 0;
        return 299 * textColor.R + 587 * textColor.G + 114 * textColor.B < 128000;
    }

    private static bool ReadLightBackground()
    {
        object selected = null;
        try {
            using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                if (key != null) selected = key.GetValue("SystemUsesLightTheme");
        } catch (System.Security.SecurityException) { } catch (UnauthorizedAccessException) { } catch (IOException) { }
        return ResolveLightBackground(selected, SystemInformation.HighContrast, SystemColors.ControlText);
    }

    // Read the Shell's physical target, not a cached/virtualized 96-DPI metric.
    // A fresh lookup also follows a moved/recreated taskbar or a changed scale.
    internal static Size ReadSize()
    {
        try {
            IntPtr taskbar = FindWindow("Shell_TrayWnd", null);
            uint dpi = taskbar != IntPtr.Zero ? GetDpiForWindow(taskbar) : GetDpiForSystem();
            if (dpi != 0) {
                int width = GetSystemMetricsForDpi(49, dpi), height = GetSystemMetricsForDpi(50, dpi);
                if (width > 0 && height > 0) return new Size(width, height);
            }
        } catch (EntryPointNotFoundException) { } catch (DllNotFoundException) { }
        return SystemInformation.SmallIconSize;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr FindWindow(string className, string title);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] private static extern int GetSystemMetricsForDpi(int index, uint dpi);

    internal static Icon Load(bool lightBackground, Size size)
    {
        string resource = "VibeDays.Tray." + (lightBackground ? "Light" : "Dark") + ".ico";
        using (Stream stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(resource)) {
            if (stream == null) throw new FileNotFoundException("The bundled tray icon is missing.", resource);
            using (var loaded = new Icon(stream, size)) return (Icon)loaded.Clone();
        }
    }

    internal void Refresh()
    {
        if (disposed) return;
        bool lightBackground = readLightBackground(); Size size = readSize();
        if (current != null && lightBackground == LightBackground && size == Size && warning == lastWarning) return;
        Icon next = Load(lightBackground, size);
        if (warning) {
            using (Icon original = next)
            using (var bitmap = new Bitmap(size.Width, size.Height))
            using (Graphics graphics = Graphics.FromImage(bitmap)) {
                graphics.DrawIcon(original, new Rectangle(Point.Empty, size));
                int diameter = Math.Max(6, size.Width / 2);
                var badge = new Rectangle(size.Width - diameter, size.Height - diameter, diameter - 1, diameter - 1);
                graphics.FillEllipse(Brushes.Gold, badge); graphics.DrawEllipse(Pens.Black, badge);
                IntPtr handle = bitmap.GetHicon();
                try { using (Icon generated = Icon.FromHandle(handle)) next = (Icon)generated.Clone(); }
                finally { DestroyIcon(handle); }
            }
        }
        try { target.Icon = next; } catch { next.Dispose(); throw; }
        Icon previous = current; current = next; LightBackground = lightBackground; Size = size; lastWarning = warning;
        if (previous != null) previous.Dispose();
    }

    internal void SetWarning(bool value) { if (warning == value) return; warning = value; Refresh(); }
    [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr icon);

    internal void Tick()
    {
        // A small fallback poll also handles registry changes without a broadcast.
        int now = Environment.TickCount;
        if (Interlocked.Exchange(ref dirty, 0) == 0 && unchecked(now - lastCheck) < 1500) return;
        lastCheck = now; Refresh();
    }
    private void PreferencesChanged(object sender, UserPreferenceChangedEventArgs args) { Interlocked.Exchange(ref dirty, 1); }
    private void DisplayChanged(object sender, EventArgs args) { Interlocked.Exchange(ref dirty, 1); }

    public void Dispose()
    {
        if (disposed) return; disposed = true;
        SystemEvents.UserPreferenceChanged -= PreferencesChanged;
        SystemEvents.DisplaySettingsChanged -= DisplayChanged;
        target.Icon = null;
        if (current != null) { current.Dispose(); current = null; }
    }
}
