#if os(iOS)
import CoreLocation
import XCTest

/// What a person does on an iPhone or iPad, up to the bot's answer. The bots are those of `node apps/apple/dev/server.mjs`.
@MainActor final class ChatTests: XCTestCase {
    private static let origin = ProcessInfo.processInfo.environment["BUCKY_ORIGIN"] ?? "http://127.0.0.1:8797"
    private var app: XCUIApplication { XCUIApplication() }

    override func setUp() async throws {
        continueAfterFailure = false
        guard (try? await URLSession.shared.data(from: URL(string: Self.origin)!)) != nil else { throw XCTSkip("Start apps/apple/dev/server.mjs first") }
        let app = app
        app.launchEnvironment = ["BUCKY_ORIGIN": Self.origin, "BUCKY_SESSION": "cs_phone"]
        app.resetAuthorizationStatus(for: .location)
        app.launch()
        app.buttons.matching(NSPredicate(format: "label == 'Test' OR label BEGINSWITH 'Test,'")).firstMatch.tap()
        tap("New session")
    }

    func testReadsTheReplyToAMessage() {
        send("hello there")
        waitFor("Got it: “hello there”")
    }

    func testAnswersAQuestion() {
        send("ask")
        tap("Dark ink")
        waitFor("Got it: “Dark ink”")
        XCTAssertFalse(app.buttons["Hat yellow, as in the logo"].exists)
    }

    func testSharesWhereItsOwnerIs() {
        XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: 25.034, longitude: 121.5645))
        send("location")
        tap("Get location")
        let once = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons.firstMatch
        XCTAssertTrue(once.waitForExistence(timeout: 10), "iOS did not ask")
        once.tap()
        tap("Share once")
        waitFor("Got it: “")
    }

    private func send(_ words: String) {
        let message = app.textViews["Message"]
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        message.tap()
        message.typeText(words)
        tap("Send")
    }

    private func tap(_ name: String) {
        let button = app.buttons[name].firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 20), "There is no \(name)")
        button.tap()
    }

    private func waitFor(_ words: String) {
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch.waitForExistence(timeout: 20), "Nobody said \(words)")
    }
}
#endif
