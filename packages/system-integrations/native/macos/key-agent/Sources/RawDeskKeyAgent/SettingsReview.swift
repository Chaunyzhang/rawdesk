import Foundation
import JavaScriptCore
import KeyAgentSupport

// Evaluate only the review program compiled into this signer. JSON supplied by
// the client is passed as string arguments, with the hash calculated here.
private func reviewText(_ method: String, _ arguments: [String]) throws -> String {
    guard let context = JSContext(), let program = context.evaluateScript(settingsReviewSource), context.exception == nil else {
        throw Failure("INVALID_ARGUMENT")
    }
    let result = program.invokeMethod(method, withArguments: arguments)
    if let error = context.exception {
        throw Failure(error.forProperty("message")?.toString() == "OWNER_DIGEST_MISMATCH" ? "OWNER_DIGEST_MISMATCH" : "INVALID_ARGUMENT")
    }
    guard let result, result.isString, let prompt = result.toString() else { throw Failure("INVALID_ARGUMENT") }
    return prompt
}

func settingsPrompt(_ challenge: Data, details: String) throws -> String {
    guard let raw = String(data: challenge, encoding: .utf8) else { throw Failure("INVALID_ARGUMENT") }
    return try reviewText("settingsReview", [raw, details, digest(Data(details.utf8))])
}

func desktopEnrollmentPrompt(_ instance: String) throws -> String {
    try reviewText("desktopEnrollmentPrompt", [instance])
}
