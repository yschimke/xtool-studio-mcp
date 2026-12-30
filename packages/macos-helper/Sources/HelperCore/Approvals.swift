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

/// Keeps the user's answers in memory only: quitting the helper forgets them. Nothing is written to disk,
/// where another program could write an approval for itself.
public final class Approvals {
    public enum Decision { case allowed, denied, ask, waiting }
    public enum Answer: Equatable {
        case deny
        case allowProcess
        /// Covers every process running the same program, including later ones. A nil date lasts until the helper quits.
        case allowProgram(until: Date?)
    }

    private let lock = NSLock()
    private let now: () -> Date
    private var answers: [ClientProcess: Bool] = [:]
    /// Keyed by the program's whole command line.
    private var programs: [[String]: Date?] = [:]
    private var asking: ClientProcess?
    private var on = true

    public init(now: @escaping () -> Date = Date.init) { self.now = now }

    /// Returns `.ask` to one caller at a time, which must then call `answer`.
    public func check(_ client: ClientProcess, program: [String]?) -> Decision {
        lock.lock(); defer { lock.unlock() }
        guard on else { return .denied }
        if let answer = answers[client] { return answer ? .allowed : .denied }
        if covers(program) { return .allowed }
        guard asking == nil else { return .waiting }
        asking = client
        return .ask
    }

    /// Looks without starting a question, for checks while a command is running.
    public func isAllowed(_ client: ClientProcess, program: [String]?) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return on && (answers[client] ?? covers(program))
    }

    public func answer(_ client: ClientProcess, program: [String]?, _ answer: Answer) {
        lock.lock(); defer { lock.unlock() }
        if asking == client { asking = nil }
        switch answer {
        case .deny: answers[client] = false
        case .allowProcess: answers[client] = true
        case .allowProgram(let until):
            // Without a command line to recognise it by, the answer can only cover this process.
            if let program { programs[program] = .some(until) } else { answers[client] = true }
        }
    }

    /// The programs with a longer approval that is still running, for the menu.
    public var allowedPrograms: [(program: [String], until: Date?)] {
        lock.lock(); defer { lock.unlock() }
        return programs.filter { isCurrent($0.value) }.map { (program: $0.key, until: $0.value) }
            .sorted { $0.program.joined(separator: " ") < $1.program.joined(separator: " ") }
    }

    public var hasAnswers: Bool {
        lock.lock(); defer { lock.unlock() }
        return !answers.isEmpty || programs.values.contains(where: isCurrent)
    }

    /// Every program has to ask again.
    public func forget() {
        lock.lock(); defer { lock.unlock() }
        answers = [:]
        programs = [:]
    }

    public var isOn: Bool {
        get { lock.lock(); defer { lock.unlock() }; return on }
        set { lock.lock(); defer { lock.unlock() }; on = newValue; if !newValue { answers = [:]; programs = [:] } }
    }

    private func covers(_ program: [String]?) -> Bool {
        guard let program, let until = programs[program] else { return false }
        return isCurrent(until)
    }

    private func isCurrent(_ until: Date?) -> Bool { until.map { $0 > now() } ?? true }
}
