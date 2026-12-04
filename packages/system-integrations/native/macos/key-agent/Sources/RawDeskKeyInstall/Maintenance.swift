import Darwin
import Foundation
import KeyAgentSupport
import Security

let launchctl = URL(fileURLWithPath: "/bin/launchctl")
let domain = "gui/\(getuid())"

func loaded(_ instance: Instance) throws -> Bool {
    let p = Process()
    p.executableURL = launchctl
    p.arguments = ["print", domain + "/" + instance.label]
    p.standardInput = FileHandle.nullDevice
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    try p.run()
    p.waitUntilExit()
    return p.terminationStatus == 0
}
func unload(_ instance: Instance) throws {
    if try loaded(instance) {
        _ = try run(launchctl, ["bootout", domain + "/" + instance.label])
    }
}
func launchAgentPlist(_ instance: Instance, template: URL) throws -> Data {
    let raw = try Data(contentsOf: template)
    guard var plist = try PropertyListSerialization.propertyList(from: raw, format: nil) as? Object,
          plist["Label"] as? String == "@LABEL@" else { throw Failure("Invalid LaunchAgent template") }
    plist["Label"] = instance.label
    plist["ProgramArguments"] = [instance.fixed.path]
    plist["MachServices"] = [instance.label + ".owner": true, instance.label + ".build": true]
    return try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
}
func publishLaunchAgent(_ xml: Data, for instance: Instance, replacing: Bool) throws {
    if !replacing && exists(instance.plist) {
        try check(try Data(contentsOf: instance.plist) == xml, "Conflicting LaunchAgent registration")
    } else {
        try writeFile(xml, to: instance.plist, replace: replacing)
    }
}
func activate(_ instance: Instance, plist: Data, replacing: Bool = false) throws {
    try publishLaunchAgent(plist, for: instance, replacing: replacing)
    if try !loaded(instance) {
        _ = try run(launchctl, ["bootstrap", domain, instance.plist.path])
    }
}
private func withPassword<T>(interactiveOnly: Bool, _ body: (UnsafeRawBufferPointer) throws -> T) throws -> T {
    var storage = [CChar](repeating: 0, count: Int(_PASSWORD_LEN) + 1)
    return try storage.withUnsafeMutableBufferPointer { buffer in
        let p = buffer.baseAddress!
        defer { _ = memset_s(p, buffer.count, 0, buffer.count) }
        // Only a disposable non-prod chain accepts a test runner's stdin pipe.
        let flags = interactiveOnly || isatty(STDIN_FILENO) != 0 ? RPP_REQUIRE_TTY : RPP_STDIN
        maintenanceStage("read maintenance password")
        guard readpassphrase("Instance keychain maintenance password: ", p, buffer.count, flags) != nil, p[0] != 0
        else { throw Failure("No maintenance password") }
        return try body(UnsafeRawBufferPointer(start: p, count: strlen(p)))
    }
}
func maintain(_ instance: Instance, vault: Vault, candidate: URL, template: URL) throws {
    let plist = try launchAgentPlist(instance, template: template)
    let original = try Registration(vault)
    let newHash = try checkProgram(code(at: candidate), id: agentID)
    let old = "cdhash:" + original.hash, new = "cdhash:" + newHash
    let staging = try tempDirectory(in: instance.directory)
    defer { try? fm.removeItem(at: staging) }
    // Use the exact checked bytes for continuity and for replacement.
    let next = staging.appendingPathComponent("RawDeskKeyAgent")
    try writeFile(Data(contentsOf: candidate), to: next, replace: false, mode: 0o755)
    try check(try checkProgram(code(at: next), id: agentID) == newHash, "Candidate changed")
    for key in original.keys.values {
        try SigningPolicy(key: key).validate()
        let ids = try Partition(key).identifiers
        try check(ids.contains(old) && ids.allSatisfy { $0.hasPrefix("cdhash:") && validHex(String($0.dropFirst(7)), count: 40) },
                  "Partition does not contain the registered agent")
    }
    try withPassword(interactiveOnly: instance.id == "prod") { password in
        for use in Use.allCases {
            guard let key = original.keys[use] else { continue }
            maintenanceStage("authorize \(use.rawValue) partition")
            let acl = try Partition(key)
            let authorized = acl.identifiers.contains(new) ? acl.identifiers : acl.identifiers + [new]
            try acl.replace(with: authorized, on: key, password: password)
            print("Authorized \(use.rawValue) \(try Partition(key).identifiers)")
            fflush(stdout)
        }
        maintenanceStage("verify candidate with original keys")
        _ = try run(next, ["continuity", staging.path])
        let buildPoint = try Data(contentsOf: staging.appendingPathComponent("build-public-key.x963"))
        try original.checkBuildPoint(buildPoint)
        let record = try Data(contentsOf: staging.appendingPathComponent("key-agent.cdhash"))
        try check(try Records.readHash(record, instance: instance, cert: original.cert) == newHash, "Candidate continuity mismatch")
        maintenanceStage("publish replacement CDHash and stop old service")
        try vault.replaceCDHash(record)
        try unload(instance)
        try instance.replaceFixedAgent(with: next, hash: newHash)
        try writeFile(record, to: instance.directory.appendingPathComponent("key-agent.cdhash"), replace: true)
        let installed = try Registration(vault)
        try check(installed.install == original.install, "Original installation changed")
        try installed.publish(instance, buildPoint: buildPoint)
        maintenanceStage("activate replacement service")
        try activate(instance, plist: plist, replacing: true)
        for (name, id) in [("owner-check", desktopID), ("build-check", updaterID)] {
            let client = staging.appendingPathComponent(name)
            _ = try checkProgram(code(at: client), id: id, fingerprint: fingerprint(original.cert))
            maintenanceStage("XPC \(name) version handshake")
            _ = try run(client, ["version"])
        }
        // A failed or interrupted handshake leaves the old authorization in place.
        for use in Use.allCases {
            guard let key = original.keys[use] else { continue }
            maintenanceStage("retire old \(use.rawValue) partition")
            let acl = try Partition(key)
            if acl.identifiers != [new] { try acl.replace(with: [new], on: key, password: password) }
            print("Retired previous \(use.rawValue) partition \(try Partition(key).identifiers)")
            fflush(stdout)
        }
    }
}
