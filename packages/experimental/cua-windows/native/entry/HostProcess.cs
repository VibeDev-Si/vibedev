// A connector outside a subprocess Job must release its own service lease even if stdin remains open.
using System.ComponentModel;
using System.Diagnostics;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal static class HostProcess
{
    /// <summary>
    /// Completes when the Host process has exited. A process that started after <paramref name="startedBefore"/> reuses the
    /// ID of a Host that already exited and counts as exited. When Windows refuses a synchronization handle, the ID's
    /// existence is polled instead.
    /// </summary>
    internal static async Task WaitForExit(int pid, DateTime startedBefore, TimeSpan pollInterval, CancellationToken cancellation)
    {
        if (pid <= 0) throw new NativeFailure("INVALID_ARGUMENT", "The Host process ID must be positive");
        Process process;
        try { process = Process.GetProcessById(pid); }
        catch (ArgumentException) { return; }
        using (process)
        {
            try
            {
                if (process.StartTime > startedBefore) return;
                await process.WaitForExitAsync(cancellation);
                return;
            }
            catch (InvalidOperationException) { return; }
            catch (Win32Exception) { /* No synchronization access; poll the process list. */ }
        }
        while (true)
        {
            await Task.Delay(pollInterval, cancellation);
            try { using var running = Process.GetProcessById(pid); }
            catch (ArgumentException) { return; }
        }
    }

    /// <summary>Start time of this process; every Host that launched it started earlier.</summary>
    internal static DateTime CurrentStart()
    {
        using var current = Process.GetCurrentProcess();
        return current.StartTime;
    }
}
