import Darwin
import Foundation
import KeyAgentIPC
import SQLite3

func matches(_ value: String, _ pattern: String) -> Bool {
    value.range(of: pattern, options: .regularExpression) != nil
}

func oid(_ value: String) throws -> String {
    try require(matches(value, #"\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z"#), "Expected a full Git object ID")
    return value
}

func repositorySlug(_ value: String) throws -> String {
    try require(matches(value, #"\A[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\z"#) &&
                !value.hasSuffix(".git") && !value.hasSuffix("/.") && !value.hasSuffix("/.."),
                "Expected lowercase owner/repo without a .git suffix")
    return value
}

func targetBranch(_ target: Object) throws -> String {
    let name = try string(target, "targetBranch")
    try require(!name.hasPrefix("refs/") && !name.hasPrefix("/"), "Expected a short target branch name")
    return name
}

func same(_ left: Any?, _ right: Any?) throws -> Bool {
    guard let left, let right else { return false }
    return try canonical(left) == canonical(right)
}

// Read the writer's committed rows at one SQLite read cut. The caller supplies an ID,
// never the live database path, a SQL statement or the bytes to sign.
final class WorldFacts {
    private var db: OpaquePointer?
    init(_ url: URL, immutable: Bool = false) throws {
        let path = immutable ? url.absoluteString + "?immutable=1" : url.path
        let status = sqlite3_open_v2(path, &db, SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, nil)
        guard status == SQLITE_OK else {
            sqlite3_close(db)
            db = nil
            throw Failure("Open world database read-only: \(status)")
        }
        guard sqlite3_exec(db, "BEGIN", nil, nil, nil) == SQLITE_OK else { throw Failure("Start world read transaction") }
    }
    deinit { sqlite3_close(db) }

    private func read(_ sql: String, _ args: [String]) throws -> Object {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else {
            throw Failure("Prepare world evidence: " + String(cString: sqlite3_errmsg(db)))
        }
        defer { sqlite3_finalize(statement) }
        for (i, value) in args.enumerated() {
            guard sqlite3_bind_text(statement, Int32(i + 1), value, Int32(value.utf8.count), unsafeBitCast(-1, to: sqlite3_destructor_type.self)) == SQLITE_OK
            else { throw Failure("Bind world evidence ID") }
        }
        guard sqlite3_step(statement) == SQLITE_ROW, let bytes = sqlite3_column_text(statement, 0) else {
            throw Failure("Missing world evidence " + args.joined(separator: "/"))
        }
        let result = try parse(Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, 0))))
        try require(sqlite3_step(statement) == SQLITE_DONE, "Ambiguous world evidence")
        return result
    }

    func state() throws -> Object {
        try read("SELECT json_object('deviceId',device_id,'instanceId',instance_id,'worldId',world_id,'S',commit_sequence) FROM world_state", [])
    }
    func row(_ domain: String, _ id: String) throws -> Object {
        try read("SELECT value_json FROM current_rows WHERE domain=? AND id=?", [domain, id])
    }
    func publishedBaseline(_ id: String) throws -> Object? {
        let result = try read("SELECT json_object('baseline',json((SELECT value_json FROM current_rows WHERE domain='runtime.baseline' AND id=?)))", [id])
        return result["baseline"] as? Object
    }
    func ticket(_ id: String, world: String, instance: String, repository: String, state: Object) throws -> Object {
        let ticket = try read("SELECT value_json FROM current_rows WHERE domain='runtime.updateTicket' AND json_extract(value_json,'$.updateId')=?", [id])
        let address = try object(ticket["world"])
        try require(try string(address, "instanceId") == instance && string(address, "worldId") == world &&
                    address.allSatisfy { state[$0.key] as? String == $0.value as? String } &&
                    string(address, "deviceId") == string(state, "deviceId"), "World address mismatch")
        let use = try object(ticket["consumption"]), receipt = try object(ticket["mergeReceipt"])
        let actionID = try string(use, "actionId"), consumptionID = try string(use, "consumptionId")
        let approvalID = try string(use, "approvalId"), decisionID = try string(use, "decisionId")
        let action = try row("approvals.action", actionID), binding = try object(action["binding"])
        let decision = try row("approvals.decision", decisionID), owner = try row("owner.decision", decisionID)
        let approval = try row("approvals.approval", approvalID)
        let target = try object(ticket["target"]), pr = try object(target["pullRequest"])
        _ = try targetBranch(target)
        let approved: Object = ["method": "approvals.approve", "target": address,
            "expectedVersion": try integer(owner, "targetVersion"),
            "params": ["approvalId": approvalID, "actionId": actionID, "bindingDigest": try string(action, "bindingDigest")]]
        try require(try string(binding, "actionId") == actionID && same(binding["target"], target) &&
                    string(action, "bindingDigest") == digest(canonical(binding)) &&
                    string(ticket, "bindingDigest") == string(action, "bindingDigest") &&
                    string(target, "kind") == "pullRequestMerge" && string(pr, "repository") == repository,
                    "Update disagrees with the bound merge action")
        try require(try same(row("approvals.consumption", consumptionID), use) &&
                    string(approval, "state") == "approved" && string(approval, "actionId") == actionID &&
                    string(decision, "outcome") == "approved" && string(decision, "actionId") == actionID &&
                    string(decision, "approvalId") == approvalID && string(owner, "targetId") == approvalID &&
                    string(owner, "operation") == "approvals.approve" && string(owner, "decisionId") == decisionID &&
                    string(owner, "operationDigest") == digest(canonical(approved)) &&
                    integer(use, "consumedAtMs") < integer(binding, "expiresAtMs"),
                    "Missing original owner decision or consumption")
        try require(try same(row("approvals.result", actionID), receipt) && string(receipt, "state") == "confirmed" &&
                    string(receipt, "consumptionId") == consumptionID && string(receipt, "actionId") == actionID,
                    "Missing confirmed merge receipt")
        _ = try string(receipt, "evidenceRef")
        _ = try oid(string(receipt, "resultCommit"))
        return ticket
    }
}

