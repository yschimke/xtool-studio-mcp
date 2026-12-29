import AppKit
import Darwin

/// Words for the approval question. They help a person recognise the client but prove nothing about it:
/// any program can run `node`.
struct ClientDescription {
    let program: String
    let startedBy: String?

    init(pid: pid_t) {
        program = Self.path(pid) ?? "Unknown program"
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

    private static func path(_ pid: pid_t) -> String? {
        var buffer = [CChar](repeating: 0, count: 4096)
        return proc_pidpath(pid, &buffer, UInt32(buffer.count)) > 0 ? String(cString: buffer) : nil
    }
}
