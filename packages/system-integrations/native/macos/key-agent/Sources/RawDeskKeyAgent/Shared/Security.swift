import CryptoKit
import Foundation
import Security

package let agentID = "com.rawdesk.keyagent"
package let installerID = "com.rawdesk.keyinstall"
package let updaterID = "com.rawdesk.updater"
package let desktopID = "com.rawdesk.desktop"

package func disableKeychainPrompts() throws {
    try checked(SecKeychainSetUserInteractionAllowed(false), "Disable Keychain prompts")
    var allowed = DarwinBoolean(true)
    try checked(SecKeychainGetUserInteractionAllowed(&allowed), "Read Keychain interaction setting")
    try check(!allowed.boolValue, "Keychain prompts are enabled")
}

package func requirement(_ text: String) throws -> SecRequirement {
    var r: SecRequirement?
    try checked(SecRequirementCreateWithString(text as CFString, [], &r), "Compile code requirement")
    return r!
}
package func code(at path: URL) throws -> SecStaticCode {
    var code: SecStaticCode?
    try checked(SecStaticCodeCreateWithPath(path as CFURL, [], &code), "Open code at \(path.path)")
    return code!
}
package func runningCode() throws -> SecStaticCode {
    var me: SecCode?, executable: SecStaticCode?
    try checked(SecCodeCopySelf([], &me), "Read running code")
    try checked(SecCodeCheckValidity(me!, [], nil), "Verify running code")
    try checked(SecCodeCopyStaticCode(me!, [], &executable), "Resolve running executable")
    return executable!
}
package func signatureInfo(_ code: SecStaticCode) throws -> NSDictionary {
    var info: CFDictionary?
    try checked(SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &info), "Read code signature")
    return info! as NSDictionary
}
package func checkBootstrapEntitlements(_ executable: URL) throws {
    var info: CFDictionary?
    let status = try SecCodeCopySigningInformation(code(at: executable), SecCSFlags(rawValue: kSecCSSigningInformation), &info)
    if status == errSecCSUnsigned { return }
    try checked(status, "Read bootstrap permissions")
    guard let info else { throw Failure("Missing bootstrap signing information") }
    if let rights = (info as NSDictionary)[kSecCodeInfoEntitlementsDict] {
        try check((rights as? NSDictionary)?.count == 0, "Bootstrap updater requires empty entitlements")
    }
}
package func checkProgram(_ code: SecStaticCode, id: String, fingerprint: String? = nil, entitlements: Object = [:]) throws -> String {
    let rule = "identifier \"\(id)\"" + (fingerprint.map { " and certificate leaf = H\"\($0)\"" } ?? "")
    try checked(SecStaticCodeCheckValidity(code, SecCSFlags(rawValue: kSecCSCheckAllArchitectures), try requirement(rule)), "Verify \(id)")
    let info = try signatureInfo(code)
    guard let hash = info[kSecCodeInfoUnique] as? Data, hash.count == 20,
          let flags = info[kSecCodeInfoFlags] as? UInt32, flags & SecCodeSignatureFlags.runtime.rawValue != 0,
          fingerprint != nil || flags & SecCodeSignatureFlags.adhoc.rawValue != 0,
          (info[kSecCodeInfoEntitlementsDict] as? NSDictionary ?? [:]).isEqual(to: entitlements)
    else { throw Failure("Unexpected code flags or entitlements for \(id)") }
    return hex(hash)
}
package extension Instance {
    func verifyFixedAgent(hash: String) throws {
        try check(exists(fixed), "Missing installed agent")
        try check(try checkProgram(code(at: fixed), id: agentID) == hash, "Installed CDHash mismatch")
    }
    func replaceFixedAgent(with candidate: URL, hash: String) throws {
        try writeFile(Data(contentsOf: candidate), to: fixed, replace: true, mode: 0o755)
        try verifyFixedAgent(hash: hash)
    }
}
package func sign(_ data: Data, with key: SecKey) throws -> Data {
    var error: Unmanaged<CFError>?
    guard let result = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, data as CFData, &error)
    else {
        if let error { throw error.takeRetainedValue() }
        throw Failure("Security returned no signature or error")
    }
    return result as Data
}
package func verify(_ signature: Data, _ data: Data, with key: SecKey) throws {
    try check(SecKeyVerifySignature(key, .ecdsaSignatureMessageX962SHA256, data as CFData, signature as CFData, nil), "Signature mismatch")
}
package func point(_ key: SecKey) throws -> Data {
    var error: Unmanaged<CFError>?
    guard let data = SecKeyCopyExternalRepresentation(key, &error) as Data? else {
        if let error { throw error.takeRetainedValue() }
        throw Failure("Cannot read P-256 public point")
    }
    try check(data.count == 65 && data.first == 4, "Invalid P-256 public point")
    return data
}
package func publicKey(from bytes: Data) throws -> SecKey {
    try check(bytes.count == 65 && bytes.first == 4, "Invalid P-256 public point")
    let attributes: [CFString: Any] = [kSecAttrKeyClass: kSecAttrKeyClassPublic, kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom]
    var error: Unmanaged<CFError>?
    guard let key = SecKeyCreateWithData(bytes as CFData, attributes as CFDictionary, &error) else {
        if let error { throw error.takeRetainedValue() }
        throw Failure("Invalid P-256 public point")
    }
    return key
}
package func proveMaintenanceBuildKey(_ key: SecKey, originalPoint: () throws -> Data) throws -> Data {
    let message = Data("RawDesk/maintenance/build/\(UUID())".utf8)
    let signature: Data
    do { signature = try sign(message, with: key) }
    catch {
        let cause = error as NSError
        throw Failure("Sign maintenance build probe (\(cause.domain) \(cause.code))")
    }
    let bytes = try originalPoint()
    try verify(signature, message, with: publicKey(from: bytes))
    return bytes
}
package func fingerprint(_ cert: SecCertificate) -> String { hex(Insecure.SHA1.hash(data: SecCertificateCopyData(cert) as Data)) }
