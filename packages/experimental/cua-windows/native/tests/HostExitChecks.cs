// Helpers launched by a Host end with it: the Host watch and the shared service's idle membership.
using System.Diagnostics;
using System.IO;
using DeepSeek.Cua.Protocol;
using DeepSeek.Cua.Windows;

internal static class HostExitChecks
{
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(50);
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(15);

    // A stand-in Host that runs until it is killed.
    private static Process StartHost() => Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "PING.EXE"), "-n 600 127.0.0.1")
    {
        UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
    }) ?? throw new Exception("The stand-in Host did not start");

    private static async Task<bool> Ends(Task task)
    {
        if (await Task.WhenAny(task, Task.Delay(Patience)) != task) return false;
        await task;
        return true;
    }

    internal static async Task Run(Action<bool, string> check)
    {
        using var cancellation = new CancellationTokenSource();
        using (var host = StartHost())
        {
            try
            {
                var watch = HostProcess.WaitForExit(host.Id, DateTime.Now, Poll, cancellation.Token);
                await Task.Delay(500);
                check(!watch.IsCompleted, "The Host watch keeps waiting while the Host runs");
                host.Kill();
                check(await Ends(watch), "The Host watch ends when the Host process exits");
                host.WaitForExit();
                check(await Ends(HostProcess.WaitForExit(host.Id, DateTime.Now, Poll, cancellation.Token)),
                    "The Host watch ends at once for a Host that already exited");
            }
            finally { if (!host.HasExited) host.Kill(); }
        }
        using (var unrelated = StartHost())
        {
            try
            {
                // The ID now names a process that started after the Host: the Host itself is gone.
                var reused = HostProcess.WaitForExit(unrelated.Id, unrelated.StartTime.AddSeconds(-5), Poll, cancellation.Token);
                check(await Ends(reused) && !unrelated.HasExited, "A reused Host process ID counts as an exited Host");
                var cancelled = HostProcess.WaitForExit(unrelated.Id, DateTime.Now, Poll, cancellation.Token);
                cancellation.Cancel();
                try { await cancelled; check(false, "A cancelled Host watch completed"); }
                catch (OperationCanceledException) { check(true, "Stopping a helper cancels its Host watch"); }
            }
            finally { if (!unrelated.HasExited) unrelated.Kill(); }
        }
        try
        {
            await HostProcess.WaitForExit(0, DateTime.Now, Poll, CancellationToken.None);
            check(false, "A zero Host process ID was accepted");
        }
        catch (NativeFailure failure) { check(failure.Code == "INVALID_ARGUMENT", "A zero Host process ID is refused"); }

        // The shared service outlives a Host only while another connection still leases it.
        using (var lifetime = new ServiceLifetime(600_000))
        {
            check(lifetime.TryAdmit() && lifetime.TryAdmit(), "The service admits leases while running");
            lifetime.HostExited();
            check(!lifetime.IsCancellationRequested, "Another Host's lease keeps the service after its launching Host exits");
            lifetime.Release();
            check(!lifetime.IsCancellationRequested && lifetime.Connections == 1, "The service stays while one connection remains");
            lifetime.Release();
            check(lifetime.IsCancellationRequested, "The last connection ends the service at once after its Host exited");
            check(!lifetime.TryAdmit(), "A stopping service admits no further connection");
        }
        using (var lifetime = new ServiceLifetime(600_000))
        {
            check(lifetime.TryAdmit(), "The service admits its first lease");
            lifetime.Release();
            check(!lifetime.IsCancellationRequested, "An idle service whose Host runs waits for another lease");
            lifetime.HostExited();
            check(lifetime.IsCancellationRequested, "An idle service ends when its Host exits");
        }
        using (var lifetime = new ServiceLifetime(600_000))
        {
            lifetime.HostExited();
            check(lifetime.IsCancellationRequested, "A service whose Host exits before the first lease ends");
        }
        using (var lifetime = new ServiceLifetime(50))
        {
            var idle = Task.Delay(Timeout.Infinite, lifetime.Token);
            try { await idle.WaitAsync(Patience); }
            catch (Exception error) when (error is OperationCanceledException or TimeoutException) { /* Judged below. */ }
            check(lifetime.IsCancellationRequested, "A service without a lease still ends after its idle limit");
        }
    }
}
