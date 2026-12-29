// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "StudioHelper",
    platforms: [.macOS(.v13)],
    targets: [
        .target(name: "HelperCore"),
        .executableTarget(name: "HelperApp", dependencies: ["HelperCore"]),
        .testTarget(name: "HelperCoreTests", dependencies: ["HelperCore"])
    ]
)
