// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "RawDeskUpdater",
    platforms: [.macOS(.v13)],
    products: [.executable(name: "RawDeskUpdater", targets: ["RawDeskUpdater"])],
    dependencies: [.package(path: "../key-agent")],
    targets: [.executableTarget(name: "RawDeskUpdater", dependencies: [
        .product(name: "KeyAgentIPC", package: "key-agent")
    ], linkerSettings: [.linkedFramework("Security"), .linkedLibrary("sqlite3")]),
    .testTarget(name: "RawDeskUpdaterTests", dependencies: ["RawDeskUpdater"])]
)
