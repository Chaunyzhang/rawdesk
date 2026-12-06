import Foundation
@testable import RawDeskUpdater

let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
do {
    let items = try signingPlan(root, requireDeviceAddon: CommandLine.arguments[2] == "build")
    print(items.map(\.path).joined(separator: "\n"))
} catch {
    FileHandle.standardError.write(Data(String(describing: error).utf8))
    exit(1)
}
