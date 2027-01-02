import Foundation
import Testing
@testable import BuckyKit

func fixture<T: Decodable>(_ name: String, as type: T.Type = T.self) throws -> T {
    let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Fixtures"))
    return try JSONDecoder().decode(T.self, from: Data(contentsOf: url))
}

/// What the web client's own code says of the same inputs (scripts/fixtures.mjs).
@Suite("The web's rules") struct RulesTests {
    struct BubbleCase: Decodable { var text: String; var messages: [String]; var soFar: [String]; var settled: String }

    @Test func splitsAReplyIntoMessages() throws {
        for sample in try fixture("bubbles", as: [BubbleCase].self) {
            #expect(Bubbles.messages(in: sample.text) == sample.messages)
            #expect(Bubbles.soFar(sample.text) == sample.soFar)
            #expect(Bubbles.settled(sample.text) == sample.settled)
        }
    }

    struct Growing: Decodable {
        struct Moment: Decodable { var end: Int; var messages: [String] }
        var text: String
        var soFar: [Moment]
    }

    @Test func splitsAReplyWhileItIsWritten() throws {
        for sample in try fixture("growing", as: [Growing].self) {
            for moment in sample.soFar { #expect(Bubbles.soFar(sample.text.slice(0, moment.end)) == moment.messages) }
        }
    }

    struct TurnCase: Decodable {
        struct Item: Decodable, Equatable { var id: String; var passing: Bool; var growing: Bool; var shows: String }
        struct Folded: Decodable { var before: Int; var messages: Int }
        var steps: [Step]
        var reply: String?
        var draft: String?
        var files: [BuckyKit.Attachment]?
        var items: [Item]
        var folded: Folded
    }

    @Test func drawsATurn() throws {
        for sample in try fixture("turns", as: [TurnCase].self) {
            let items = TurnTimeline.items(steps: sample.steps, reply: sample.reply ?? "", draft: sample.draft ?? "", files: sample.files ?? [])
            let shown = items.map { item in
                let shows = switch item.content {
                case .words(let words): words
                case .file(let file): file.name
                case .message(let id): String(id)
                }
                return TurnCase.Item(id: item.id, passing: item.isPassing, growing: item.isGrowing, shows: shows)
            }
            #expect(shown == sample.items)
            #expect(TurnTimeline.foldedBefore(items) == (sample.folded.before, sample.folded.messages))
        }
    }

    struct ProgressCase: Decodable {
        struct Down: Decodable { var offline: Bool; var lost: Bool }
        struct Says: Decodable { var status: String; var quiet: Bool?; var halted: String? }
        var bot: Bot
        var turn: Turn
        var steps: [Step]
        var running: Int
        var writing: Bool
        var down: Down
        var says: Says
    }

    @Test func saysWhatAnUnfinishedTurnDoes() throws {
        for sample in try fixture("progress", as: [ProgressCase].self) {
            let progress = TurnProgress.of(sample.bot, LiveTurn(turn: sample.turn, steps: sample.steps, draft: ""), running: sample.running, writing: sample.writing, offline: sample.down.offline, lost: sample.down.lost)
            #expect(progress.status == sample.says.status)
            #expect(progress.isQuiet == (sample.says.quiet ?? false))
            #expect(progress.halt.map { "\($0)" } == sample.says.halted)
        }
    }

    struct MentionCase: Decodable { var before: String; var after: String; var mentions: [Mention]; var moved: [Mention] }

    @Test func keepsMentionsThroughAnEdit() throws {
        for sample in try fixture("mentions", as: [MentionCase].self) {
            #expect(Mentions.moved(sample.mentions, from: sample.before, to: sample.after) == sample.moved)
        }
    }

    struct ReplyCase: Decodable { var text: String; var bots: [Bot]; var selected: [Mention]; var found: [Mention] }

    @Test func findsTheBotsThatAReplyNames() throws {
        for sample in try fixture("replies", as: [ReplyCase].self) {
            var bots = NamedBots(sample.bots)
            bots.selected = sample.selected
            #expect(bots.found(in: sample.text) == sample.found, "\(sample.text)")
        }
    }

    @Test func drawsANamedBotAsItLooksNow() throws {
        let bot = { (look: String) in try JSONDecoder().decode(Bot.self, from: Data(#"{"id":"b","name":"Test","online":true,"state":"ready","paused":false,"harness":"claude","avatarSeed":"first"\#(look)}"#.utf8)) }
        let mention = { Mention(bot: "b", seed: $0, name: "Test", start: 0) }
        #expect(try bot("").seed == "first")
        let bots = NamedBots([try bot(#","look":"gem-1""#)])
        #expect(bots.seed(of: mention("first")) == "gem-1")
        #expect(bots.seed(of: mention("of an older bot")) == "of an older bot")
        #expect(bots.found(in: "@Test") == [mention("first")])
    }

    struct Gaze: Decodable, Equatable {
        var left: Double
        var right: Double

        func matches(_ room: GazeRoom) -> Bool { abs(left - room.left) < 1e-9 && abs(right - room.right) < 1e-9 }
    }

    struct StoneCase: Decodable {
        var seed: String
        var path: String
        var width: Double
        var height: Double
        var angle: Double
        var spacing: Double
        var gaze: Gaze
        var colors: [String]
        var markings: [StoneDesign.Band]
        var opacity: Double
        var specks: String
    }

    @Test func drawsTheSameStone() throws {
        for sample in try fixture("stones", as: [StoneCase].self) {
            let stone = StoneDesign(seed: sample.seed)
            #expect(stone.path == sample.path, "\(sample.seed)")
            #expect(stone.markings == sample.markings, "\(sample.seed)")
            #expect([stone.width, stone.height, stone.angle, stone.spacing, stone.opacity] == [sample.width, sample.height, sample.angle, sample.spacing, sample.opacity])
            #expect([stone.highlight, stone.body, stone.shadow, stone.cast, stone.accent, stone.quartz].map(\.css) == sample.colors)
            #expect(sample.gaze.matches(stone.gaze), "\(sample.seed)")
            #expect(stone.specks == sample.specks)
        }
    }

    struct GemCase: Decodable {
        struct Facet: Decodable, Equatable { var path: String; var color: String }
        var seed: String
        var path: String
        var width: Double
        var height: Double
        var eyes: Double
        var spacing: Double
        var gaze: Gaze
        var facets: [Facet]
        var table: String
        var glare: String
        var sparkle: String
        var colors: [String]
    }

    @Test func drawsTheSameGem() throws {
        for sample in try fixture("gems", as: [GemCase].self) {
            let gem = GemDesign(seed: sample.seed)
            #expect([gem.path, gem.table, gem.glare, gem.sparkle] == [sample.path, sample.table, sample.glare, sample.sparkle], "\(sample.seed)")
            #expect(gem.facets.map { GemCase.Facet(path: $0.path, color: $0.color.css) } == sample.facets, "\(sample.seed)")
            #expect([gem.width, gem.height, gem.eyes, gem.spacing] == [sample.width, sample.height, sample.eyes, sample.spacing])
            #expect([gem.highlight, gem.body, gem.edge, gem.cast].map(\.css) == sample.colors)
            #expect(sample.gaze.matches(gem.gaze), "\(sample.seed)")
        }
    }

    struct GroundCase: Decodable {
        struct Mark: Decodable { var path: String; var width: Double; var calm: [Double]; var vivid: [Double] }
        var seed: String
        var marks: [Mark]
        var edges: String
        var glare: String
        var sparkles: [String]
    }

    @Test func drawsTheSameGround() throws {
        func isClose(_ paint: StoneDesign.Paint, _ css: [Double]) -> Bool {
            zip([paint.lightness, paint.chroma / 0.004, paint.hue], css).allSatisfy { abs($0 - $1) < 1e-9 }
        }
        for sample in try fixture("grounds", as: [GroundCase].self) {
            let ground = LookGround(seed: sample.seed)
            #expect(ground.marks.map(\.path) == sample.marks.map(\.path), "\(sample.seed)")
            #expect(ground.marks.map(\.width) == sample.marks.map(\.width), "\(sample.seed)")
            #expect(zip(ground.marks, sample.marks).allSatisfy { isClose($0.calm, $1.calm) && isClose($0.vivid, $1.vivid) }, "\(sample.seed)")
            #expect([ground.edges, ground.glare] + ground.sparkles == [sample.edges, sample.glare] + sample.sparkles, "\(sample.seed)")
        }
    }

    struct MoveCase: Decodable {
        struct Landing: Decodable { var at: Double; var force: Double }
        var name: String
        var ms: Double
        var body: [[Double]]
        var eyes: [[Double]]
        var shadow: [[Double]]
        var spin: [[Double]]
        var landings: [Landing]
    }

    @Test func movesTheSame() throws {
        let moves: [String: StoneMove] = [
            "hop": .hops([6], weight: 0.8), "hops": .hops([13, 6, 3], weight: 1.1), "flip": .flip(clockwise: false, weight: 1.25),
            "wiggle": .wiggle, "nod": .nod, "tilt": .tilt(-9, ms: 1700),
        ]
        func isClose(_ a: [Double], _ b: [Double]) -> Bool { a.count == b.count && zip(a, b).allSatisfy { abs($0 - $1) < 1e-9 } }
        func numbers(_ frames: [StoneMove.Frame]) -> [[Double]] {
            frames.map { [$0.at, $0.pose.x, $0.pose.y, $0.pose.wide, $0.pose.tall, $0.pose.degrees, $0.pose.opacity, $0.ease.x1, $0.ease.y1, $0.ease.x2, $0.ease.y2] }
        }
        for sample in try fixture("moves", as: [MoveCase].self) {
            let move = try #require(moves[sample.name])
            #expect(abs(move.ms - sample.ms) < 1e-9)
            for (own, web) in [(move.body, sample.body), (move.eyes, sample.eyes), (move.shadow, sample.shadow), (move.spin, sample.spin)] {
                // The ease of the last frame leads nowhere.
                let (own, web) = (numbers(own).map { $0[0] == move.ms ? Array($0.prefix(7)) : $0 }, web.map { abs($0[0] - sample.ms) < 1e-9 ? Array($0.prefix(7)) : $0 })
                #expect(own.count == web.count && zip(own, web).allSatisfy(isClose), "\(sample.name)")
            }
            #expect(isClose(move.landings.flatMap { [$0.at, $0.force] }, sample.landings.flatMap { [$0.at, $0.force] }))
        }
    }

    @Test func aStoneLeavesTheGroundAndComesToRest() {
        let hop = StoneMove.hops([9, 4], weight: 1.2)
        let heights = stride(from: 0, through: hop.ms, by: 4).map { -hop.pose(of: \.body, at: $0).y }
        #expect(abs(heights.max()! - 9 / 1.2) < 0.01 && heights.min()! > -1e-9)
        for landing in hop.landings { #expect(abs(hop.pose(of: \.body, at: landing.at).y) < 1e-9) }
        #expect(hop.pose(of: \.body, at: 0) == .init() && hop.pose(of: \.body, at: hop.ms + 50) == .init())
        #expect(hop.pose(of: \.spin, at: 300) == .init())
        let flip = StoneMove.flip(clockwise: true)
        #expect(flip.pose(of: \.spin, at: 100).degrees == 0 && flip.pose(of: \.spin, at: flip.ms).degrees == 360)
        // CSS says that `ease-in-out` is half done at half time.
        #expect(abs(StoneMove.Ease.inOut(0.5) - 0.5) < 1e-6 && abs(StoneMove.Ease.in(0.5) - 0.3153568) < 1e-5)
    }

    @Test func drawsStonesAndGemsUnlikeTheOthers() {
        let drawn = (0..<60).map { _ in BotLook.draw(besides: ["first", "gem-1"]) }
        #expect(Set(drawn).count == 60)
        #expect(drawn.contains(where: BotLook.isGem) && !drawn.allSatisfy(BotLook.isGem))
        var pool = ["first", "second"]
        #expect(BotLook.seed(unlike: ["first"]) { pool.isEmpty ? "first" : pool.removeFirst() } == "second")
    }
}
