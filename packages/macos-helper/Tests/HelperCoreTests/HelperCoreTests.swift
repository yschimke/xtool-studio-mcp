import XCTest
@testable import HelperCore

private let path = "/Users/me/My tag.xs"

/// A small Studio window, laid out like Studio 1.11.9. Pressing, right-clicking or Tab changes it the way Studio would.
private final class FakeStudio: StudioScreen {
    var isMain = true
    var isComplete = true
    var url = "atomm://renderer/editor/?path=/Users/me/My tag.xs&type=localClient&fileFormat=xs"
    var controlsReadable = true
    var tabWorks = true
    var panelOpen = true
    var homeInFront = false
    var saveLabel: String?
    var extra: [UINode] = []
    var actions: [String] = []
    var keys: [FixedKey] = []
    var values: [Int: String] = [:]
    var menu: [UINode] = []
    /// Text beside the open project's tab, and whether closing it makes Studio ask about unsaved changes.
    var tabTitles = ["Other", "My tag"]
    var hasUnsavedChanges = false
    var connection = "Connected"
    var prompt: [UINode] = []
    private var isClosed = false
    private var nodes: [UINode] = []

    private func node(_ depth: Int, _ role: String, _ text: String? = nil, id: String? = nil) -> UINode {
        let isValue = role == "AXStaticText" || role == "AXTextField"
        return UINode(handle: 0, depth: depth, role: role, identifier: id, title: isValue ? nil : text, value: isValue ? text : nil)
    }

    private func editor() -> [UINode] {
        guard controlsReadable else { return [node(2, "AXGroup")] }
        var list = [node(2, "AXButton", id: "saveLocalBtn"), node(2, "AXButton", id: "layer-object")]
        if let saveLabel { list[0].title = saveLabel }
        if panelOpen {
            list += [
                node(2, "AXHeading", "Layer"), node(3, "AXOutline"),
                node(4, "AXRow"), node(5, "AXStaticText", "1"), node(5, "AXStaticText", "Cut"),
                node(4, "AXRow"), node(5, "AXStaticText", "2"), node(5, "AXStaticText", "Engrave"),
                node(5, "AXStaticText", "Object list"), node(5, "AXGroup", id: "objectScrollbarWrapper"),
                node(8, "AXStaticText", "Outline"), node(8, "AXButton"), node(8, "AXStaticText", "Power"), node(8, "AXButton")
            ]
            // The heading sits beside the layer list, not inside its last row.
            list.insert(node(3, "AXGroup"), at: list.count - 6)
        }
        return list + [
            node(2, "AXTextField", "4.5"),
            node(2, "AXStaticText", "M2"), UINode(handle: 0, depth: 2, role: "AXImage", label: "wifi"),
            node(2, "AXStaticText", connection), node(2, "AXStaticText", "85%"),
            node(2, "AXHeading", "Outline"), node(3, "AXStaticText", "Outline"), node(2, "AXStaticText", "Output"),
            node(2, "AXStaticText", "Power"), node(2, "AXStaticText", "(%)"), node(2, "AXSlider"), node(3, "AXTextField", "40"),
            node(2, "AXStaticText", "Pass"), node(3, "AXTextField", "1"),
            node(2, "AXButton", "Preview", id: "preview"), node(2, "AXButton", "Framing"), node(2, "AXButton", "Process")
        ]
    }

    func readWindows() -> [UIWindow] {
        var list = [
            node(0, "AXWindow", "xTool Studio"),
            UINode(handle: 0, depth: 1, role: "AXWebArea", title: "electron-renderer", url: "atomm://renderer/shell")
        ]
        for title in tabTitles {
            list += [node(3, "AXGroup"), node(4, "AXStaticText", title), node(4, "AXGroup", id: "close \(title)"), node(5, "AXImage")]
        }
        list += [
            // Another open tab. Its controls stay readable while it is behind.
            UINode(handle: 0, depth: 1, role: "AXWebArea", title: "Other - xTool Studio",
                   url: "atomm://renderer/editor/?path=/Users/me/Other.xs&type=localClient"),
            node(2, "AXButton", "Preview", id: "preview")
        ]
        if !isClosed {
            list.append(UINode(handle: 0, depth: 1, role: "AXWebArea", title: "My tag - xTool Studio", url: url))
            list += editor() + menu + extra + prompt
        }
        if homeInFront { list.append(UINode(handle: 0, depth: 1, role: "AXWebArea", title: "xTool Studio", url: "atomm://renderer/home")) }
        for index in list.indices { list[index].handle = index }
        nodes = list
        return [UIWindow(nodes: list, isMain: isMain, isComplete: isComplete)]
    }

