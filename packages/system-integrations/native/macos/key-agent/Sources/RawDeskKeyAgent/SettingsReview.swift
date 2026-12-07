import Foundation
import JavaScriptCore
import KeyAgentSupport

// Evaluate only the review program compiled into this signer. JSON supplied by
// the client is passed as string arguments, with hashes calculated here.
private func jsFailure(_ error: JSValue) -> Failure {
    if let message = error.forProperty("message")?.toString(), !message.isEmpty,
       let first = message.first, ("A"..."Z").contains(first),
       message.allSatisfy({ $0 == "_" || ("A"..."Z").contains($0) || ("0"..."9").contains($0) }) {
        return Failure(message)
    }
    return Failure("INVALID_ARGUMENT")
}

private func evaluateReview(_ method: String, _ arguments: [String]) throws -> JSValue {
    guard let context = JSContext(), let program = context.evaluateScript(settingsReviewSource), context.exception == nil else {
        throw Failure("INVALID_ARGUMENT")
    }
    let result = program.invokeMethod(method, withArguments: arguments)
    if let error = context.exception { throw jsFailure(error) }
    guard let result else { throw Failure("INVALID_ARGUMENT") }
    return result
}

private func reviewDecision(_ method: String, _ arguments: [String]) throws -> (prompt: String, expiry: Int64) {
    let result = try evaluateReview(method, arguments)
    guard result.isObject,
          let prompt = result.forProperty("prompt"), prompt.isString, let text = prompt.toString(),
          let expiryValue = result.forProperty("expiry"), expiryValue.isNumber,
          let number = expiryValue.toNumber() else {
        throw Failure("INVALID_ARGUMENT")
    }
    return (text, try integer(number))
}

func reviewOperation(identity: Object, controlId: String, challenge: Data, details: String, binding: String) throws -> (prompt: String, expiry: Int64) {
    guard let raw = String(data: challenge, encoding: .utf8) else { throw Failure("INVALID_ARGUMENT") }
    let identityText = String(decoding: try json(identity), as: UTF8.self)
    return try reviewDecision("reviewChallenge", [
        identityText, controlId, raw, details, digest(Data(details.utf8)), binding, digest(Data(binding.utf8)),
    ])
}

func reviewShownOperation(identity: Object, controlId: String, challenge: Data, shown: String) throws -> (prompt: String, expiry: Int64) {
    guard let raw = String(data: challenge, encoding: .utf8) else { throw Failure("INVALID_ARGUMENT") }
    let identityText = String(decoding: try json(identity), as: UTF8.self)
    return try reviewDecision("reviewShownChallenge", [identityText, controlId, raw, shown])
}

func desktopEnrollmentPrompt(_ instance: String) throws -> String {
    let result = try evaluateReview("desktopEnrollmentPrompt", [instance])
    guard result.isString, let prompt = result.toString() else { throw Failure("INVALID_ARGUMENT") }
    return prompt
}
