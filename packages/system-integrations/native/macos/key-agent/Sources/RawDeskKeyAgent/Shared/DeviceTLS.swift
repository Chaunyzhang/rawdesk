import CryptoKit
import Foundation

package protocol DeviceTLSStorage {
    func deviceRecord() throws -> Data?
    func deviceCopy() throws -> Data?
    func deviceSecret(for deviceID: String) throws -> Data?
    func addDeviceSecret(_ bytes: Data, for deviceID: String) throws
    func addDeviceRecord(_ fingerprint: Data) throws
}

// The fixed agent holds its installation lock across this entire decision.
// A partial first write can only be completed with the same stored key.
package func deviceTLSResponse(operation: String, request: Data, localDevice: String,
                               storage: DeviceTLSStorage, allowEnrollment: Bool = true) throws -> Data {
    try check(operation == "device-key", "INVALID_ARGUMENT")
    try check(!localDevice.isEmpty && request == Data(localDevice.utf8), "INSTANCE_MISMATCH")
    let record = try storage.deviceRecord(), copy = try storage.deviceCopy()
    let key: P256.Signing.PrivateKey
    if let der = try storage.deviceSecret(for: localDevice) {
        guard let parsed = try? P256.Signing.PrivateKey(derRepresentation: der),
              let fromScalar = try? P256.Signing.PrivateKey(rawRepresentation: parsed.rawRepresentation),
              fromScalar.derRepresentation == der else { throw Failure("OWNER_KEY_UNAVAILABLE") }
        key = fromScalar
    } else {
        try check(allowEnrollment && record == nil && copy == nil, "OWNER_KEY_UNAVAILABLE")
        key = P256.Signing.PrivateKey()
        try storage.addDeviceSecret(key.derRepresentation, for: localDevice)
        try check(try storage.deviceSecret(for: localDevice) == key.derRepresentation, "OWNER_KEY_UNAVAILABLE")
    }
    let fingerprint = Data(digest(key.publicKey.derRepresentation).utf8)
    try check((record == nil || record == fingerprint) && (copy == nil || copy == fingerprint), "OWNER_KEY_UNAVAILABLE")
    if record == nil {
        try check(allowEnrollment, "OWNER_KEY_UNAVAILABLE")
        try storage.addDeviceRecord(fingerprint)
    }
    return key.derRepresentation
}
