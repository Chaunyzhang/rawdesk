import Foundation
import KeyAgentSupport
import Security

// Run the service's actual verifier and prompt builder with a simulated local
// authentication decision. No vault, keychain, or graphical session is opened.
let input = try object(FileHandle.standardInput.readDataToEndOfFile())
var prompt: String?
var signed = false
var result: Object = [:]
func presence(_ text: String) throws {
    prompt = text
    if let error = input["presenceError"] as? String { throw Failure(error) }
}
func testKey() throws -> SecKey {
    let attrs: [CFString: Any] = [kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom, kSecAttrKeySizeInBits: 256,
                                  kSecAttrIsPermanent: false]
    guard let key = SecKeyCreateRandomKey(attrs as CFDictionary, nil) else { throw Failure("TEST_KEY_UNAVAILABLE") }
    return key
}
do {
    if let enrollment = input["enroll"] as? String {
        let key = try testKey()
        guard let pub = SecKeyCopyPublicKey(key) else { throw Failure("TEST_KEY_UNAVAILABLE") }
        guard let instance = input["instanceId"] as? String else { throw Failure("INVALID_ARGUMENT") }
        let record = try enrollOwner(Data(enrollment.utf8), instanceId: instance,
                                     cli: true, presence: presence, registeredPoint: { try point(pub) }, signature: {
            signed = true
            return try sign($0, with: key)
        })
        result["record"] = try object(record)
    } else {
        guard let challenge = input["challenge"] as? String else { throw Failure("INVALID_ARGUMENT") }
        let data = Data(challenge.utf8)
        let signWithTestKey = input["signWithTestKey"] as? Bool == true
        let output = try confirmedChallenge(data, shown: input["shown"] as? String, cliPacket: input["packet"] as? Object,
                                            instanceId: "test", control: "owner", instanceRoot: input["instanceRoot"] as? String,
                                            presence: presence, signature: {
            if signWithTestKey {
                let key = try testKey()
                guard let pub = SecKeyCopyPublicKey(key) else { throw Failure("TEST_KEY_UNAVAILABLE") }
                result["publicKey"] = try point(pub).base64EncodedString()
                let signature = try sign($0, with: key)
                signed = true
                return signature
            }
            signed = true
            return $0
        })
        result[signWithTestKey ? "signature" : "bytes"] = output.base64EncodedString()
    }
} catch {
    result["error"] = String(describing: error)
}
result["prompt"] = prompt
result["signed"] = signed
FileHandle.standardOutput.write(try json(result))
