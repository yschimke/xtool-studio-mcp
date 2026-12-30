import Foundation

/// Finds Studio's controls and carries out commands. Matching rules follow packages/stdio/src/macos.ts.
public struct StudioCommands {
    private let screen: StudioScreen

    public init(screen: StudioScreen) { self.screen = screen }

    struct Document {
        let children: [UINode]
        let path: String?
        let title: String
        let active: Bool
        let isComplete: Bool
    }

    struct Layer {
        let name: String
        let colorIndex: Int
        let selected: Bool
        /// Studio opens a layer's menu from its name, not from the row around it.
        let label: UINode
    }

    private static let titleSuffix = " - xTool Studio"
    private static let shellAddress = "atomm://renderer/shell"
    private static let editorAddress = "atomm://renderer/editor/"
    private static let connections = [
        "ready": "connected", "connected": "connected", "已连接": "connected", "disconnected": "disconnected", "not connected": "disconnected",
        "未连接": "disconnected", "connecting": "connecting", "连接中": "connecting"
    ]
    private static let fields: [Command.Parameter: [String]] = [
        .powerPct: ["Power", "功率"], .speedMmS: ["Speed", "速度"], .passes: ["Pass", "Passes", "加工次数"]
    ]
    private static let objectListHeadings = ["object list", "对象列表"]

    /// Runs any command except `status`, which needs no access to Studio's controls.
    public func run(_ command: Command, processId: Int) throws -> Any {
        switch command {
        case .status:
            throw HelperError("internal", "status is answered without reading Studio's controls.")
        case .snapshot:
            return try documents().map { summarize($0, processId: processId) }
        case .openPreview(let path):
            return try withDocument(path) { document in
                if Self.previewOpen(document) { return "already_open" }
                return try press(Self.buttons(document.children, ["Preview", "预览"]))
            }
        case .save(let path):
            return try withDocument(path) { document in
                try press(Self.buttons(document.children, ["Save locally", "保存到本地"], iconOnly: "saveLocalBtn"))
            }
        case .close(let path, let discard):
            return try close(path, discard: discard)
        case .selectLayer(let path, let layer):
            return try withLayersPanel(path) { document in
                try press(Self.layers(document.children).filter { $0.name == layer }.map(\.label))
            }
        case .selectObject(let path, let name):
            return try withLayersPanel(path) { document in try press(Self.objects(document.children, named: name)) }
        case .setParameter(let path, let parameter, let value):
            return try withDocument(path) { document in
                let matches = Self.textFields(document.children, Self.fields[parameter] ?? [])
                guard matches.count == 1 else { return matches.isEmpty ? "unavailable" : "ambiguous" }
                guard matches[0].enabled else { return "unavailable" }
                return try screen.setValue(formatNumber(value), on: matches[0].handle) ? "invoked" : "unavailable"
            }
        case .moveObject(let path, let name, let layer, let colorIndex):
            return try withLayersPanel(path) { try move(name, to: layer, colorIndex, path: path, in: $0) }
        case .renameLayer(let path, let layer, let newName):
            return try withLayersPanel(path) { try rename(layer, to: newName, path: path, in: $0) }
        }
    }

    // MARK: Multi-step commands

    private func move(_ name: String, to layer: String, _ colorIndex: Int, path: String, in document: Document) throws -> String {
        guard Self.layers(document.children).filter({ $0.name == layer && $0.colorIndex == colorIndex }).count == 1 else {
            return "layer_unavailable"
        }
        let selected = try press(Self.objects(document.children, named: name))
        guard selected == "invoked" else { return selected }
        return try withDocument(path) { document in
            let opened = try perform("AXShowMenu", on: Self.objects(document.children, named: name))
            guard opened == "invoked" else { return opened }
            return try withDocument(path) { document in
                let items = document.children
                guard let menu = items.firstIndex(where: {
                    $0.role == "AXMenuItem" && ($0.text.hasPrefix("Move to ") || $0.text.hasPrefix("移至 "))
                }) else { return "unavailable" }
                return try press(Self.descendants(items, of: menu).filter { $0.text == String(colorIndex) })
            }
        }
    }

