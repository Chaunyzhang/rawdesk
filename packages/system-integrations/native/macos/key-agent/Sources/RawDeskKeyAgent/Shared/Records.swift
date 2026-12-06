import Foundation
import Security

package enum Records {
    package static func installation(_ instance: Instance, cert: SecCertificate, buildPoint: Data, key: SecKey) throws -> Data {
        let payload = try json(["purpose": "RawDesk/installation/v1", "instanceId": instance.id,
            "sourceRepository": instance.repository, "firstCommit": instance.commit, "sourceTree": instance.tree,
            "certificateSHA1": fingerprint(cert), "publicKeyRef": "sha256:" + digest(buildPoint),
            "buildPublicKey": buildPoint.base64EncodedString()])
        return try json(["payload": payload.base64EncodedString(), "signature": sign(payload, with: key).base64EncodedString()])
    }
    package static func readInstallation(_ bytes: Data, instance: Instance, cert: SecCertificate) throws -> (fields: Object, buildPoint: Data) {
        let envelope = try object(bytes)
        guard let p = envelope["payload"] as? String, let s = envelope["signature"] as? String,
              let payload = Data(base64Encoded: p), let signature = Data(base64Encoded: s),
              let pub = SecCertificateCopyKey(cert) else { throw Failure("Invalid installation record") }
        try verify(signature, payload, with: pub)
        let fields = try object(payload)
        guard let encoded = fields["buildPublicKey"] as? String, let buildPoint = Data(base64Encoded: encoded)
        else { throw Failure("Invalid registered build public key") }
        try checkBuildPoint(buildPoint, fields: fields)
        try check(fields["purpose"] as? String == "RawDesk/installation/v1" && fields["instanceId"] as? String == instance.id &&
                  fields["certificateSHA1"] as? String == fingerprint(cert) &&
                  fields["firstCommit"] is String && fields["sourceRepository"] is String, "Installation identity mismatch")
        return (fields, buildPoint)
    }
    package static func checkBuildPoint(_ bytes: Data, fields: Object) throws {
        try check(bytes.count == 65 && bytes.first == 4 && fields["publicKeyRef"] as? String == "sha256:" + digest(bytes),
                  "Build public key does not match signed installation")
    }
    package static func hashRecord(_ instance: Instance, hash: String, key: SecKey) throws -> Data {
        let payload = Data("RawDesk/key-agent.cdhash/v1\n\(instance.id)\n\(hash)".utf8)
        return try PropertyListSerialization.data(fromPropertyList: ["payload": payload, "signature": sign(payload, with: key)], format: .binary, options: 0)
    }
    package static func readHash(_ bytes: Data, instance: Instance, cert: SecCertificate) throws -> String {
        guard let obj = try PropertyListSerialization.propertyList(from: bytes, format: nil) as? [String: Data],
              let payload = obj["payload"], let signature = obj["signature"], let text = String(data: payload, encoding: .utf8),
              let pub = SecCertificateCopyKey(cert) else { throw Failure("Invalid CDHash record") }
        try verify(signature, payload, with: pub)
        let fields = text.components(separatedBy: "\n")
        try check(fields.count == 3 && fields[0] == "RawDesk/key-agent.cdhash/v1" && fields[1] == instance.id &&
                  validHex(fields[2], count: 40), "CDHash record mismatch")
        return fields[2]
    }
    package static func publish(_ instance: Instance, installation: Data, cdhash: Data, fields: Object, buildPoint: Data) throws {
        try checkBuildPoint(buildPoint, fields: fields)
        let copies = [(installation, "updater-installation.json"), (cdhash, "key-agent.cdhash"), (buildPoint, "build-public-key.x963")]
        // Check every existing copy before restoring even the first missing one.
        for (bytes, name) in copies {
            let url = instance.directory.appendingPathComponent(name)
            if exists(url) { try check(try Data(contentsOf: url) == bytes, "Conflicting public copy \(name)") }
        }
        for (bytes, name) in copies {
            let url = instance.directory.appendingPathComponent(name)
            if !exists(url) { try writeFile(bytes, to: url, replace: false) }
        }
    }
}
package struct Registration {
    package let install, cdhash: Data
    package let fields: Object
    package let hash: String
    package let cert: SecCertificate
    package let keys: [Use: SecKey]
    private let vault: Vault
    private let buildPoint: Data
    private let controlRecord: Data?
    package init(_ vault: Vault) throws {
        self.vault = vault
        guard let install = try vault.record("installation"), let hashRecord = try vault.record("cdhash"),
              let cert = try vault.certificate() else { throw Failure("Incomplete installation originals or certificate") }
        self.cert = cert
        self.install = install
        cdhash = hashRecord
        let code = try vault.requireKey(.code), build = try vault.requireKey(.build)
        _ = try vault.requireKey(.code, privateKey: false)
        _ = try vault.requireKey(.build, privateKey: false)
        (fields, buildPoint) = try Records.readInstallation(install, instance: vault.instance, cert: cert)
        hash = try Records.readHash(hashRecord, instance: vault.instance, cert: cert)
        var keys: [Use: SecKey] = [.code: code, .build: build]
        controlRecord = try vault.record("control")
        let controlPublic = try vault.key(.control, privateKey: false)
        if let key = try vault.key(.control) {
            // A crash between generating the pair and recording enrollment can
            // only be completed by another confirmed enrollment. No challenge
            // is accepted until the control record exists.
            try check(controlPublic != nil && (controlRecord != nil || !exists(vault.instance.directory.appendingPathComponent("owner-control.json"))),
                      "Missing or changed control registration")
            keys[.control] = key
        } else {
            try check(controlRecord == nil && controlPublic == nil &&
                      !exists(vault.instance.directory.appendingPathComponent("owner-control.json")), "Missing registered control key")
        }
        self.keys = keys
    }
    package func checkBuildPoint(_ bytes: Data) throws {
        try Records.checkBuildPoint(bytes, fields: fields)
    }
    package func originalBuildPoint() throws -> Data {
        guard let certificateKey = SecCertificateCopyKey(cert) else { throw Failure("Missing certificate public key") }
        _ = try vault.publicPoint(.code, registered: point(certificateKey))
        if keys[.control] != nil { _ = try vault.publicPoint(.control, registered: controlRecord) }
        return try vault.publicPoint(.build, registered: buildPoint)
    }
    package func partitionItems() throws -> [(name: String, item: SecKeychainItem)] {
        var items = [(String, SecKeychainItem)]()
        for use in Use.allCases {
            if let key = keys[use] {
                try SigningPolicy(key: key).validate()
                items.append((use.rawValue, unsafeBitCast(key, to: SecKeychainItem.self)))
            }
        }
        if let item = try vault.deviceItem() {
            items.append(("device-tls", item))
        } else {
            try check(try vault.deviceRecord() == nil && vault.deviceCopy() == nil, "OWNER_KEY_UNAVAILABLE")
        }
        return items
    }
    package func checkPartitions(_ allowed: String) throws {
        for (_, item) in try partitionItems() {
            try check(try Partition(item: item).identifiers == ["cdhash:" + allowed], "Stored partition mismatch")
        }
    }
    package func checkPublished(_ instance: Instance) throws {
        try checkBuildPoint(Data(contentsOf: instance.directory.appendingPathComponent("build-public-key.x963")))
        for (bytes, name) in [(install, "updater-installation.json"), (cdhash, "key-agent.cdhash")] {
            try check(try Data(contentsOf: instance.directory.appendingPathComponent(name)) == bytes, "Unpublished \(name)")
        }
    }
    package func publish(_ instance: Instance, buildPoint: Data) throws {
        try Records.publish(instance, installation: install, cdhash: cdhash, fields: fields, buildPoint: buildPoint)
    }
}
