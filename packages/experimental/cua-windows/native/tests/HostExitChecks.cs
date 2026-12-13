// A connector releases its own lease when its Windows Host exits, even if stdin stays open.
using DeepSeek.Cua.Protocol;
using DeepSeek.Cua.Windows;

internal static class HostExitChecks
{
    private static readonly TimeSpan Poll = TimeSpan.FromMilliseconds(50);
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(15);

    private static async Task<bool> Ends(Task task)
    {
        if (await Task.WhenAny(task, Task.Delay(Patience)) != task) return false;
        await task;
        return true;
    }

    internal static async Task Run(Action<bool, string> check)
    {
        using var cancellation = new CancellationTokenSource();
        var host = SharedJobChecks.StartHost();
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
        finally { SharedJobChecks.Stop(host); }
        var unrelated = SharedJobChecks.StartHost();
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
        finally { SharedJobChecks.Stop(unrelated); }
        try
        {
            await HostProcess.WaitForExit(0, DateTime.Now, Poll, CancellationToken.None);
            check(false, "A zero Host process ID was accepted");
        }
        catch (NativeFailure failure) { check(failure.Code == "INVALID_ARGUMENT", "A zero Host process ID is refused"); }
    }
}
