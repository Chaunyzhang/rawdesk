import CryptoKit
import Foundation
import KeyAgentSupport

final class MemoryVault: DeviceTLSStorage {
    var secret: Data?, record: Data?, copy: Data?
    var adds = 0, records = 0, reads = 0
    func deviceRecord() throws -> Data? { reads += 1; return record }
    func deviceCopy() throws -> Data? { copy }
    func deviceSecret(for deviceID: String) throws -> Data? { secret }
    func addDeviceSecret(_ bytes: Data, for deviceID: String) throws {
        precondition(secret == nil)
        adds += 1
        secret = bytes
    }
    func addDeviceRecord(_ fingerprint: Data) throws {
        precondition(record == nil)
        records += 1
        record = fingerprint
    }
}

@main struct Proof {
    static func main() throws {
        let vault = MemoryVault()
        func open(_ operation: String = "device-key", _ id: String = "local", enroll: Bool = true) throws -> Data {
            try deviceTLSResponse(operation: operation, request: Data(id.utf8), localDevice: "local",
                                  storage: vault, allowEnrollment: enroll)
        }
        func refuses(_ reason: String, _ work: () throws -> Data) throws {
            do { _ = try work() }
            catch let failure as Failure {
                if failure.description == reason { return }
                throw failure
            }
            throw Failure("Expected rejection " + reason)
        }
        try refuses("INVALID_ARGUMENT") { try open("enroll-device") }
        try refuses("INSTANCE_MISMATCH") { try open("device-key", "foreign") }
        precondition(vault.reads == 0)
        let der = try open()
        let key = try P256.Signing.PrivateKey(derRepresentation: der)
        let fingerprint = Data(digest(key.publicKey.derRepresentation).utf8)
        precondition(vault.record == fingerprint && vault.adds == 1 && vault.records == 1)
        vault.copy = nil
        let reopened = try open(), continuity = try open(enroll: false)
        precondition(reopened == der && continuity == der)
        for damaged in [nil, Data(), P256.Signing.PrivateKey().derRepresentation] as [Data?] {
            vault.secret = damaged
            try refuses("OWNER_KEY_UNAVAILABLE") { try open() }
            precondition(vault.secret == damaged && vault.record == fingerprint)
        }
        vault.secret = der
        vault.record = Data("damaged registration".utf8)
        try refuses("OWNER_KEY_UNAVAILABLE") { try open() }
        vault.record = fingerprint
        vault.copy = Data("wrong".utf8)
        try refuses("OWNER_KEY_UNAVAILABLE") { try open() }
        vault.record = nil
        vault.secret = nil
        vault.copy = fingerprint
        try refuses("OWNER_KEY_UNAVAILABLE") { try open() }
        precondition(vault.adds == 1 && vault.records == 1)
        // A failure between the private item and its public original can resume with that key only.
        vault.secret = der
        try refuses("OWNER_KEY_UNAVAILABLE") { try open(enroll: false) }
        let recovered = try open()
        precondition(recovered == der && vault.record == fingerprint && vault.adds == 1 && vault.records == 2)
        // Only the synthetic in-memory fixture goes over stdout to the Node TLS parser.
        print(der.base64EncodedString())
    }
}
