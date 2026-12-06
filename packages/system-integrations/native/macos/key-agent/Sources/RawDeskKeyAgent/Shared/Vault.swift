import CryptoKit
import Foundation
import Security

package enum Use: String, CaseIterable { case code, build, control }
package struct Vault {
    package let instance: Instance
    package let chain: SecKeychain
    package init(_ instance: Instance) throws {
        try instance.validate()
        var chain: SecKeychain?
        try checked(SecKeychainOpen(instance.keychain, &chain), "Open instance keychain")
        typealias Version = @convention(c) (SecKeychain, UnsafeMutablePointer<UInt32>) -> OSStatus
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "SecKeychainGetKeychainVersion") else { throw Failure("Keychain version API unavailable") }
        var version: UInt32 = 0
        try checked(unsafeBitCast(sym, to: Version.self)(chain!, &version), "Read instance keychain version")
        try check(version == 512, "Expected 512 keychain, found \(version)")
        self.chain = chain!
        self.instance = instance
    }
    private var service: String { instance.label + ".records" }
    private func tag(_ use: Use) -> Data { Data((instance.label + "/" + use.rawValue).utf8) }

    private func find(_ query: [CFString: Any], attributes: Bool = false) throws -> CFTypeRef? {
        var query = query
        query[kSecMatchSearchList] = [chain]
        query[kSecUseDataProtectionKeychain] = false
        query[attributes ? kSecReturnAttributes : kSecReturnRef] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound { return nil }
        try checked(status, "Read instance item")
        return value
    }
    private func keyQuery(_ use: Use, privateKey: Bool) -> [CFString: Any] {
        [kSecClass: kSecClassKey, kSecAttrKeyClass: privateKey ? kSecAttrKeyClassPrivate : kSecAttrKeyClassPublic,
         kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrApplicationTag: tag(use)]
    }
    package func key(_ use: Use, privateKey: Bool = true) throws -> SecKey? {
        guard let value = try find(keyQuery(use, privateKey: privateKey)) else { return nil }
        let key = value as! SecKey
        var source: SecKeychain?
        try checked(SecKeychainItemCopyKeychain(unsafeBitCast(key, to: SecKeychainItem.self), &source), "Read key's containing keychain")
        try check(source.map { CFEqual($0, chain) } == true, "Key belongs to another keychain")
        return key
    }
    package func requireKey(_ use: Use, privateKey: Bool = true) throws -> SecKey {
        guard let key = try key(use, privateKey: privateKey) else { throw Failure("Missing \(use.rawValue) key") }
        return key
    }
    // The application label is the public-key hash on both keychain rows.
    // Looking up those rows requires no export permission on the creator's public key.
    package func publicPoint(_ use: Use, registered: Data?) throws -> Data {
        let bytes = try registered ?? point(requireKey(use, privateKey: false))
        let pub = try publicKey(from: bytes)
        guard let attrs = SecKeyCopyAttributes(pub) as? [CFString: Any],
              let label = attrs[kSecAttrApplicationLabel] as? Data, !label.isEmpty else { throw Failure("Missing public key label") }
        for kind in [true, false] {
            let row = try find(keyQuery(use, privateKey: kind), attributes: true) as? [CFString: Any]
            try check(row?[kSecAttrApplicationLabel] as? Data == label, "Registered \(use.rawValue) key mismatch")
        }
        return bytes
    }
    package func createKey(_ use: Use, hash: String) throws -> SecKey {
        try check(try key(use) == nil && key(use, privateKey: false) == nil, "\(use.rawValue) already exists")
        let attrs: [CFString: Any] = [kSecUseKeychain: chain, kSecUseDataProtectionKeychain: false,
            kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits: 256,
            kSecAttrIsExtractable: false, kSecAttrIsPermanent: true, kSecAttrApplicationTag: tag(use),
            kSecAttrAccess: try itemAccess(requirement("identifier \"\(agentID)\""), right: CSSM_ACL_AUTHORIZATION_TAG(CSSM_ACL_AUTHORIZATION_SIGN)),
            kSecPrivateKeyAttrs: [kSecAttrCanSign: true, kSecAttrCanDecrypt: false, kSecAttrCanDerive: false, kSecAttrCanUnwrap: false]]
        var pub: SecKey?, priv: SecKey?
        try checked(SecKeyGeneratePair(attrs as CFDictionary, &pub, &priv), "Create \(use.rawValue) key")
        let stored = try requireKey(use)
        try checkNonextractable(stored)
        try SigningPolicy(key: stored).validate()
        try check(try Partition(stored).identifiers == ["cdhash:" + hash], "Unexpected initial partition")
        return stored
    }
    private func recordQuery(_ name: String) -> [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrAccount: name, kSecAttrService: service]
    }
    // Public signed records belong in searchable metadata. Reading an original
    // never requests password data or grants another process use of a private key.
    package func record(_ name: String) throws -> Data? {
        guard let fields = try find(recordQuery(name), attributes: true) as? [CFString: Any] else { return nil }
        guard let data = fields[kSecAttrGeneric] as? Data else { throw Failure("Unusable original \(name)") }
        return data
    }
    package func store(_ data: Data, as name: String) throws {
        var query = recordQuery(name)
        query[kSecUseKeychain] = chain
        query[kSecUseDataProtectionKeychain] = false
        query[kSecAttrGeneric] = data
        query[kSecValueData] = name == "cdhash" ? data : Data()
        try checked(SecItemAdd(query as CFDictionary, nil), "Create unique \(name) original")
    }
    package func replaceCDHash(_ data: Data) throws {
        var query = recordQuery("cdhash")
        query[kSecMatchSearchList] = [chain]
        query[kSecUseDataProtectionKeychain] = false
        query[kSecUseAuthenticationUI] = kSecUseAuthenticationUIFail
        // Replace the signed record and its publicly readable copy in one update.
        let changes: [CFString: Any] = [kSecValueData: data, kSecAttrGeneric: data]
        try checked(SecItemUpdate(query as CFDictionary, changes as CFDictionary), "Update cdhash original")
        try check(try record("cdhash") == data, "Replacement CDHash original did not match")
    }
    package var certName: String {
        let tag = Data(SHA256.hash(data: Data(instance.id.utf8))).base64EncodedString()
        return "RawDesk Code " + tag
    }
    package func certificate() throws -> SecCertificate? {
        try find([kSecClass: kSecClassCertificate, kSecAttrLabel: certName]).map { $0 as! SecCertificate }
    }
    package func addCertificate(_ cert: SecCertificate) throws {
        try checked(SecCertificateAddToKeychain(cert, chain), "Store instance certificate")
    }
    package func clear() throws {
        var items = [SecKeychainItem]()
        for name in ["installation", "cdhash", "control", "device-tls"] {
            if let item = try find(recordQuery(name)) { items.append(item as! SecKeychainItem) }
        }
        if let secret = try deviceItem() { items.append(secret) }
        if let cert = try certificate() { items.append(unsafeBitCast(cert, to: SecKeychainItem.self)) }
        for use in Use.allCases {
            for kind in [true, false] {
                if let key = try key(use, privateKey: kind) { items.append(unsafeBitCast(key, to: SecKeychainItem.self)) }
            }
        }
        for item in items { try checked(SecKeychainItemDelete(item), "Delete selected instance item") }
    }
}

