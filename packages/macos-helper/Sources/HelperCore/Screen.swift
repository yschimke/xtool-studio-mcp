import Foundation

/// One accessibility element, copied at the moment it was read.
public struct UINode {
    public var handle: Int
    public var depth: Int
    public var role: String
    public var identifier: String?
    public var title: String?
    public var value: String?
    public var label: String?
    public var url: String?
    public var enabled: Bool
    public var selected: Bool
    public var focused: Bool
    public var visible: Bool

    public init(handle: Int, depth: Int, role: String, identifier: String? = nil, title: String? = nil, value: String? = nil,
                label: String? = nil, url: String? = nil, enabled: Bool = true, selected: Bool = false, focused: Bool = false, visible: Bool = true) {
        self.handle = handle; self.depth = depth; self.role = role; self.identifier = identifier; self.title = title
        self.value = value; self.label = label; self.url = url; self.enabled = enabled; self.selected = selected; self.focused = focused
        self.visible = visible
    }

    /// The text a person sees on the control.
    public var text: String {
        [title, value, label].compactMap { $0 }.first { !$0.isEmpty } ?? ""
    }

    /// Narrower than `text`: leaves out icon descriptions and control states, which would shift the order of labels
    /// that the snapshot reads a device, mode or material from.
    var caption: String {
        if let title, !title.isEmpty { return title }
        return ["AXStaticText", "AXTextField", "AXWebArea", "AXDocument"].contains(role) ? value ?? "" : ""
    }
}

public struct UIWindow {
    /// Depth-first, so an element's descendants follow it with a greater depth.
    public var nodes: [UINode]
    public var isMain: Bool
    /// False when some controls could not be read, so a match may not be the only one.
    public var isComplete: Bool

    public init(nodes: [UINode], isMain: Bool, isComplete: Bool = true) {
        self.nodes = nodes
        self.isComplete = isComplete
        self.isMain = isMain
    }
}

public enum FixedKey { case commandS, returnKey }

/// The only operations the command logic can perform, all on xTool Studio. The app implements it with the
/// Accessibility API and tests implement it with a fake.
public protocol StudioScreen: AnyObject {
    var isFrontmost: Bool { get }
    /// Reads all windows again. Handles from earlier reads stop working.
    func readWindows() throws -> [UIWindow]
    func supports(_ action: String, on handle: Int) -> Bool
    func perform(_ action: String, on handle: Int) throws -> Bool
    func setValue(_ value: String, on handle: Int) throws -> Bool
    func currentValue(of handle: Int) -> String?
    func isFocused(_ handle: Int) -> Bool
    /// Delivers the key to Studio's process only, never to whichever app is in front.
    func send(_ key: FixedKey) throws
}
