import Foundation

/// A client process. `version` changes whenever the process calls exec, so a reused process ID
/// or a process that turned into another program does not inherit an approval.
public struct ClientProcess: Hashable {
    public let pid: Int32
    public let version: UInt32

    public init(pid: Int32, version: UInt32) {
        self.pid = pid
        self.version = version
    }
}

/// Keeps the user's answers in memory only: quitting the helper forgets them.
public final class Approvals {
    public enum Decision { case allowed, denied, ask, waiting }

    private let lock = NSLock()
    private var answers: [ClientProcess: Bool] = [:]
    private var asking: ClientProcess?
    private var on = true

    public init() {}

    /// Returns `.ask` to one caller at a time, which must then call `answer`.
    public func check(_ client: ClientProcess) -> Decision {
        lock.lock(); defer { lock.unlock() }
        guard on else { return .denied }
        if let answer = answers[client] { return answer ? .allowed : .denied }
        guard asking == nil else { return .waiting }
        asking = client
        return .ask
    }

    /// Looks without starting a question, for checks while a command is running.
    public func isAllowed(_ client: ClientProcess) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return on && answers[client] == true
    }

    public func answer(_ client: ClientProcess, allow: Bool) {
        lock.lock(); defer { lock.unlock() }
        if asking == client { asking = nil }
        answers[client] = allow
    }

    public var isOn: Bool {
        get { lock.lock(); defer { lock.unlock() }; return on }
        set { lock.lock(); defer { lock.unlock() }; on = newValue; if !newValue { answers = [:] } }
    }
}
