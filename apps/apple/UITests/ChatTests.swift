#if os(iOS)
import CoreLocation
import XCTest

/// Up to the owner's bots, from an app that nobody signed in to.
@MainActor final class SignInTests: XCTestCase {
    func testSignsInWithOnePressAndAnAccount() async throws {
        continueAfterFailure = false
        guard (try? await URLSession.shared.data(from: URL(string: ChatTests.origin)!)) != nil else { throw XCTSkip("Start apps/apple/dev/server.mjs first") }
        let app = XCUIApplication()
        app.launchEnvironment = ["BUCKY_ORIGIN": ChatTests.origin, "BUCKY_SESSION": "nobody"]
        app.launch()
        let button = app.buttons["Sign in with Google"]
        XCTAssertTrue(button.waitForExistence(timeout: 15))
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.lifetime = .keepAlways
        add(shot)
        button.tap()
        let allows = XCUIApplication(bundleIdentifier: "com.apple.springboard").alerts.buttons.element(boundBy: 1)
        XCTAssertTrue(allows.waitForExistence(timeout: 10), "iOS did not ask")
        allows.tap()
        let account = app.links["Continue as the owner"]
        XCTAssertTrue(account.waitForExistence(timeout: 15), "It did not open at Google")
        account.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label == 'Test' OR label BEGINSWITH 'Test,'")).firstMatch.waitForExistence(timeout: 15), "It is not signed in")
    }
}

/// What a person does on an iPhone or iPad, up to the bot's answer. The bots are those of `node apps/apple/dev/server.mjs`.
@MainActor final class ChatTests: XCTestCase {
    static let origin = ProcessInfo.processInfo.environment["BUCKY_ORIGIN"] ?? "http://127.0.0.1:8797"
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

    func testLooksThroughThePicturesOfAChat() {
        send("pictures")
        tap("tower.png")
        waitFor("2 of 3")
        app.swipeLeft()
        waitFor("3 of 3")
        app.images["chart.png"].firstMatch.swipeDown(velocity: .fast)
        XCTAssertTrue(app.buttons["Close"].waitForNonExistence(timeout: 5), "The picture did not go back")
        XCTAssertTrue(app.buttons["chart.png"].isHittable)
    }

    func testLooksThroughTheDocumentsOfAChat() {
        send("files")
        waitFor("The numbers are in")
        tap("report.pdf, 705 B")
        waitFor("2 of 5")
        app.swipeLeft()
        waitFor("3 of 5")
        waitFor("revenue")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)))
        waitFor("sales.csv, 119 B")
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
