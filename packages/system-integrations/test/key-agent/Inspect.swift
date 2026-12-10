import Foundation
import KeyAgentSupport
import Security

func ruleText(_ data: Data?) throws -> String? {
    guard let data else { return nil }
    var rule: SecRequirement?, s: CFString?
    try checked(SecRequirementCreateWithData(data as CFData, [], &rule), "Decode stored ACL requirement")
    try checked(SecRequirementCopyString(rule!, [], &s), "Read stored ACL requirement")
    return s! as String
}
// Use transient Security.framework keys to check the maintenance operations
// that precede and follow Keychain partition enforcement.
func localMaintenance(_ instance: Instance, candidate: URL) throws {
    try instance.validate()
    try check(instance.backend == "simulated", "Expected simulated maintenance fixture")
    func temporaryKey() throws -> SecKey {
        let attrs: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits: 256,
                                      kSecAttrIsPermanent: false]
        var error: Unmanaged<CFError>?
        guard let key = SecKeyCreateRandomKey(attrs as CFDictionary, &error) else { throw error!.takeRetainedValue() }
        return key
    }
    func rejected(_ reason: String, _ perform: () throws -> Void) throws {
        do { try perform() }
        catch { try check(String(describing: error).contains(reason), "Unexpected error: \(error)"); return }
        throw Failure("Expected rejection: \(reason)")
    }
    let issuer = try temporaryKey(), build = try temporaryKey()
    let issuerPoint = try point(SecKeyCopyPublicKey(issuer)!), buildPoint = try point(SecKeyCopyPublicKey(build)!)
    let cert = try makeCertificate(name: "Task-36 ephemeral issuer", publicPoint: issuerPoint, key: issuer)
    let wrong = try makeCertificate(name: "Task-36 other issuer", publicPoint: buildPoint, key: build)
    let record = try Records.installation(instance, cert: cert, buildPoint: buildPoint, key: issuer)
    let (fields, stored) = try Records.readInstallation(record, instance: instance, cert: cert)
    let pubAttributes = SecKeyCopyAttributes(try publicKey(from: stored)) as? [CFString: Any]
    let privateAttributes = SecKeyCopyAttributes(build) as? [CFString: Any]
    let label = pubAttributes?[kSecAttrApplicationLabel] as? Data
    try check(label?.count == 20 && label == privateAttributes?[kSecAttrApplicationLabel] as? Data, "Original public/private key label mismatch")
    try check(try proveMaintenanceBuildKey(build) { stored } == buildPoint, "Original build verification failed")
    try rejected("Signature mismatch") { _ = try proveMaintenanceBuildKey(issuer) { stored } }
    var readAfterDenial = false
    try rejected("Sign maintenance build probe (NSOSStatusErrorDomain ") {
        _ = try proveMaintenanceBuildKey(publicKey(from: buildPoint)) { readAfterDenial = true; return stored }
    }
    try check(!readAfterDenial, "Public material read before signing error")
    try rejected("Signature mismatch") { _ = try Records.readInstallation(record, instance: instance, cert: wrong) }
    let incomplete = try json(fields.filter { $0.key != "buildPublicKey" })
    let signed = try json(["payload": incomplete.base64EncodedString(), "signature": sign(incomplete, with: issuer).base64EncodedString()])
    try rejected("Invalid registered build public key") { _ = try Records.readInstallation(signed, instance: instance, cert: cert) }
    try rejected("does not match signed installation") { try Records.checkBuildPoint(issuerPoint, fields: fields) }
    let source = try code(at: candidate), hash = try checkProgram(source, id: agentID)
    let cdhash = try Records.hashRecord(instance, hash: hash, key: issuer)
    try check(try Records.readHash(cdhash, instance: instance, cert: cert) == hash, "Replacement CDHash mismatch")
    try rejected("Signature mismatch") { _ = try Records.readHash(cdhash, instance: instance, cert: wrong) }
    print("PASS ephemeral Security keys: signing precedes public lookup; original build key, key labels, issuer and replacement CDHash verified; mismatches rejected")

    let control = try temporaryKey(), controlPoint = try point(SecKeyCopyPublicKey(control)!)
    let decision = instance.directory.appendingPathComponent("proof-confirmation")
    defer { try? fm.removeItem(at: decision) }
    try writeFile(Data("cancel".utf8), to: decision, replace: false)
    // A public-only key cannot sign. Cancellation must still be the first error.
    try rejected("OWNER_CANCELLED") { try proveMaintenanceControl(publicKey(from: controlPoint), originalPoint: controlPoint, instance: instance) }
    let prompt = try String(contentsOf: instance.directory.appendingPathComponent("proof-prompt"), encoding: .utf8)
    try check(prompt == "确认持钥程序维护，目标本人控制端，实例 \(instance.id)", "Wrong maintenance confirmation")
    try writeFile(Data("allow".utf8), to: decision, replace: true)
    try proveMaintenanceControl(control, originalPoint: controlPoint, instance: instance)
    try rejected("Signature mismatch") { try proveMaintenanceControl(control, originalPoint: buildPoint, instance: instance) }
    print("PASS maintenance confirmation: cancellation precedes signing; the confirmed challenge verifies only with the original control key")

    let pointFile = instance.directory.appendingPathComponent("build-public-key.x963")
    let installFile = instance.directory.appendingPathComponent("updater-installation.json")
    let hashFile = instance.directory.appendingPathComponent("key-agent.cdhash")
    try instance.replaceFixedAgent(with: candidate, hash: hash)
    try rejected("Installed CDHash mismatch") { try instance.verifyFixedAgent(hash: String(repeating: "0", count: 40)) }
    try fm.removeItem(at: instance.fixed)
    try rejected("Missing installed agent") { try instance.verifyFixedAgent(hash: hash) }
    try writeFile(Data("conflict".utf8), to: hashFile, replace: false)
    try rejected("Conflicting public copy") { try Records.publish(instance, installation: record, cdhash: cdhash, fields: fields, buildPoint: stored) }
    try check(!exists(installFile) && !exists(pointFile), "Partial recovery after conflict")
    try fm.removeItem(at: hashFile)
    try instance.replaceFixedAgent(with: candidate, hash: hash)
    try Records.publish(instance, installation: record, cdhash: cdhash, fields: fields, buildPoint: stored)
    try check(try Data(contentsOf: pointFile) == stored && Data(contentsOf: hashFile) == cdhash &&
              Data(contentsOf: installFile) == record, "Publication changed an original")
    print("PASS maintenance recovery: wrong and missing fixed agent rejected; replacement CDHash checked; conflict stopped publication; missing copies restored byte-for-byte")

    guard let identity = SecIdentityCreate(nil, cert, issuer) else { throw Failure("Cannot create ephemeral identity") }
    try check(SecIdentityCreate(nil, wrong, issuer) == nil, "Unexpected identity with unrelated certificate")
    try rejected("another certificate") { _ = try CodeSigner(identity: identity, certificate: wrong) }
    let signer = try CodeSigner(identity: identity, certificate: cert)
    let output = instance.directory.appendingPathComponent("local-continuity")
    try mkdir(output)
    try signer.signMaintenanceClients(from: source, hash: hash, instance: instance, output: output)
    try rejected("Verify " + desktopID) {
        _ = try checkProgram(code(at: output.appendingPathComponent("owner-check")), id: desktopID, fingerprint: fingerprint(wrong))
    }
    try writeFile(SecCertificateCopyData(cert) as Data, to: output.appendingPathComponent("issuer.der"), replace: false)
    try writeFile(stored, to: output.appendingPathComponent("build-public-key.x963"), replace: false)
    try writeFile(cdhash, to: output.appendingPathComponent("key-agent.cdhash"), replace: false)
}
func inspect() throws {
    try disableKeychainPrompts()
    let args = CommandLine.arguments
    guard args.count >= 3 else { throw Failure("Expected operation and fixture descriptor") }
    let i = try JSONDecoder().decode(Instance.self, from: Data(contentsOf: URL(fileURLWithPath: args[2])))
    try check(i.id.hasPrefix("proof36-"), "Only a Task-36 fixture is allowed")
    if args[1] == "maintenance-local", args.count == 6 {
        let old = try launchAgentPlist(i, template: URL(fileURLWithPath: args[4]))
        let new = try launchAgentPlist(i, template: URL(fileURLWithPath: args[5]))
        try check(old != new, "Expected changed LaunchAgent template")
        try publishLaunchAgent(old, for: i, replacing: false)
        do {
            try publishLaunchAgent(new, for: i, replacing: false)
            throw Failure("Conflicting LaunchAgent was overwritten on resume")
        } catch let error as Failure where error.description == "Conflicting LaunchAgent registration" {}
        try check(try Data(contentsOf: i.plist) == old, "Resume changed existing LaunchAgent")
        try publishLaunchAgent(new, for: i, replacing: true)
        try check(try Data(contentsOf: i.plist) == new, "Maintenance did not replace LaunchAgent")
        print("PASS changed LaunchAgent template rejected on resume and published atomically on maintenance")
        try localMaintenance(i, candidate: URL(fileURLWithPath: args[3]))
        return
    }
    guard args.count == 3 else { throw Failure("Unexpected inspector arguments") }
    let v = try Vault(i)
    if args[1] == "originals" {
        let r = try Registration(v)
        guard let certificateKey = SecCertificateCopyKey(r.cert) else { throw Failure("Missing certificate public key") }
        let codePoint = try v.publicPoint(.code, registered: point(certificateKey))
        print(String(decoding: try json(["hash": r.hash, "certificate": (SecCertificateCopyData(r.cert) as Data).base64EncodedString(),
            "codePublicKey": codePoint.base64EncodedString(), "installation": r.install.base64EncodedString(),
            "cdhash": r.cdhash.base64EncodedString(), "fields": r.fields]), as: UTF8.self))
        return
    }
    guard args[1] == "acl" || args[1] == "deny" else { throw Failure("Unknown fixture operation") }
    let me = try signatureInfo(runningCode())
    let caller = hex(me[kSecCodeInfoUnique] as! Data)
    var result: [Object] = []
    for use in Use.allCases {
        let key = try v.requireKey(use), policy = try SigningPolicy(key: key)
        try checkNonextractable(key)
        try policy.validate()
        let entries: [Object] = try policy.grants.map { grant in
            ["authorizations": grant.rights, "requirement": try ruleText(grant.requirement) as Any? ?? NSNull()]
        }
        var item: Object = ["key": use.rawValue, "callerCDHash": caller, "owner": try ruleText(policy.owner)!,
                            "acl": entries, "partitions": try Partition(key).identifiers]
        if args[1] == "deny" {
            var err: Unmanaged<CFError>?
            let signature = SecKeyCreateSignature(key, .ecdsaSignatureMessageX962SHA256, Data("ordinary process".utf8) as CFData, &err)
            guard signature == nil, let error = err?.takeRetainedValue() else { throw Failure("Ordinary process signed with \(use)") }
            let status = CFErrorGetCode(error)
            try check([Int(errSecAuthFailed), Int(errSecInteractionNotAllowed), Int(errSecVerifyFailed), -2147416032].contains(status),
                      "Unexpected sign status \(status)")
            var exported: CFData?
            let export = SecItemExport(key, .formatOpenSSL, [], nil, &exported)
            try check(export != 0 && exported == nil, "Private key export succeeded")
            item["signStatus"] = status
            item["exportStatus"] = export
        }
        result.append(item)
    }
    print(String(decoding: try json(result), as: UTF8.self))
}
do { try inspect() } catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
