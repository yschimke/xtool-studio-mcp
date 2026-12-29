import AppKit
import ApplicationServices
import HelperCore
import Security

/// A running copy of xTool Studio whose signature has been checked. Nothing else in the helper creates
/// an accessibility element or posts a key, so this file is where "only Studio" is enforced.
final class Studio: StudioScreen {
    static let bundleIdentifier = "com.makeblock.xtool-studio"
    /// Makeblock's Apple developer team. A different app using Studio's bundle identifier fails this check.
    private static let requirement =
        #"identifier "com.makeblock.xtool-studio" and anchor apple generic and certificate leaf[subject.OU] = "XWN8AWFG9J""#

    private static let maximumNodes = 6000
    private static let maximumDepth = 80
    private static let attributes = [
        kAXRoleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute,
        kAXURLAttribute, kAXEnabledAttribute, kAXSelectedAttribute, kAXFocusedAttribute, "AXVisible", kAXChildrenAttribute
    ] as [String]

    private let app: NSRunningApplication
    private let root: AXUIElement
    private let deadline: Date
    private let checkAllowed: () throws -> Void
    private var elements: [AXUIElement] = []
    private var isComplete = true
    /// The Studio process whose page content is known to be exposed. Used only on the serial command queue.
    private static var preparedProcess: pid_t?

    var processId: Int { Int(app.processIdentifier) }
    var version: String? {
        app.bundleURL.flatMap(Bundle.init(url:))?.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    }

    /// Returns nil when Studio is not running and throws when something else is using its identifier.
    /// `checkAllowed` runs before every read, press, edit and key, so turning live control off stops a command part way.
    static func running(deadline: Date, checkAllowed: @escaping () throws -> Void = {}) throws -> Studio? {
        let candidates = NSRunningApplication.runningApplications(withBundleIdentifier: bundleIdentifier).filter { !$0.isTerminated }
        guard !candidates.isEmpty else { return nil }
        guard candidates.count == 1 else { throw HelperError("studio_ambiguous", "More than one copy of xTool Studio is running.") }
        guard isGenuine(candidates[0].processIdentifier) else {
            throw HelperError("studio_unverified", "The running app that calls itself xTool Studio is not signed by Makeblock, so the helper will not touch it.")
        }
        return Studio(candidates[0], deadline, checkAllowed)
    }

