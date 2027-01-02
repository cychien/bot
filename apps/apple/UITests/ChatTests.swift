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
        app.resetAuthorizationStatus(for: .location)
        launch()
        // An iPad shows the bots and the chat side by side, and is in the chat from the start.
        if UIDevice.current.userInterfaceIdiom == .phone { app.buttons.matching(NSPredicate(format: "label == 'Test' OR label BEGINSWITH 'Test,'")).firstMatch.tap() }
        tap("New session")
    }

    func testReadsTheReplyToAMessage() {
        send("hello there")
        waitFor("Got it: “hello there”")
    }

    func testPutsTheKeyboardAway() {
        let (message, keyboard) = (app.textViews["Message"], app.keyboards.firstMatch)
        func point(_ y: CGFloat) -> XCUICoordinate { app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 200, dy: y)) }
        func leaves(_ why: String, _ act: () -> Void) {
            message.tap()
            XCTAssertTrue(keyboard.waitForExistence(timeout: 10), "There is no keyboard")
            act()
            XCTAssertTrue(keyboard.waitForNonExistence(timeout: 5), why)
        }
        XCTAssertTrue(message.waitForExistence(timeout: 10))
        leaves("A tap on a new chat did nothing") { point(300).tap() }
        leaves("A drag down a new chat did nothing") { point(250).press(forDuration: 0.05, thenDragTo: point(message.frame.midY)) }
        leaves("A flick down the composer did nothing") { point(message.frame.midY).press(forDuration: 0.01, thenDragTo: point(message.frame.midY + 120), withVelocity: .fast, thenHoldForDuration: 0) }
        send("hello there")
        waitFor("Got it: “hello there”")
        leaves("A tap on a message did nothing") { app.staticTexts["Got it: “hello there”."].firstMatch.tap() }
        leaves("A drag down the chat did nothing") { point(250).press(forDuration: 0.05, thenDragTo: point(message.frame.midY)) }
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

    func testTellsWhatIsNewOnce() async throws {
        addTeardownBlock { try await Self.announce("") }
        try await Self.announce("title=An+older+update&body=It+was+here+before.&at=1750000000000")
        try await Self.announce("title=Hello+from+Bucky&body=Your+bots+learned+something.&details=Here+is+**how**+it+works.")
        launch()
        let more = app.buttons["Learn more"]
        XCTAssertTrue(more.waitForExistence(timeout: 20), "what is new never came up")
        more.tap()
        XCTAssertTrue(app.navigationBars["What’s new"].waitForExistence(timeout: 5), "it led nowhere")
        let (newest, older) = (app.staticTexts["Hello from Bucky"], app.staticTexts["An older update"])
        XCTAssertTrue(older.waitForExistence(timeout: 10), "the older update is missing")
        XCTAssertLessThan(newest.frame.minY, older.frame.minY)
        XCTAssertTrue(app.staticTexts["June 15, 2025"].exists)
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.lifetime = .keepAlways
        add(shot)
        try await Task.sleep(for: .seconds(1))
        launch()
        XCTAssertFalse(more.waitForExistence(timeout: 6), "it came up again")
    }

    private func launch() {
        let app = app
        app.launchEnvironment = ["BUCKY_ORIGIN": Self.origin, "BUCKY_SESSION": "cs_phone"]
        app.launch()
    }

    private static func announce(_ form: String) async throws {
        var request = URLRequest(url: URL(string: origin + "/__dev/announcement")!)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "content-type")
        request.httpBody = Data(form.utf8)
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
    }

    func testClearsTheInbox() {
        let words = (1...3).map { "later \($0) of \(UUID().uuidString.prefix(6))" }
        for (at, each) in words.enumerated() {
            if at > 0 { tap("New session") }
            send(each)
        }
        app.navigationBars.buttons.firstMatch.tap()
        tap("Inbox")
        func row(_ words: String) -> XCUIElement { app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS 'Finished'", "“\(words)”")).firstMatch }
        func leaves(_ words: String, _ why: String) { XCTAssertTrue(row(words).waitForNonExistence(timeout: 10), why) }
        for each in words { XCTAssertTrue(row(each).waitForExistence(timeout: 30), "The reply to \(each) is not listed") }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.lifetime = .keepAlways
        add(shot)
        drag(row(words[2]), by: -340)
        leaves(words[2], "The full swipe did not clear it")
        drag(row(words[1]), by: -110)
        tap("Read")
        leaves(words[1], "The button behind the row did not clear it")
        row(words[0]).tap()
        waitFor("Got it: “\(words[0])”")
        app.navigationBars.buttons.firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Inbox"].firstMatch.waitForExistence(timeout: 10))
        leaves(words[0], "It stayed after it was opened")
    }

    func testShufflesTheLookOfANewBot() {
        if UIDevice.current.userInterfaceIdiom == .phone { app.navigationBars.buttons.firstMatch.tap() }
        tap("New bot")
        let name = app.textFields["Name"]
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        for _ in 0..<6 {
            tap("Shuffle")
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.lifetime = .keepAlways
            add(shot)
        }
        XCTAssertTrue(app.buttons["Add a picture"].exists)
        name.tap()
        name.typeText("Jewel")
        XCTAssertTrue(app.buttons["Create"].isEnabled)
    }

    func testShufflesTheLookOfABot() {
        app.navigationBars.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Test'")).firstMatch.tap()
        func photograph() {
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.lifetime = .keepAlways
            add(shot)
        }
        tap("Edit")
        for _ in 0..<2 {
            tap("Shuffle")
            photograph()
        }
        tap("Save")
        XCTAssertTrue(app.buttons["Shuffle"].waitForNonExistence(timeout: 10), "It did not save")
        photograph()
    }

    func testMarksASessionReadInHistory() {
        let words = "later \(UUID().uuidString.prefix(6))"
        send(words)
        tap("New session")
        tap("History")
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", words)).firstMatch
        let isNew = NSPredicate(format: "label CONTAINS 'New reply'")
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: isNew, evaluatedWith: row)], timeout: 30), .completed, "The reply is not marked")
        drag(row, by: -340)
        XCTAssertEqual(XCTWaiter().wait(for: [expectation(for: NSCompoundPredicate(notPredicateWithSubpredicate: isNew), evaluatedWith: row)], timeout: 10), .completed, "It is still marked")
    }

    private func drag(_ row: XCUIElement, by distance: CGFloat) {
        let start = row.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0.5)).withOffset(CGVector(dx: -8, dy: 0))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: distance, dy: 0)), withVelocity: .default, thenHoldForDuration: 0.3)
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.lifetime = .keepAlways
        add(shot)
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