    private func rename(_ layer: String, to newName: String, path: String, in document: Document) throws -> String {
        let rows = Self.layers(document.children)
        if rows.contains(where: { $0.name == newName }) { return "name_exists" }
        let opened = try perform("AXShowMenu", on: rows.filter { $0.name == layer }.map(\.label))
        guard opened == "invoked" else { return opened }
        return try withDocument(path) { document in
            let chosen = try press(document.children.filter { $0.role == "AXMenuItem" && ["Rename", "重命名"].contains($0.text) })
            guard chosen == "invoked" else { return chosen }
            return try withDocument(path) { document in
                let inputs = document.children.filter { $0.role == "AXTextField" && $0.value == layer && $0.focused }
                guard inputs.count == 1 else { return "field_unavailable" }
                let input = inputs[0].handle
                guard try screen.setValue(newName, on: input), screen.isFocused(input),
                      screen.currentValue(of: input) == newName else { return "field_unconfirmed" }
                try screen.send(.returnKey)
                return "invoked"
            }
        }
    }

    /// Closes one tab, showing or not. Studio asks about unsaved changes first, and unless told to discard them
    /// this leaves that question open for the user.
    private func close(_ path: String, discard: Bool) throws -> String {
        let windows = try screen.readWindows()
        let matches = documents(in: windows).filter { $0.path == path }
        guard matches.count == 1 else { return matches.isEmpty ? "project_not_found" : "ambiguous" }
        guard matches[0].isComplete else { throw Self.incomplete }
        if let question = Self.unsavedQuestion(windows) {
            // The question does not name its project. Studio shows the project it is asking about, which puts it last.
            // Answering for any other project could lose changes the caller did not mean.
            guard discard, documents(in: windows).last?.path == path else { return "save_prompt_pending" }
            return try press(Self.discardButtons(question)) == "invoked" ? "discarded" : "discard_control_unavailable"
        }
        guard try press(Self.closeControls(windows, title: matches[0].title)) == "invoked" else { return "close_control_unavailable" }
        var discarded = false
        for _ in 0..<8 {
            let windows = try screen.readWindows()
            if !documents(in: windows).contains(where: { $0.path == path }) { break }
            guard !discarded, let question = Self.unsavedQuestion(windows) else { continue }
            guard discard else { return "save_prompt_pending" }
            guard try press(Self.discardButtons(question)) == "invoked" else { return "discard_control_unavailable" }
            discarded = true
        }
        return discarded ? "discarded" : "invoked"
    }

    /// The controls of Studio's question about unsaved changes, or nil when it is not open.
    private static func unsavedQuestion(_ windows: [UIWindow]) -> [UINode]? {
        for window in windows {
            if let index = window.nodes.firstIndex(where: {
                $0.role == "AXGroup" && ["You have unsaved changes", "Unsaved changes", "内容未保存"].contains($0.text)
            }) { return descendants(window.nodes, of: index) }
        }
        return nil
    }

    private static func discardButtons(_ question: [UINode]) -> [UINode] {
        buttons(question, ["Discard", "Don't Save", "Don't save", "不保存"])
    }

    /// The tab strip is a page of its own. A tab's close control is the unnamed icon right after its title.
    static func closeControls(_ windows: [UIWindow], title: String) -> [UINode] {
        windows.flatMap { window -> [UINode] in
            let nodes = window.nodes
            return nodes.indices.dropLast(2).compactMap { index in
                let label = nodes[index], control = nodes[index + 1], icon = nodes[index + 2]
                guard label.role == "AXStaticText", label.text == title,
                      control.role == "AXGroup", control.text.isEmpty, control.enabled, control.depth == label.depth,
                      icon.role == "AXImage", icon.depth == control.depth + 1,
                      let page = nodes[..<index].last(where: { $0.role == "AXWebArea" }),
                      page.url == shellAddress, page.depth < label.depth else { return nil }
                return control
            }
        }
    }

    private static let incomplete = HelperError("incomplete",
        "Some of Studio's controls could not be read, so the helper made no further changes. Check the project before retrying.")

    private func withDocument(_ path: String, _ body: (Document) throws -> String) throws -> String {
        let matches = try documents().filter { $0.active && $0.path == path }
        guard matches.count == 1 else { return matches.isEmpty ? "project_not_active" : "ambiguous" }
        guard matches[0].isComplete else { throw Self.incomplete }
        guard Self.hasEditor(matches[0].children) else {
            throw HelperError("controls_unavailable", "Studio has not made this project's controls readable yet. Bring Studio to the front, click inside the project, then try again.")
        }
        return try body(matches[0])
    }

