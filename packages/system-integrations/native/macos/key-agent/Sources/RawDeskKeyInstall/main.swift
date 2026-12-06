import Darwin
import Foundation
import KeyAgentIPC
import KeyAgentSupport
import LocalAuthentication
import Security

func layout(_ a: [String]) throws -> Instance {
    guard a.count == 7 else { throw Failure("Expected instance, root, keychain, backend, repository, commit and tree") }
    let path: String
    if a[2] == "auto" {
        path = a[0] == "prod" ? Instance.home + "/Library/Keychains/login.keychain-db" : a[1] + "/Library/Keychains/test.keychain-db"
    } else { path = a[2] }
    let i = try Instance(id: a[0], root: a[1], backend: a[3], keychain: path, repository: a[4], commit: a[5], tree: a[6],
                         bootstrapDigest: String(repeating: "0", count: 64))
    try i.validate()
    return i
}
func load(_ path: String) throws -> Instance {
    let instance = try JSONDecoder().decode(Instance.self, from: Data(contentsOf: URL(fileURLWithPath: path)))
    try instance.validate()
    return instance
}
func status(_ instance: Instance, _ vault: Vault?) throws {
    var state: Object = ["instanceId": instance.id, "fixed": exists(instance.fixed)]
    for name in ["updater-installation.json", "key-agent.cdhash", "build-public-key.x963", "device-key.sha256"] {
        state[name] = exists(instance.directory.appendingPathComponent(name))
    }
    if exists(instance.fixed) { state["installedCDHash"] = (try? checkProgram(code(at: instance.fixed), id: agentID)) ?? "unverified" }
    if let vault {
        state["keychainVersion"] = 512
        for use in Use.allCases {
            do { state[use.rawValue + "Key"] = try vault.key(use) != nil }
            catch { state[use.rawValue + "Key"] = String(describing: error) }
        }
        do { state["deviceKey"] = try vault.deviceItem() != nil } catch { state["deviceKey"] = String(describing: error) }
        do { state["deviceRecord"] = try vault.deviceRecord() != nil } catch { state["deviceRecord"] = String(describing: error) }
        do {
            if let bytes = try vault.record("installation") {
                state["registration"] = true
                let envelope = try object(bytes)
                if let raw = envelope["payload"] as? String, let decoded = Data(base64Encoded: raw) {
                    let fields = try object(decoded)
                    state["sourceRepository"] = fields["sourceRepository"]
                    state["firstCommit"] = fields["firstCommit"]
                }
            } else { state["registration"] = false }
        } catch { state["registration"] = String(describing: error) }
        do {
            if let bytes = try vault.record("cdhash"), let cert = try vault.certificate() {
                state["registeredCDHash"] = try Records.readHash(bytes, instance: instance, cert: cert)
            }
        } catch { state["registeredCDHash"] = String(describing: error) }
    } else { state["keychain"] = "unavailable" }
    print(String(decoding: try json(state), as: UTF8.self))
}
func confirmClear(_ instance: Instance) throws {
    guard instance.backend == "system" else { return }
    let context = LAContext(), done = DispatchSemaphore(value: 0)
    context.touchIDAuthenticationAllowableReuseDuration = 0
    var authorized = false
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "清除并重新登记 RawDesk 实例 \(instance.id) 的持钥程序及其密钥") { ok, _ in
        authorized = ok
        done.signal()
    }
    done.wait()
    context.invalidate()
    try check(authorized, "OWNER_CANCELLED")
}
func freshInstallation(_ i: Instance, vault: Vault) throws {
    try check(try !exists(i.fixed) && vault.record("installation") == nil && vault.record("cdhash") == nil &&
              vault.deviceItem() == nil && vault.deviceRecord() == nil && vault.certificate() == nil, "Existing installation. Select resume, maintain or reinstall explicitly.")
    for use in Use.allCases {
        try check(try vault.key(use) == nil && vault.key(use, privateKey: false) == nil, "Existing instance key. Select reinstall explicitly.")
    }
    for name in ["bootstrap/bin/RawDeskUpdater", "updater-installation.json", "key-agent.cdhash", "build-public-key.x963", "owner-control.json", "device-key.sha256"] {
        try check(!exists(i.directory.appendingPathComponent(name)), "Existing instance file \(name). Select reinstall explicitly.")
    }
}
func install(_ i: Instance, vault: Vault, agent: URL, updater: URL, template: URL, lock: FileHandle) throws {
    try freshInstallation(i, vault: vault)
    let hash = try checkProgram(code(at: agent), id: agentID)
    try writeFile(Data(contentsOf: agent), to: i.fixed, replace: false, mode: 0o755)
    try check(try checkProgram(code(at: i.fixed), id: agentID) == hash, "Installed agent changed")
    _ = try run(i.fixed, ["initialize", updater.path], standardInput: lock)
    let reg = try Registration(vault)
    try check(reg.hash == hash, "Initial agent CDHash mismatch")
    try reg.checkPublished(i)
    try reg.checkPartitions(hash)
    try activate(i, plist: launchAgentPlist(i, template: template))
    print("Installed \(i.id) \(i.repository) \(i.commit) tree \(i.tree) CDHash \(hash)")
}
func main() throws {
    let a = Array(CommandLine.arguments.dropFirst())
    guard let mode = a.first else { throw Failure("Expected installation command") }
    try disableKeychainPrompts()
    if mode == "layout" {
        let i = try layout(Array(a.dropFirst(3)))
        let data = try JSONEncoder().encode(i)
        try data.write(to: URL(fileURLWithPath: a[1]))
        // This source is compiled into both bootstrap and candidate updaters.
        let id = Data(i.id.utf8).base64EncodedString(), root = Data(i.root.utf8).base64EncodedString()
        let source = """
        import Foundation
        enum RawDeskInstance {
            static let id = String(decoding: Data(base64Encoded: "\(id)")!, as: UTF8.self)
            static let root = String(decoding: Data(base64Encoded: "\(root)")!, as: UTF8.self)
        }
        """
        try Data(source.utf8).write(to: URL(fileURLWithPath: a[2]))
        return
    }
    if mode == "seal", a.count == 2 {
        let agent = URL(fileURLWithPath: a[1])
        _ = try checkProgram(runningCode(), id: installerID)
        _ = try run(URL(fileURLWithPath: "/usr/bin/codesign"),
                    ["--force", "--sign", "-", "--timestamp=none", "--options", "runtime", "--identifier", agentID, agent.path])
        print("Sealed agent CDHash \(try checkProgram(code(at: agent), id: agentID))")
        return
    }
    if mode == "embed", a.count == 5 {
        let base = try load(a[1])
        try checkBootstrapEntitlements(URL(fileURLWithPath: a[2]))
        let i = try Instance(id: base.id, root: base.root, backend: base.backend, keychain: base.keychain, repository: base.repository,
                             commit: base.commit, tree: base.tree, bootstrapDigest: digest(Data(contentsOf: URL(fileURLWithPath: a[2]))))
        let data = try JSONEncoder().encode(i)
        try data.write(to: URL(fileURLWithPath: a[3]))
        let source = "let compiledInstanceBase64 = \"\(data.base64EncodedString())\"\n"
        try Data(source.utf8).write(to: URL(fileURLWithPath: a[4]))
        return
    }
    let counts = ["preflight": 2, "install": 5, "resume": 3, "maintain": 4, "reinstall": 5]
    guard counts[mode] == a.count else { throw Failure("Invalid installation command") }
    if mode == "maintain" { maintenanceStage("verify installer and candidate") }
    _ = try checkProgram(runningCode(), id: installerID)
    let i = try load(a[1]), template = URL(fileURLWithPath: a.last!)
    if mode != "preflight" && mode != "resume" {
        let candidate = URL(fileURLWithPath: a[2])
        _ = try checkProgram(code(at: candidate), id: agentID)
        _ = try run(candidate, ["check-config", i.configDigest()])
        if mode != "maintain" {
            try check(try digest(Data(contentsOf: URL(fileURLWithPath: a[3]))) == i.bootstrapDigest, "Bootstrap digest mismatch")
        }
    }
    if mode == "maintain" { maintenanceStage("wait for instance maintenance lock") }
    try withInstallationLock(i, nonblocking: mode == "install" || mode == "preflight") { lock in
        if mode == "maintain" { maintenanceStage("open instance keychain and read installation status") }
        let vault: Vault
        do { vault = try Vault(i) } catch { try status(i, nil); throw error }
        try status(i, vault)
        if mode == "maintain" { fflush(stdout) }
        if mode == "preflight" {
            try freshInstallation(i, vault: vault)
        } else if mode == "resume" {
            let reg = try Registration(vault)
            try check(reg.fields["sourceRepository"] as? String == i.repository && reg.fields["firstCommit"] as? String == i.commit &&
                      reg.fields["sourceTree"] as? String == i.tree, "Original source mismatch")
            try i.verifyFixedAgent(hash: reg.hash)
            try reg.checkPartitions(reg.hash)
            let output = Pipe()
            _ = try run(i.fixed, ["build-public-key"], standardInput: lock, standardOutput: output)
            try reg.publish(i, buildPoint: output.fileHandleForReading.readDataToEndOfFile())
            try activate(i, plist: launchAgentPlist(i, template: template))
        } else if mode == "maintain" {
            try maintain(i, vault: vault, candidate: URL(fileURLWithPath: a[2]), template: template)
        } else {
            if mode == "reinstall" {
                try confirmClear(i)
                try unload(i)
                try vault.clear()
                for url in [i.fixed, i.bootstrap, i.plist] + ["updater-installation.json", "key-agent.cdhash", "build-public-key.x963", "owner-control.json", "device-key.sha256"].map(i.directory.appendingPathComponent) {
                    if exists(url) { try fm.removeItem(at: url) }
                }
            }
            try install(i, vault: vault, agent: URL(fileURLWithPath: a[2]), updater: URL(fileURLWithPath: a[3]), template: template, lock: lock)
        }
    }
}
do { try main() } catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