    func supports(_ action: String, on handle: Int) -> Bool { action != "AXPress" || nodes[handle].role != "AXStaticText" }
    func perform(_ action: String, on handle: Int) -> Bool {
        actions.append("\(action) \(nodes[handle].role) \(nodes[handle].text.isEmpty ? nodes[handle].identifier ?? "" : nodes[handle].text)")
        if nodes[handle].identifier == "layer-object" { panelOpen = true }
        if nodes[handle].identifier == "close My tag" {
            // Studio 1.11.9 asks in the tab strip's page, which it then moves in front of the project.
            if hasUnsavedChanges {
                prompt = [
                    UINode(handle: 0, depth: 1, role: "AXWebArea", title: "electron-renderer", url: "atomm://renderer/shell"),
                    node(3, "AXGroup", "You have unsaved changes"), node(4, "AXHeading", "You have unsaved changes")
                ] + ["Discard", "Save", "Close"].map { node(4, "AXButton", $0) }
            } else { isClosed = true }
        }
        if nodes[handle].text == "Discard" { isClosed = true }
        if action == "AXShowMenu" {
            menu = [
                UINode(handle: 0, depth: 2, role: "AXMenuItem", title: "Rename"),
                UINode(handle: 0, depth: 2, role: "AXMenuItem", title: "Move to 1 2"),
                UINode(handle: 0, depth: 3, role: "AXStaticText", value: "1"),
                UINode(handle: 0, depth: 3, role: "AXStaticText", value: "2")
            ]
        } else if nodes[handle].text == "Rename" {
            menu = [UINode(handle: 0, depth: 2, role: "AXTextField", value: "Cut", focused: true)]
        }
        return true
    }
    func setValue(_ value: String, on handle: Int) -> Bool { values[handle] = value; actions.append("set \(value)"); return true }
    func currentValue(of handle: Int) -> String? { values[handle] ?? nodes[handle].value }
    func isFocused(_ handle: Int) -> Bool { nodes[handle].focused }
    func send(_ key: FixedKey) { keys.append(key); if key == .tab, tabWorks { controlsReadable = true } }
}

final class CommandTests: XCTestCase {
    private let studio = FakeStudio()
    private func run(_ command: Command) throws -> String? {
        try StudioCommands(screen: studio).run(command, processId: 7) as? String
    }

    func testSnapshot() throws {
        let editors = try XCTUnwrap(StudioCommands(screen: studio).run(.snapshot, processId: 7) as? [[String: Any]])
        XCTAssertEqual(editors.count, 2)
        XCTAssertEqual(editors[0]["active"] as? Bool, false)
        XCTAssertEqual(editors[1]["active"] as? Bool, true)
        XCTAssertEqual(editors[1]["projectPath"] as? String, path)
        XCTAssertEqual(editors[1]["title"] as? String, "My tag")
        XCTAssertEqual(editors[1]["device"] as? String, "M2")
        XCTAssertEqual(editors[1]["connection"] as? String, "connected")
        let canvas = try XCTUnwrap(editors[1]["canvas"] as? [String: Any])
        XCTAssertEqual(canvas["zoomPct"] as? Double, 85)
        XCTAssertEqual((canvas["layers"] as? [[String: Any]])?.compactMap { $0["name"] as? String }, ["Cut", "Engrave"])
        let selection = try XCTUnwrap(canvas["selection"] as? [String: Any])
        XCTAssertEqual((selection["processing"] as? [String: Any])?["powerPct"] as? Double, 40)
        XCTAssertEqual((selection["processing"] as? [String: Any])?["passes"] as? Double, 1)
        XCTAssertEqual(canvas["selectedObjectNames"] as? [String], ["Outline"])
        XCTAssertTrue(JSONSerialization.isValidJSONObject(editors))
        XCTAssertEqual(studio.actions, [])
    }

    /// Studio 1.11.9 shows an idle, connected laser as "Ready".
    func testReadyMeansConnected() throws {
        studio.connection = "Ready"
        let editors = try XCTUnwrap(StudioCommands(screen: studio).run(.snapshot, processId: 7) as? [[String: Any]])
        XCTAssertEqual(editors[1]["connection"] as? String, "connected")
        XCTAssertEqual(editors[1]["device"] as? String, "M2")
    }

