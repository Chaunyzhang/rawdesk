// Compiled only into the non-prod proof checkout. The shipping simulator
// acknowledges automatically. The proof's FIFO makes cancellation and a pending
// confirmation deterministic without adding a test switch to an installed agent.
#if RAWDESK_SIMULATED
import Darwin
import Foundation
import KeyAgentSupport

func simulatedPresence(_ reason: String, instance: Instance) throws {
    guard instance.id.hasPrefix("proof36-") else { throw Failure("INSTANCE_MISMATCH") }
    let decision = instance.directory.appendingPathComponent("proof-confirmation")
    let fifo = instance.directory.appendingPathComponent("proof-confirmation-fifo")
    let immediate = exists(decision)
    if !immediate && !exists(fifo) { return }
    try Data(reason.utf8).write(to: instance.directory.appendingPathComponent("proof-prompt"), options: .atomic)
    let fd = open((immediate ? decision : fifo).path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | (immediate ? O_NONBLOCK : 0))
    guard fd >= 0 else { throw Failure("Open simulated decision") }
    let input = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? input.close() }
    var st = stat()
    try check(fstat(fd, &st) == 0 && st.st_mode & S_IFMT == (immediate ? S_IFREG : S_IFIFO), "Wrong simulated decision file type")
    let response = try input.readToEnd() ?? Data()
    try check(response == Data("allow".utf8), "OWNER_CANCELLED")
}
#endif
