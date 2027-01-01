// Test-only launcher. The desktop is never switched onto the user's screen.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

static class TestDesktop
{
    const uint GenericAll = 0x10000000, CreateNoWindow = 0x08000000, WaitTimeout = 258;
    static volatile bool stopping;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo
    {
        public int size;
        public string reserved, desktop, title;
        public int x, y, width, height, columns, rows, fill, flags;
        public short show, reservedSize;
        public IntPtr reservedData, input, output, error;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo
    {
        public IntPtr process, thread;
        public int pid, tid;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, uint access, IntPtr security);
    [DllImport("user32.dll")]
    static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcess(string exe, StringBuilder command, IntPtr sa, IntPtr ta,
        bool inherit, uint flags, IntPtr environment, string cwd, ref StartupInfo start, out ProcessInfo child);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out int code);
    [DllImport("kernel32.dll")]
    static extern bool TerminateProcess(IntPtr process, uint code);

    static int Main(string[] args)
    {
        try { return Run(args[0]); }
        catch (Exception e) { Console.Error.WriteLine(e); return 1; }
    }

    static int Run(string exe)
    {
        string name = "FHV-Test-" + Guid.NewGuid().ToString("N");
        IntPtr desktop = CreateDesktop(name, IntPtr.Zero, IntPtr.Zero, 0, GenericAll, IntPtr.Zero);
        if (desktop == IntPtr.Zero) throw new Win32Exception();
        try
        {
            // Preserve Node's Windows argument quoting, removing only the launcher itself.
            string line = Environment.CommandLine;
            int end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
            var command = new StringBuilder(line.Substring(end).TrimStart());
            var start = new StartupInfo { size = Marshal.SizeOf(typeof(StartupInfo)), desktop = name };
            ProcessInfo child;
            long launchedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (!CreateProcess(exe, command, IntPtr.Zero, IntPtr.Zero, false, CreateNoWindow,
                    IntPtr.Zero, Path.GetDirectoryName(exe), ref start, out child))
                throw new Win32Exception();
            CloseHandle(child.thread);
            try
            {
                // EOF also shuts down our exact child if the Node runner exits unexpectedly.
                ThreadPool.QueueUserWorkItem(delegate {
                    try { Console.OpenStandardInput().ReadByte(); }
                    catch (IOException) { }
                    finally { stopping = true; }
                });
                Console.WriteLine(child.pid + " " + name + " " + launchedAt);
                uint status;
                do { status = WaitForSingleObject(child.process, 100); }
                while (status == WaitTimeout && !stopping);
                if (status == WaitTimeout) return 1;
                if (status != 0) throw new Win32Exception();
                int code;
                if (!GetExitCodeProcess(child.process, out code)) throw new Win32Exception();
                return code;
            }
            finally
            {
                if (WaitForSingleObject(child.process, 0) == WaitTimeout)
                {
                    TerminateProcess(child.process, 1);
                    WaitForSingleObject(child.process, 3000);
                }
                CloseHandle(child.process);
            }
        }
        finally { CloseDesktop(desktop); }
    }
}