    func testEditsPressOnlyTheIntendedControl() throws {
        XCTAssertEqual(try run(.openPreview(path: path)), "invoked")
        XCTAssertEqual(try run(.selectLayer(path: path, layer: "Engrave")), "invoked")
        XCTAssertEqual(try run(.selectObject(path: path, name: "Outline")), "invoked")
        XCTAssertEqual(try run(.setParameter(path: path, parameter: .powerPct, value: 55)), "invoked")
        XCTAssertEqual(studio.actions, ["AXPress AXButton Preview", "AXPress AXStaticText Engrave", "AXPress AXStaticText Outline", "set 55"])
        XCTAssertEqual(studio.keys, [])
    }

    func testMultiStepEdits() throws {
        XCTAssertEqual(try run(.moveObject(path: path, name: "Outline", layer: "Engrave", colorIndex: 2)), "invoked")
        XCTAssertEqual(studio.actions.last, "AXPress AXStaticText 2")
        studio.menu = []
        XCTAssertEqual(try run(.renameLayer(path: path, layer: "Cut", newName: "Outer")), "invoked")
        XCTAssertEqual(studio.actions.last, "set Outer")
        XCTAssertEqual(studio.keys, [.returnKey])
    }

    /// A client cannot reach Studio's Start button by using its label as a name.
    func testNamesCannotReachOtherButtons() throws {
        XCTAssertEqual(try run(.selectObject(path: path, name: "Process")), "unavailable")
        XCTAssertEqual(try run(.selectLayer(path: path, layer: "Process")), "unavailable")
        XCTAssertEqual(try run(.moveObject(path: path, name: "Process", layer: "Cut", colorIndex: 1)), "unavailable")
        XCTAssertEqual(studio.actions, [])
    }

    func testRefusesTabsThatAreNotShowing() throws {
        XCTAssertEqual(try run(.openPreview(path: "/Users/me/Other.xs")), "project_not_active")
        studio.isMain = false
        XCTAssertEqual(try run(.openPreview(path: path)), "project_not_active")
        studio.isMain = true
        studio.homeInFront = true
        XCTAssertEqual(try run(.openPreview(path: path)), "project_not_active")
        studio.homeInFront = false
        studio.url = "https://example.com/?type=localClient&path=%2FUsers%2Fme%2FMy+tag.xs"
        XCTAssertEqual(try run(.openPreview(path: path)), "project_not_active")
        XCTAssertEqual(studio.actions, [])
    }

    /// Even if a later Studio reuses the Preview button's identifier for something else.
    func testAnIdentifierAloneIsNotEnoughToPressAButton() throws {
        studio.extra = [UINode(handle: 0, depth: 2, role: "AXButton", identifier: "preview", title: "Process")]
        XCTAssertEqual(try run(.openPreview(path: path)), "invoked")
        XCTAssertEqual(studio.actions, ["AXPress AXButton Preview"])
    }

    func testRefusesIncompleteReadings() throws {
        studio.isComplete = false
        XCTAssertThrowsError(try run(.openPreview(path: path))) { XCTAssertEqual(($0 as? HelperError)?.code, "incomplete") }
        XCTAssertNoThrow(try StudioCommands(screen: studio).run(.snapshot, processId: 7))
        XCTAssertEqual(studio.actions, [])
    }

    func testStopsWhenAControlIsAmbiguous() throws {
        studio.extra = [UINode(handle: 0, depth: 2, role: "AXButton", title: "Preview")]
        XCTAssertEqual(try run(.openPreview(path: path)), "ambiguous")
        XCTAssertEqual(studio.actions, [])
    }

    func testRecognisesAnOpenPreview() throws {
        studio.extra = [UINode(handle: 0, depth: 2, role: "AXGroup", identifier: "preview-container")]
        XCTAssertEqual(try run(.openPreview(path: path)), "already_open")
        XCTAssertEqual(studio.actions, [])
    }

    func testMovesFocusIntoAnEditorItCannotReadYet() throws {
        studio.controlsReadable = false
        XCTAssertEqual(try run(.openPreview(path: path)), "invoked")
        XCTAssertEqual(try run(.openPreview(path: path)), "invoked")
        XCTAssertEqual(studio.keys, [.tab])
        studio.controlsReadable = false
        studio.tabWorks = false
        XCTAssertThrowsError(try run(.openPreview(path: path))) { XCTAssertEqual(($0 as? HelperError)?.code, "controls_unavailable") }
    }

    func testOpensTheLayersPanelWhenItIsClosed() throws {
        studio.panelOpen = false
        XCTAssertEqual(try run(.selectObject(path: path, name: "Outline")), "invoked")
        XCTAssertEqual(studio.actions, ["AXPress AXButton layer-object", "AXPress AXStaticText Outline"])
    }

