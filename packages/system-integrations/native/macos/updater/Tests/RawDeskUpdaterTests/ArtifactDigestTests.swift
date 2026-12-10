import CryptoKit
import Foundation
import Security
import Testing
@testable import RawDeskUpdater

@Suite(.serialized) struct ArtifactDigestTests {
    // Slice-2 consumes these exact envelopes on the target side. Only the
    // transient signing operation substitutes for the registered .build service.
    @Test func testSignedFirstInstallPackages() throws {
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
            #expect(manifest["update"] == nil)
            #expect(manifest["artifactDigestFormat"] as? String == (platform == "darwin" ? nil : "portable-v2"))
            #expect(manifest["executablePaths"] as? [String] == (platform == "darwin" ? nil : [launcher, "bin/é工具"]))
            try canonical(signed).write(to: bundle.appendingPathComponent(manifestFile), options: .withoutOverwriting)
        }
    }

    @Test func testFirstTargetUsesRegisteredSourceOnInstalledMac() throws {
        let root = URL(fileURLWithPath: "/instance")
        let target = try PackageTarget(["linux", "arm64", "/offline/node.tar.xz"])
        #expect(target.world == nil)
        #expect(target.arch == "arm64")
        try validateFirstInstall(target: target, hasVersions: true)
        #expect(throws: (any Error).self) { try validateFirstInstall(target: nil, hasVersions: true) }
        let merged = try PackageTarget(["world", "win32", "x64", "/offline/node.exe"])
        #expect(merged.world == "world")
        #expect(throws: (any Error).self) { try validateFirstInstall(target: merged, hasVersions: true) }
        #expect(throws: (any Error).self) { try PackageTarget(["linux", "x64", "relative"]) }
        let commit = String(repeating: "a", count: 40), tree = String(repeating: "b", count: 40)
        let hash = String(repeating: "1", count: 64)
        let first: Object = ["sourceRepository": "rawdesk/proof", "sourceCommit": commit, "sourceTree": tree,
                             "build": ["buildId": commit, "artifactDigest": hash]]
        let directory = root.appendingPathComponent(commit + "-" + hash)
        try checkFirstSource(first, repository: "rawdesk/proof", commit: commit, tree: tree, directory: directory)
        #expect(throws: (any Error).self) {
            try checkFirstSource(first, repository: "rawdesk/proof", commit: commit, tree: commit, directory: directory)
        }
        var update = first
        update["update"] = ["updateId": "pr"]
        #expect(throws: (any Error).self) {
            try checkFirstSource(update, repository: "rawdesk/proof", commit: commit, tree: tree, directory: directory)
        }
    }

    @Test func testFirstInstallOnlyRunsCompatibilityCheck() throws {
        let temp = URL(fileURLWithPath: try resolvedPath(fm.temporaryDirectory))
            .appendingPathComponent("rd-f09-sequence-" + UUID().uuidString)
        try createDirectory(temp)
        defer { try? discardBuildDirectory(temp) }
        let instance = temp.appendingPathComponent("proof data/instance")
        let output = temp.appendingPathComponent("checkout/target/version/runtime")
        let checkout = temp.appendingPathComponent("checkout")
        let profiles: [(PackageTarget?, [[String]])] = [
            (nil, [
                ["cargo", "build", "--release", "--locked", "--manifest-path", "apps/tree-proxy/Cargo.toml"],
                ["pnpm", "build"],
                ["node", "scripts/package-macos.mjs", "dev-proof", instance.path],
            ]),
            (try PackageTarget(["win32", "x64", "/offline/node.exe"]),
             [["node", "scripts/package-target.mjs", "win32", "x64", "/offline/node.exe"]]),
            (try PackageTarget(["linux", "arm64", "/offline/node.tar.xz"]),
             [["node", "scripts/package-target.mjs", "linux", "arm64", "/offline/node.tar.xz"]]),
        ]
        for (index, profile) in profiles.enumerated() {
            let (target, commands) = profile
            let staged = temp.appendingPathComponent("staged-\(index)")
            var invoked: [[String]] = []
            let version = try stagePackage(instanceID: "dev-proof", instanceRoot: instance, target: target,
                                           checkout: checkout, staged: staged) { command, args, cwd, capture in
                #expect(cwd == checkout)
                #expect(!capture)
                invoked.append([command] + args)
                if command == "node" {
                    try createDirectory(output)
                    try Data(#"{"engineVersion":7}"#.utf8).write(to: output.appendingPathComponent("compatibility.json"))
                }
                return ""
            }
            #expect(invoked == [["pnpm", "install", "--frozen-lockfile"]] + commands)
            #expect(invoked.filter { $0.starts(with: ["pnpm", "test"]) ||
                $0.starts(with: ["pnpm", "test:compat"]) || $0.starts(with: ["cargo", "test"]) ||
                $0.contains("vitest") }.count == 0)
            #expect(version == 7)
            try discardBuildDirectory(output.deletingLastPathComponent())
        }
    }

    @Test(.enabled(if: provided(["RAWDESK_TEST_OPEN_SOURCE_PACKAGE"]),
                   "The F09 installation slice provides the staged package"))
    func testOpenSourcePackageSigningPlan() throws {
        let path = try #require(ProcessInfo.processInfo.environment["RAWDESK_TEST_OPEN_SOURCE_PACKAGE"])
        let plan = try signingPlan(URL(fileURLWithPath: path)).map(\.path)
        let native = ["bin/RawDeskUpdater", "bin/rawdesk-owner", "bin/rawdesk_owner.node", "runtime/bin/node",
                      "bin/rawdesk-tree-proxy", "bin/rawdesk-launcher", "bin/process-identity"]
        #expect(Set(plan) == Set(native))
    }

    @Test func testSigningPlanRequiresDeviceAddon() throws {
        let root = URL(fileURLWithPath: try resolvedPath(fm.temporaryDirectory))
            .appendingPathComponent("rawdesk-signing-plan-" + UUID().uuidString)
        try createDirectory(root)
        defer { try? fm.removeItem(at: root) }
        let machO = URL(fileURLWithPath: "/bin/echo")
        for name in ["bin/RawDeskUpdater", "runtime/bin/node", "bin/rawdesk-tree-proxy",
                     "bin/rawdesk-launcher", "bin/process-identity"] {
            let file = root.appendingPathComponent(name)
            try createDirectory(file.deletingLastPathComponent())
            try fm.copyItem(at: machO, to: file)
        }
        for name in ["engine", "supervisor", "cli", "driver-host"] {
            try Data().write(to: root.appendingPathComponent("bin/\(name).js"))
        }
        do {
            _ = try signingPlan(root)
            Issue.record("Expected signingPlan to reject a package missing bin/rawdesk_owner.node")
        } catch {
            #expect(String(describing: error).contains("rawdesk_owner.node"))
        }
        let addon = root.appendingPathComponent("bin/rawdesk_owner.node")
        try fm.copyItem(at: machO, to: addon)
        let plan = try signingPlan(root).map(\.path)
        #expect(plan.contains("bin/rawdesk_owner.node"))
        try Data("invalid".utf8).write(to: addon)
        do {
            _ = try signingPlan(root)
            Issue.record("Expected signingPlan to reject a non-Mach-O bin/rawdesk_owner.node")
        } catch {
            #expect(String(describing: error).contains("rawdesk_owner.node"))
        }
    }

    @Test(.enabled(if: provided(["RAWDESK_TEST_FIRST_INSTALL_PATH", "RAWDESK_TEST_FIRST_INSTALL_ROOT",
                                 "RAWDESK_TEST_OPEN_SOURCE_PACKAGE"]),
                   "The F09 installation slice provides the toolchain and staged package"))
    func testFirstInstallCompatibilityThroughToolchain() throws {
        let env = ProcessInfo.processInfo.environment
        let path = try #require(env["RAWDESK_TEST_FIRST_INSTALL_PATH"]), root = try #require(env["RAWDESK_TEST_FIRST_INSTALL_ROOT"])
        let staged = try #require(env["RAWDESK_TEST_OPEN_SOURCE_PACKAGE"])
        let rootURL = URL(fileURLWithPath: root)
        let scratch = URL(fileURLWithPath: staged).deletingLastPathComponent().appendingPathComponent("compat-scratch")
        let tools = try Toolchain(path: path, home: root, instanceID: "dev-f09", firstInstallScratch: scratch)
        defer { try? discardBuildDirectory(scratch) }
        try createDirectory(tools.checkout)
        try validateFirstInstall(target: nil, hasVersions: false)
        _ = try stagePackage(instanceID: "dev-f09", instanceRoot: rootURL, target: nil,
                             checkout: tools.checkout, staged: URL(fileURLWithPath: staged), run: tools.run)
    }

    @Test func testSelectedFirstVersionFinishesWithoutRepointingCurrent() throws {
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
        #expect(throws: (any Error).self) { try finishFirstSelection(envelope, root: root, current: current, bootstrap: bootstrap) }
        #expect(fm.fileExists(atPath: bootstrap.path))
        #expect(try fm.destinationOfSymbolicLink(atPath: current.path) == "versions/other")

        try fm.removeItem(at: current)
        try fm.createSymbolicLink(atPath: current.path, withDestinationPath: selection)
        try finishFirstSelection(envelope, root: root, current: current, bootstrap: bootstrap)
        #expect(try fm.destinationOfSymbolicLink(atPath: current.path) == selection)
        #expect(!fm.fileExists(atPath: bootstrap.path))
    }

    private func signingIdentity(in root: URL) throws -> (Installation, P256.Signing.PrivateKey, String) {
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
        #expect(ssl.terminationStatus == 0)
        let der = try Data(contentsOf: cert)
        let certificate = try #require(SecCertificateCreateWithData(nil, der as CFData))
        let fingerprint = hex(Insecure.SHA1.hash(data: der)), point = buildKey.publicKey.x963Representation
        let repository = "rawdesk/proof", commit = String(repeating: "a", count: 40), tree = String(repeating: "b", count: 40)
        let record = try canonical(["purpose": "RawDesk/installation/v1", "instanceId": "mac", "certificateSHA1": fingerprint,
                                    "sourceRepository": repository, "firstCommit": commit, "sourceTree": tree,
                                    "publicKeyRef": "sha256:" + digest(point)])
        let installation = try Installation(record: ["payload": record.base64EncodedString(),
            "signature": try registrationKey.signature(for: record).derRepresentation.base64EncodedString()],
            point: point, instance: "mac", certificate: certificate, fingerprint: fingerprint)
        return (installation, buildKey, fingerprint)
    }

    @Test func testResumeMacValidatesBeforeSealing() throws {
        let root = URL(fileURLWithPath: try resolvedPath(fm.temporaryDirectory))
            .appendingPathComponent("rd-f09-resume-" + UUID().uuidString)
        try createDirectory(root)
        defer { try? discardBuildDirectory(root) }
        let (installation, key, _) = try signingIdentity(in: root)
        let staging = root.appendingPathComponent("staging")
        try createDirectory(staging)
        let payload = Data("original payload".utf8)
        try payload.write(to: staging.appendingPathComponent("payload"))
        let manifest = try buildManifest(in: staging, platform: "darwin", arch: "arm64", repository: installation.repository,
                                         commit: installation.commit, tree: installation.tree, engineVersion: 1, update: nil)
        let envelope = try signedEnvelope(manifest, publicKeyRef: installation.publicKeyRef) { try key.signature(for: $0).derRepresentation }
        let directory = root.appendingPathComponent(try runtimeBuildId(object(manifest["build"])))
        try fm.moveItem(at: staging, to: directory)
        let file = directory.appendingPathComponent(manifestFile)
        let encoded = try canonical(envelope)
        try encoded.write(to: file)
        let body = directory.appendingPathComponent("payload")
        func writable() throws -> Bool {
            let attrs = try fm.attributesOfItem(atPath: directory.path)
            return (attrs[.posixPermissions] as! NSNumber).intValue & 0o200 != 0
        }
        var verifications = 0
        let verify: (URL, Object) throws -> Object = { path, value in
            verifications += 1
            #expect(path == directory)
            #expect(try writable())
            let verified = try installation.verify(value)
            let hash = try string(object(verified["build"]), "artifactDigest")
            try require(try artifactDigest(path) == hash, "Version payload digest mismatch")
            return verified
        }

        var unsigned = envelope, proof = try object(envelope["proof"])
        proof["signature"] = "AA=="
        unsigned["proof"] = proof
        try canonical(unsigned).write(to: file)
        #expect(throws: (any Error).self) { try resumeFirstMacVersion(directory, installation: installation, verify: verify) }
        #expect(verifications == 1)
        #expect(try writable())
        try encoded.write(to: file)

        try Data("changed payload".utf8).write(to: body)
        #expect(throws: (any Error).self) { try resumeFirstMacVersion(directory, installation: installation, verify: verify) }
        #expect(verifications == 2)
        #expect(try writable())
        try payload.write(to: body)

        let other = root.appendingPathComponent("other")
        try fm.createSymbolicLink(at: other, withDestinationURL: directory)
        #expect(throws: (any Error).self) { try resumeFirstMacVersion(other, installation: installation, verify: verify) }
        try fm.removeItem(at: file)
        let otherManifest = root.appendingPathComponent("outside.json")
        try encoded.write(to: otherManifest)
        try fm.createSymbolicLink(at: file, withDestinationURL: otherManifest)
        #expect(throws: (any Error).self) { try resumeFirstMacVersion(directory, installation: installation, verify: verify) }
        #expect(verifications == 2)
        #expect(try writable())

        try fm.removeItem(at: file)
        var wrongSource = manifest
        wrongSource["sourceTree"] = String(repeating: "3", count: 40)
        let wrongEnvelope = try signedEnvelope(wrongSource, publicKeyRef: installation.publicKeyRef) { try key.signature(for: $0).derRepresentation }
        try canonical(wrongEnvelope).write(to: file)
        #expect(throws: (any Error).self) { try resumeFirstMacVersion(directory, installation: installation, verify: verify) }
        #expect(verifications == 3)
        #expect(try writable())
        try encoded.write(to: file)
        let resumed = try resumeFirstMacVersion(directory, installation: installation, verify: verify)
        #expect(verifications == 4)
        #expect(try writable() == false)
        #expect(try canonical(resumed) == encoded)
        #expect(try Data(contentsOf: body) == payload)
    }

    @Test func testPublishedFirstTargetRecoversItsSealAndRejectsLinks() throws {
        let root = URL(fileURLWithPath: try resolvedPath(fm.temporaryDirectory))
            .appendingPathComponent("rawdesk-s3-6-" + UUID().uuidString)
        try createDirectory(root)
        defer { try? discardBuildDirectory(root) }
        let (installation, buildKey, fingerprint) = try signingIdentity(in: root)
        let repository = installation.repository, commit = installation.commit, tree = installation.tree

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
                        #expect(from == staged)
                        #expect(to == directory)
                        let mode = try fm.attributesOfItem(atPath: from.path)[.posixPermissions] as! NSNumber
                        #expect(mode.intValue & 0o200 != 0)
                        try renamePublishedVersion(from, to)
                        operations.append("rename")
                    }, sealPath: { path in
                        try seal(path)
                        operations.append(path == directory ? "seal final directory" : "seal " + path.lastPathComponent)
                    })
        #expect(operations == ["seal runtime", "seal build-manifest.json", "rename", "seal final directory"])
        try createDirectory(staged)
        try bytes.write(to: staged.appendingPathComponent("runtime"))
        func interruptSeal() throws { try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: directory.path) }
        func sealed() throws -> Bool {
            let mode = try fm.attributesOfItem(atPath: directory.path)[.posixPermissions] as! NSNumber
            return mode.intValue & 0o222 == 0
        }
        try interruptSeal()
        try publish(staged, in: packages, envelope: signed, installation: installation, fingerprint: fingerprint, target: target)
        #expect(try sealed())
        try interruptSeal()
        var resumed: [URL] = []
        let reused = try firstTargetPackage(in: [directory], target: target, installation: installation, fingerprint: fingerprint,
                                            sealPath: { path in
                                                resumed.append(path)
                                                try seal(path)
                                            })
        #expect(resumed == [directory])
        #expect(reused?["directory"] as? String == directory.path)
        #expect(try same(reused?["signed"], signed))
        #expect(try sealed())
        #expect(try Data(contentsOf: directory.appendingPathComponent("runtime")) == bytes)

        try interruptSeal()
        let elsewhere = root.appendingPathComponent("elsewhere")
        try fm.moveItem(at: directory, to: elsewhere)
        try fm.createSymbolicLink(at: directory, withDestinationURL: elsewhere)
        #expect(throws: (any Error).self) { try firstTargetPackage(in: [directory], target: target, installation: installation, fingerprint: fingerprint) }
        #expect(throws: (any Error).self) { try publish(staged, in: packages, envelope: signed, installation: installation, fingerprint: fingerprint, target: target) }
    }

    @Test func testMacPackerMatchesTargetGoldenBytes() throws {
        var repo = URL(fileURLWithPath: #filePath)
        for _ in 0..<8 { repo.deleteLastPathComponent() }
        let vectors = try parse(Data(contentsOf: repo.appendingPathComponent("apps/supervisor/test/stage-3/task-6/digest-vectors.json")))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("rawdesk-s3-6-" + UUID().uuidString)
        try createDirectory(root)
        defer { try? FileManager.default.removeItem(at: root) }
        for entry in try #require(vectors["entries"] as? [Object]) {
            let file = root.appendingPathComponent(try string(entry, "path"))
            let raw = try #require(entry["hex"] as? String)
            let data = Data(stride(from: 0, to: raw.count, by: 2).map { offset in
                UInt8(raw.dropFirst(offset).prefix(2), radix: 16)!
            })
            let mode = try integer(entry, "mode")
            switch try string(entry, "kind") {
            case "directory": try createDirectory(file)
            case "link":
                try fm.createSymbolicLink(atPath: file.path, withDestinationPath: String(decoding: data, as: UTF8.self))
                #expect(lchmod(file.path, mode_t(mode)) == 0)
                continue
            default: try data.write(to: file)
            }
            try fm.setAttributes([.posixPermissions: mode], ofItemAtPath: file.path)
        }
        try Data("outside digest".utf8).write(to: root.appendingPathComponent(manifestFile))
        let paths = try #require(vectors["executablePaths"] as? [String])
        #expect(try executablePaths(in: root) == ["a!"])
        #expect(try artifactDigest(root) == string(vectors, "darwinV1"))
        #expect(try artifactDigest(root, executablePaths: paths) == string(vectors, "portableV2"))
        #expect(throws: (any Error).self) {
            try artifactDigest(root, executablePaths: paths + paths.map { $0.decomposedStringWithCanonicalMapping })
        }
    }
}

// The installation slice runs these tests with its staged package; a plain test run skips them.
private func provided(_ names: [String]) -> Bool {
    names.allSatisfy { ProcessInfo.processInfo.environment[$0] != nil }
}
