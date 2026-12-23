// Says what this Mac's internet connection is like, one line of JSON at each change. src/connection.ts reads it.
import Foundation
import Network

struct Connection: Encodable {
  let up: Bool
  /// A phone's hotspot, or one the owner keeps low on data.
  let metered: Bool
  /// Another value is another network.
  let by: String
}

let monitor = NWPathMonitor()
monitor.pathUpdateHandler = { path in
  let by = path.availableInterfaces.prefix(1).map(\.name) + path.gateways.map { "\($0)" }
  let connection = Connection(up: path.status == .satisfied, metered: path.isExpensive || path.isConstrained, by: by.joined(separator: " "))
  FileHandle.standardOutput.write(try! JSONEncoder().encode(connection) + Data("\n".utf8))
}
monitor.start(queue: .main)

// The app's end of this pipe closes when the app is gone.
FileHandle.standardInput.readabilityHandler = { if $0.availableData.isEmpty { exit(0) } }
dispatchMain()
