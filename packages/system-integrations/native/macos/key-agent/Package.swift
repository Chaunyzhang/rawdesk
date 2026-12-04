// swift-tools-version: 5.9
import PackageDescription

// The file-keychain ACL API uses the legacy CSSM types in the macOS SDK.
let cssm: [SwiftSetting] = [.unsafeFlags(["-Xfrontend", "-disable-availability-checking"])]
let package = Package(
    name: "RawDeskKeyAgent",
    platforms: [.macOS(.v13)],
    products: [
        .library(name: "KeyAgentIPC", targets: ["KeyAgentIPC"]),
        .executable(name: "RawDeskKeyAgent", targets: ["RawDeskKeyAgent"]),
        .executable(name: "RawDeskKeyInstall", targets: ["RawDeskKeyInstall"])
    ],
    targets: [
        .target(name: "KeyAgentIPC", linkerSettings: [.linkedFramework("Security"), .linkedFramework("CoreFoundation")]),
        .target(name: "KeyAgentSupport", dependencies: ["KeyAgentIPC"], path: "Sources/RawDeskKeyAgent/Shared", swiftSettings: cssm),
        .executableTarget(name: "RawDeskKeyAgent", dependencies: ["KeyAgentSupport", "KeyAgentIPC"], exclude: ["Shared"], swiftSettings: cssm),
        .executableTarget(name: "RawDeskKeyInstall", dependencies: ["KeyAgentSupport"], swiftSettings: cssm)
    ]
)
