import CryptoKit
import Foundation
import Security
import XCTest
@testable import RawDeskUpdater

final class ArtifactDigestTests: XCTestCase {
    // Slice-2 consumes these exact envelopes on the target side. Only the
    // transient signing operation substitutes for the registered .build service.
    func testSignedFirstInstallPackages() throws {
        let output = ProcessInfo.processInfo.environment["RAWDESK_TEST_PACKAGE_OUTPUT"]
        let root = output.map { URL(fileURLWithPath: $0) } ??
            fm.temporaryDirectory.appendingPathComponent("rawdesk-s3-6-" + UUID().uuidString)
        try createDirectory(root)
        defer { if output == nil { try? fm.removeItem(at: root) } }
        let key = P256.Signing.PrivateKey()
        let point = key.publicKey.x963Representation
        try point.write(to: root.appendingPathComponent("build-public-key.x963"), options: .withoutOverwriting)
        let fingerprint = "sha256:" + digest(point)
        try Data(fingerprint.utf8).write(to: root.appendingPathComponent("fingerprint"), options: .withoutOverwriting)
        for (platform, template) in [("darwin", "LaunchAgent.plist"), ("win32", "logon-task.xml"), ("linux", "rawdesk.service")] {
            let bundle = root.appendingPathComponent(platform)
            try createDirectory(bundle.appendingPathComponent("bin"))
            try createDirectory(bundle.appendingPathComponent("service"))
            let launcher = "bin/rawdesk-launcher" + (platform == "win32" ? ".exe" : "")
            for name in [launcher, "bin/é工具"] {
                let path = bundle.appendingPathComponent(name)
                try Data(platform.utf8).write(to: path)
                try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path.path)
            }
            try Data(template.utf8).write(to: bundle.appendingPathComponent("service/" + template))
            let manifest = try buildManifest(in: bundle, platform: platform, arch: "x64", repository: "rawdesk/proof",
                commit: String(repeating: "1", count: 40), tree: String(repeating: "2", count: 40), engineVersion: 1, update: nil)
            let signed = try signedEnvelope(manifest, publicKeyRef: fingerprint) { try key.signature(for: $0).derRepresentation }
            XCTAssertNil(manifest["update"])
            XCTAssertEqual(manifest["artifactDigestFormat"] as? String, platform == "darwin" ? nil : "portable-v2")
            XCTAssertEqual(manifest["executablePaths"] as? [String], platform == "darwin" ? nil : [launcher, "bin/é工具"])
            try canonical(signed).write(to: bundle.appendingPathComponent(manifestFile), options: .withoutOverwriting)
        }
    }

    func testFirstTargetUsesRegisteredSourceOnInstalledMac() throws {
        let root = URL(fileURLWithPath: "/instance")
        let target = try PackageTarget(["linux", "arm64", "/offline/node.tar.xz"])
        XCTAssertNil(target.world)
        XCTAssertEqual(target.arch, "arm64")
        XCTAssertEqual(try firstInstallCompatibility(target: target, instanceRoot: root, hasVersions: true),
                       ["test:compat", "--fixtures"])
        XCTAssertThrowsError(try firstInstallCompatibility(target: nil, instanceRoot: root, hasVersions: true))
        let merged = try PackageTarget(["world", "win32", "x64", "/offline/node.exe"])
        XCTAssertEqual(merged.world, "world")
        XCTAssertThrowsError(try firstInstallCompatibility(target: merged, instanceRoot: root, hasVersions: true))
        XCTAssertThrowsError(try PackageTarget(["linux", "x64", "relative"]))
        let commit = String(repeating: "a", count: 40), tree = String(repeating: "b", count: 40)
        let hash = String(repeating: "1", count: 64)
        let first: Object = ["sourceRepository": "rawdesk/proof", "sourceCommit": commit, "sourceTree": tree,
                             "build": ["buildId": commit, "artifactDigest": hash]]
        let directory = root.appendingPathComponent(commit + "-" + hash)
        try checkFirstSource(first, repository: "rawdesk/proof", commit: commit, tree: tree, directory: directory)
        XCTAssertThrowsError(try checkFirstSource(first, repository: "rawdesk/proof", commit: commit,
                                                  tree: commit, directory: directory))
        var update = first
        update["update"] = ["updateId": "pr"]
        XCTAssertThrowsError(try checkFirstSource(update, repository: "rawdesk/proof", commit: commit,
                                                  tree: tree, directory: directory))
    }

    func testFirstInstallOnlyRunsCompatibilityCheck() throws {
        let instance = URL(fileURLWithPath: "/proof data/instance")
        let staged = instance.appendingPathComponent("versions/.staging")
        let checkout = URL(fileURLWithPath: "/proof/checkout")
        for target in [nil, try PackageTarget(["win32", "x64", "/offline/node.exe"]),
                       try PackageTarget(["linux", "arm64", "/offline/node.tar.xz"])] {
            var invoked: [[String]] = []
            let args = try firstInstallCompatibility(target: target, instanceRoot: instance, hasVersions: target != nil)
            try checkPackageCompatibility(args, target: target, staged: staged, checkout: checkout) { command, args, cwd, capture in
                XCTAssertEqual(cwd, checkout)
                XCTAssertFalse(capture)
                invoked.append([command] + args)
                return ""
            }
            XCTAssertEqual(invoked, target == nil
                ? [["pnpm", "test:compat", "--instance-root", instance.path, "--first-install", "--candidate", staged.path]]
                : [["pnpm", "test:compat", "--fixtures"]])
        }
    }

    func testOpenSourcePackageSigningPlan() throws {
        guard let path = ProcessInfo.processInfo.environment["RAWDESK_TEST_OPEN_SOURCE_PACKAGE"] else {
            throw XCTSkip("The F09 installation slice provides the staged package")
        }
        let plan = try signingPlan(URL(fileURLWithPath: path)).map(\.path)
        let native = ["bin/RawDeskUpdater", "bin/rawdesk-owner", "bin/rawdesk_owner.node", "runtime/bin/node",
                      "bin/rawdesk-tree-proxy", "bin/rawdesk-launcher", "bin/process-identity"]
        XCTAssertEqual(Set(plan), Set(native))
    }

    func testFirstInstallCompatibilityThroughToolchain() throws {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["RAWDESK_TEST_FIRST_INSTALL_PATH"], let root = env["RAWDESK_TEST_FIRST_INSTALL_ROOT"],
              let checkout = env["RAWDESK_TEST_FIRST_INSTALL_CHECKOUT"], let staged = env["RAWDESK_TEST_OPEN_SOURCE_PACKAGE"] else {
            throw XCTSkip("The F09 installation slice provides the toolchain and staged package")
        }
        let rootURL = URL(fileURLWithPath: root)
        let scratch = URL(fileURLWithPath: staged).deletingLastPathComponent().appendingPathComponent("compat-scratch")
        let tools = try Toolchain(path: path, home: root, instanceID: "dev-f09", firstInstallScratch: scratch)
        defer { try? discardBuildDirectory(scratch) }
        let args = try firstInstallCompatibility(target: nil, instanceRoot: rootURL, hasVersions: false)
        try checkPackageCompatibility(args, target: nil, staged: URL(fileURLWithPath: staged),
                                      checkout: URL(fileURLWithPath: checkout), run: tools.run)
    }

    func testSelectedFirstVersionFinishesWithoutRepointingCurrent() throws {
        let root = URL(fileURLWithPath: try resolvedPath(fm.temporaryDirectory))
            .appendingPathComponent("rawdesk-f09-" + UUID().uuidString)
        try createDirectory(root)
        defer { try? discardBuildDirectory(root) }
        let build: Object = ["buildId": String(repeating: "a", count: 40), "artifactDigest": String(repeating: "b", count: 64)]
        let envelope: Object = ["manifest": ["build": build]]
        let selection = try "versions/" + runtimeBuildId(build)
        try createDirectory(root.appendingPathComponent(selection))
        let bootstrap = root.appendingPathComponent("bootstrap/bin/RawDeskUpdater")
        try createDirectory(bootstrap.deletingLastPathComponent())
        try Data("first installer".utf8).write(to: bootstrap)
        let current = root.appendingPathComponent("current")
        try fm.createSymbolicLink(atPath: current.path, withDestinationPath: "versions/other")
        XCTAssertThrowsError(try finishFirstSelection(envelope, root: root, current: current, bootstrap: bootstrap))
        XCTAssertTrue(fm.fileExists(atPath: bootstrap.path))
        XCTAssertEqual(try fm.destinationOfSymbolicLink(atPath: current.path), "versions/other")

        try fm.removeItem(at: current)
        try fm.createSymbolicLink(atPath: current.path, withDestinationPath: selection)
        try finishFirstSelection(envelope, root: root, current: current, bootstrap: bootstrap)
        XCTAssertEqual(try fm.destinationOfSymbolicLink(atPath: current.path), selection)
        XCTAssertFalse(fm.fileExists(atPath: bootstrap.path))
    }

    func testPublishedFirstTargetRecoversItsSealAndRejectsLinks() throws {
        let root = URL(fileURLWithPath: try resolvedPath(fm.temporaryDirectory))
            .appendingPathComponent("rawdesk-s3-6-" + UUID().uuidString)
        try createDirectory(root)
        defer { try? discardBuildDirectory(root) }
        let registrationKey = P256.Signing.PrivateKey(), buildKey = P256.Signing.PrivateKey()
        let cert = root.appendingPathComponent("fixture.der")
        let ssl = Process(), input = Pipe()
        ssl.executableURL = URL(fileURLWithPath: "/usr/bin/openssl")
        ssl.arguments = ["req", "-x509", "-new", "-key", "/dev/stdin", "-subj", "/CN=RawDeskFixture",
                         "-outform", "DER", "-out", cert.path]
        ssl.standardInput = input
        try ssl.run()
        input.fileHandleForWriting.write(Data(registrationKey.pemRepresentation.utf8))
        try input.fileHandleForWriting.close()
        ssl.waitUntilExit()
        XCTAssertEqual(ssl.terminationStatus, 0)
        let der = try Data(contentsOf: cert)
        let certificate = try XCTUnwrap(SecCertificateCreateWithData(nil, der as CFData))
        let fingerprint = hex(Insecure.SHA1.hash(data: der)), point = buildKey.publicKey.x963Representation
        let repository = "rawdesk/proof", commit = String(repeating: "a", count: 40), tree = String(repeating: "b", count: 40)
        let record = try canonical(["purpose": "RawDesk/installation/v1", "instanceId": "mac", "certificateSHA1": fingerprint,
                                    "sourceRepository": repository, "firstCommit": commit, "sourceTree": tree,
                                    "publicKeyRef": "sha256:" + digest(point)])
        let installation = try Installation(record: ["payload": record.base64EncodedString(),
            "signature": try registrationKey.signature(for: record).derRepresentation.base64EncodedString()],
            point: point, instance: "mac", certificate: certificate, fingerprint: fingerprint)

        let target = try PackageTarget(["win32", "x64", "/offline/node.exe"])
        let staged = root.appendingPathComponent("staged"), packages = root.appendingPathComponent("packages/win32-x64")
        let bytes = Data("fixture runtime".utf8)
        try createDirectory(staged)
        try createDirectory(packages)
        try bytes.write(to: staged.appendingPathComponent("runtime"))
        let manifest = try buildManifest(in: staged, platform: target.platform, arch: target.arch, repository: repository,
                                         commit: commit, tree: tree, engineVersion: 1, update: nil)
        let signed = try signedEnvelope(manifest, publicKeyRef: installation.publicKeyRef) { try buildKey.signature(for: $0).derRepresentation }
        let directory = packages.appendingPathComponent(try runtimeBuildId(object(manifest["build"])))
        var operations: [String] = []
        try publish(staged, in: packages, envelope: signed, installation: installation, fingerprint: fingerprint, target: target,
                    renameVersion: { from, to in
                        XCTAssertEqual(from, staged)
                        XCTAssertEqual(to, directory)
                        let mode = try fm.attributesOfItem(atPath: from.path)[.posixPermissions] as! NSNumber
                        XCTAssertNotEqual(mode.intValue & 0o200, 0)
                        try renamePublishedVersion(from, to)
                        operations.append("rename")
                    }, sealPath: { path in
                        try seal(path)
                        operations.append(path == directory ? "seal final directory" : "seal " + path.lastPathComponent)
                    })
        XCTAssertEqual(operations, ["seal runtime", "seal build-manifest.json", "rename", "seal final directory"])
        try createDirectory(staged)
        try bytes.write(to: staged.appendingPathComponent("runtime"))
        func interruptSeal() throws { try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path) }
        func sealed() throws -> Bool {
            let mode = try fm.attributesOfItem(atPath: directory.path)[.posixPermissions] as! NSNumber
            return mode.intValue & 0o222 == 0
        }
        try interruptSeal()
        try publish(staged, in: packages, envelope: signed, installation: installation, fingerprint: fingerprint, target: target)
        XCTAssertTrue(try sealed())
        try interruptSeal()
        var resumed: [URL] = []
        let reused = try firstTargetPackage(in: [directory], target: target, installation: installation, fingerprint: fingerprint,
                                            sealPath: { path in
                                                resumed.append(path)
                                                try seal(path)
                                            })
        XCTAssertEqual(resumed, [directory])
        XCTAssertEqual(reused?["directory"] as? String, directory.path)
        XCTAssertTrue(try same(reused?["signed"], signed))
        XCTAssertTrue(try sealed())
        XCTAssertEqual(try Data(contentsOf: directory.appendingPathComponent("runtime")), bytes)

        try interruptSeal()
        let elsewhere = root.appendingPathComponent("elsewhere")
        try fm.moveItem(at: directory, to: elsewhere)
        try fm.createSymbolicLink(at: directory, withDestinationURL: elsewhere)
        XCTAssertThrowsError(try firstTargetPackage(in: [directory], target: target, installation: installation, fingerprint: fingerprint))
        XCTAssertThrowsError(try publish(staged, in: packages, envelope: signed, installation: installation, fingerprint: fingerprint, target: target))
    }

    func testMacPackerMatchesTargetGoldenBytes() throws {
        var repo = URL(fileURLWithPath: #filePath)
        for _ in 0..<8 { repo.deleteLastPathComponent() }
        let vectors = try parse(Data(contentsOf: repo.appendingPathComponent("apps/supervisor/test/stage-3/task-6/digest-vectors.json")))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("rawdesk-s3-6-" + UUID().uuidString)
        try createDirectory(root)
        defer { try? FileManager.default.removeItem(at: root) }
        for entry in try XCTUnwrap(vectors["entries"] as? [Object]) {
            let file = root.appendingPathComponent(try string(entry, "path"))
            let raw = try XCTUnwrap(entry["hex"] as? String)
            let data = Data(stride(from: 0, to: raw.count, by: 2).map { offset in
                UInt8(raw.dropFirst(offset).prefix(2), radix: 16)!
            })
            let mode = try integer(entry, "mode")
            switch try string(entry, "kind") {
            case "directory": try createDirectory(file)
            case "link":
                try fm.createSymbolicLink(atPath: file.path, withDestinationPath: String(decoding: data, as: UTF8.self))
                XCTAssertEqual(lchmod(file.path, mode_t(mode)), 0)
                continue
            default: try data.write(to: file)
            }
            try fm.setAttributes([.posixPermissions: mode], ofItemAtPath: file.path)
        }
        try Data("outside digest".utf8).write(to: root.appendingPathComponent(manifestFile))
        let paths = try XCTUnwrap(vectors["executablePaths"] as? [String])
        XCTAssertEqual(try executablePaths(in: root), ["a!"])
        XCTAssertEqual(try artifactDigest(root), try string(vectors, "darwinV1"))
        XCTAssertEqual(try artifactDigest(root, executablePaths: paths), try string(vectors, "portableV2"))
        XCTAssertThrowsError(try artifactDigest(root, executablePaths: paths + paths.map { $0.decomposedStringWithCanonicalMapping }))
    }
}
