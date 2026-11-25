// The Host passes its process ID so helpers outside its kill-on-close Job still end with it.
using System.ComponentModel;
using System.Diagnostics;
using DeepSeek.Cua.Protocol;

namespace DeepSeek.Cua.Windows;

internal static class HostProcess
{
    /// <summary>
    /// Completes when the Host process has exited. A process that started after <paramref name="startedBefore"/> reuses the
    /// ID of a Host that already exited and counts as exited. When Windows refuses a synchronization handle (for example an
    /// elevated Host observed from the Explorer-launched service), the ID's existence is polled instead.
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

/// <summary>
/// Connection membership of the shared service. The service waits <c>idleMs</c> for its first connection and again after
/// its last one closes, unless the Host that launched it has exited: then the last connection ends the service at once.
/// </summary>
internal sealed class ServiceLifetime : IDisposable
{
    private readonly CancellationTokenSource source = new();
    private readonly object gate = new();
    private readonly int idleMs;
    private int connections;
    private bool hostExited;
    private bool stopping;

    internal ServiceLifetime(int idleMs)
    {
        this.idleMs = idleMs;
        source.CancelAfter(idleMs);
    }

    internal CancellationToken Token => source.Token;

    internal bool IsCancellationRequested => source.IsCancellationRequested;

    internal int Connections { get { lock (gate) return connections; } }

    /// <summary>Admit one connection; false once the service is stopping.</summary>
    internal bool TryAdmit()
    {
        lock (gate)
        {
            if (stopping || source.IsCancellationRequested) return false;
            connections++;
            source.CancelAfter(Timeout.Infinite);
            return true;
        }
    }

    internal void Release()
    {
        lock (gate)
        {
            if (--connections != 0 || stopping) return;
            if (!hostExited)
            {
                source.CancelAfter(idleMs);
                return;
            }
            stopping = true;
        }
        Stop();
    }

    internal void HostExited()
    {
        lock (gate)
        {
            hostExited = true;
            if (connections != 0) return;
            stopping = true;
        }
        Stop();
    }

    internal void Cancel()
    {
        lock (gate) stopping = true;
        Stop();
    }

    // Cancellation callbacks run outside the membership lock.
    private void Stop()
    {
        try { source.Cancel(); }
        catch (ObjectDisposedException) { /* The service already ended. */ }
    }

    public void Dispose() => source.Dispose();
}