// The PR endpoint reports the actual result for this PR even after the branch advances.
func mergeSource(ticket: Object, remote: Object) throws -> String {
    let target = try object(ticket["target"]), pr = try object(target["pullRequest"])
    let base = try object(remote["base"]), head = try object(remote["head"])
    let result = try oid(string(object(ticket["mergeReceipt"]), "resultCommit"))
    try require(try remote["merged"] as? Bool == true && integer(remote, "number", minimum: 1) == integer(pr, "number", minimum: 1) &&
                string(object(base["repo"]), "full_name").lowercased() == string(pr, "repository") &&
                string(base, "ref").utf8.elementsEqual(targetBranch(target).utf8) && string(head, "sha") == string(target, "headSha") &&
                string(remote, "merge_commit_sha") == result, "Remote PR does not confirm the consumed merge")
    return result
}

func checkedDatabaseDigest(_ directory: URL, manifest: Object) throws -> String {
    let db = directory.appendingPathComponent("world.sqlite")
    try require(try resolvedPath(directory) == directory.path, "Baseline directory is redirected")
    try require(try kind(db) == .typeRegular, "Snapshot database is not a regular file")
    let hash = try fileDigest(db)
    try require(try hash == string(manifest, "databaseDigest"), "Snapshot database digest mismatch")
    return hash
}

