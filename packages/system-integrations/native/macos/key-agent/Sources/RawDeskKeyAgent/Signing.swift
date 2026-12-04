import Darwin
import Foundation
import KeyAgentSupport
import Security

struct CodeSigner {
    typealias Create = @convention(c) (CFDictionary, UInt32, UnsafeMutablePointer<Unmanaged<CFTypeRef>?>) -> OSStatus
    typealias Add = @convention(c) (CFTypeRef, SecStaticCode, UInt32) -> OSStatus
    let identity: SecIdentity
    let leaf: String
    let create: Create, add: Add
    init(_ vault: Vault, cert: SecCertificate) throws {
        var found: SecIdentity?
        try checked(SecIdentityCreateWithCertificate(vault.chain, cert, &found), "Resolve instance code-signing identity")
        guard let identity = found else { throw Failure("Missing instance code-signing identity") }
        var key: SecKey?
        try checked(SecIdentityCopyPrivateKey(identity, &key), "Read instance identity key reference")
        guard let key else { throw Failure("Missing instance identity key") }
        // Independently resolved SecKey wrappers must identify the same stored row.
        func itemReference(_ key: SecKey) throws -> Data {
            var reference: CFData?
            try checked(SecKeychainItemCreatePersistentReference(unsafeBitCast(key, to: SecKeychainItem.self), &reference),
                        "Read stored code key identifier")
            guard let reference else { throw Failure("Missing stored code key identifier") }
            return reference as Data
        }
        try check(try itemReference(key) == itemReference(vault.requireKey(.code)), "Certificate and instance code key do not match")
        try self.init(identity: identity, certificate: cert)
    }
    init(identity: SecIdentity, certificate: SecCertificate) throws {
        var actual: SecCertificate?
        try checked(SecIdentityCopyCertificate(identity, &actual), "Read identity certificate")
        try check(actual.map { SecCertificateCopyData($0) as Data } == SecCertificateCopyData(certificate) as Data,
                  "Code-signing identity has another certificate")
        self.identity = identity
        leaf = fingerprint(certificate)
        let handle = UnsafeMutableRawPointer(bitPattern: -2)
        guard let a = dlsym(handle, "SecCodeSignerCreate"), let b = dlsym(handle, "SecCodeSignerAddSignature") else {
            throw Failure("Native code signing unavailable")
        }
        create = unsafeBitCast(a, to: Create.self)
        add = unsafeBitCast(b, to: Add.self)
    }
    func sign(_ target: URL, id: String, entitlements: Object = [:]) throws {
        try check(id.range(of: #"\A[A-Za-z0-9_.-]+\z"#, options: .regularExpression) != nil, "Invalid signing identifier")
        let forbidden = ["com.apple.security.get-task-allow", "com.apple.security.cs.allow-dyld-environment-variables"]
        try check(forbidden.allSatisfy { entitlements[$0] == nil } && (id != updaterID || entitlements.isEmpty), "Invalid entitlements for \(id)")
        var parameters: Object = ["signer": identity, "identifier": id, "flags": SecCodeSignatureFlags.runtime.rawValue,
                                  "requirements": "designated => identifier \"\(id)\" and certificate leaf = H\"\(leaf)\""]
        if !entitlements.isEmpty {
            let plist = try PropertyListSerialization.data(fromPropertyList: entitlements, format: .xml, options: 0)
            var header: [UInt32] = [UInt32(0xfade7171).bigEndian, UInt32(8 + plist.count).bigEndian]
            parameters["entitlements"] = header.withUnsafeMutableBytes { Data($0) } + plist
        }
        var signer: Unmanaged<CFTypeRef>?
        try checked(create(parameters as CFDictionary, 0, &signer), "Create code signer for \(id)")
        try checked(add(signer!.takeRetainedValue(), try code(at: target), 0), "Sign \(target.lastPathComponent)")
        _ = try checkProgram(code(at: target), id: id, fingerprint: leaf, entitlements: entitlements)
    }

    func signMaintenanceClients(from source: SecStaticCode, hash: String, instance: Instance, output: URL) throws {
        let temporary = try tempDirectory(in: instance.directory)
        defer { try? fm.removeItem(at: temporary) }
        var path: CFURL?
        try checked(SecCodeCopyPath(source, [], &path), "Locate maintenance executable")
        guard let path else { throw Failure("Missing maintenance executable") }
        let bytes = try Data(contentsOf: path as URL)
        for (name, role) in [("owner-check", desktopID), ("build-check", updaterID)] {
            let copy = temporary.appendingPathComponent(name)
            try writeFile(bytes, to: copy, replace: false, mode: 0o755)
            try check(try checkProgram(code(at: copy), id: agentID) == hash, "Maintenance probe source changed")
            try sign(copy, id: role)
            try writeFile(Data(contentsOf: copy), to: output.appendingPathComponent(name), replace: false, mode: 0o755)
        }
    }
}
private func absolute(_ url: URL) throws -> String {
    guard let resolved = realpath(url.path, nil) else { throw Failure("Path unavailable: \(url.path)") }
    defer { free(resolved) }
    return String(cString: resolved)
}
private func sameObject(_ fd: Int32, _ parent: Int32, _ name: String) -> Bool {
    var original = stat(), actual = stat()
    return fstat(fd, &original) == 0 && fstatat(parent, name, &actual, AT_SYMLINK_NOFOLLOW) == 0 &&
        original.st_dev == actual.st_dev && original.st_ino == actual.st_ino
}
// Anchor traversal at the compiled root. Each descriptor survives a rename,
// and no intermediate symlink can redirect the next openat outside the tree.
private func openParent(root: URL, components: [Substring]) throws -> Int32 {
    var parent = open(root.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
    guard parent >= 0 else { throw Failure("Open instance root") }
    for part in components {
        let next = openat(parent, String(part), O_DIRECTORY | O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        close(parent)
        guard next >= 0 else { throw Failure("Open staging directory component") }
        parent = next
    }
    return parent
}
private func checkLinks(_ root: URL) throws {
    // Frameworks legitimately contain relative links. A copied bundle may only
    // reference its own contents while Security traverses its resources.
    var traversalError: Error?
    let walker = fm.enumerator(at: root, includingPropertiesForKeys: [.isSymbolicLinkKey],
                               errorHandler: { _, error in traversalError = error; return false })
    guard let walker else { throw Failure("Cannot traverse signing target") }
    for case let entry as URL in walker {
        if try entry.resourceValues(forKeys: [.isSymbolicLinkKey]).isSymbolicLink == true {
            let link = try fm.destinationOfSymbolicLink(atPath: entry.path)
            try check(try !link.hasPrefix("/") && absolute(entry).hasPrefix(root.path + "/"), "Bundle link escapes signing target")
        }
    }
    if let traversalError { throw traversalError }
}
func signPlan(_ bytes: Data, instance: Instance, signer: CodeSigner) throws {
    let plan = try object(bytes)
    guard let directory = plan["directory"] as? String, directory.hasPrefix("/"),
          let items = plan["items"] as? [Object] else { throw Failure("Invalid signing plan") }
    let staging = instance.directory.appendingPathComponent("versions/.RawDeskUpdater-staging")
    let candidate = URL(fileURLWithPath: directory, isDirectory: true)
    let base = try absolute(candidate)
    try check(try absolute(staging) == staging.path && (directory == staging.path || directory.hasPrefix(staging.path + "/")) &&
              (base == staging.path || base.hasPrefix(staging.path + "/")), "Candidate outside staging")
    let scratch = try tempDirectory(in: staging)
    defer { try? fm.removeItem(at: scratch) }
    for item in items {
        guard let path = item["path"] as? String, let id = item["identifier"] as? String, let rights = item["entitlements"] as? Object,
              Set(item.keys) == ["path", "identifier", "entitlements"],
              path.components(separatedBy: "/").allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { throw Failure("Invalid signing item") }
        let requested = URL(fileURLWithPath: base).appendingPathComponent(path)
        let resolved = try absolute(requested)
        try check(resolved.hasPrefix(base + "/") && !resolved.hasPrefix(scratch.path + "/"), "Signing path outside candidate")
        let file = URL(fileURLWithPath: resolved)
        let relative = String(resolved.dropFirst(base.count + 1))
        for (role, location) in [(updaterID, "bin/RawDeskUpdater"), (desktopID, "RawDesk.app")] {
            try check((id == role) == (path == location) && (id == role) == (relative == location), "Signing role/path mismatch")
        }
        // Pin the source and parent. Sign an independent copy and exchange it
        // through the open parent descriptor. Security never signs a mutable
        // caller-selected pathname, including when it replaces a Mach-O inode.
        let components = resolved.dropFirst(instance.root.count + 1).split(separator: "/")
        let parent = try openParent(root: instance.directory, components: Array(components.dropLast()))
        defer { close(parent) }
        let name = file.lastPathComponent
        let fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { throw Failure("Open candidate") }
        defer { close(fd) }
        var st = stat()
        try check(fstat(fd, &st) == 0 && [S_IFREG, S_IFDIR].contains(st.st_mode & S_IFMT), "Invalid signing target")
        let copy = scratch.appendingPathComponent(name)
        if st.st_mode & S_IFMT == S_IFREG {
            let dest = open(copy.path, O_CREAT | O_EXCL | O_WRONLY, st.st_mode & 0o777)
            guard dest >= 0 else { throw Failure("Create signing copy") }
            defer { close(dest) }
            try check(fcopyfile(fd, dest, nil, copyfile_flags_t(COPYFILE_ALL)) == 0, "Copy pinned executable: \(errno)")
        } else {
            // /.vol resolves the open directory inode even if its name changes.
            let ref = URL(fileURLWithPath: "/.vol/\(UInt32(bitPattern: st.st_dev))/\(st.st_ino)", isDirectory: true)
            try fm.copyItem(at: ref, to: copy)
            try checkLinks(copy)
        }
        try signer.sign(copy, id: id, entitlements: rights)
        try check(try absolute(requested) == resolved && sameObject(fd, parent, name) && sameObject(fd, AT_FDCWD, resolved), "Signing target changed")
        try check(renameatx_np(AT_FDCWD, copy.path, parent, name, UInt32(RENAME_SWAP)) == 0, "Publish signed item: \(errno)")
        try fm.removeItem(at: copy)
    }
}
