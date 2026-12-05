import Foundation
import KeyAgentSupport

// Run the service's actual verifier and prompt builder with a simulated local
// authentication decision. No vault, keychain, or graphical session is opened.
let input = try object(FileHandle.standardInput.readDataToEndOfFile())
let data = Data((input["challenge"] as! String).utf8)
var prompt: String?
var signed = false
var result: Object = [:]
do {
    let output = try confirmedChallenge(data, shown: input["shown"] as? String, cliPacket: input["packet"] as? Object,
                                        instanceId: "test", control: "owner", instanceRoot: input["instanceRoot"] as? String, presence: {
        prompt = $0
        if let error = input["presenceError"] as? String { throw Failure(error) }
    }, signature: {
        signed = true
        return $0
    })
    result["bytes"] = output.base64EncodedString()
} catch {
    result["error"] = String(describing: error)
}
result["prompt"] = prompt
result["signed"] = signed
FileHandle.standardOutput.write(try json(result))
