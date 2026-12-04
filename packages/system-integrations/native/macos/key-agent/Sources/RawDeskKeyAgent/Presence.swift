import Foundation
import KeyAgentSupport
#if !RAWDESK_SIMULATED
import LocalAuthentication
#endif
import Security

func proveMaintenanceControl(_ key: SecKey, originalPoint: Data, instance: Instance) throws {
    maintenanceStage("candidate owner confirmation backend=\(instance.backend)")
    try confirm("确认持钥程序维护，目标本人控制端，实例 \(instance.id)", instance: instance)
    let challenge = Data("RawDesk/maintenance/control/\(instance.id)/\(UUID())".utf8)
    try verify(sign(challenge, with: key), challenge, with: publicKey(from: originalPoint))
}

func confirm(_ reason: String, instance: Instance) throws {
    #if RAWDESK_SIMULATED
    try check(instance.id != "prod" && instance.backend == "simulated", "INSTANCE_MISMATCH")
    try simulatedPresence(reason, instance: instance)
    #else
    try check(instance.backend == "system", "INSTANCE_MISMATCH")
    let context = LAContext()
    context.touchIDAuthenticationAllowableReuseDuration = 0
    defer { context.invalidate() }
    var error: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { throw Failure("OWNER_AUTH_UNAVAILABLE") }
    let done = DispatchSemaphore(value: 0)
    var result: String?
    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { ok, error in
        if !ok {
            let code = (error as NSError?)?.code
            result = [LAError.userCancel.rawValue, LAError.systemCancel.rawValue, LAError.appCancel.rawValue].contains(code) ?
                "OWNER_CANCELLED" : "OWNER_AUTH_UNAVAILABLE"
        }
        done.signal()
    }
    done.wait()
    if let result { throw Failure(result) }
    #endif
}
