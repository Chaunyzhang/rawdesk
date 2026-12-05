import CryptoKit
import Foundation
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
            XCTAssertEqual(manifest["artifactDigestFormat"] as? String, platform == "darwin" ? nil : "portable-v2")
            XCTAssertEqual(manifest["executablePaths"] as? [String], platform == "darwin" ? nil : [launcher, "bin/é工具"])
            try canonical(signed).write(to: bundle.appendingPathComponent(manifestFile), options: .withoutOverwriting)
        }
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
