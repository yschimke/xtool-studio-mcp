import AppKit
import ApplicationServices
import HelperCore

final class Helper: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let approvals = Approvals()
    private let work = DispatchQueue(label: "studio-commands")
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private var server: SocketServer?
    private var lastAction = "No commands yet"

    func applicationDidFinishLaunching(_ notification: Notification) {
        item.button?.image = NSImage(systemSymbolName: "scope", accessibilityDescription: "xTool MCP Helper")
        let menu = NSMenu()
        menu.autoenablesItems = false
        menu.delegate = self
        item.menu = menu
        let server = SocketServer(path: SocketServer.defaultPath) { [unowned self] in self.handle($0, from: $1) }
        do {
            try server.start()
            self.server = server
            if !AXIsProcessTrusted() { showSetUp() }
        } catch {
            let problem = error as? HelperError
            if problem?.code != "already_running" {
                let alert = NSAlert()
                alert.messageText = "xTool MCP Helper could not start"
                alert.informativeText = problem?.message ?? error.localizedDescription
                NSApp.activate(ignoringOtherApps: true)
                alert.runModal()
            }
            NSApp.terminate(nil)
        }
    }

    /// Opening the app again is the way in when its menu bar icon is hidden.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        showSetUp()
        return false
    }

    private func showSetUp() { RunLoop.main.perform { [self] in presentSetUp() } }

    private func presentSetUp() {
        guard NSApp.modalWindow == nil else { return }
        let trusted = AXIsProcessTrusted()
        let alert = NSAlert()
        alert.messageText = trusted ? "xTool MCP Helper is ready" : "xTool MCP Helper needs Accessibility access"
        alert.informativeText = trusted
            ? "Accessibility access is on. The helper runs from its icon in the menu bar."
            : "It uses this only to read and edit projects in xTool Studio, and has no command that starts a laser job. macOS will ask you to turn it on in System Settings."
        if trusted {
            alert.addButton(withTitle: "OK")
        } else {
            alert.addButton(withTitle: "Set Up Access…")
            alert.addButton(withTitle: "Not Now")
        }
        NSApp.activate(ignoringOtherApps: true)
        if alert.runModal() == .alertFirstButtonReturn, !trusted { setUpAccess() }
    }

    func applicationWillTerminate(_ notification: Notification) { server?.stop() }

    // MARK: Requests

    private func handle(_ data: Data, from client: ClientProcess) -> Data {
        do {
            let request = try RequestParser.parse(data)
            // Said before asking for approval, so the user is not asked to allow something that cannot work yet.
            if request.command != .status, approvals.isOn, !AXIsProcessTrusted() { throw Self.needsAccess }
            // Read now, because a program that asks and quits at once is gone before its question is drawn.
            let description = ClientDescription(pid: client.pid)
            let program = description.commandLine
            try authorize(client, description)
            let deadline = Date().addingTimeInterval(request.timeout)
            return Reply.success(try work.sync {
                guard Date() < deadline else { throw HelperError("busy", "The helper is still working on another command.") }
                let result = try run(request.command, deadline) { [approvals] in
                    guard approvals.isAllowed(client, program: program) else {
                        throw HelperError("turned_off", "Live control was turned off while the command was running. Check the project before retrying.")
                    }
                }
                let summary = request.command.summary
                DispatchQueue.main.async { self.lastAction = summary }
                return result
            })
        } catch let error as HelperError {
            return Reply.failure(error)
        } catch {
            return Reply.failure(HelperError("internal", "The helper could not complete the command."))
        }
    }

    private static let needsAccess = HelperError("accessibility_required",
        "xTool MCP Helper needs Accessibility access. Ask the user to choose Set Up Access in its menu bar menu. The app running the MCP server does not need it.")

    private func authorize(_ client: ClientProcess, _ description: ClientDescription) throws {
        let waiting = HelperError("approval_required",
            "xTool MCP Helper is asking on this Mac's screen whether to allow this connection. Ask the user to answer it, then try again.")
        switch approvals.check(client, program: description.commandLine) {
        case .allowed: return
        case .waiting: throw waiting
        case .denied:
            throw approvals.isOn
                ? HelperError("not_allowed", "The user did not allow this connection in xTool MCP Helper. Do not work round this.")
                : HelperError("turned_off", "Live control is turned off in the xTool MCP Helper menu. Only the user should turn it back on.")
        case .ask:
            // Not DispatchQueue.main: a question open inside one of its blocks would hold up all the others.
            RunLoop.main.perform { self.ask(client, description) }
            CFRunLoopWakeUp(CFRunLoopGetMain())
            throw waiting
        }
    }

    private func ask(_ client: ClientProcess, _ description: ClientDescription) {
        let alert = NSAlert()
        alert.messageText = "Allow control of xTool Studio?"
        alert.informativeText = """
            \(description.startedBy.map { "A program started by \($0)" } ?? "A program") wants to read, edit and close your Studio projects. \
            It cannot start a laser job through this helper.

            Program: \(description.program)\(description.script.map { "\nRunning: \($0)" } ?? "")
            """
        // The first button answers the Return key, so it is the safe one.
        var choices: [(title: String, answer: () -> Approvals.Answer)] = [("Don’t Allow", { .deny })]
        if description.commandLine != nil {
            alert.informativeText += """
                \n
                The two longer choices also cover restarts and anything else on your account that runs this same file, \
                whichever app starts it. You can take them back in the helper’s menu.
                """
            choices += [
                ("Allow Until This Program Quits", { .allowProcess }),
                ("Allow for 24 Hours", { .allowProgram(until: Date().addingTimeInterval(24 * 60 * 60)) }),
                ("Allow Until the Helper Quits", { .allowProgram(until: nil) })
            ]
        } else {
            alert.informativeText += "\n\nIf you allow it, this lasts until that program or the helper quits."
            choices.append(("Allow", { .allowProcess }))
        }
        choices.forEach { alert.addButton(withTitle: $0.title) }
        alert.addButton(withTitle: "Turn Off Live Control")
        NSApp.activate(ignoringOtherApps: true)
        let chosen = alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        approvals.answer(client, program: description.commandLine, choices.indices.contains(chosen) ? choices[chosen].answer() : .deny)
        if chosen == choices.count { approvals.isOn = false }
    }

    private func run(_ command: Command, _ deadline: Date, _ checkAllowed: @escaping () throws -> Void) throws -> Any {
        try checkAllowed()
        let studio = try Studio.running(deadline: deadline, checkAllowed: checkAllowed)
        let trusted = AXIsProcessTrusted()
        if command == .status {
            guard let studio else { return ["running": false, "windows": [], "accessibilityGranted": trusted] as [String: Any] }
            let titles = trusted ? studio.windowTitles() : nil
            return [
                "running": true, "processId": studio.processId, "version": studio.version ?? NSNull(),
                "windowsAvailable": titles != nil, "accessibilityGranted": trusted,
                "windows": (titles ?? []).map {
                    ["processId": studio.processId, "title": $0 ?? NSNull(), "version": studio.version ?? NSNull()] as [String: Any]
                }
            ] as [String: Any]
        }
        guard trusted else { throw Self.needsAccess }
        guard let studio else {
            if command == .snapshot { return [] as [Any] }
            return "studio_not_running"
        }
        return try StudioCommands(screen: studio).run(command, processId: studio.processId)
    }

    // MARK: Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let trusted = AXIsProcessTrusted()
        note(menu, trusted ? "Accessibility access is on" : "Accessibility access is off")
        if !trusted { add(menu, "Set Up Access…", #selector(setUpAccess)) }
        note(menu, "Last: \(lastAction)")
        menu.addItem(.separator())
        add(menu, "Allow Live Control", #selector(toggle)).state = approvals.isOn ? .on : .off
        for (program, until) in approvals.allowedPrograms {
            let name = program.dropFirst().first { $0.hasPrefix("/") } ?? program[0]
            let end = until.map { "until " + DateFormatter.localizedString(from: $0, dateStyle: .short, timeStyle: .short) } ?? "until the helper quits"
            note(menu, "Allowed \(end): \((name as NSString).abbreviatingWithTildeInPath)")
        }
        add(menu, "Ask Again for Every Program", #selector(forget)).isEnabled = approvals.hasAnswers
        add(menu, "Save Studio’s Control List…", #selector(saveControlList)).isEnabled = trusted
        menu.addItem(.separator())
        add(menu, "Quit xTool MCP Helper", #selector(quit))
    }

    private func note(_ menu: NSMenu, _ title: String) {
        menu.addItem(withTitle: title, action: nil, keyEquivalent: "").isEnabled = false
    }

    @discardableResult
    private func add(_ menu: NSMenu, _ title: String, _ action: Selector) -> NSMenuItem {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
        entry.target = self
        menu.addItem(entry)
        return entry
    }

    /// The only place that shows the system's Accessibility prompt, and only when the user asks.
    @objc private func setUpAccess() {
        _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    }

    @objc private func forget() { approvals.forget() }
    @objc private func toggle() { approvals.isOn.toggle() }
    @objc private func quit() { NSApp.terminate(nil) }

    /// Studio's labels change between versions. This lets a person attach what the helper sees to a bug report.
    /// It is a menu choice, not a command, so clients cannot ask for it.
    @objc private func saveControlList() {
        let result = work.sync { () -> Result<String, Error> in
            Result {
                guard let studio = try Studio.running(deadline: Date().addingTimeInterval(20)) else {
                    throw HelperError("studio_not_running", "Open xTool Studio first.")
                }
                return try studio.readWindows().enumerated().map { index, window in
                    "Window \(index + 1), main: \(window.isMain)\n" + window.nodes.map { node in
                        let details = [("id", node.identifier), ("title", node.title), ("value", node.value), ("label", node.label), ("url", node.url)]
                            .compactMap { name, text in text.flatMap { $0.isEmpty ? nil : "\(name)=\(String(reflecting: String($0.prefix(200))))" } }
                        let flags = [node.enabled ? nil : "disabled", node.selected ? "selected" : nil, node.focused ? "focused" : nil].compactMap { $0 }
                        return String(repeating: "  ", count: node.depth) + ([node.role] + details + flags).joined(separator: " ")
                    }.joined(separator: "\n")
                }.joined(separator: "\n\n")
            }
        }
        NSApp.activate(ignoringOtherApps: true)
        switch result {
        case .success(let text):
            let panel = NSSavePanel()
            panel.nameFieldStringValue = "studio-controls.txt"
            panel.message = "The list includes your project names and file paths. Read it before sharing it."
            guard panel.runModal() == .OK, let url = panel.url else { return }
            do { try text.write(to: url, atomically: true, encoding: .utf8) } catch { NSAlert(error: error).runModal() }
        case .failure(let error):
            let alert = NSAlert()
            alert.messageText = "Could not read xTool Studio"
            alert.informativeText = (error as? HelperError)?.message ?? error.localizedDescription
            alert.runModal()
        }
    }
}

let app = NSApplication.shared
let helper = Helper()
app.delegate = helper
app.setActivationPolicy(.accessory)
app.run()
