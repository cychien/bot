// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "BuckyKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "BuckyKit", targets: ["BuckyKit"])],
    dependencies: [
        .package(url: "https://github.com/swiftlang/swift-markdown.git", from: "0.6.0"),
    ],
    targets: [
        .target(name: "BuckyKit", dependencies: [.product(name: "Markdown", package: "swift-markdown")]),
        .testTarget(name: "BuckyKitTests", dependencies: ["BuckyKit"], resources: [.copy("Fixtures")]),
    ]
)
