// Directory replacement failures retain the original Windows error and the independent restoration outcome.
#pragma once
#include "extract-report.h"

namespace directory_report {

// The recovery path stays complete in the dialog even when its report excerpt is truncated.
inline std::wstring Content(DWORD error, LPCWSTR hint, DWORD restoreError, LPCWSTR backup) {
    std::wstring content = std::to_wstring(error) + L": " + extract_report::Win32Message(error) + L"\r\n\r\n" + hint;
    if (restoreError) content += L"\r\n\r\n" + std::wstring(backup);
    return content;
}

// The saved report repeats the dialog's localized hint, so silent updates also explain what to do.
inline std::wstring Compose(DWORD error, LPCWSTR source, LPCWSTR destination, DWORD restoreError, LPCWSTR backup, const std::wstring& attempts,
                            LPCWSTR hint = L"") {
    const std::wstring operation = *destination ? L"MoveFileExW" : L"RemoveDirectoryW";
    std::wstring report = L"Operation: " + operation + L"\r\nWindows error: " + std::to_wstring(error)
        + L" (" + extract_report::Win32Message(error) + L")\r\n";
    if (hint && *hint) report += L"Hint: " + std::wstring(hint) + L"\r\n";
    report += L"Source: " + std::wstring(source)
        + L"\r\nDestination: " + destination + L"\r\nRestoration error: " + std::to_wstring(restoreError);
    if (restoreError) report += L" (" + extract_report::Win32Message(restoreError) + L")\r\nPreserved backup: " + backup;
    report += L"\r\nTime: " + extract_report::Timestamp() + L"\r\nWindows: " + extract_report::WindowsVersion()
        + L"\r\nAttempts:\r\n" + attempts;
    return report;
}

}
