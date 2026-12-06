import CryptoKit
import Darwin
import Foundation
import KeyAgentIPC
import Security

typealias Object = [String: Any]
let fm = FileManager.default
let updaterID = "com.rawdesk.updater"
let desktopID = "com.rawdesk.desktop"
let manifestFile = "build-manifest.json"

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ reason: String) { description = reason }
}

func require(_ condition: Bool, _ reason: String) throws {
    if !condition { throw Failure(reason) }
}

func checked(_ status: OSStatus, _ operation: String) throws {
    if status != errSecSuccess {
        throw Failure("\(operation): \(SecCopyErrorMessageString(status, nil) as String? ?? String(status)) (\(status))")
    }
}

func object(_ value: Any?) throws -> Object {
    guard let result = value as? Object else { throw Failure("Expected a JSON object") }
    return result
}

func string(_ obj: Object, _ name: String) throws -> String {
    guard let result = obj[name] as? String, !result.isEmpty else { throw Failure("Missing \(name)") }
    return result
}

func integer(_ obj: Object, _ name: String, minimum: Int = 0) throws -> Int {
    guard let num = obj[name] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID(),
          let result = Int(exactly: num), result >= minimum, result <= 9_007_199_254_740_991 else {
        throw Failure("Invalid integer \(name)")
    }
    return result
}

func parse(_ data: Data) throws -> Object { try object(JSONSerialization.jsonObject(with: data)) }

// The wire contract orders keys by UTF-16 code unit (not Foundation's locale-aware sortedKeys).
// All numbers in the signed update objects and action bindings are JSON safe integers.
func canonical(_ value: Any) throws -> Data {
    func encode(_ item: Any) throws -> String {
        switch item {
        case let obj as Object:
            let keys = obj.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
            return "{" + (try keys.map { try encode($0) + ":" + encode(obj[$0]!) }).joined(separator: ",") + "}"
        case let list as [Any]:
            return "[" + (try list.map(encode)).joined(separator: ",") + "]"
        case let number as NSNumber where CFGetTypeID(number) != CFBooleanGetTypeID():
            guard let whole = Int64(exactly: number), (-9_007_199_254_740_991...9_007_199_254_740_991).contains(whole)
            else { throw Failure("Non-integral or out-of-range manifest number") }
            return String(whole)
        default:
            let bytes = try JSONSerialization.data(withJSONObject: item, options: [.fragmentsAllowed, .withoutEscapingSlashes])
            return String(decoding: bytes, as: UTF8.self)
        }
    }
    return try Data(encode(value).utf8)
}

func hex<S: Sequence>(_ bytes: S) -> String where S.Element == UInt8 {
    bytes.map { String(format: "%02x", $0) }.joined()
}
func digest(_ data: Data) -> String { hex(SHA256.hash(data: data)) }

func hashFile(_ path: URL, into hash: inout SHA256) throws {
    let file = try FileHandle(forReadingFrom: path)
    defer { try? file.close() }
    while let bytes = try file.read(upToCount: 1024 * 1024), !bytes.isEmpty { hash.update(data: bytes) }
}
func fileDigest(_ url: URL) throws -> String {
    var hash = SHA256()
    try hashFile(url, into: &hash)
    return hex(hash.finalize())
}

func kind(_ path: URL) throws -> FileAttributeType {
    try fm.attributesOfItem(atPath: path.path)[.type] as! FileAttributeType
}

// Keep the same spelling as the C client's canonical instance root (/private/tmp on macOS).
func resolvedPath(_ url: URL) throws -> String {
    guard let path = realpath(url.path, nil) else { throw Failure("Cannot resolve \(url.path)") }
    defer { free(path) }
    return String(cString: path)
}