    /// Layers and objects can only be read while Studio's Layers panel is open, so this opens it first.
    private func withLayersPanel(_ path: String, _ body: (Document) throws -> String) throws -> String {
        let opened = try withDocument(path) { document in
            if Self.objectListIndex(document.children) != nil { return "open" }
            return try press(Self.buttons(document.children, ["Layer", "Layers", "图层"], iconOnly: "layer-object"))
        }
        guard opened == "open" || opened == "invoked" else { return opened }
        return try withDocument(path, body)
    }

    private func press(_ nodes: [UINode]) throws -> String { try perform("AXPress", on: nodes) }

    private func perform(_ action: String, on nodes: [UINode]) throws -> String {
        guard nodes.count == 1 else { return nodes.isEmpty ? "unavailable" : "ambiguous" }
        // Studio's rows and colour swatches are plain text to macOS: they accept a press without listing it as an action.
        guard screen.supports(action, on: nodes[0].handle) || (action == "AXPress" && nodes[0].role == "AXStaticText") else {
            return "unavailable"
        }
        return try screen.perform(action, on: nodes[0].handle) ? "invoked" : "unavailable"
    }

    // MARK: Reading

    /// Reads the open editors. Studio leaves a newly opened editor's controls out of what macOS can read until the
    /// keyboard focus enters the page, so when the active editor is still empty this presses Tab once, which only moves the focus.
    func documents() throws -> [Document] {
        func isEmpty(_ documents: [Document]) -> Bool { documents.contains { $0.active && !Self.hasEditor($0.children) } }
        var documents = self.documents(in: try screen.readWindows())
        guard isEmpty(documents) else { return documents }
        try screen.send(.tab)
        // Studio takes a moment to add the controls.
        for _ in 0..<4 where isEmpty(documents) { documents = self.documents(in: try screen.readWindows()) }
        return documents
    }

    private func documents(in windows: [UIWindow]) -> [Document] {
        windows.flatMap { window -> [Document] in
            let pages = window.nodes.indices.filter { ["AXWebArea", "AXDocument"].contains(window.nodes[$0].role) }
            return pages.compactMap { index in
                let node = window.nodes[index]
                guard let title = node.title, title.hasSuffix(Self.titleSuffix), let url = node.url ?? node.value,
                      url.hasPrefix(Self.editorAddress) else { return nil }
                // Every tab stays in the window, one page each. Studio keeps the one being shown last.
                return Document(children: Self.descendants(window.nodes, of: index), path: Self.projectPath(url),
                                title: String(title.dropLast(Self.titleSuffix.count)),
                                active: window.isMain && node.visible && index == pages.last,
                                isComplete: window.isComplete)
            }
        }
    }

    private static func hasEditor(_ nodes: [UINode]) -> Bool {
        nodes.contains { $0.role == "AXButton" && ["canvasName", "preview"].contains($0.identifier) }
    }

    static func projectPath(_ url: String?) -> String? {
        guard let url, url.hasPrefix(editorAddress), let query = url.firstIndex(of: "?") else { return nil }
        let tail = url[url.index(after: query)...].prefix { $0 != "#" }
        var values: [String: String] = [:]
        for pair in tail.split(separator: "&") {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2, values[String(parts[0])] == nil else { continue }
            values[String(parts[0])] = String(parts[1])
        }
        guard values["type"] == "localClient", let path = values["path"] else { return nil }
        return path.replacingOccurrences(of: "+", with: " ").removingPercentEncoding?.precomposedStringWithCanonicalMapping
    }

    static func descendants(_ nodes: [UINode], of index: Int) -> [UINode] {
        Array(nodes[(index + 1)...].prefix { $0.depth > nodes[index].depth })
    }

    /// Matches on the visible label. A button that shows only an icon is matched by identifier, and only while it has
    /// no label, in case a later version of Studio uses that identifier for something else.
    static func buttons(_ nodes: [UINode], _ labels: [String], iconOnly identifier: String? = nil) -> [UINode] {
        nodes.filter {
            $0.role == "AXButton" && $0.enabled && $0.visible
                && ($0.text.isEmpty ? identifier != nil && $0.identifier == identifier : labels.contains($0.text))
        }
    }

    static func previewOpen(_ document: Document) -> Bool {
        document.children.contains { $0.identifier == "preview-container" }
            || !buttons(document.children, ["3D Preview Guide", "3D预览使用指引"]).isEmpty
    }

