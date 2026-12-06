import Foundation
import KeyAgentIPC
import KeyAgentSupport
import Security
import XPC

func initialize(_ vault: Vault, hash: String, updater: URL) throws {
    let instance = vault.instance
    try check(try checkProgram(code(at: instance.fixed), id: agentID) == hash, "Fixed agent does not match")
    try check(try vault.record("installation") == nil && vault.record("cdhash") == nil, "Installation already exists")
    try check(try vault.deviceItem() == nil && vault.deviceRecord() == nil && vault.deviceCopy() == nil,
              "Existing device TLS registration. Select reinstall explicitly.")
    for use in Use.allCases {
        try check(try vault.key(use) == nil && vault.key(use, privateKey: false) == nil, "Incomplete prior enrollment")
    }
    let message = "安装 RawDesk 实例 \(instance.id)，仓库 \(instance.repository)，首提交 \(instance.commit)"
    print(message)
    try confirm(message, instance: instance)
    let bytes = try Data(contentsOf: updater)
    try check(digest(bytes) == instance.bootstrapDigest, "Bootstrap digest mismatch")
    let temporary = try tempDirectory(in: instance.directory)
    defer { try? fm.removeItem(at: temporary) }
    let copy = temporary.appendingPathComponent("RawDeskUpdater")
    try writeFile(bytes, to: copy, replace: false, mode: 0o755)
    try checkBootstrapEntitlements(copy)
    let codeKey = try vault.createKey(.code, hash: hash)
    let cert = try makeCertificate(name: vault.certName, publicPoint: point(vault.requireKey(.code, privateKey: false)), key: codeKey)
    try vault.addCertificate(cert)
    _ = try vault.createKey(.build, hash: hash)
    try CodeSigner(vault, cert: cert).sign(copy, id: updaterID)
    try writeFile(Data(contentsOf: copy), to: instance.bootstrap, replace: false, mode: 0o755)
    let build = try point(vault.requireKey(.build, privateKey: false))
    try vault.store(Records.hashRecord(instance, hash: hash, key: codeKey), as: "cdhash")
    try vault.store(Records.installation(instance, cert: cert, buildPoint: build, key: codeKey), as: "installation")
    let reg = try Registration(vault)
    try reg.publish(instance, buildPoint: reg.originalBuildPoint())
}

// The only maintenance signatures available outside XPC cover fixed internal
// probes and this executable's own hash. No caller-supplied bytes are signed.
func continuity(_ vault: Vault, hash: String, output: URL) throws {
    let reg = try Registration(vault), instance = vault.instance
    try check(rd_key_inside(instance.root, output.path) != 0, "Maintenance output outside instance")
    let buildPoint = try proveMaintenanceBuildKey(vault.requireKey(.build), originalPoint: reg.originalBuildPoint)
    if let control = reg.keys[.control] {
        guard let originalPoint = try vault.record("control") else { throw Failure("Missing control registration") }
        try proveMaintenanceControl(control, originalPoint: originalPoint, instance: instance)
    }
    if try vault.deviceItem() != nil {
        let id = try localDeviceId(root: instance.root, instanceId: instance.id)
        _ = try deviceTLSResponse(operation: "device-key", request: Data(id.utf8), localDevice: id,
                                  storage: vault, allowEnrollment: false)
    }
    let signer = try CodeSigner(vault, cert: reg.cert)
    try signer.signMaintenanceClients(from: runningCode(), hash: hash, instance: instance, output: output)
    try writeFile(buildPoint, to: output.appendingPathComponent("build-public-key.x963"), replace: false)
    try writeFile(Records.hashRecord(instance, hash: hash, key: vault.requireKey(.code)),
                  to: output.appendingPathComponent("key-agent.cdhash"), replace: false)
}
func main() throws {
    guard let bytes = Data(base64Encoded: compiledInstanceBase64), !bytes.isEmpty else { throw Failure("Missing compiled instance") }
    let instance = try JSONDecoder().decode(Instance.self, from: bytes)
    try instance.validate()
    #if RAWDESK_SIMULATED
    try check(instance.id != "prod" && instance.backend == "simulated", "INSTANCE_MISMATCH")
    #else
    try check(instance.backend == "system", "INSTANCE_MISMATCH")
    #endif
    try disableKeychainPrompts()
    let args = Array(CommandLine.arguments.dropFirst())
    let me = try runningCode()
    let role = try signatureInfo(me)[kSecCodeInfoIdentifier] as? String
    if role == desktopID || role == updaterID {
        // A maintenance client can only ask for its own service's version.
        try check(args == ["version"], "Invalid maintenance handshake")
        let service = role == desktopID ? RD_KEY_OWNER : RD_KEY_BUILD
        let version = UInt64(role == desktopID ? RD_KEY_OWNER_VERSION : RD_KEY_BUILD_VERSION)
        let r = rd_key_agent_call(instance.id, instance.root, service, version, "version", nil, 0, nil)!
        let reason = xpc_dictionary_get_string(r, "error").map { String(cString: $0) } ?? "unexpected service version"
        try check(xpc_dictionary_get_bool(r, "ok") && xpc_dictionary_get_uint64(r, "version") == version, "XPC \(role!) handshake failed: \(reason)")
        return
    }
    let hash = try checkProgram(me, id: agentID)
    if args.first == "check-config" {
        try check(try args == ["check-config", instance.configDigest()], "INSTANCE_MISMATCH")
        return
    }
    if (args.count == 2 && args[0] == "initialize") || args == ["build-public-key"] {
        try withInstallationLock(instance, nonblocking: true, inherited: .standardInput) { _ in
            let vault = try Vault(instance)
            if args[0] == "initialize" {
                try initialize(vault, hash: hash, updater: URL(fileURLWithPath: args[1]))
            } else {
                let reg = try Registration(vault)
                try check(reg.hash == hash, "Unregistered agent CDHash")
                try FileHandle.standardOutput.write(contentsOf: reg.originalBuildPoint())
            }
        }
    } else if args.isEmpty {
        try serve(Vault(instance), hash: hash)
    } else if args.count == 2 && args[0] == "continuity" {
        try continuity(Vault(instance), hash: hash, output: URL(fileURLWithPath: args[1]))
    } else { throw Failure("Invalid key-agent operation") }
}
do { try main() } catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
