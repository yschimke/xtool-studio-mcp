import Foundation

/// Finds Studio's controls and carries out commands. Matching rules follow packages/stdio/src/macos.ts.
public struct StudioCommands {
    private let screen: StudioScreen

    public init(screen: StudioScreen) { self.screen = screen }

    struct Document {
        let node: UINode
        let children: [UINode]
        let path: String?
        let title: String
        let active: Bool
        let isComplete: Bool
    }

    struct Layer {
        let name: String
        let colorIndex: Int
        let node: UINode
    }

    private static let titleSuffix = " - xTool Studio"
    private static let connections = [
        "connected": "connected", "已连接": "connected", "disconnected": "disconnected", "not connected": "disconnected",
        "未连接": "disconnected", "connecting": "connecting", "连接中": "connecting"
    ]
    private static let fields: [Command.Parameter: [String]] = [
        .powerPct: ["Power", "功率"], .speedMmS: ["Speed", "速度"], .passes: ["Passes", "加工次数"]
    ]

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
                let result = try press(Self.buttons(document.children, ["Save locally", "保存到本地"]))
                guard result == "unavailable", screen.isFrontmost, screen.isFocused(document.node.handle) else { return result }
                try screen.send(.commandS)
                return "invoked"
            }
        case .selectLayer(let path, let layer):
            return try withDocument(path) { document in
                try press(Self.layers(document.children).filter { $0.name == layer }.map(\.node))
            }
        case .selectObject(let path, let name):
            return try withDocument(path) { document in try press(Self.objects(document.children, named: name)) }
        case .setParameter(let path, let parameter, let value):
            return try withDocument(path) { document in
                let matches = Self.textFields(document.children, Self.fields[parameter] ?? [])
                guard matches.count == 1 else { return matches.isEmpty ? "unavailable" : "ambiguous" }
                guard matches[0].enabled else { return "unavailable" }
                return try screen.setValue(formatNumber(value), on: matches[0].handle) ? "invoked" : "unavailable"
            }
        case .moveObject(let path, let name, let layer, let colorIndex):
            return try withDocument(path) { try move(name, to: layer, colorIndex, path: path, in: $0) }
        case .renameLayer(let path, let layer, let newName):
            return try withDocument(path) { try rename(layer, to: newName, path: path, in: $0) }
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
        let opened = try perform("AXShowMenu", on: rows.filter { $0.name == layer }.map(\.node))
        guard opened == "invoked" else { return opened }
        return try withDocument(path) { document in
            let chosen = try press(document.children.filter { $0.role == "AXMenuItem" && ["Rename", "重命名"].contains($0.text) })
            guard chosen == "invoked" else { return chosen }
            return try withDocument(path) { document in
                let inputs = document.children.filter { $0.role == "AXTextField" && $0.value == layer && $0.focused }
                guard inputs.count == 1 else { return "field_unavailable" }
                let input = inputs[0].handle
                guard try screen.setValue(newName, on: input), screen.isFrontmost, screen.isFocused(input),
                      screen.currentValue(of: input) == newName else { return "field_unconfirmed" }
                try screen.send(.returnKey)
                return "invoked"
            }
        }
    }

    private func withDocument(_ path: String, _ body: (Document) throws -> String) throws -> String {
        let matches = try documents().filter { $0.active && $0.path == path }
        guard matches.count == 1 else { return matches.isEmpty ? "project_not_active" : "ambiguous" }
        guard matches[0].isComplete else {
            throw HelperError("incomplete", "Some of Studio's controls could not be read, so the helper made no further changes. Check the project before retrying.")
        }
        return try body(matches[0])
    }

    private func press(_ nodes: [UINode]) throws -> String { try perform("AXPress", on: nodes) }

    private func perform(_ action: String, on nodes: [UINode]) throws -> String {
        guard nodes.count == 1 else { return nodes.isEmpty ? "unavailable" : "ambiguous" }
        guard screen.supports(action, on: nodes[0].handle) else { return "unavailable" }
        return try screen.perform(action, on: nodes[0].handle) ? "invoked" : "unavailable"
    }

    // MARK: Reading

    func documents() throws -> [Document] {
        let frontmost = screen.isFrontmost
        return try screen.readWindows().flatMap { window -> [Document] in
            window.nodes.indices.compactMap { index in
                let node = window.nodes[index]
                guard node.role == "AXWebArea" || node.role == "AXDocument",
                      let title = node.title, title.hasSuffix(Self.titleSuffix) else { return nil }
                let children = Self.descendants(window.nodes, of: index)
                let editor = children.contains {
                    $0.identifier == "canvasName" || $0.identifier == "preview"
                        || ($0.role == "AXButton" && ["Preview", "预览"].contains($0.text))
                }
                return Document(node: node, children: children, path: Self.projectPath(node.url ?? node.value),
                                title: String(title.dropLast(Self.titleSuffix.count)),
                                active: frontmost && window.isMain && editor && node.visible,
                                isComplete: window.isComplete)
            }
        }
    }

    static func projectPath(_ url: String?) -> String? {
        guard let url, url.hasPrefix("atomm://renderer/editor/"), let query = url.firstIndex(of: "?") else { return nil }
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

    /// Matches on the visible label alone. An identifier could end up on a different button in a later version of Studio.
    static func buttons(_ nodes: [UINode], _ labels: [String]) -> [UINode] {
        nodes.filter { $0.role == "AXButton" && $0.enabled && $0.visible && labels.contains($0.text) }
    }

    static func previewOpen(_ document: Document) -> Bool {
        !buttons(document.children, ["3D Preview Guide", "3D预览使用指引"]).isEmpty
    }

    static func textFields(_ nodes: [UINode], _ labels: [String]) -> [UINode] {
        nodes.filter { node in
            node.role == "AXTextField" && [node.title, node.label].contains { $0.map(labels.contains) ?? false }
        }
    }

    static func layers(_ nodes: [UINode]) -> [Layer] {
        nodes.indices.compactMap { index in
            guard nodes[index].role == "AXRow" || nodes[index].role == "AXOutlineRow" else { return nil }
            let labels = descendants(nodes, of: index).filter { $0.role == "AXStaticText" && !$0.text.isEmpty }.map(\.text)
            guard labels.count == 2, labels[0].allSatisfy({ $0.isASCII && $0.isNumber }), let color = Int(labels[0]) else { return nil }
            return Layer(name: labels[1], colorIndex: color, node: nodes[index])
        }
    }

    static func objectLabels(_ nodes: [UINode]) -> [UINode] {
        guard let index = nodes.firstIndex(where: { $0.role == "AXStaticText" && ["Object List", "对象列表"].contains($0.text) }) else { return [] }
        let depth = nodes[index].depth - 2
        return nodes[(index + 1)...].prefix { $0.depth > depth }.filter { $0.role == "AXStaticText" && !$0.text.isEmpty }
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
                    ["name": $0.name, "colorIndex": $0.colorIndex, "selected": $0.node.selected] as [String: Any]
                } as Any,
                "selection": hasSelection
                    ? ["multiple": NSNull(), "boundsMm": NSNull(), "angleDeg": NSNull(), "processing": processing] as [String: Any]
                    : NSNull() as Any,
                "selectedObjectNames": Self.objectLabels(children).filter(\.selected).map(\.text)
            ] as [String: Any]
        ]
    }
}