// Never follow a package link while signing. Electron frameworks and pnpm use relative,
// internal links. Both the link text and the target's own entry are part of the digest.
func payload(_ directory: URL, excludingRootFile: String? = manifestFile) throws -> [URL] {
    try require(try kind(directory) == .typeDirectory, "Invalid payload directory")
    let root = URL(fileURLWithPath: try resolvedPath(directory), isDirectory: true)
    let rootPrefix = root.path + "/"
    var entries = [URL]()
    func walk(_ parent: URL) throws {
        for name in try fm.contentsOfDirectory(atPath: parent.path).sorted(by: { $0.utf8.lexicographicallyPrecedes($1.utf8) }) {
            if parent == root && name == excludingRootFile { continue }
            let file = parent.appendingPathComponent(name)
            entries.append(file)
            switch try kind(file) {
            case .typeDirectory: try walk(file)
            case .typeRegular: break
            case .typeSymbolicLink:
                let link = try fm.destinationOfSymbolicLink(atPath: file.path)
                guard !link.hasPrefix("/"), let target = realpath(file.path, nil) else {
                    throw Failure("Unresolved or absolute payload link: \(file.path)")
                }
                defer { free(target) }
                try require(String(cString: target).hasPrefix(rootPrefix), "Payload link escapes version: \(link)")
            default: throw Failure("Unsupported file in payload: \(file.path)")
            }
        }
    }
    try walk(root)
    return entries
}

