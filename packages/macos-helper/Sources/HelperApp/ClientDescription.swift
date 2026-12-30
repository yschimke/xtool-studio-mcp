import AppKit
import Darwin

/// Words for the approval question. They help a person recognise the client but prove nothing about it:
/// any program can run `node`.
struct ClientDescription {
    let program: String
    let startedBy: String?
    /// The script the program is running, such as the MCP server's file. Nil unless it is a full path.
    let script: String?
    /// What a longer approval is tied to: the program and its whole command line. Nil when the command line cannot be
    /// read or names no script by full path, since `node server.js` means a different file in each folder.
    let commandLine: [String]?

    init(pid: pid_t) {
        let executable = Self.path(pid)
        program = executable ?? "Unknown program"
        let arguments = Self.arguments(pid)
        let script = arguments?.first { !$0.hasPrefix("-") }.flatMap { $0.hasPrefix("/") ? $0 : nil }
        self.script = script
        if let executable, let arguments, script != nil { commandLine = [executable] + arguments } else { commandLine = nil }
        var current = pid
        var owner: String?
        for _ in 0..<20 {
            if let app = NSRunningApplication(processIdentifier: current), app.bundleURL != nil, let name = app.localizedName {
                owner = name
                break
            }
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.size)
            guard proc_pidinfo(current, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_ppid > 1 else { break }
            current = pid_t(info.pbi_ppid)
        }
        startedBy = owner
    }

    /// The program's arguments after its own name, as macOS recorded them when it started.
    private static func arguments(_ pid: pid_t) -> [String]? {
        var name = [CTL_KERN, KERN_PROCARGS2, pid]
        var size = 0
        guard sysctl(&name, 3, nil, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else { return nil }
        var data = [UInt8](repeating: 0, count: size)
        guard sysctl(&name, 3, &data, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else { return nil }
        let count = Int(data.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) })
        // Layout: the argument count, the executable's path, padding, then each argument ending in a zero byte.
        var rest = data[MemoryLayout<Int32>.size..<size].drop { $0 != 0 }.drop { $0 == 0 }
        var values: [String] = []
        for _ in 0..<count {
            guard let end = rest.firstIndex(of: 0), let text = String(bytes: rest[..<end], encoding: .utf8) else { return nil }
            values.append(text)
            rest = rest[(end + 1)...]
        }
        return values.isEmpty ? nil : Array(values.dropFirst())
    }

    private static func path(_ pid: pid_t) -> String? {
        var buffer = [CChar](repeating: 0, count: 4096)
        return proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : nil
    }
}