    func testClosesOnlyTheNamedTab() throws {
        XCTAssertEqual(try run(.close(path: "/Users/me/Missing.xs", discard: true)), "project_not_found")
        XCTAssertEqual(studio.actions, [])
        XCTAssertEqual(try run(.close(path: path, discard: false)), "invoked")
        XCTAssertEqual(studio.actions, ["AXPress AXGroup close My tag"])
        XCTAssertEqual(studio.keys, [])
    }

    func testCloseLeavesTheUnsavedQuestionUnlessToldToDiscard() throws {
        studio.hasUnsavedChanges = true
        XCTAssertEqual(try run(.close(path: path, discard: false)), "save_prompt_pending")
        XCTAssertEqual(studio.actions, ["AXPress AXGroup close My tag"])
        // The question is about the project being shown, so a request for another one does not answer it.
        XCTAssertEqual(try run(.close(path: "/Users/me/Other.xs", discard: true)), "save_prompt_pending")
        XCTAssertEqual(studio.actions.count, 1)
        XCTAssertEqual(try run(.close(path: path, discard: false)), "save_prompt_pending")
        XCTAssertEqual(studio.actions.count, 1)
        XCTAssertEqual(try run(.close(path: path, discard: true)), "discarded")
        XCTAssertEqual(studio.actions.last, "AXPress AXButton Discard")
    }

    func testCloseCanDiscardInOneStep() throws {
        studio.hasUnsavedChanges = true
        XCTAssertEqual(try run(.close(path: path, discard: true)), "discarded")
        XCTAssertEqual(studio.actions, ["AXPress AXGroup close My tag", "AXPress AXButton Discard"])
    }

    func testCloseStopsWhenTabsShareATitle() throws {
        studio.tabTitles = ["My tag", "My tag"]
        XCTAssertEqual(try run(.close(path: path, discard: true)), "close_control_unavailable")
        XCTAssertEqual(studio.actions, [])
    }

    func testSavePressesTheIconOnlyWhileItHasNoOtherLabel() throws {
        XCTAssertEqual(try run(.save(path: path)), "invoked")
        XCTAssertEqual(studio.actions, ["AXPress AXButton saveLocalBtn"])
        studio.saveLabel = "Process"
        XCTAssertEqual(try run(.save(path: path)), "unavailable")
        XCTAssertEqual(studio.keys, [])
    }
}

final class RequestTests: XCTestCase {
    private func parse(_ json: String) throws -> Request { try RequestParser.parse(Data(json.utf8)) }
    private func code(_ json: String) -> String? {
        do { _ = try parse(json); return nil } catch { return (error as? HelperError)?.code }
    }