// Platform artifact byte stream: each entry has an 8-byte big-endian length and UTF-8
// canonical JSON header [relative path, kind, executable bits, byte length], followed by
// the exact file or link bytes. Directories have empty content. Excludes only the envelope.
func portablePath(_ file: URL, in root: URL) throws -> String {
    let relative = String(decoding: file.path.utf8.dropFirst(root.path.utf8.count + 1), as: UTF8.self)
    try require(!relative.contains("\\") && !matches(relative, #"\A[A-Za-z]:"#), "Invalid portable payload path")
    return relative.precomposedStringWithCanonicalMapping
}

func linkBytes(_ file: URL, portable: Bool) throws -> Data {
    if !portable { return try Data(fm.destinationOfSymbolicLink(atPath: file.path).utf8) }
    // Preserve the stored target bytes even when Foundation presents an NFC or
    // decomposed spelling of the same path. Only the entry name is normalized.
    var bytes = [UInt8](repeating: 0, count: Int(PATH_MAX))
    let length = readlink(file.path, &bytes, bytes.count)
    try require(length >= 0 && length < bytes.count, "Cannot read portable payload link")
    let data = Data(bytes.prefix(length))
    let text = String(decoding: data, as: UTF8.self)
    try require(!text.hasPrefix("\\") && !matches(text, #"\A[A-Za-z]:"#), "Invalid portable link target")
    return data
}

// The packer declares file permissions once. On the destination, NTFS modes
// or an unpacker's umask are not evidence of the signed execute bit.
func executablePaths(in directory: URL) throws -> [String] {
    let root = URL(fileURLWithPath: try resolvedPath(directory), isDirectory: true)
    return try payload(root).compactMap { file -> String? in
        let attrs = try fm.attributesOfItem(atPath: file.path)
        guard attrs[.type] as? FileAttributeType == .typeRegular,
              (attrs[.posixPermissions] as! NSNumber).intValue & 0o111 != 0 else { return nil }
        return try portablePath(file, in: root)
    }.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
}

func artifactDigest(_ directory: URL, executablePaths: [String]? = nil) throws -> String {
    var hash = SHA256()
    let root = URL(fileURLWithPath: try resolvedPath(directory), isDirectory: true)
    var entries = try payload(root).map { file in
        (file, executablePaths == nil ? String(file.path.dropFirst(root.path.count + 1)) : try portablePath(file, in: root))
    }
    var executable = Set(executablePaths ?? [])
    if let paths = executablePaths {
        try require(executable.count == paths.count, "Duplicate normalized executable path")
        entries.sort { $0.1.utf8.lexicographicallyPrecedes($1.1.utf8) }
    }
    var previous: String?
    for (file, name) in entries {
        if executablePaths != nil { try require(name != previous, "Duplicate normalized payload path: \(name)") }
        previous = name
        let attrs = try fm.attributesOfItem(atPath: file.path)
        let type = attrs[.type] as! FileAttributeType
        let mode = executablePaths == nil ? (attrs[.posixPermissions] as! NSNumber).intValue & 0o111 :
            (executable.remove(name) == nil ? 0 : 1)
        let link = type == .typeSymbolicLink ? try linkBytes(file, portable: executablePaths != nil) : Data()
        let length = type == .typeRegular ? (attrs[.size] as! NSNumber).int64Value : Int64(link.count)
        let tag = type == .typeDirectory ? "directory" : type == .typeRegular ? "file" : "link"
        let header = try canonical([name, tag, mode, length] as [Any])
        withUnsafeBytes(of: UInt64(header.count).bigEndian) { hash.update(bufferPointer: $0) }
        hash.update(data: header)
        if type == .typeRegular { try hashFile(file, into: &hash) } else { hash.update(data: link) }
    }
    try require(executable.isEmpty, "Executable path is absent from the payload")
    return hex(hash.finalize())
}

func buildManifest(in directory: URL, platform: String, arch: String, repository: String, commit: String,
                   tree: String, engineVersion: Int, update: Object?) throws -> Object {
    let executables = platform == "darwin" ? nil : try executablePaths(in: directory)
    let hash = try artifactDigest(directory, executablePaths: executables)
    var manifest: Object = ["build": ["buildId": commit, "artifactDigest": hash], "platform": platform, "arch": arch,
                            "engineVersion": engineVersion, "sourceRepository": repository, "sourceCommit": commit, "sourceTree": tree]
    if let executables {
        manifest["artifactDigestFormat"] = "portable-v2"
        manifest["executablePaths"] = executables
    }
    if let update { manifest["update"] = update }
    return manifest
}

func signedEnvelope(_ manifest: Object, publicKeyRef: String, sign: (Data) throws -> Data) throws -> Object {
    let bytes = try canonical(manifest)
    let proof: Object = ["manifestDigest": digest(bytes), "publicKeyRef": publicKeyRef,
                         "signature": try sign(bytes).base64EncodedString()]
    return ["manifest": manifest, "proof": proof]
}

func signatureRequirement(_ id: String, _ fingerprint: String) -> String {
    "identifier \"\(id)\" and certificate leaf = H\"\(fingerprint)\""
}

func requirement(_ text: String) throws -> SecRequirement {
    var result: SecRequirement?
    try checked(SecRequirementCreateWithString(text as CFString, [], &result), "Compile code requirement")
    return result!
}

func requirementData(_ req: SecRequirement) throws -> Data {
    var bytes: CFData?
    try checked(SecRequirementCopyData(req, [], &bytes), "Read code requirement")
    return bytes! as Data
}

func code(at url: URL) throws -> SecStaticCode {
    var result: SecStaticCode?
    try checked(SecStaticCodeCreateWithPath(url as CFURL, [], &result), "Open code \(url.lastPathComponent)")
    return result!
}

struct ProgramIdentity {
    let certificate: SecCertificate
    let fingerprint: String
    let path: URL

    // Both the bootstrap and its successors are signed by this instance’s code certificate.
    init() throws {
        var running: SecCode?
        try checked(SecCodeCopySelf([], &running), "Read updater identity")
        var executable: SecStaticCode?
        try checked(SecCodeCopyStaticCode(running!, [], &executable), "Resolve running executable")
        var location: CFURL?
        try checked(SecCodeCopyPath(executable!, [], &location), "Locate running updater")
        path = location! as URL
        var info: CFDictionary?
        try checked(SecCodeCopySigningInformation(executable!, SecCSFlags(rawValue: kSecCSSigningInformation), &info),
                    "Read updater signature")
        let fields = info! as NSDictionary
        guard let cert = (fields[kSecCodeInfoCertificates] as? [SecCertificate])?.first,
              let flags = fields[kSecCodeInfoFlags] as? UInt32, flags & SecCodeSignatureFlags.runtime.rawValue != 0,
              let rights = (fields[kSecCodeInfoEntitlementsDict] ?? Object()) as? Object, rights.isEmpty,
              SecCertificateCopyNormalizedIssuerSequence(cert) == SecCertificateCopyNormalizedSubjectSequence(cert)
        else { throw Failure("Instance-signed hardened RawDeskUpdater with empty entitlements required") }
        certificate = cert
        fingerprint = hex(Insecure.SHA1.hash(data: SecCertificateCopyData(cert) as Data))
        let req = try requirement(signatureRequirement(updaterID, fingerprint))
        try checked(SecCodeCheckValidity(running!, [], req), "Verify updater identity")
        var designated: SecRequirement?
        try checked(SecCodeCopyDesignatedRequirement(executable!, [], &designated), "Read updater DR")
        try require(try requirementData(req) == requirementData(designated!), "Updater DR must pin its certificate and identifier")
    }

    func registration(in instance: Instance) throws -> Installation {
        let record = try parse(Data(contentsOf: instance.file("updater-installation.json")))
        let point = try Data(contentsOf: instance.file("build-public-key.x963"))
        return try Installation(record: record, point: point, instance: instance.id,
                                certificate: certificate, fingerprint: fingerprint)
    }
}

struct Installation {
    let repository, commit, tree, publicKeyRef: String
    let publicKey: SecKey

    init(record: Object, point: Data, instance: String, certificate: SecCertificate, fingerprint: String) throws {
        guard let payload = Data(base64Encoded: try string(record, "payload")),
              let signature = Data(base64Encoded: try string(record, "signature")),
              let leaf = SecCertificateCopyKey(certificate),
              SecKeyVerifySignature(leaf, .ecdsaSignatureMessageX962SHA256, payload as CFData, signature as CFData, nil)
        else { throw Failure("Invalid installation record signature") }
        let fields = try parse(payload)
        try require(fields["purpose"] as? String == "RawDesk/installation/v1" &&
                    fields["instanceId"] as? String == instance && fields["certificateSHA1"] as? String == fingerprint,
                    "Installation identity mismatch")
        repository = try repositorySlug(string(fields, "sourceRepository"))
        commit = try oid(string(fields, "firstCommit"))
        tree = try oid(string(fields, "sourceTree"))
        publicKeyRef = "sha256:" + digest(point)
        try require(point.count == 65 && point.first == 4 && fields["publicKeyRef"] as? String == publicKeyRef,
                    "Build public key does not match signed installation")
        let attrs: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeyClass: kSecAttrKeyClassPublic]
        guard let key = SecKeyCreateWithData(point as CFData, attrs as CFDictionary, nil) else {
            throw Failure("Invalid registered P-256 public key")
        }
        publicKey = key
    }

    func verify(_ envelope: Object) throws -> Object {
        let manifest = try object(envelope["manifest"]), proof = try object(envelope["proof"])
        let bytes = try canonical(manifest)
        guard proof["manifestDigest"] as? String == digest(bytes), proof["publicKeyRef"] as? String == publicKeyRef,
              let signature = Data(base64Encoded: try string(proof, "signature")),
              SecKeyVerifySignature(publicKey, .ecdsaSignatureMessageX962SHA256, bytes as CFData, signature as CFData, nil)
        else { throw Failure("Manifest digest, verification key or signature mismatch") }
        return manifest
    }
}

extension Instance {
    func buildService(_ operation: String, _ bytes: Data) throws -> Data {
        let version = UInt64(RD_KEY_BUILD_VERSION)
        let reply = bytes.withUnsafeBytes {
            rd_key_agent_call(id, root.path, RD_KEY_BUILD, version, operation, $0.baseAddress, $0.count, nil)
        }
        guard let reply else { throw Failure("Missing build service reply") }
        guard xpc_dictionary_get_bool(reply, "ok") else {
            let reason = xpc_dictionary_get_string(reply, "error").map { String(cString: $0) } ?? "Missing error"
            if reason == "PROTOCOL_UNSUPPORTED" {
                throw Failure("Updater requires build service version \(version), peer reports \(xpc_dictionary_get_uint64(reply, "version"))")
            }
            throw Failure("Build service \(operation): \(reason)")
        }
        var count = 0
        let data = xpc_dictionary_get_data(reply, "data", &count)
        return data.map { Data(bytes: $0, count: count) } ?? Data()
    }

    func signed(_ manifest: Object, installation: Installation) throws -> Object {
        let envelope = try signedEnvelope(manifest, publicKeyRef: installation.publicKeyRef) { try buildService("manifest", $0) }
        _ = try installation.verify(envelope)
        return envelope
    }
}

func machO(_ file: URL) throws -> Bool {
    let handle = try FileHandle(forReadingFrom: file)
    defer { try? handle.close() }
    let bytes = try handle.read(upToCount: 4) ?? Data()
    return ["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"]
        .contains(hex(bytes))
}

func verifyDesktopFuses(_ app: URL) throws {
    let framework = app.appendingPathComponent("Contents/Frameworks/Electron Framework.framework/Electron Framework")
    let bytes = try Data(contentsOf: framework, options: .mappedIfSafe)
    let sentinel = Data("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX".utf8)
    var offset = 0
    while let match = bytes.range(of: sentinel, in: offset..<bytes.count) {
        let header = match.upperBound
        try require(header + 8 <= bytes.count && bytes[header] == 1 && bytes[header + 1] >= 6,
                    "Invalid Electron V1 fuse wire")
        let wire = header + 2
        try require(bytes[wire] == 48 && bytes[wire + 2] == 48 && bytes[wire + 3] == 48 &&
                    bytes[wire + 4] == 49 && bytes[wire + 5] == 49, "Unsafe desktop fuses")
        offset = wire + 6
    }
    try require(offset > 0, "Electron V1 fuse wire missing")
}

struct SigningItem {
    let path, identifier: String
    let entitlements: [String: Bool]

    var request: Object { ["path": path, "identifier": identifier, "entitlements": entitlements] }

    func verify(in version: URL, fingerprint: String) throws {
        let target = try code(at: version.appendingPathComponent(path))
        let strict = SecCSFlags(rawValue: kSecCSCheckAllArchitectures | kSecCSStrictValidate)
        try checked(SecStaticCodeCheckValidity(target, strict, try requirement(signatureRequirement(identifier, fingerprint))),
                    "Verify signature of \(path)")
        var info: CFDictionary?
        try checked(SecCodeCopySigningInformation(target, SecCSFlags(rawValue: kSecCSSigningInformation), &info),
                    "Read signature of \(path)")
        let fields = info! as NSDictionary
        let actual = fields[kSecCodeInfoEntitlementsDict] ?? Object()
        try require(try (fields[kSecCodeInfoFlags] as? UInt32 ?? 0) & SecCodeSignatureFlags.runtime.rawValue != 0 &&
                    same(actual, entitlements), "Unexpected runtime flags or entitlements on \(path)")
    }
}

// A bundle and its main Mach-O share a signature. Sign that executable once,
// through the bundle, after its helpers and libraries have their final signatures.
func signingPlan(_ version: URL, requireDeviceAddon: Bool = true) throws -> [SigningItem] {
    let root = URL(fileURLWithPath: try resolvedPath(version), isDirectory: true)
    let app = root.appendingPathComponent("RawDesk.app")
    // Builds from the open-source checkout carry no desktop. A present desktop is checked in full.
    let withDesktop = (try? kind(app)) != nil
    let addon = "bin/rawdesk_owner.node"
    let deviceFiles = requireDeviceAddon || fm.fileExists(atPath: root.appendingPathComponent(addon).path) ? [addon] : []
    for name in ["bin/RawDeskUpdater", "runtime/bin/node", "bin/rawdesk-tree-proxy", "bin/rawdesk-launcher",
                 "bin/process-identity"] + deviceFiles + (withDesktop ? ["RawDesk.app/Contents/Resources/native/owner-proof.node"] : []) {
        let file = root.appendingPathComponent(name)
        try require(try resolvedPath(file) == file.path && kind(file) == .typeRegular && machO(file) &&
                    (file.pathExtension == "node" || fm.isExecutableFile(atPath: file.path)), "Missing native component \(name)")
    }
    for name in ["bin/engine.js", "bin/supervisor.js", "bin/cli.js", "bin/driver-host.js"] +
                (withDesktop ? ["RawDesk.app/Contents/Resources/app.asar"] : []) {
        try require(try kind(root.appendingPathComponent(name)) == .typeRegular, "Missing packaged entry \(name)")
    }
    let updater = try code(at: root.appendingPathComponent("bin/RawDeskUpdater"))
    var info: CFDictionary?
    let status = SecCodeCopySigningInformation(updater, SecCSFlags(rawValue: kSecCSSigningInformation), &info)
    if status != errSecCSUnsigned {
        try checked(status, "Read candidate updater permissions")
        if let rights = (info as NSDictionary?)?[kSecCodeInfoEntitlementsDict] {
            try require((rights as? NSDictionary)?.count == 0, "Candidate updater must have empty entitlements")
        }
    }
    if withDesktop {
        let plist = try PropertyListSerialization.propertyList(from: Data(contentsOf: app.appendingPathComponent("Contents/Info.plist")),
                                                              format: nil) as? Object
        try require(plist?["CFBundleIdentifier"] as? String == desktopID, "Desktop identity mismatch")
        let integrity = (plist?["ElectronAsarIntegrity"] as? Object)?["Resources/app.asar"] as? Object
        try require(integrity?["algorithm"] as? String == "SHA256" && matches(integrity?["hash"] as? String ?? "", #"\A[0-9a-f]{64}\z"#),
                    "Missing desktop ASAR integrity hash")
        try verifyDesktopFuses(app)
    }

    var items = [SigningItem](), bundleExecutables = Set<String>()
    for file in try payload(root) {
        let path = String(file.path.dropFirst(root.path.count + 1))
        // Vendor SDKs in the production dependency tree keep their upstream signatures.
        guard path == "RawDesk.app" || path.hasPrefix("RawDesk.app/") || path.hasPrefix("bin/") ||
                path == "runtime/bin/node" else { continue }
        let type = try kind(file)
        if type == .typeDirectory && ["app", "framework", "xpc"].contains(file.pathExtension) {
            guard let executable = Bundle(url: file)?.executableURL else { throw Failure("Missing bundle executable: \(path)") }
            let principal = try resolvedPath(executable)
            try require(try principal.hasPrefix(file.path + "/") && machO(URL(fileURLWithPath: principal)), "Invalid bundle executable: \(path)")
            bundleExecutables.insert(principal)
        } else if try type != .typeRegular || bundleExecutables.contains(file.path) || !machO(file) {
            continue
        }
        let identifier = path == "bin/RawDeskUpdater" ? updaterID : path == "RawDesk.app" ? desktopID :
            "com.rawdesk.component." + digest(Data(path.utf8))
        let needsJS = file.pathExtension == "app" || path == "runtime/bin/node"
        let rights = needsJS ? ["com.apple.security.cs.allow-jit": true, "com.apple.security.cs.disable-library-validation": true] : [:]
        items.append(SigningItem(path: path, identifier: identifier, entitlements: rights))
    }
    return items.reversed()
}

func verifyArtifact(_ directory: URL, _ envelope: Object, installation: Installation, fingerprint: String,
                    target: PackageTarget? = nil) throws -> Object {
    let manifest = try installation.verify(envelope)
    let build = try object(manifest["build"])
    if let target {
        guard manifest["platform"] as? String == target.platform, manifest["arch"] as? String == target.arch,
              manifest["artifactDigestFormat"] as? String == "portable-v2", let paths = manifest["executablePaths"] as? [String]
        else { throw Failure("Portable manifest target or format mismatch") }
        try require(try string(build, "artifactDigest") == artifactDigest(directory, executablePaths: paths), "Version payload digest mismatch")
    } else {
        try require(manifest["platform"] as? String == "darwin" && manifest["executablePaths"] == nil &&
                    (manifest["artifactDigestFormat"] == nil || manifest["artifactDigestFormat"] as? String == "darwin-v1"),
                    "Invalid Mac artifact format")
        try require(try string(build, "artifactDigest") == artifactDigest(directory), "Version payload digest mismatch")
        for item in try signingPlan(directory, requireDeviceAddon: false) { try item.verify(in: directory, fingerprint: fingerprint) }
    }
    return manifest
}
