import XCTest
@testable import HelperCore

private let path = "/Users/me/My tag.xs"

/// A small Studio window. Pressing or right-clicking changes it the way Studio would.
private final class FakeStudio: StudioScreen {
    var isFrontmost = true
    var isMain = true
    var isComplete = true
    var webAreaVisible = true
    var url = "atomm://renderer/editor/?type=localClient&path=%2FUsers%2Fme%2FMy+tag.xs"
    var extra: [UINode] = []
    var actions: [String] = []
    var keys: [FixedKey] = []
    var values: [Int: String] = [:]
    var webAreaFocused = false
    var menu: [UINode] = []
    private var nodes: [UINode] = []

    func readWindows() -> [UIWindow] {
        var list = [
            UINode(handle: 0, depth: 0, role: "AXWindow", title: "xTool Studio"),
            UINode(handle: 0, depth: 1, role: "AXWebArea", title: "My tag - xTool Studio", url: url, focused: webAreaFocused, visible: webAreaVisible),
            UINode(handle: 0, depth: 2, role: "AXStaticText", value: "M2"),
            UINode(handle: 0, depth: 2, role: "AXImage", label: "wifi"),
            UINode(handle: 0, depth: 2, role: "AXStaticText", value: "Connected"),
            UINode(handle: 0, depth: 2, role: "AXStaticText", value: "85%"),
            UINode(handle: 0, depth: 2, role: "AXButton", identifier: "preview", title: "Preview"),
            UINode(handle: 0, depth: 2, role: "AXButton", title: "Start"),
            UINode(handle: 0, depth: 2, role: "AXTextField", value: "40", label: "Power"),
            UINode(handle: 0, depth: 2, role: "AXRow", title: "row", selected: true),
            UINode(handle: 0, depth: 3, role: "AXStaticText", value: "1"),
            UINode(handle: 0, depth: 3, role: "AXStaticText", value: "Cut"),
            UINode(handle: 0, depth: 2, role: "AXRow", title: "row"),
            UINode(handle: 0, depth: 3, role: "AXStaticText", value: "2"),
            UINode(handle: 0, depth: 3, role: "AXStaticText", value: "Engrave"),
            UINode(handle: 0, depth: 3, role: "AXGroup"),
            UINode(handle: 0, depth: 4, role: "AXStaticText", value: "Object List"),
            UINode(handle: 0, depth: 4, role: "AXStaticText", value: "Outline")
        ]
        list.remove(at: 15) // Keep the object list out of the layer row above.
        list[15].depth = 5; list[16].depth = 5
        list.insert(UINode(handle: 0, depth: 2, role: "AXGroup"), at: 15)
        list += menu + extra
        for index in list.indices { list[index].handle = index }
        nodes = list
        return [UIWindow(nodes: list, isMain: isMain, isComplete: isComplete)]
    }

    func supports(_ action: String, on handle: Int) -> Bool { true }
    func perform(_ action: String, on handle: Int) -> Bool {
        actions.append("\(action) \(nodes[handle].role) \(nodes[handle].text)")
        if action == "AXShowMenu" {
            menu = [
                UINode(handle: 0, depth: 2, role: "AXMenuItem", title: "Rename"),
                UINode(handle: 0, depth: 2, role: "AXMenuItem", title: "Move to layer"),
                UINode(handle: 0, depth: 3, role: "AXButton", title: "1"),
                UINode(handle: 0, depth: 3, role: "AXButton", title: "2")
            ]
        } else if nodes[handle].text == "Rename" {
            menu = [UINode(handle: 0, depth: 2, role: "AXTextField", value: "Cut", focused: true)]
        }
        return true
    }
    func setValue(_ value: String, on handle: Int) -> Bool { values[handle] = value; actions.append("set \(value)"); return true }
    func currentValue(of handle: Int) -> String? { values[handle] ?? nodes[handle].value }
    func isFocused(_ handle: Int) -> Bool { nodes[handle].focused }
    func send(_ key: FixedKey) { keys.append(key) }
}

final class CommandTests: XCTestCase {
    private let studio = FakeStudio()
    private func run(_ command: Command) throws -> String? {
        try StudioCommands(screen: studio).run(command, processId: 7) as? String
    }