func checkedBaseline(_ input: Object, directory: URL, live: Object, ticket: Object) throws -> Object {
    let dbHash = try checkedDatabaseDigest(directory, manifest: input)
    let snapshot = try WorldFacts(directory.appendingPathComponent("world.sqlite"), immutable: true)
    let address = try object(ticket["world"]), state = try snapshot.state()
    let id = try string(ticket, "updateId"), cut = try integer(state, "S")
    let consumption = try object(ticket["consumption"])
    try require(try address.allSatisfy { state[$0.key] as? String == $0.value as? String } &&
                cut <= integer(live, "S") && string(input, "updateId") == id &&
                integer(input, "commitSequence") == cut &&
                same(snapshot.row("runtime.updateTicket", string(consumption, "consumptionId")), ticket),
                "Snapshot world or commit sequence mismatch")
    guard let refs = input["references"] as? [Object] else { throw Failure("Missing snapshot reference list") }
    var checked = [Object](), seen = Set<Data>()
    let files = directory.appendingPathComponent("files")
    for ref in refs {
        let category = try string(ref, "kind"), name = try string(ref, "ref"), hash = try string(ref, "digest")
        let parts = name.components(separatedBy: "/")
        try require(try ["asset", "segment", "configuration"].contains(category) && matches(hash, #"\A[0-9a-f]{64}\z"#) &&
                    parts.count > 1 && parts[0] == "files" && !name.contains("\\") && !name.contains("\0") &&
                    parts.allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." } &&
                    seen.insert(canonical([category, name])).inserted, "Invalid or duplicate snapshot reference")
        let bytes = URL(fileURLWithPath: try resolvedPath(directory.appendingPathComponent(name)))
        try require(try bytes.path.hasPrefix(files.path + "/") && kind(bytes) == .typeRegular && fileDigest(bytes) == hash,
                    "Snapshot reference digest mismatch: \(name)")
        checked.append(["kind": category, "ref": name, "digest": hash])
    }
    let entries = fm.fileExists(atPath: files.path) ? try payload(files, excludingRootFile: nil) : []
    let names = try entries.filter { try kind($0) != .typeDirectory }.map { String($0.path.dropFirst(directory.path.count + 1)) }
    try require(Set(names) == Set(try checked.map { try string($0, "ref") }), "Snapshot files and reference inventory differ")
    let manifest: Object = ["updateId": id, "commitSequence": cut, "databaseDigest": dbHash, "references": checked]
    try require(try same(manifest, input), "Unexpected baseline manifest fields")
    return manifest
}

struct Toolchain {
    static let systemTemp = URL(fileURLWithPath: "/tmp", isDirectory: true)
    let env: [String: String]
    let scratch: URL
    var checkout: URL { scratch.appendingPathComponent("source", isDirectory: true) }

    init(path: String, home: String, instanceID: String, firstInstallScratch: URL?) throws {
        let directories = path.components(separatedBy: ":")
        try require(directories.allSatisfy { $0.hasPrefix("/") }, "Build tools require absolute PATH entries")
        let physicalTemp = try resolvedPath(Self.systemTemp)
        let templatePath: String
        if let firstInstallScratch {
            guard mkdir(firstInstallScratch.path, 0o700) == 0 else {
                throw Failure("Create first-install scratch: " + String(cString: strerror(errno)))
            }
            // A child of an interrupted build may still have its old paths.
            // Give each retry a distinct checkout and TMPDIR within this directory.
            templatePath = "\(firstInstallScratch.path)/work.XXXXXX"
        } else {
            let tag = digest(Data(instanceID.utf8)).prefix(12)
            templatePath = "\(physicalTemp)/rd-b-\(tag).XXXXXX"
        }
        var template = Array(templatePath.utf8CString)
        guard mkdtemp(&template) != nil else { throw Failure("Create build scratch: " + String(cString: strerror(errno))) }
        scratch = URL(fileURLWithPath: String(cString: template), isDirectory: true)
        // Verify package output through its physical path and give tools the usual macOS /tmp alias.
        let temp = Self.systemTemp.path + scratch.path.dropFirst(physicalTemp.count)
        env = ["PATH": path, "HOME": home, "TMPDIR": temp, "LC_ALL": "C", "GIT_TERMINAL_PROMPT": "0",
               "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1", "GH_PROMPT_DISABLED": "1"]
    }

    func executable(_ name: String) throws -> URL {
        if name.hasPrefix("/") { return URL(fileURLWithPath: name) }
        for directory in env["PATH"]!.split(separator: ":") {
            let path = URL(fileURLWithPath: String(directory)).appendingPathComponent(name)
            if fm.isExecutableFile(atPath: path.path) { return path }
        }
        throw Failure("Missing build tool \(name)")
    }

    @discardableResult
    func run(_ name: String, _ args: [String], at cwd: URL, capture: Bool = false) throws -> String {
        let child = Process()
        child.executableURL = try executable(name)
        child.arguments = args
        child.currentDirectoryURL = cwd
        child.environment = env
        child.standardInput = FileHandle.nullDevice
        let output = Pipe()
        if capture { child.standardOutput = output }
        else { child.standardOutput = FileHandle.standardError }
        child.standardError = FileHandle.standardError
        try child.run()
        let bytes = capture ? output.fileHandleForReading.readDataToEndOfFile() : Data()
        child.waitUntilExit()
        try require(child.terminationReason == .exit && child.terminationStatus == 0,
                    "\(name) \(args.first ?? "") failed (\(child.terminationStatus))")
        return String(decoding: bytes, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    func checkout(_ repository: String, commit: String, at directory: URL) throws -> String {
        try run("/usr/bin/git", ["init", "--quiet", "--template=", "."], at: directory)
        let helper = try executable("gh").path.replacingOccurrences(of: "'", with: "'\\''")
        // Fetch with the build toolchain. System Git verifies the detached objects below.
        try run("git", ["-c", "credential.helper=!" + "'" + helper + "' auth git-credential",
                        "fetch", "--quiet", "--no-tags", "https://github.com/" + repository + ".git", try oid(commit)], at: directory)
        return try detach(commit, at: directory)
    }

    func detach(_ commit: String, at directory: URL) throws -> String {
        try run("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", try oid(commit)], at: directory)
        try require(try run("/usr/bin/git", ["rev-parse", "HEAD"], at: directory, capture: true) == commit &&
                    run("/usr/bin/git", ["status", "--porcelain", "--untracked-files=all"], at: directory, capture: true).isEmpty,
                    "Checkout is not the clean merged commit")
        return try oid(run("/usr/bin/git", ["rev-parse", "HEAD^{tree}"], at: directory, capture: true))
    }
}

struct Instance {
    let id: String
    let home: String
    let root: URL
    var versions: URL { root.appendingPathComponent("versions", isDirectory: true) }
    var staged: URL { versions.appendingPathComponent(".RawDeskUpdater-staging", isDirectory: true) }
    var bootstrap: URL { root.appendingPathComponent("bootstrap/bin/RawDeskUpdater") }
    var current: URL { root.appendingPathComponent("current") }

    init(_ id: String) throws {
        #if RAWDESK_EMBEDDED_INSTANCE
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        try require(id == RawDeskInstance.id && rd_key_root(id, RawDeskInstance.root, &resolved) == 0 &&
                    String(cString: resolved) == RawDeskInstance.root, "INSTANCE_MISMATCH")
        guard let account = getpwuid(getuid()) else { throw Failure("Missing local user") }
        self.id = id
        home = String(cString: account.pointee.pw_dir)
        root = URL(fileURLWithPath: RawDeskInstance.root, isDirectory: true)
        #else
        throw Failure("Updater has no embedded instance")
        #endif
    }

    func file(_ relative: String) throws -> URL {
        let path = root.appendingPathComponent(relative)
        try require(rd_key_inside(root.path, path.path) != 0, "Path leaves the registered instance: \(relative)")
        return path
    }

    func facts(_ world: String) throws -> WorldFacts {
        let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")
        let name = world.addingPercentEncoding(withAllowedCharacters: allowed)!
        return try WorldFacts(file("worlds/world-" + name + "/world.sqlite"))
    }

    func builds(in directory: URL? = nil) throws -> [URL] {
        try fm.contentsOfDirectory(at: directory ?? versions, includingPropertiesForKeys: [.creationDateKey], options: .skipsHiddenFiles)
            .filter { fm.fileExists(atPath: $0.appendingPathComponent(manifestFile).path) }
            .sorted { (try $0.resourceValues(forKeys: [.creationDateKey]).creationDate ?? .distantPast) >
                      (try $1.resourceValues(forKeys: [.creationDateKey]).creationDate ?? .distantPast) }
    }
}

func createDirectory(_ url: URL) throws {
    try fm.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
}

// Native projections of Task-26's baselinePaths and runtimeBuildId.
func baselineDirectory(_ root: URL, _ updateId: String) -> URL {
    root.appendingPathComponent("baselines/" + digest(Data(updateId.utf8)), isDirectory: true)
}

func runtimeBuildId(_ ref: Object) throws -> String {
    try string(ref, "buildId") + "-" + string(ref, "artifactDigest")
}

func publishedEnvelope(_ directory: URL) throws -> Object {
    let file = directory.appendingPathComponent(manifestFile)
    try require(try kind(directory) == .typeDirectory && resolvedPath(directory) == directory.path &&
                kind(file) == .typeRegular, "Invalid published build directory or manifest")
    return try parse(Data(contentsOf: file))
}

func publish(_ version: URL, in versions: URL, envelope: Object, installation: Installation, fingerprint: String,
             target: PackageTarget? = nil, renameVersion: (URL, URL) throws -> Void = renamePublishedVersion,
             sealPath: (URL) throws -> Void = seal) throws {
    let verified = try verifyArtifact(version, envelope, installation: installation, fingerprint: fingerprint, target: target)
    let ref = try object(verified["build"])
    let destination = versions.appendingPathComponent(try runtimeBuildId(ref))
    if let target, fm.fileExists(atPath: destination.path) {
        let stored = try publishedEnvelope(destination)
        let prior = try verifyArtifact(destination, stored, installation: installation, fingerprint: fingerprint, target: target)
        try require(try same(verified, prior), "Conflicting published target package")
        try sealPath(destination)
        return
    }
    try canonical(envelope).write(to: version.appendingPathComponent(manifestFile), options: .withoutOverwriting)
    for file in try payload(version).reversed() + [version.appendingPathComponent(manifestFile)] { try sealPath(file) }
    // macOS 26.3 refuses to rename a read-only directory even among siblings
    // (EACCES), so the top directory is sealed only after it has its final name.
    try renameVersion(version, destination)
    try sealPath(destination)
}

func renamePublishedVersion(_ version: URL, _ destination: URL) throws {
    guard renamex_np(version.path, destination.path, UInt32(RENAME_EXCL)) == 0 else {
        throw Failure("Publish version: " + String(cString: strerror(errno)))
    }
}

func seal(_ file: URL) throws {
    let attrs = try fm.attributesOfItem(atPath: file.path)
    if attrs[.type] as? FileAttributeType == .typeSymbolicLink { return }
    let perm = (attrs[.posixPermissions] as! NSNumber).intValue
    try fm.setAttributes([.posixPermissions: (perm & 0o111) | 0o444], ofItemAtPath: file.path)
}

// Checkouts and partially sealed versions can contain read-only directories.
func discardBuildDirectory(_ directory: URL) throws {
    guard fm.fileExists(atPath: directory.path) else { return }
    do { try fm.removeItem(at: directory); return } catch { /* Restore directory permissions below. */ }
    func makeRemovable(_ url: URL) throws {
        guard try kind(url) == .typeDirectory else { return }
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
        for child in try fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) {
            try makeRemovable(child)
        }
    }
    try makeRemovable(directory)
    try fm.removeItem(at: directory)
}

// The native producer is a module from the approved checkout implementing the
// components(target) part of NativeInstallPort. The Node distribution is an
// offline input checked against the digest pinned in that same checkout.
struct PackageTarget {
    let platform, arch, nodeDistribution: String
    let world: String?

    init(_ args: ArraySlice<String>) throws {
        try require(args.count == 3 || args.count == 4, "Expected [WORLD] PLATFORM ARCH NODE_DISTRIBUTION")
        world = args.count == 4 ? args.first : nil
        let values = Array(args.suffix(3))
        platform = values[0]
        arch = values[1]
        nodeDistribution = values[2]
        try require(["win32", "linux"].contains(platform) && ["x64", "arm64"].contains(arch) &&
                    nodeDistribution.hasPrefix("/"), "Invalid target build inputs")
    }
}

func firstInstallCompatibility(target: PackageTarget?, instanceRoot: URL, hasVersions: Bool) throws -> [String] {
    if let target {
        try require(target.world == nil, "World build requires its update ticket")
        return ["test:compat", "--fixtures"]
    }
    try require(!hasVersions, "First install already has a version")
    return ["test:compat", "--instance-root", instanceRoot.path, "--first-install"]
}

func stagePackage(instanceID: String, instanceRoot: URL, target: PackageTarget?, checkout: URL, staged: URL,
                  compatibility: (Object) throws -> [String], run: (String, [String], URL, Bool) throws -> String) throws -> Int {
    _ = try run("pnpm", ["install", "--frozen-lockfile"], checkout, false)
    if let target {
        _ = try run("node", ["scripts/package-target.mjs", target.platform, target.arch, target.nodeDistribution], checkout, false)
    } else {
        _ = try run("cargo", ["build", "--release", "--locked", "--manifest-path", "apps/tree-proxy/Cargo.toml"], checkout, false)
        _ = try run("pnpm", ["build"], checkout, false)
        _ = try run("node", ["scripts/package-macos.mjs", instanceID, instanceRoot.path], checkout, false)
    }
    let output = checkout.appendingPathComponent("target/version")
    try require(try kind(output) == .typeDirectory && resolvedPath(output) == output.path,
                "Package output is not a checkout directory")
    try fm.copyItem(at: output, to: staged)
    try require(!fm.fileExists(atPath: staged.appendingPathComponent(manifestFile).path), "Package already contains a manifest")
    let format = try parse(Data(contentsOf: staged.appendingPathComponent("runtime/compatibility.json")))
    let engineVersion = try integer(format, "engineVersion", minimum: 1)
    let args = try compatibility(format)
    // The candidate JS runs on the Mac's Node for the compatibility window.
    // The cross-compiled runtime itself is exercised on the target host.
    _ = try run("pnpm", target == nil ? args + ["--candidate", staged.path] : args, checkout, false)
    return engineVersion
}

func checkFirstSource(_ manifest: Object, repository: String, commit: String, tree: String, directory: URL) throws {
    let ref = try object(manifest["build"])
    try require(try manifest["update"] == nil && string(manifest, "sourceRepository") == repository &&
                string(manifest, "sourceCommit") == commit && string(manifest, "sourceTree") == tree &&
                string(ref, "buildId") == commit && runtimeBuildId(ref) == directory.lastPathComponent,
                "Conflicting first version")
}

func firstTargetPackage(in candidates: [URL], target: PackageTarget, installation: Installation, fingerprint: String,
                        sealPath: (URL) throws -> Void = seal) throws -> Object? {
    for directory in candidates {
        let stored = try publishedEnvelope(directory)
        guard let manifest = stored["manifest"] as? Object, manifest["update"] == nil,
              manifest["sourceCommit"] as? String == installation.commit else { continue }
        let verified = try verifyArtifact(directory, stored, installation: installation, fingerprint: fingerprint, target: target)
        try checkFirstSource(verified, repository: installation.repository, commit: installation.commit,
                             tree: installation.tree, directory: directory)
        try sealPath(directory)
        return ["directory": directory.path, "signed": stored]
    }
    return nil
}

func build(instance: Instance, program: ProgramIdentity, installation: Installation, ticket: Object?, baseline: Object?,
           snapshot: URL?, firstInstallScratch: URL? = nil, target: PackageTarget? = nil) throws -> Object {
    let repository = installation.repository
    let tools = try Toolchain(path: ProcessInfo.processInfo.environment["PATH"] ?? "", home: instance.home,
                              instanceID: instance.id, firstInstallScratch: firstInstallScratch)
    defer { try? discardBuildDirectory(firstInstallScratch ?? tools.scratch) }
    let checkout = tools.checkout
    try createDirectory(checkout)
    let versions = try target.map { try instance.file("packages/\($0.platform)-\($0.arch)") } ?? instance.versions
    if target != nil { try createDirectory(versions) }
    let staged = versions.appendingPathComponent(".RawDeskUpdater-staging", isDirectory: true)
    try discardBuildDirectory(staged)
    defer { try? discardBuildDirectory(staged) }
    var update: Object?
    var audit: Object = ["sourceRepository": repository]
    let commit: String
    let history = try instance.builds()
    var compat = ["test:compat", "--instance-root", instance.root.path]
    if let ticket, let baseline, let snapshot {
        let confirmedBaseline = try installation.verify(baseline)
        let updateID = try string(ticket, "updateId")
        try require(try string(confirmedBaseline, "updateId") == updateID, "Baseline belongs to a different update")
        let pr = try object(object(ticket["target"])["pullRequest"])
        let confirmed = try oid(string(object(ticket["mergeReceipt"]), "resultCommit"))
        update = ["updateId": updateID, "firstBaselineDigest": try string(object(baseline["proof"]), "manifestDigest")]
        audit["ticket"] = ticket
        let candidates = target == nil ? history : try instance.builds(in: versions)
        for old in candidates {
            guard let stored = try? publishedEnvelope(old),
                  let manifest = stored["manifest"] as? Object, let prior = manifest["update"] as? Object,
                  prior["updateId"] as? String == updateID else { continue }
            _ = try verifyArtifact(old, stored, installation: installation, fingerprint: program.fingerprint, target: target)
            try require(try old.lastPathComponent == runtimeBuildId(object(manifest["build"])) && same(prior, update) &&
                        string(manifest, "sourceRepository") == repository && string(manifest, "sourceCommit") == confirmed &&
                        string(object(manifest["build"]), "buildId") == confirmed,
                        "Conflicting candidate for update")
            if target != nil { try seal(old) }
            return target == nil ? stored : ["directory": old.path, "signed": stored]
        }
        let number = try integer(pr, "number", minimum: 1)
        let result = try tools.run("gh", ["api", "--hostname", "github.com", "repos/\(repository)/pulls/\(number)"], at: checkout, capture: true)
        commit = try mergeSource(ticket: ticket, remote: parse(Data(result.utf8)))
        _ = try checkedDatabaseDigest(snapshot, manifest: confirmedBaseline)
        compat += ["--database-copy", snapshot.appendingPathComponent("world.sqlite").path]
    } else {
        commit = installation.commit
        compat = try firstInstallCompatibility(target: target, instanceRoot: instance.root, hasVersions: !history.isEmpty)
        if let target, let package = try firstTargetPackage(in: instance.builds(in: versions), target: target,
                                                            installation: installation, fingerprint: program.fingerprint) {
            return package
        }
    }
    try require(try tools.run("node", ["-p", "process.versions.node.split('.')[0]"], at: checkout, capture: true) == "24",
                "Node 24 is required")
    let tree = try tools.checkout(repository, commit: commit, at: checkout)
    try require(ticket != nil || tree == installation.tree, "First-install source tree mismatch")
    let engineVersion = try stagePackage(instanceID: instance.id, instanceRoot: instance.root, target: target,
                                         checkout: checkout, staged: staged, compatibility: { format in
        if ticket != nil {
            let window = try integer(format, "defaultRollbackWindow", minimum: 1)
            let current = try resolvedPath(instance.current)
            try require(history.contains { $0.path == current }, "Missing current retained build")
            for old in history.filter({ $0.path != current }).prefix(window - 1) {
                compat += ["--retained", old.path]
            }
            compat += ["--window", String(window)]
        }
        return compat
    }, run: tools.run)
    try require(try tools.run("/usr/bin/git", ["rev-parse", "HEAD"], at: checkout, capture: true) == commit &&
                tools.run("/usr/bin/git", ["rev-parse", "HEAD^{tree}"], at: checkout, capture: true) == tree &&
                tools.run("/usr/bin/git", ["status", "--porcelain", "--untracked-files=no"], at: checkout, capture: true).isEmpty,
                "Build changed the checked-out source")
    if target == nil {
        let items = try signingPlan(staged)
        let plan: Object = ["directory": staged.path, "items": items.map(\.request)]
        _ = try instance.buildService("code", canonical(plan))
    }
    audit["sourceCommit"] = commit
    audit["sourceTree"] = tree
    try canonical(audit).write(to: staged.appendingPathComponent("build-audit.json"), options: .withoutOverwriting)
    #if arch(arm64)
    let arch = "arm64"
    #else
    let arch = "x64"
    #endif
    let manifest = try buildManifest(in: staged, platform: target?.platform ?? "darwin", arch: target?.arch ?? arch,
                                     repository: repository, commit: commit, tree: tree, engineVersion: engineVersion, update: update)
    let envelope = try instance.signed(manifest, installation: installation)
    try publish(staged, in: versions, envelope: envelope, installation: installation, fingerprint: program.fingerprint, target: target)
    if target != nil {
        let directory = versions.appendingPathComponent(try runtimeBuildId(object(manifest["build"])))
        return ["directory": directory.path, "signed": try parse(Data(contentsOf: directory.appendingPathComponent(manifestFile)))]
    }
    return envelope
}

// Keep the path ASCII and stable for each instance so a killed build can be
// cleaned up under the existing updater lock, even after it published a version.
func resetFirstInstallScratch(_ instance: Instance) throws -> URL {
    let tag = digest(Data(instance.root.path.utf8)).prefix(24)
    let temp = URL(fileURLWithPath: try resolvedPath(Toolchain.systemTemp), isDirectory: true)
    let scratch = temp.appendingPathComponent("rd-b-first-\(getuid())-\(tag)", isDirectory: true)
    var info = stat()
    if lstat(scratch.path, &info) == 0 {
        try require((info.st_mode & S_IFMT) == S_IFDIR && info.st_uid == getuid() && (info.st_mode & 0o777) == 0o700,
                    "Invalid first-install scratch directory")
        try discardBuildDirectory(scratch)
    } else if errno != ENOENT {
        throw Failure("Inspect first-install scratch: " + String(cString: strerror(errno)))
    }
    return scratch
}

func resumeFirstMacVersion(_ directory: URL, installation: Installation,
                           verify: (URL, Object) throws -> Object) throws -> Object {
    let envelope = try publishedEnvelope(directory)
    let first = try verify(directory, envelope)
    try checkFirstSource(first, repository: installation.repository, commit: installation.commit,
                         tree: installation.tree, directory: directory)
    try seal(directory)
    return envelope
}

// First selection is create-only. If interrupted between publishing, selecting and
// unlinking the bootstrap, finish those steps from the already signed first version.
func firstInstall(instance: Instance, program: ProgramIdentity, installation: Installation) throws -> Object {
    let scratch = try resetFirstInstallScratch(instance)
    let builds = try instance.builds()
    let envelope: Object
    if builds.isEmpty {
        try require((try? kind(instance.current)) == nil, "Instance already has a current version")
        envelope = try build(instance: instance, program: program, installation: installation,
                             ticket: nil, baseline: nil, snapshot: nil, firstInstallScratch: scratch)
    } else {
        try require(builds.count == 1, "Instance already has installed versions")
        envelope = try resumeFirstMacVersion(builds[0], installation: installation) { directory, envelope in
            try verifyArtifact(directory, envelope, installation: installation, fingerprint: program.fingerprint)
        }
        try discardBuildDirectory(instance.staged)
    }
    try finishFirstSelection(envelope, root: instance.root, current: instance.current, bootstrap: instance.bootstrap)
    return envelope
}

func finishFirstSelection(_ envelope: Object, root: URL, current: URL, bootstrap: URL) throws {
    let selected = try "versions/" + runtimeBuildId(object(object(envelope["manifest"])["build"]))
    if symlink(selected, current.path) != 0 {
        try require(try errno == EEXIST && kind(current) == .typeSymbolicLink &&
                    resolvedPath(current) == root.appendingPathComponent(selected).path,
                    "First version selection failed")
    }
    let directory = open(root.path, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
    guard directory >= 0 else { throw Failure("Open first version selection directory") }
    defer { close(directory) }
    try require(fsync(directory) == 0, "Persist first version selection")
    try fm.removeItem(at: bootstrap)
}

func execute(_ args: [String]) throws -> Object {
    guard args.count >= 2 else {
        throw Failure("RawDeskUpdater first-install INSTANCE owner/repo SHA | sign-baseline/build-candidate INSTANCE WORLD | package-target INSTANCE [WORLD] PLATFORM ARCH NODE_DISTRIBUTION | build-key-fingerprint INSTANCE")
    }
    let command = args[0], instance = try Instance(args[1])
    let first = command == "first-install" && args.count == 4
    let fingerprint = command == "build-key-fingerprint" && args.count == 2
    let target = command == "package-target" ? try PackageTarget(args.dropFirst(2)) : nil
    try require(first || fingerprint || target != nil || (["sign-baseline", "build-candidate"].contains(command) && args.count == 3), "Invalid updater invocation")
    let program = try ProgramIdentity()
    let installation = try program.registration(in: instance)
    if fingerprint {
        return ["publicKeyPath": try instance.file("build-public-key.x963").path, "fingerprint": installation.publicKeyRef]
    }
    _ = try instance.file("versions")
    if first {
        try require(try resolvedPath(program.path) == instance.bootstrap.path &&
                    args[2] == installation.repository && args[3] == installation.commit, "First-install registration or bootstrap mismatch")
        try createDirectory(instance.versions)
    }
    let lock = open(try instance.file("updater.lock").path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
    guard lock >= 0 else { throw Failure("Open instance update lock") }
    defer { close(lock) }
    try require(flock(lock, LOCK_EX) == 0, "Acquire instance update lock")
    if first { return try firstInstall(instance: instance, program: program, installation: installation) }
    if let target, target.world == nil {
        return try build(instance: instance, program: program, installation: installation, ticket: nil,
                         baseline: nil, snapshot: nil, target: target)
    }
    let input = try parse(FileHandle.standardInput.readDataToEndOfFile())
    let world = args[2]
    let request = command == "sign-baseline" ? input : try object(input["ticket"])
    let id = try string(request, "updateId")
    let snapshot = baselineDirectory(instance.root, id)
    let ticket: Object, state: Object, published: Object?
    do {
        let live = try instance.facts(world)
        state = try live.state()
        ticket = try live.ticket(id, world: world, instance: instance.id,
                                 repository: installation.repository, state: state)
        published = try live.publishedBaseline(id)
    }
    if command == "sign-baseline" {
        let verified = try checkedBaseline(input, directory: snapshot, live: state, ticket: ticket)
        if let published {
            try require(try same(installation.verify(published), verified),
                        "This update already has a different baseline")
            return published
        }
        return try instance.signed(verified, installation: installation)
    }
    try require(try same(request, ticket), "Submitted ticket differs from the registered update")
    let baseline = try object(input["baseline"])
    try require(try same(published, baseline), "Baseline is not the first publication")
    return try build(instance: instance, program: program, installation: installation, ticket: ticket,
                     baseline: baseline, snapshot: snapshot, target: target)
}

do {
    let result = try execute(Array(CommandLine.arguments.dropFirst()))
    FileHandle.standardOutput.write(try canonical(result) + Data([10]))
} catch {
    FileHandle.standardError.write(Data(("RawDeskUpdater: \(error)\n").utf8))
    exit(EXIT_FAILURE)
}
