import CryptoKit
import Darwin
import Foundation
import KeyAgentIPC
import Security

package typealias Object = [String: Any]
package struct Failure: Error, CustomStringConvertible {
    package let description: String
    package init(_ reason: String) { description = reason }
}
package func check(_ condition: Bool, _ reason: String) throws {
    if !condition { throw Failure(reason) }
}
package func checked(_ status: OSStatus, _ operation: String) throws {
    if status != errSecSuccess { throw Failure("\(operation) (\(status))") }
}
package func hex(_ bytes: some Sequence<UInt8>) -> String { bytes.map { String(format: "%02x", $0) }.joined() }
package func digest(_ data: Data) -> String { hex(SHA256.hash(data: data)) }
package func json(_ value: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes])
}
package func object(_ raw: Data) throws -> Object {
    guard let value = (try? JSONSerialization.jsonObject(with: raw)) as? Object else { throw Failure("INVALID_ARGUMENT") }
    return value
}
package func validHex(_ text: String, count: Int) -> Bool {
    text.utf8.count == count && text.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}
package let fm = FileManager.default
package struct Instance: Codable {
    package let id, root, backend, keychain, repository, commit, tree, bootstrapDigest: String
    package var directory: URL { URL(fileURLWithPath: root, isDirectory: true) }
    package var fixed: URL { directory.appendingPathComponent("bin/RawDeskKeyAgent") }
    package var bootstrap: URL { directory.appendingPathComponent("bootstrap/bin/RawDeskUpdater") }
    package var label: String { "com.rawdesk.keyagent." + digest(Data(id.utf8)) }
    package var plist: URL {
        let base = id == "prod" ? URL(fileURLWithPath: Self.home).appendingPathComponent("Library/LaunchAgents") : directory
        return base.appendingPathComponent(label + ".plist")
    }
    package static var home: String { String(cString: getpwuid(getuid()).pointee.pw_dir) }
    package init(id: String, root: String, backend: String, keychain: String, repository: String,
                 commit: String, tree: String, bootstrapDigest: String) throws {
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        try check(rd_key_paths(id, root, keychain, backend, &resolved) == 0, "INSTANCE_MISMATCH")
        self.id = id
        self.root = String(cString: resolved)
        self.keychain = id == "prod" ? Self.home + "/Library/Keychains/login.keychain-db" :
            self.root + "/Library/Keychains/test.keychain-db"
        self.backend = backend
        self.repository = repository
        self.commit = commit
        self.tree = tree
        self.bootstrapDigest = bootstrapDigest
    }
    package func configDigest() throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return try digest(encoder.encode(self))
    }
    package func validate() throws {
        var resolved = [CChar](repeating: 0, count: Int(PATH_MAX))
        let expectedChain = id == "prod" ? Self.home + "/Library/Keychains/login.keychain-db" :
            root + "/Library/Keychains/test.keychain-db"
        try check(![id, root, keychain, backend].contains { $0.utf8.contains(0) } && keychain == expectedChain &&
                  rd_key_paths(id, root, keychain, backend, &resolved) == 0 && String(cString: resolved) == root,
                  "INSTANCE_MISMATCH")
        try check(repository.range(of: #"\A[a-z0-9][a-z0-9-]*/[a-z0-9_.-]+\z"#, options: .regularExpression) != nil &&
                  !repository.hasSuffix(".git") && ![".", ".."].contains(repository.components(separatedBy: "/").last),
                  "Invalid repository")
        try check([40, 64].contains(commit.utf8.count) && validHex(commit, count: commit.utf8.count) &&
                  validHex(tree, count: commit.utf8.count) && validHex(bootstrapDigest, count: 64), "Invalid source or bootstrap digest")
        let local = ["bin/RawDeskKeyAgent", "bootstrap/bin/RawDeskUpdater", "updater-installation.json",
                     "key-agent.cdhash", "build-public-key.x963", "owner-control.json", "device-key.sha256"]
        for path in local {
            try check(rd_key_inside(root, directory.appendingPathComponent(path).path) != 0, "INSTANCE_MISMATCH")
        }
    }
}
package func mkdir(_ url: URL) throws {
    try fm.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
}
package func exists(_ url: URL) -> Bool {
    var st = stat()
    return lstat(url.path, &st) == 0
}
package func withInstallationLock<T>(_ instance: Instance, nonblocking: Bool = false, inherited: FileHandle? = nil,
                                     _ body: (FileHandle) throws -> T) throws -> T {
    try mkdir(instance.directory)
    let fd = open(instance.directory.appendingPathComponent("key-install.lock").path, O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw Failure("Open lock: \(errno)") }
    defer { close(fd) }
    var lock = FileHandle(fileDescriptor: fd, closeOnDealloc: false)
    if let inherited {
        var actual = stat(), expected = stat()
        if fstat(inherited.fileDescriptor, &actual) == 0 && fstat(fd, &expected) == 0 &&
            actual.st_dev == expected.st_dev && actual.st_ino == expected.st_ino {
            // dup/exec preserves this open file description and its flock even
            // if the installer exits before its key agent finishes publishing.
            lock = inherited
        }
    }
    guard flock(lock.fileDescriptor, LOCK_EX | (nonblocking ? LOCK_NB : 0)) == 0 else {
        if errno == EWOULDBLOCK { throw Failure("Installation or maintenance in progress") }
        throw Failure("Lock instance: \(errno)")
    }
    return try body(lock)
}
package func tempDirectory(in parent: URL) throws -> URL {
    var template = Array(parent.appendingPathComponent(".key-agent.XXXXXXXX").path.utf8CString)
    guard mkdtemp(&template) != nil else { throw Failure("Create private directory: \(errno)") }
    return URL(fileURLWithPath: String(cString: template), isDirectory: true)
}
package func writeFile(_ data: Data, to url: URL, replace: Bool, mode: mode_t = 0o600) throws {
    let parent = url.deletingLastPathComponent()
    try mkdir(parent)
    var template = Array(parent.appendingPathComponent(".key-agent.XXXXXXXX").path.utf8CString)
    let fd = mkstemp(&template)
    guard fd >= 0 else { throw Failure("Create temporary file: \(errno)") }
    let tmp = String(cString: template)
    defer { close(fd); unlink(tmp) }
    try data.withUnsafeBytes { buffer in
        var offset = 0
        while offset < buffer.count {
            let n = write(fd, buffer.baseAddress! + offset, buffer.count - offset)
            guard n > 0 else { throw Failure("Write \(url.lastPathComponent): \(errno)") }
            offset += n
        }
    }
    try check(fchmod(fd, mode) == 0 && fsync(fd) == 0, "Sync \(url.lastPathComponent): \(errno)")
    try check(renamex_np(tmp, url.path, replace ? 0 : UInt32(RENAME_EXCL)) == 0, "Publish \(url.lastPathComponent): \(errno)")
    let dir = open(parent.path, O_DIRECTORY | O_RDONLY)
    guard dir >= 0 else { throw Failure("Open directory: \(errno)") }
    defer { close(dir) }
    try check(fsync(dir) == 0, "Sync directory: \(errno)")
}
package func maintenanceStage(_ message: @autoclosure () -> String) {
    #if RAWDESK_PROOF_TRACE
    FileHandle.standardError.write(Data("[maintenance] \(message())\n".utf8))
    #endif
}
package func run(_ executable: URL, _ args: [String], standardInput: FileHandle = .nullDevice, standardOutput: Pipe? = nil,
                 allowed: Set<Int32> = [0]) throws -> Int32 {
    let p = Process()
    p.executableURL = executable
    p.arguments = args
    p.standardInput = standardInput
    if let standardOutput { p.standardOutput = standardOutput }
    try p.run()
    p.waitUntilExit()
    let status = p.terminationStatus
    try check(allowed.contains(status), "\(executable.lastPathComponent) exited \(status)")
    return status
}