    /// Studio's number fields have no name of their own. Each follows its label, with at most a unit and a slider between.
    static func textFields(_ nodes: [UINode], _ labels: [String]) -> [UINode] {
        nodes.indices.filter { nodes[$0].role == "AXStaticText" && labels.contains(nodes[$0].text) }.compactMap { index in
            let next = nodes[(index + 1)...].first {
                !["AXGroup", "AXImage", "AXSlider"].contains($0.role) && !($0.role == "AXStaticText" && $0.text.hasPrefix("("))
            }
            return next?.role == "AXTextField" ? next : nil
        }
    }

    static func layers(_ nodes: [UINode]) -> [Layer] {
        nodes.indices.compactMap { index in
            guard nodes[index].role == "AXRow" || nodes[index].role == "AXOutlineRow" else { return nil }
            let labels = descendants(nodes, of: index).filter { $0.role == "AXStaticText" && !$0.text.isEmpty }
            guard labels.count == 2, labels[0].text.allSatisfy({ $0.isASCII && $0.isNumber }), let color = Int(labels[0].text) else { return nil }
            return Layer(name: labels[1].text, colorIndex: color, selected: nodes[index].selected, label: labels[1])
        }
    }

    static func objectListIndex(_ nodes: [UINode]) -> Int? {
        nodes.firstIndex { $0.role == "AXStaticText" && objectListHeadings.contains($0.text.lowercased()) }
    }

    static func objectLabels(_ nodes: [UINode]) -> [UINode] {
        guard let heading = objectListIndex(nodes),
              let list = nodes[heading...].firstIndex(where: { $0.identifier == "objectScrollbarWrapper" }) else { return [] }
        return descendants(nodes, of: list).filter { $0.role == "AXStaticText" && !$0.text.isEmpty }
    }

    /// Studio does not mark the selected row, but the settings of a single selected object are headed by its name.
    static func selectedObjects(_ nodes: [UINode]) -> [String] {
        let names = objectLabels(nodes).map(\.text)
        guard let output = nodes.firstIndex(where: { $0.role == "AXStaticText" && ["Output", "输出"].contains($0.text) }),
              let heading = nodes[..<output].last(where: { $0.role == "AXHeading" })?.text else { return [] }
        return names.filter { $0 == heading }.count == 1 ? [heading] : []
    }

    static func objects(_ nodes: [UINode], named name: String) -> [UINode] { objectLabels(nodes).filter { $0.text == name } }

    private func summarize(_ document: Document, processId: Int) -> [String: Any] {
        let children = document.children
        let labels = children.map(\.caption).filter { !$0.isEmpty }
        let status = labels.firstIndex { Self.connections[$0.lowercased()] != nil }
        func orNull(_ value: Any?) -> Any { value ?? NSNull() }
        func after(_ headings: [String]) -> String? {
            guard let index = labels.firstIndex(where: headings.contains), index + 1 < labels.count else { return nil }
            return labels[index + 1]
        }
        let zoom = labels.first { $0.range(of: #"^\d+(\.\d+)?%$"#, options: .regularExpression) != nil }
        var processing: [String: Any] = [:]
        for parameter in Command.Parameter.allCases {
            let matches = Self.textFields(children, Self.fields[parameter] ?? [])
            processing[parameter.rawValue] = orNull(matches.count == 1 ? matches[0].value.flatMap(Double.init) : nil)
        }
        let hasSelection = processing.values.contains { !($0 is NSNull) }
        let layers = Self.layers(children)
        return [
            "processId": processId, "active": document.active, "title": document.title,
            "projectPath": orNull(document.path), "controlsAvailable": !children.isEmpty,
            "device": orNull(status.flatMap { $0 > 0 ? labels[$0 - 1] : nil }),
            "connection": status.flatMap { Self.connections[labels[$0].lowercased()] } ?? "unknown",
            "previewOpen": Self.previewOpen(document),
            "canvas": [
                "zoomPct": orNull(zoom.flatMap { Double($0.dropLast()) }),
                "mode": orNull(after(["Mode", "模式"])), "material": orNull(after(["Material", "材料"])),
                "layers": layers.isEmpty ? NSNull() : layers.map {
                    ["name": $0.name, "colorIndex": $0.colorIndex, "selected": $0.selected] as [String: Any]
                } as Any,
                "selection": hasSelection
                    ? ["multiple": NSNull(), "boundsMm": NSNull(), "angleDeg": NSNull(), "processing": processing] as [String: Any]
                    : NSNull() as Any,
                "selectedObjectNames": Self.selectedObjects(children)
            ] as [String: Any]
        ]
    }
}
