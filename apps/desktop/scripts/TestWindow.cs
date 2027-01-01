// Process.MainWindowHandle enumerates only the caller's desktop. Find the
// actual viewer on the requested test desktop, excluding IME and helper HWNDs.
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public sealed class TestWindow : IDisposable
{
    IntPtr desktop;
    delegate bool Visit(IntPtr window, IntPtr data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenDesktop(string name, int flags, bool inherit, uint access);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll")]
    static extern bool EnumDesktopWindows(IntPtr desktop, Visit visit, IntPtr data);
    [DllImport("user32.dll")]
    static extern int GetWindowThreadProcessId(IntPtr window, out int pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetWindowPos(IntPtr window, IntPtr order, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")]
    static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr window, uint msg, IntPtr w, IntPtr l);

    public TestWindow(string name)
    {
        if (!String.IsNullOrEmpty(name))
        {
            desktop = OpenDesktop(name, 0, false, 0x00c1); // ENUMERATE | READOBJECTS | WRITEOBJECTS
            if (desktop == IntPtr.Zero) throw new Win32Exception();
        }
    }

    public void Dispose()
    {
        if (desktop != IntPtr.Zero) CloseDesktop(desktop);
        desktop = IntPtr.Zero;
    }

    public IntPtr Find(int pid)
    {
        IntPtr found = IntPtr.Zero;
        EnumDesktopWindows(desktop, (window, _) => {
            int owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner != pid || !IsWindowVisible(window)) return true;
            var title = new StringBuilder(64);
            GetWindowText(window, title, title.Capacity);
            if (title.ToString() != "FastHeifViewer") return true;
            found = window;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    public static void Resize(IntPtr window, int width, int height)
    {
        var previous = SetThreadDpiAwarenessContext(new IntPtr(-4));
        try
        {
            // SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
            if (!SetWindowPos(window, IntPtr.Zero, 0, 0, width, height, 0x16)) throw new Win32Exception();
        }
        finally { SetThreadDpiAwarenessContext(previous); }
    }

    public static bool Responding(IntPtr window)
    {
        IntPtr result;
        return SendMessageTimeout(window, 0, IntPtr.Zero, IntPtr.Zero, 2, 2000, out result) != IntPtr.Zero;
    }

    public static bool Close(IntPtr window, int pid)
    {
        int owner;
        GetWindowThreadProcessId(window, out owner);
        return owner == pid && PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
    }
}