    func testAcceptsKnownRequests() throws {
        XCTAssertEqual(try parse(#"{"version":1,"action":"snapshot","timeoutMs":5000}"#), Request(command: .snapshot, timeout: 5))
        XCTAssertEqual(try parse(#"{"version":1,"action":"parameter","path":"/a/b.xs","parameter":"passes","value":2}"#).command,
                       .setParameter(path: "/a/b.xs", parameter: .passes, value: 2))
    }

    func testRefusesEverythingElse() {
        for action in ["start", "startJob", "frame", "process", "press", "type", "keystroke", "run"] {
            XCTAssertEqual(code(#"{"version":1,"action":"\#(action)"}"#), "unknown_action", action)
        }
        XCTAssertEqual(code(#"{"version":2,"action":"status"}"#), "unsupported_version")
        for bad in [
            "[]", "nonsense", #"{"version":1}"#,
            #"{"version":1,"action":"snapshot","bundleId":"com.apple.finder"}"#,
            #"{"version":1,"action":"snapshot","timeoutMs":999999}"#,
            #"{"version":1,"action":"preview","path":"relative.xs"}"#,
            #"{"version":1,"action":"preview","path":"/etc/passwd"}"#,
            #"{"version":1,"action":"save","path":"/a/b.xcs"}"#,
            #"{"version":1,"action":"close","path":"/a/b.xs"}"#,
            #"{"version":1,"action":"close","path":"/a/b.xs","discard":1}"#,
            #"{"version":1,"action":"selectObject","path":"/a/b.xs","name":"a\nb"}"#,
            #"{"version":1,"action":"renameLayer","path":"/a/b.xs","layerName":"a","newName":"b c"}"#,
            #"{"version":1,"action":"parameter","path":"/a/b.xs","parameter":"powerPct","value":101}"#,
            #"{"version":1,"action":"parameter","path":"/a/b.xs","parameter":"passes","value":1.5}"#,
            #"{"version":1,"action":"parameter","path":"/a/b.xs","parameter":"passes","value":true}"#,
            #"{"version":1,"action":"parameter","path":"/a/b.xs","parameter":"laser","value":1}"#
        ] { XCTAssertEqual(code(bad), "invalid_request", bad) }
    }
}

final class ConnectionTests: XCTestCase {
    func testApprovalBelongsToOneProcess() {
        let approvals = Approvals()
        let first = ClientProcess(pid: 10, version: 1), afterExec = ClientProcess(pid: 10, version: 2)
        XCTAssertEqual(approvals.check(first, program: nil), .ask)
        XCTAssertEqual(approvals.check(first, program: nil), .waiting)
        XCTAssertEqual(approvals.check(afterExec, program: nil), .waiting)
        approvals.answer(first, program: nil, .allowProcess)
        XCTAssertEqual(approvals.check(first, program: nil), .allowed)
        XCTAssertEqual(approvals.check(afterExec, program: nil), .ask)
        approvals.answer(afterExec, program: nil, .deny)
        XCTAssertEqual(approvals.check(afterExec, program: nil), .denied)
        approvals.isOn = false
        XCTAssertEqual(approvals.check(first, program: nil), .denied)
        XCTAssertFalse(approvals.isAllowed(first, program: nil))
        approvals.isOn = true
        XCTAssertFalse(approvals.isAllowed(first, program: nil))
        XCTAssertEqual(approvals.check(first, program: nil), .ask)
    }

    func testLongerApprovalCoversTheSameProgramOnly() {
        var now = Date(timeIntervalSince1970: 1000)
        let approvals = Approvals(now: { now })
        let server = ["/bin/node", "/s/index.js"], other = ["/bin/node", "/s/other.js"]
        let first = ClientProcess(pid: 10, version: 1), restarted = ClientProcess(pid: 11, version: 1), third = ClientProcess(pid: 12, version: 1)
        XCTAssertEqual(approvals.check(first, program: server), .ask)
        approvals.answer(first, program: server, .allowProgram(until: now.addingTimeInterval(60)))
        XCTAssertEqual(approvals.check(restarted, program: server), .allowed)
        XCTAssertTrue(approvals.isAllowed(restarted, program: server))
        XCTAssertFalse(approvals.isAllowed(third, program: other))
        XCTAssertFalse(approvals.isAllowed(third, program: nil))
        XCTAssertEqual(approvals.allowedPrograms.count, 1)
        now += 60
        XCTAssertFalse(approvals.isAllowed(first, program: server))
        XCTAssertEqual(approvals.allowedPrograms.count, 0)
        XCTAssertEqual(approvals.check(restarted, program: server), .ask)
        approvals.answer(restarted, program: server, .allowProgram(until: nil))
        now += 1e9
        XCTAssertEqual(approvals.check(third, program: server), .allowed)
        approvals.forget()
        XCTAssertFalse(approvals.hasAnswers)
        XCTAssertEqual(approvals.check(third, program: server), .ask)
        // Nothing to recognise it by later, so only this process is covered.
        approvals.answer(third, program: nil, .allowProgram(until: nil))
        XCTAssertTrue(approvals.isAllowed(third, program: nil))
        XCTAssertFalse(approvals.isAllowed(first, program: nil))
        approvals.isOn = false
        XCTAssertEqual(approvals.check(third, program: nil), .denied)
    }

    func testSocketIsPrivateAndReportsTheCaller() throws {
        let directory = "/tmp/helper-test-\(getpid())"
        let path = directory + "/helper.sock"
        defer { try? FileManager.default.removeItem(atPath: directory) }
        var caller: ClientProcess?
        let server = SocketServer(path: path) { data, client in caller = client; return data }
        try server.start()
        defer { server.stop() }
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: directory)[.posixPermissions] as? Int, 0o700)
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int, 0o600)
        XCTAssertThrowsError(try SocketServer(path: path) { data, _ in data }.start())

        let client = Process()
        client.executableURL = URL(fileURLWithPath: "/usr/bin/nc")
        client.arguments = ["-U", path]
        let input = Pipe(), output = Pipe()
        client.standardInput = input
        client.standardOutput = output
        try client.run()
        input.fileHandleForWriting.write(Data("hello\n".utf8))
        XCTAssertEqual(String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self), "hello\n")
        client.waitUntilExit()
        XCTAssertEqual(caller?.pid, client.processIdentifier)
    }
}
