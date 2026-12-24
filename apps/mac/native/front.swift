// Keeps what the owner is at in front. A website that opens a window brings its Chrome before everything else, which is
// right for the person who clicked and wrong when a bot did. src/front.ts tells, a line each: `bots <pid>...`, the
// processes of the bots' Chromes, and `show <pid>`, the one that the owner wants to see. This gives the front back when one
// of the bots' takes it by itself, and says the process that is in front whenever that changes.
import AppKit

let recently = 0.5
var bots = Set<pid_t>()
var owners = NSWorkspace.shared.frontmostApplication

func since(_ event: CGEventType) -> Double {
  CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: event)
}

/// Whose window the pointer is over.
func pointedAt() -> pid_t? {
  guard let pointer = CGEvent(source: nil)?.location, let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[CFString: Any]] else { return nil }
  let window = windows.first { CGRect(dictionaryRepresentation: $0[kCGWindowBounds] as! CFDictionary)?.contains(pointer) == true }
  return window?[kCGWindowOwnerPID] as? pid_t
}

/// Whether the person here brought it to the front: with a click outside of what they were at, or by switching apps from
/// the keyboard, which ends as the Command key is let go.
func byHand() -> Bool {
  if min(since(.leftMouseDown), since(.leftMouseUp)) < recently { return pointedAt() != owners?.processIdentifier }
  return since(.flagsChanged) < min(recently, since(.keyDown))
}

func cameToFront(_ app: NSRunningApplication) {
  if app != owners && bots.contains(app.processIdentifier) && !byHand() && owners?.activate() == true { return }
  owners = app
  print(app.processIdentifier)
}

func told(_ line: String) {
  let words = line.split(separator: " ")
  let pids = words.dropFirst().compactMap { pid_t($0) }
  if words.first == "bots" { bots = Set(pids) }
  if words.first == "show", let app = pids.first.flatMap(NSRunningApplication.init(processIdentifier:)) {
    owners = app
    app.activate()
  }
}

setlinebuf(stdout)
NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { note in
  if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication { cameToFront(app) }
}
Thread {
  while let line = readLine() { DispatchQueue.main.async { told(line) } }
  exit(0)
}.start()
RunLoop.main.run()