extension Vault: DeviceTLSStorage {
    // Keep the original service/account so an existing key can never be mistaken for an empty slot.
    private var deviceQuery: [CFString: Any] {
        [kSecClass: kSecClassGenericPassword, kSecAttrService: instance.label + ".owner.device-tls"]
    }
    package func deviceItem() throws -> SecKeychainItem? {
        try find(deviceQuery).map { $0 as! SecKeychainItem }
    }
    package func deviceRecord() throws -> Data? {
        var status: SecKeychainStatus = 0
        try checked(SecKeychainGetStatus(chain, &status), "Read device keychain status")
        try check(status & UInt32(kSecUnlockStateStatus) != 0, "OWNER_KEY_LOCKED")
        return try record("device-tls")
    }
    package func deviceCopy() throws -> Data? {
        let fd = open(instance.directory.appendingPathComponent("device-key.sha256").path,
                      O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        if fd < 0 && errno == ENOENT { return nil }
        guard fd >= 0 else { throw Failure("OWNER_KEY_UNAVAILABLE") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        defer { try? handle.close() }
        var st = stat()
        try check(fstat(fd, &st) == 0 && st.st_mode & S_IFMT == S_IFREG && st.st_size == 64, "OWNER_KEY_UNAVAILABLE")
        return try handle.readToEnd() ?? Data()
    }
    package func deviceSecret(for deviceID: String) throws -> Data? {
        var query = deviceQuery
        query[kSecMatchSearchList] = [chain]
        query[kSecUseDataProtectionKeychain] = false
        query[kSecUseAuthenticationUI] = kSecUseAuthenticationUIFail
        query[kSecReturnAttributes] = true
        query[kSecReturnData] = true
        var value: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &value)
        if status == errSecItemNotFound {
            try check(try deviceItem() == nil, "OWNER_KEY_UNAVAILABLE")
            return nil
        }
        if status == errSecInteractionNotAllowed || status == errSecAuthFailed { throw Failure("OWNER_KEY_LOCKED") }
        try checked(status, "Read device TLS key")
        guard let row = value as? [CFString: Any], row[kSecAttrAccount] as? String == deviceID,
              let bytes = row[kSecValueData] as? Data else { throw Failure("OWNER_KEY_UNAVAILABLE") }
        return bytes
    }
    package func addDeviceSecret(_ bytes: Data, for deviceID: String) throws {
        var entry = deviceQuery
        entry[kSecUseKeychain] = chain
        entry[kSecUseDataProtectionKeychain] = false
        entry[kSecAttrAccount] = deviceID
        entry[kSecAttrAccess] = try itemAccess(requirement("identifier \"\(agentID)\""), right: CSSM_ACL_AUTHORIZATION_TAG(CSSM_ACL_AUTHORIZATION_DECRYPT))
        entry[kSecValueData] = bytes
        try checked(SecItemAdd(entry as CFDictionary, nil), "Create unique device TLS key")
    }
    package func addDeviceRecord(_ fingerprint: Data) throws {
        try store(fingerprint, as: "device-tls")
    }
}
