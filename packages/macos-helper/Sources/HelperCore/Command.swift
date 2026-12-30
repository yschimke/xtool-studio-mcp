import Foundation

/// Everything a client can ask for. There is deliberately no generic "press" or "type" command,
/// and nothing that frames, starts, pauses or stops a laser job.
public enum Command: Equatable {
    case status
    case snapshot
    case openPreview(path: String)
    case save(path: String)
    case close(path: String, discard: Bool)
    case selectLayer(path: String, layer: String)
    case selectObject(path: String, name: String)
    case renameLayer(path: String, layer: String, newName: String)
    case moveObject(path: String, name: String, layer: String, colorIndex: Int)
    case setParameter(path: String, parameter: Parameter, value: Double)

    public enum Parameter: String, CaseIterable {
        case powerPct, speedMmS, passes
    }

    /// Shown in the menu as the last action.
    public var summary: String {
        switch self {
        case .status: return "Checked whether Studio is running"
        case .snapshot: return "Read the open projects"
        case .openPreview: return "Opened the preview"
        case .save: return "Saved a project"
        case .close: return "Asked Studio to close a project"
        case .selectLayer: return "Selected a layer"
        case .selectObject: return "Selected an object"
        case .renameLayer: return "Renamed a layer"
        case .moveObject: return "Moved an object to another layer"
        case .setParameter(_, let parameter, let value): return "Set \(parameter.rawValue) to \(formatNumber(value))"
        }
    }
}

public struct Request: Equatable {
    public static let protocolVersion = 1
    public static let maximumBytes = 16 * 1024

    public let command: Command
    public let timeout: TimeInterval

    public init(command: Command, timeout: TimeInterval) {
        self.command = command
        self.timeout = timeout
    }
}

public struct HelperError: Error, Equatable {
    public let code: String
    public let message: String

    public init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }

    static func invalid(_ message: String) -> HelperError { HelperError("invalid_request", message) }
}

public func formatNumber(_ value: Double) -> String {
    value == value.rounded() && abs(value) < 1e9 ? String(Int(value)) : String(value)
}

/// The helper checks every field itself instead of relying on the MCP server having done so.
public enum RequestParser {
    public static func parse(_ data: Data) throws -> Request {
        guard data.count <= Request.maximumBytes else { throw HelperError.invalid("The request is too large.") }
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw HelperError.invalid("The request must be a JSON object.")
        }
        guard integer(object["version"]) == Request.protocolVersion else {
            throw HelperError("unsupported_version", "This helper speaks protocol version \(Request.protocolVersion). Update the helper and the MCP server together.")
        }
        guard let action = object["action"] as? String else { throw HelperError.invalid("The request needs an action.") }

        let command: Command
        var allowed: Set<String> = ["version", "action", "timeoutMs"]
        func field<T>(_ name: String, _ read: (Any?, String) throws -> T) throws -> T {
            allowed.insert(name)
            return try read(object[name], name)
        }
        switch action {
        case "status":
            command = .status
        case "snapshot":
            command = .snapshot
        case "preview":
            command = .openPreview(path: try field("path", projectPath))
        case "save":
            let path = try field("path", projectPath)
            guard path.lowercased().hasSuffix(".xs") else { throw HelperError.invalid("Only .xs projects can be saved in place.") }
            command = .save(path: path)
        case "close":
            command = .close(path: try field("path", projectPath), discard: try field("discard", flag))
        case "selectLayer":
            command = .selectLayer(path: try field("path", projectPath), layer: try field("layerName", layerName))
        case "selectObject":
            command = .selectObject(path: try field("path", projectPath), name: try field("name", objectName))
        case "renameLayer":
            command = .renameLayer(path: try field("path", projectPath), layer: try field("layerName", layerName),
                                   newName: try field("newName", newLayerName))
        case "moveObject":
            command = .moveObject(path: try field("path", projectPath), name: try field("name", objectName),
                                  layer: try field("layerName", layerName), colorIndex: try field("colorIndex", colorIndex))
        case "parameter":
            let parameter = try field("parameter", self.parameter)
            command = .setParameter(path: try field("path", projectPath), parameter: parameter,
                                    value: try field("value") { try self.value($0, $1, for: parameter) })
        default:
            throw HelperError("unknown_action", "The helper has no action with that name.")
        }
        if let extra = object.keys.first(where: { !allowed.contains($0) }) {
            throw HelperError.invalid("Unexpected field: \(extra.prefix(40)).")
        }
        var timeout = 12.0
        if object["timeoutMs"] != nil {
            guard let milliseconds = integer(object["timeoutMs"]), (500...20000).contains(milliseconds) else {
                throw HelperError.invalid("timeoutMs must be a whole number from 500 to 20000.")
            }
            timeout = Double(milliseconds) / 1000
        }
        return Request(command: command, timeout: timeout)
    }

    private static func integer(_ value: Any?) -> Int? {
        guard let number = number(value), number == number.rounded(), abs(number) < 1e9 else { return nil }
        return Int(number)
    }

    private static func number(_ value: Any?) -> Double? {
        guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }
        return number.doubleValue
    }

    /// Has to be stated, so unsaved work is never discarded by default.
    private static func flag(_ value: Any?, _ name: String) throws -> Bool {
        guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
            throw HelperError.invalid("\(name) must be true or false.")
        }
        return number.boolValue
    }

    private static func string(_ value: Any?, _ name: String, _ limit: Int) throws -> String {
        guard let text = value as? String, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, text.utf16.count <= limit,
              !text.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }) else {
            throw HelperError.invalid("\(name) must be 1 to \(limit) characters with no control characters.")
        }
        return text
    }

    private static func projectPath(_ value: Any?, _ name: String) throws -> String {
        let path = try string(value, name, 4096)
        let lower = path.lowercased()
        guard path.hasPrefix("/"), lower.hasSuffix(".xs") || lower.hasSuffix(".xcs") else {
            throw HelperError.invalid("path must be an absolute path ending in .xs or .xcs.")
        }
        return path.precomposedStringWithCanonicalMapping
    }

    private static func layerName(_ value: Any?, _ name: String) throws -> String { try string(value, name, 120) }
    private static func objectName(_ value: Any?, _ name: String) throws -> String { try string(value, name, 255) }

    private static func newLayerName(_ value: Any?, _ name: String) throws -> String {
        let text = try string(value, name, 80)
        guard text.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else {
            throw HelperError.invalid("newName may contain only letters, digits, _ and -.")
        }
        return text
    }

    private static func colorIndex(_ value: Any?, _ name: String) throws -> Int {
        guard let index = integer(value), (0...999).contains(index) else { throw HelperError.invalid("colorIndex must be a whole number from 0 to 999.") }
        return index
    }

    private static func parameter(_ value: Any?, _ name: String) throws -> Command.Parameter {
        guard let text = value as? String, let parameter = Command.Parameter(rawValue: text) else {
            throw HelperError.invalid("parameter must be powerPct, speedMmS or passes.")
        }
        return parameter
    }

    private static func value(_ value: Any?, _ name: String, for parameter: Command.Parameter) throws -> Double {
        guard let number = number(value) else { throw HelperError.invalid("value must be a number.") }
        let valid: Bool
        switch parameter {
        case .powerPct: valid = (0...100).contains(number)
        case .speedMmS: valid = number > 0 && number <= 100_000
        case .passes: valid = (1...50).contains(number) && number == number.rounded()
        }
        guard valid else { throw HelperError.invalid("value is out of range for \(parameter.rawValue).") }
        return number
    }
}
