#include "vault.h"
#include <windows.h>
#include <dpapi.h>
#include <wincred.h>
#include <userconsentverifierinterop.h>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Security.Credentials.UI.h>
#include <future>
#include <memory>

namespace {
void storageError(DWORD code) {
    const bool locked = code == ERROR_NO_SUCH_LOGON_SESSION || code == ERROR_NOT_LOGGED_ON ||
                        code == ERROR_ACCESS_DENIED || code == static_cast<DWORD>(NTE_BAD_KEY_STATE);
    throw std::runtime_error(locked ? "OWNER_KEY_LOCKED" : "OWNER_KEY_UNAVAILABLE");
}
struct ProtectedBlob {
    DATA_BLOB blob{};
    ~ProtectedBlob() {
        if (blob.pbData) { SecureZeroMemory(blob.pbData, blob.cbData); LocalFree(blob.pbData); }
    }
};
struct Window {
    HWND hwnd;
    ~Window() { if (IsWindow(hwnd)) DestroyWindow(hwnd); }
};

winrt::Windows::Security::Credentials::UI::UserConsentVerificationResult hello(const std::string &text) {
    using namespace winrt::Windows::Foundation;
    using namespace winrt::Windows::Security::Credentials::UI;
    winrt::init_apartment(winrt::apartment_type::single_threaded);
    struct Apartment { ~Apartment() { winrt::uninit_apartment(); } } apartment;
    // A standalone CLI owns its window too. Never parent a Hello prompt to an
    // arbitrary foreground window belonging to another process.
    Window owner{CreateWindowExW(0, L"STATIC", L"RawDesk", WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU,
        CW_USEDEFAULT, CW_USEDEFAULT, 560, 240, nullptr, nullptr, GetModuleHandleW(nullptr), nullptr)};
    require(owner.hwnd != nullptr, "OWNER_AUTH_UNAVAILABLE");
    const auto message = winrt::to_hstring(text);
    RECT area{};
    GetClientRect(owner.hwnd, &area);
    require(CreateWindowExW(0, L"EDIT", message.c_str(), WS_CHILD | WS_VISIBLE | WS_VSCROLL |
        ES_MULTILINE | ES_READONLY, 0, 0, area.right, area.bottom, owner.hwnd, nullptr,
        GetModuleHandleW(nullptr), nullptr) != nullptr, "OWNER_AUTH_UNAVAILABLE");
    ShowWindow(owner.hwnd, SW_SHOW);
    SetForegroundWindow(owner.hwnd);
    auto verifier = winrt::get_activation_factory<UserConsentVerifier, IUserConsentVerifierInterop>();
    IAsyncOperation<UserConsentVerificationResult> operation{nullptr};
    winrt::check_hresult(verifier->RequestVerificationForWindowAsync(owner.hwnd,
        reinterpret_cast<HSTRING>(winrt::get_abi(message)), winrt::guid_of<decltype(operation)>(),
        winrt::put_abi(operation)));
    auto event = std::make_shared<winrt::handle>(CreateEventW(nullptr, TRUE, FALSE, nullptr));
    require(static_cast<bool>(*event), "OWNER_AUTH_UNAVAILABLE");
    operation.Completed([event](auto const &, AsyncStatus) { SetEvent(event->get()); });
    HANDLE done = event->get();
    for (;;) {
        DWORD wait = MsgWaitForMultipleObjectsEx(1, &done, INFINITE, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        if (wait == WAIT_OBJECT_0) break;
        require(wait == WAIT_OBJECT_0 + 1, "OWNER_AUTH_UNAVAILABLE");
        MSG msg;
        while (PeekMessageW(&msg, nullptr, 0, 0, PM_REMOVE)) {
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if (!IsWindow(owner.hwnd)) {
            operation.Cancel();
            throw std::runtime_error("OWNER_CANCELLED");
        }
    }
    if (operation.Status() == AsyncStatus::Canceled) return UserConsentVerificationResult::Canceled;
    return operation.GetResults();
}
}

KeyBytes instanceKey(const std::string &root, const std::string &service, std::span<const uint8_t> candidate) {
    const std::wstring lockPath = std::wstring(winrt::to_hstring(root)) + L"\\owner-keys.lock";
    winrt::file_handle lock{CreateFileW(lockPath.c_str(), GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr)};
    if (!lock) storageError(GetLastError());
    OVERLAPPED range{};
    if (!LockFileEx(lock.get(), LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &range)) storageError(GetLastError());
    const auto name = winrt::to_hstring(service);
    DATA_BLOB entropy{static_cast<DWORD>(service.size()), reinterpret_cast<BYTE *>(const_cast<char *>(service.data()))};
    PCREDENTIALW record = nullptr;
    if (CredReadW(name.c_str(), CRED_TYPE_GENERIC, 0, &record)) {
        std::unique_ptr<CREDENTIALW, decltype(&CredFree)> stored(record, CredFree);
        DATA_BLOB sealed{record->CredentialBlobSize, record->CredentialBlob};
        ProtectedBlob clear;
        if (!CryptUnprotectData(&sealed, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN,
                                &clear.blob)) storageError(GetLastError());
        require(clear.blob.cbData && clear.blob.pbData, "OWNER_KEY_UNAVAILABLE");
        return KeyBytes(clear.blob.pbData, clear.blob.pbData + clear.blob.cbData);
    }
    const DWORD error = GetLastError();
    if (error != ERROR_NOT_FOUND) storageError(error);
    require(!candidate.empty(), "OWNER_KEY_UNAVAILABLE");
    DATA_BLOB clear{static_cast<DWORD>(candidate.size()), const_cast<BYTE *>(candidate.data())};
    ProtectedBlob sealed;
    if (!CryptProtectData(&clear, nullptr, &entropy, nullptr, nullptr, CRYPTPROTECT_UI_FORBIDDEN,
                          &sealed.blob)) storageError(GetLastError());
    CREDENTIALW credential{};
    credential.Type = CRED_TYPE_GENERIC;
    credential.TargetName = const_cast<wchar_t *>(name.c_str());
    credential.CredentialBlob = sealed.blob.pbData;
    credential.CredentialBlobSize = sealed.blob.cbData;
    credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
    if (!CredWriteW(&credential, 0)) storageError(GetLastError());
    return KeyBytes(candidate.begin(), candidate.end());
}

void verifyPresence(const std::string &message) {
    using winrt::Windows::Security::Credentials::UI::UserConsentVerificationResult;
    try {
        const auto result = std::async(std::launch::async, hello, std::cref(message)).get();
        if (result == UserConsentVerificationResult::Canceled) throw std::runtime_error("OWNER_CANCELLED");
        require(result == UserConsentVerificationResult::Verified, "OWNER_AUTH_UNAVAILABLE");
    } catch (const winrt::hresult_error &) { throw std::runtime_error("OWNER_AUTH_UNAVAILABLE"); }
}