    private static func isGenuine(_ pid: pid_t) -> Bool {
        var code: SecCode?
        var rule: SecRequirement?
        guard SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid: pid] as CFDictionary, [], &code) == errSecSuccess, let code,
              SecRequirementCreateWithString(requirement as CFString, [], &rule) == errSecSuccess, let rule else { return false }
        return SecCodeCheckValidity(code, [], rule) == errSecSuccess
    }

    private init(_ app: NSRunningApplication, _ deadline: Date, _ checkAllowed: @escaping () throws -> Void) {
        self.app = app
        self.deadline = deadline
        self.checkAllowed = checkAllowed
        root = AXUIElementCreateApplication(app.processIdentifier)
        // Set on the system-wide element, this applies to every element the helper reads.
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 2)
    }

    // MARK: StudioScreen

    var isFrontmost: Bool { NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier }

    /// Nil when Studio does not answer.
    func windowTitles() -> [String?]? {
        (copy(root, kAXWindowsAttribute) as? [AXUIElement])?.map { copy($0, kAXTitleAttribute) as? String }
    }

    func readWindows() throws -> [UIWindow] {
        // Electron's documented switch for exposing page content to assistive apps.
        AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        guard Self.preparedProcess != app.processIdentifier else { return try readOnce() }
        // Electron fills in the content some time after the switch, so give the first read a few seconds.
        let limit = min(deadline.addingTimeInterval(-1), Date().addingTimeInterval(4))
        var previous = -1
        while true {
            let windows = try readOnce()
            let count = windows.reduce(0) { $0 + $1.nodes.count }
            let hasContent = windows.contains { window in
                window.nodes.indices.contains { window.nodes[$0].role == "AXWebArea" && $0 + 1 < window.nodes.count
                    && window.nodes[$0 + 1].depth > window.nodes[$0].depth }
            }
            if (hasContent && count == previous) || Date() >= limit {
                if hasContent { Self.preparedProcess = app.processIdentifier }
                return windows
            }
            previous = count
            Thread.sleep(forTimeInterval: 0.3)
        }
    }

    private func readOnce() throws -> [UIWindow] {
        elements = []
        guard let windows = copy(root, kAXWindowsAttribute) as? [AXUIElement] else {
            throw HelperError("studio_unreadable", "xTool Studio did not answer. Check that it is responding.")
        }
        return try windows.map { window in
            var nodes: [UINode] = []
            isComplete = true
            try visit(window, 0, &nodes)
            return UIWindow(nodes: nodes, isMain: copy(window, kAXMainAttribute) as? Bool == true, isComplete: isComplete)
        }
    }

    func supports(_ action: String, on handle: Int) -> Bool {
        var names: CFArray?
        guard let element = element(handle), AXUIElementCopyActionNames(element, &names) == .success else { return false }
        return (names as? [String])?.contains(action) == true
    }

    func perform(_ action: String, on handle: Int) throws -> Bool {
        try checkTime()
        guard let element = element(handle) else { return false }
        return try confirm(AXUIElementPerformAction(element, action as CFString))
    }

    func setValue(_ value: String, on handle: Int) throws -> Bool {
        try checkTime()
        guard let element = element(handle) else { return false }
        return try confirm(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString))
    }

    func currentValue(of handle: Int) -> String? { element(handle).flatMap { Self.string(copy($0, kAXValueAttribute)) } }
    func isFocused(_ handle: Int) -> Bool { element(handle).map { copy($0, kAXFocusedAttribute) as? Bool == true } ?? false }

    func send(_ key: FixedKey) throws {
        try checkTime()
        let code: CGKeyCode
        switch key {
        case .returnKey: code = 36
        case .commandS:
            guard let found = KeyboardLayout.shared.keyCodeForS else {
                throw HelperError("key_failed", "The current keyboard layout has no S key. Save the project in Studio.")
            }
            code = found
        }
        for down in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
                throw HelperError("key_failed", "The helper could not create the key press.")
            }
            event.flags = key == .commandS ? .maskCommand : []
            event.postToPid(app.processIdentifier)
        }
    }

    // MARK: Reading elements

    private func visit(_ element: AXUIElement, _ depth: Int, _ nodes: inout [UINode]) throws {
        guard belongsToStudio(element) else { return }
        guard depth <= Self.maximumDepth, nodes.count < Self.maximumNodes else { isComplete = false; return }
        try checkTime()
        var result: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, Self.attributes as CFArray, [], &result) == .success,
              let values = result as? [AnyObject], values.count == Self.attributes.count else { isComplete = false; return }
        elements.append(element)
        nodes.append(UINode(
            handle: elements.count - 1, depth: depth, role: values[0] as? String ?? "",
            identifier: values[1] as? String, title: values[2] as? String, value: Self.string(values[3]),
            label: values[4] as? String, url: (values[5] as? URL)?.absoluteString ?? values[5] as? String,
            enabled: values[6] as? Bool ?? true, selected: values[7] as? Bool ?? false, focused: values[8] as? Bool ?? false,
            visible: values[9] as? Bool ?? true))
        for child in values[10] as? [AXUIElement] ?? [] { try visit(child, depth + 1, &nodes) }
    }

    private func element(_ handle: Int) -> AXUIElement? {
        guard elements.indices.contains(handle), !app.isTerminated, belongsToStudio(elements[handle]) else { return nil }
        return elements[handle]
    }

    private func belongsToStudio(_ element: AXUIElement) -> Bool {
        var pid: pid_t = 0
        return AXUIElementGetPid(element, &pid) == .success && pid == app.processIdentifier
    }

    private func copy(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success ? value : nil
    }

    private static func string(_ value: AnyObject?) -> String? {
        (value as? String) ?? (value as? NSNumber)?.stringValue
    }

    /// Apple documents `cannotComplete` as "no answer in time", not as a failure: Studio may still carry the action out.
    private func confirm(_ result: AXError) throws -> Bool {
        if result == .cannotComplete {
            throw HelperError("unconfirmed", "xTool Studio did not confirm the change, and it may still happen. Check the project before retrying.")
        }
        if result == .success { settle() }
        return result == .success
    }

    private func checkTime() throws {
        try checkAllowed()
        if Date() >= deadline { throw HelperError("timeout", "xTool Studio took too long to answer. Check its current state before retrying.") }
    }

    /// Gives Studio a moment to draw the menu or field an action opened.
    private func settle() { Thread.sleep(forTimeInterval: 0.25) }
}