    func testSnapshot() throws {
        let editors = try XCTUnwrap(StudioCommands(screen: studio).run(.snapshot, processId: 7) as? [[String: Any]])
        XCTAssertEqual(editors.count, 1)
        XCTAssertEqual(editors[0]["projectPath"] as? String, path)
        XCTAssertEqual(editors[0]["title"] as? String, "My tag")
        XCTAssertEqual(editors[0]["device"] as? String, "M2")
        XCTAssertEqual(editors[0]["connection"] as? String, "connected")
        let canvas = try XCTUnwrap(editors[0]["canvas"] as? [String: Any])
        XCTAssertEqual(canvas["zoomPct"] as? Double, 85)
        XCTAssertEqual((canvas["layers"] as? [[String: Any]])?.compactMap { $0["name"] as? String }, ["Cut", "Engrave"])
        let selection = try XCTUnwrap(canvas["selection"] as? [String: Any])
        XCTAssertEqual((selection["processing"] as? [String: Any])?["powerPct"] as? Double, 40)
        XCTAssertTrue(JSONSerialization.isValidJSONObject(editors))
        XCTAssertEqual(studio.actions, [])
    }

    func testEditsPressOnlyTheIntendedControl() throws {
        XCTAssertEqual(try run(.openPreview(path: path)), "invoked")
        XCTAssertEqual(try run(.selectLayer(path: path, layer: "Engrave")), "invoked")
        XCTAssertEqual(try run(.selectObject(path: path, name: "Outline")), "invoked")
        XCTAssertEqual(try run(.setParameter(path: path, parameter: .powerPct, value: 55)), "invoked")
        XCTAssertEqual(studio.actions, ["AXPress AXButton Preview", "AXPress AXRow row", "AXPress AXStaticText Outline", "set 55"])
        XCTAssertEqual(studio.keys, [])
    }

    func testMultiStepEdits() throws {
        XCTAssertEqual(try run(.moveObject(path: path, name: "Outline", layer: "Engrave", colorIndex: 2)), "invoked")
        XCTAssertEqual(studio.actions.last, "AXPress AXButton 2")
        studio.menu = []
        XCTAssertEqual(try run(.renameLayer(path: path, layer: "Cut", newName: "Outer")), "invoked")
        XCTAssertEqual(studio.actions.last, "set Outer")
        XCTAssertEqual(studio.keys, [.returnKey])
    }

    /// A client cannot reach Studio's Start button by using its label as a name.
    func testNamesCannotReachOtherButtons() throws {
        XCTAssertEqual(try run(.selectObject(path: path, name: "Start")), "unavailable")
        XCTAssertEqual(try run(.selectLayer(path: path, layer: "Start")), "unavailable")
        XCTAssertEqual(try run(.moveObject(path: path, name: "Start", layer: "Cut", colorIndex: 1)), "unavailable")
        XCTAssertEqual(studio.actions, [])
    }

    func testRefusesOtherProjectsAndBackgroundWindows() throws {
        XCTAssertEqual(try run(.openPreview(path: "/Users/me/Other.xs")), "project_not_active")
        studio.isFrontmost = false
        XCTAssertEqual(try run(.openPreview(path: path)), "project_not_active")
        studio.isFrontmost = true
        studio.url = "https://example.com/?type=localClient&path=%2FUsers%2Fme%2FMy+tag.xs"
        XCTAssertEqual(try run(.openPreview(path: path)), "project_not_active")
        XCTAssertEqual(studio.actions, [])
    }

    /// Even if a later Studio reuses the Preview button's identifier for something else.
    func testAnIdentifierAloneIsNotEnoughToPressAButton() throws {
        studio.extra = [UINode(handle: 0, depth: 2, role: "AXButton", identifier: "preview", title: "Start")]
        XCTAssertEqual(try run(.openPreview(path: path)), "invoked")
        XCTAssertEqual(studio.actions, ["AXPress AXButton Preview"])
    }

    func testRefusesHiddenTabsAndIncompleteReadings() throws {
        studio.webAreaVisible = false
        XCTAssertEqual(try run(.openPreview(path: path)), "project_not_active")
        studio.webAreaVisible = true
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

    func testSaveOnlyTypesWhenTheEditorHasFocus() throws {
        XCTAssertEqual(try run(.save(path: path)), "unavailable")
        studio.webAreaFocused = true
        XCTAssertEqual(try run(.save(path: path)), "invoked")
        XCTAssertEqual(studio.keys, [.commandS])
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
        XCTAssertEqual(approvals.check(first), .ask)
        XCTAssertEqual(approvals.check(first), .waiting)
        XCTAssertEqual(approvals.check(afterExec), .waiting)
        approvals.answer(first, allow: true)
        XCTAssertEqual(approvals.check(first), .allowed)
        XCTAssertEqual(approvals.check(afterExec), .ask)
        approvals.answer(afterExec, allow: false)
        XCTAssertEqual(approvals.check(afterExec), .denied)
        approvals.isOn = false
        XCTAssertEqual(approvals.check(first), .denied)
        XCTAssertFalse(approvals.isAllowed(first))
        approvals.isOn = true
        XCTAssertFalse(approvals.isAllowed(first))
        XCTAssertEqual(approvals.check(first), .ask)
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
