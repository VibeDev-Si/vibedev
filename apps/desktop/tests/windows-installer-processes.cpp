// Leftover helpers are ended only by name and only inside the installation directory being replaced.
// Usage: processes-test.exe <scratch directory>; window-frame.dll is loaded from beside this executable.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#define UNICODE
#include <windows.h>
#include <cstdio>
#include <string>
#include <vector>

typedef int(__cdecl* StopProcesses)(LPCWSTR, LPCWSTR, LPCWSTR);
typedef int(__cdecl* RecordProcesses)(LPCWSTR, LPCWSTR);

static int failures = 0;
static void Require(bool condition, const char* message) {
    if (!condition) {
        std::fprintf(stderr, "FAILED: %s\n", message);
        ++failures;
    }
}

static std::wstring Self() {
    std::vector<WCHAR> path(32768);
    const DWORD length = GetModuleFileNameW(nullptr, path.data(), static_cast<DWORD>(path.size()));
    return std::wstring(path.data(), length);
}

// A copy of this executable that sleeps stands in for a helper; it never loads window-frame.dll.
static PROCESS_INFORMATION Start(const std::wstring& directory, const std::wstring& name) {
    CreateDirectoryW(directory.c_str(), nullptr);
    const std::wstring executable = directory + L"\\" + name;
    Require(CopyFileW(Self().c_str(), executable.c_str(), FALSE) != 0, "copy the stand-in helper");
    std::wstring command = L"\"" + executable + L"\" --sleep";
    STARTUPINFOW startup = {};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process = {};
    Require(CreateProcessW(executable.c_str(), &command[0], nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process) != 0,
        "start the stand-in helper");
    return process;
}

static bool Running(const PROCESS_INFORMATION& process) { return WaitForSingleObject(process.hProcess, 0) == WAIT_TIMEOUT; }

static void End(PROCESS_INFORMATION& process) {
    if (!process.hProcess) return;
    if (Running(process)) TerminateProcess(process.hProcess, 0);
    WaitForSingleObject(process.hProcess, 5000);
    CloseHandle(process.hThread);
    CloseHandle(process.hProcess);
    process = {};
}

static std::string Read(const std::wstring& path) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, 0, nullptr);
    if (file == INVALID_HANDLE_VALUE) return "";
    std::string bytes;
    char buffer[4096];
    DWORD count = 0;
    while (ReadFile(file, buffer, sizeof(buffer), &count, nullptr) && count) bytes.append(buffer, count);
    CloseHandle(file);
    return bytes;
}

static std::string Utf8(const std::wstring& text) {
    const int length = WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), nullptr, 0, nullptr, nullptr);
    std::string bytes(static_cast<size_t>(length), '\0');
    WideCharToMultiByte(CP_UTF8, 0, text.data(), static_cast<int>(text.size()), &bytes[0], length, nullptr, nullptr);
    return bytes;
}

int wmain(int argc, wchar_t** argv) {
    if (argc == 2 && std::wstring(argv[1]) == L"--sleep") {
        Sleep(120000);
        return 0;
    }
    if (argc != 2) return 2;
    const std::wstring self = Self();
    const std::wstring library = self.substr(0, self.find_last_of(L'\\')) + L"\\window-frame.dll";
    HMODULE frame = LoadLibraryW(library.c_str());
    Require(frame != nullptr, "load window-frame.dll");
    if (!frame) return 1;
    auto stop = reinterpret_cast<StopProcesses>(GetProcAddress(frame, "InstallerStopProcesses"));
    auto record = reinterpret_cast<RecordProcesses>(GetProcAddress(frame, "InstallerRecordProcesses"));
    Require(stop && record, "window-frame.dll exports the process functions");
    if (!stop || !record) return 1;

    const std::wstring root = argv[1];
    Require(CreateDirectoryW(root.c_str(), nullptr) != 0, "create the scratch directory");
    // The installation, a sibling sharing its name as a prefix, and a nested helper directory like the packaged one.
    const std::wstring installation = root + L"\\VibeDev";
    const std::wstring nested = installation + L"\\resources\\app.asar.unpacked\\native\\bin\\win-x64";
    const std::wstring sibling = root + L"\\VibeDev-other";
    CreateDirectoryW(installation.c_str(), nullptr);
    CreateDirectoryW((installation + L"\\resources").c_str(), nullptr);
    CreateDirectoryW((installation + L"\\resources\\app.asar.unpacked").c_str(), nullptr);
    CreateDirectoryW((installation + L"\\resources\\app.asar.unpacked\\native").c_str(), nullptr);
    CreateDirectoryW((installation + L"\\resources\\app.asar.unpacked\\native\\bin").c_str(), nullptr);
    PROCESS_INFORMATION helper = Start(nested, L"dsh-cua-windows.exe");
    PROCESS_INFORMATION second = Start(nested, L"DSH-CUA-WINDOWS.EXE.copy.exe");
    PROCESS_INFORMATION otherName = Start(installation, L"other-helper.exe");
    PROCESS_INFORMATION otherInstallation = Start(sibling, L"dsh-cua-windows.exe");
    const std::wstring log = root + L"\\directory-operations.log";

    Require(stop(installation.c_str(), L"dsh-cua-windows.exe", log.c_str()) == 0, "no matching helper remains");
    Require(!Running(helper), "the helper inside the installation directory was ended");
    Require(Running(second), "a differently named process inside the directory keeps running");
    Require(Running(otherName), "another process inside the directory keeps running");
    Require(Running(otherInstallation), "the same-named helper of another directory keeps running");
    const std::string stopped = Read(log);
    Require(stopped.find("stop-helpers: ended leftover PID " + std::to_string(helper.dwProcessId) + " ") != std::string::npos,
        "the log names the ended helper");
    Require(stopped.find(Utf8(sibling)) == std::string::npos, "the log ignores other directories");
    Require(stopped.find("Windows error: ") == std::string::npos, "the log does not count as a directory operation attempt");

    Require(stop(installation.c_str(), L"dsh-cua-windows.exe", log.c_str()) == 0, "a second pass finds nothing to end");
    Require(record(installation.c_str(), log.c_str()) == 2, "two processes still run from the installation directory");
    const std::string recorded = Read(log);
    Require(recorded.find("running from the installation directory: PID " + std::to_string(otherName.dwProcessId) + " ") != std::string::npos,
        "the record names a process still using the directory");
    Require(recorded.find("PID " + std::to_string(otherInstallation.dwProcessId) + " ") == std::string::npos,
        "the record ignores processes of other directories");
    Require(stop((installation + L"\\").c_str(), L"other-helper.exe", nullptr) == 0 && !Running(otherName),
        "a trailing separator names the same directory");

    End(helper);
    End(second);
    End(otherName);
    End(otherInstallation);
    FreeLibrary(frame);
    if (failures) return 1;
    std::printf("installer process checks passed\n");
    return 0;
}
