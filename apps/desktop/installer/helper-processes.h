// Leftover helper processes started from the installation directory keep it from being renamed. The installer ends only
// the named helper and only when its executable lies inside that directory; other processes are listed for the report.
#pragma once
#include <windows.h>
#include <tlhelp32.h>
#include <string>
#include <vector>

namespace helper_processes {

struct Entry {
    DWORD pid;
    std::wstring name;
    std::wstring path;
};

// Long form of a path without a trailing separator, so that 8.3 aliases and "C:\vd\" match "C:\vd".
inline std::wstring Normalize(LPCWSTR path) {
    std::wstring text(path ? path : L"");
    std::vector<WCHAR> buffer(32768);
    const DWORD length = GetLongPathNameW(text.c_str(), buffer.data(), static_cast<DWORD>(buffer.size()));
    if (length > 0 && length < buffer.size()) text.assign(buffer.data(), length);
    while (text.size() > 3 && (text.back() == L'\\' || text.back() == L'/')) text.pop_back();
    return text;
}

// Whether a process image lies strictly inside the directory ("C:\vd-other\x.exe" is not inside "C:\vd").
inline bool Inside(const std::wstring& image, const std::wstring& directory) {
    if (directory.empty() || image.size() <= directory.size() + 1) return false;
    if (_wcsnicmp(image.c_str(), directory.c_str(), directory.size()) != 0) return false;
    return image[directory.size()] == L'\\' || directory.back() == L'\\';
}

// Processes whose executable lies inside the directory; false if the process list cannot be read.
// Processes whose image path cannot be queried (another user's, protected) are outside any per-user installation.
inline bool List(LPCWSTR directory, std::vector<Entry>& found) {
    const std::wstring root = Normalize(directory);
    HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (snapshot == INVALID_HANDLE_VALUE) return false;
    PROCESSENTRY32W entry = {};
    entry.dwSize = sizeof(entry);
    BOOL present = Process32FirstW(snapshot, &entry);
    std::vector<WCHAR> path(32768);
    while (present) {
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
        if (process) {
            DWORD count = static_cast<DWORD>(path.size());
            if (QueryFullProcessImageNameW(process, 0, path.data(), &count)) {
                const std::wstring image = Normalize(std::wstring(path.data(), count).c_str());
                if (Inside(image, root)) found.push_back({entry.th32ProcessID, entry.szExeFile, image});
            }
            CloseHandle(process);
        }
        present = Process32NextW(snapshot, &entry);
    }
    const bool complete = GetLastError() == ERROR_NO_MORE_FILES;
    CloseHandle(snapshot);
    return complete;
}

inline std::string Utf8(const std::wstring& text) {
    if (text.empty()) return "";
    const int length = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    if (length <= 0) return "";
    std::string bytes(static_cast<size_t>(length), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), &bytes[0], length, nullptr, nullptr);
    return bytes;
}

// Appends UTF-8 lines to the operation log that the directory failure report quotes; logging never fails the caller.
inline void Append(LPCWSTR log, const std::wstring& lines) {
    if (!log || !*log || lines.empty()) return;
    HANDLE file = CreateFileW(log, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    const std::string bytes = Utf8(lines);
    DWORD written = 0;
    WriteFile(file, bytes.data(), static_cast<DWORD>(bytes.size()), &written, nullptr);
    CloseHandle(file);
}

// The log deliberately avoids the "Windows error: " prefix that counts directory operation attempts.
inline std::wstring Describe(DWORD error) {
    LPWSTR buffer = nullptr;
    const DWORD length = FormatMessageW(FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS,
        nullptr, error, 0, reinterpret_cast<LPWSTR>(&buffer), 0, nullptr);
    std::wstring message = length && buffer ? std::wstring(buffer, length) : L"";
    if (buffer) LocalFree(buffer);
    while (!message.empty() && (message.back() == L'\r' || message.back() == L'\n' || message.back() == L' ')) message.pop_back();
    return L"error " + std::to_wstring(error) + (message.empty() ? L"" : L" (" + message + L")");
}

// Ends every process named `filename` whose executable lies inside `directory` and waits up to `waitMs` for each.
// Returns how many such processes are still running afterwards, or -1 if the process list cannot be read.
inline int Stop(LPCWSTR directory, LPCWSTR filename, DWORD waitMs, LPCWSTR log) {
    std::vector<Entry> found;
    if (!List(directory, found)) {
        Append(log, L"stop-helpers: the process list could not be read\r\n");
        return -1;
    }
    int remaining = 0;
    std::wstring lines;
    for (const Entry& entry : found) {
        if (_wcsicmp(entry.name.c_str(), filename) != 0) continue;
        const std::wstring subject = L"PID " + std::to_wstring(entry.pid) + L" " + entry.path;
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, entry.pid);
        if (!process) {
            ++remaining;
            lines += L"stop-helpers: could not open " + subject + L": " + Describe(GetLastError()) + L"\r\n";
            continue;
        }
        // The ID may have been reused between the snapshot and OpenProcess; end only the same executable.
        std::vector<WCHAR> path(32768);
        DWORD count = static_cast<DWORD>(path.size());
        if (!QueryFullProcessImageNameW(process, 0, path.data(), &count)
            || _wcsicmp(Normalize(std::wstring(path.data(), count).c_str()).c_str(), entry.path.c_str()) != 0) {
            CloseHandle(process);
            continue;
        }
        if (!TerminateProcess(process, 1) && WaitForSingleObject(process, 0) != WAIT_OBJECT_0) {
            ++remaining;
            lines += L"stop-helpers: could not end " + subject + L": " + Describe(GetLastError()) + L"\r\n";
        } else if (WaitForSingleObject(process, waitMs) != WAIT_OBJECT_0) {
            ++remaining;
            lines += L"stop-helpers: " + subject + L" did not exit within " + std::to_wstring(waitMs) + L" ms\r\n";
        } else {
            lines += L"stop-helpers: ended leftover " + subject + L"\r\n";
        }
        CloseHandle(process);
    }
    Append(log, lines);
    return remaining;
}

// Records the processes still running from the directory; returns their count, or -1 if the list cannot be read.
inline int Record(LPCWSTR directory, LPCWSTR log) {
    std::vector<Entry> found;
    if (!List(directory, found)) return -1;
    std::wstring lines;
    for (const Entry& entry : found) {
        lines += L"running from the installation directory: PID " + std::to_wstring(entry.pid) + L" " + entry.path + L"\r\n";
    }
    Append(log, lines);
    return static_cast<int>(found.size());
}

}
