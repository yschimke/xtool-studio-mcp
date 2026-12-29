import Foundation

/// A Unix socket that only this user can open. Each connection carries one JSON line and gets one back.
public final class SocketServer {
    public typealias Handler = (Data, ClientProcess) -> Data

    private let path: String
    private let handler: Handler
    private let slots = DispatchSemaphore(value: 8)
    private var listener: Int32 = -1

    public init(path: String, handler: @escaping Handler) {
        self.path = path
        self.handler = handler
    }

    public static var defaultPath: String {
        NSHomeDirectory() + "/Library/Application Support/xTool MCP Helper/helper.sock"
    }

    public func start() throws {
        let directory = (path as NSString).deletingLastPathComponent
        if mkdir(directory, 0o700) != 0 && errno != EEXIST { throw failure("create its folder") }
        var info = stat()
        guard lstat(directory, &info) == 0, info.st_mode & S_IFMT == S_IFDIR, info.st_uid == getuid(), chmod(directory, 0o700) == 0 else {
            throw HelperError("socket", "The helper's folder is not a private folder owned by this user.")
        }
        guard !Self.isAnswering(path) else { throw HelperError("already_running", "Another copy of the helper is running.") }
        unlink(path)

        listener = socket(AF_UNIX, SOCK_STREAM, 0)
        guard listener >= 0 else { throw failure("create a socket") }
        let bound = try Self.withAddress(path) { bind(listener, $0, $1) }
        guard bound == 0, chmod(path, 0o600) == 0, listen(listener, 8) == 0 else { throw failure("listen on its socket") }
        let descriptor = listener
        Thread.detachNewThread { [weak self] in
            while true {
                let client = accept(descriptor, nil, nil)
                if client < 0 {
                    if errno == EINTR || errno == ECONNABORTED { continue }
                    if errno == EMFILE || errno == ENFILE { usleep(100_000); continue }
                    return
                }
                guard let self else { close(client); return }
                self.slots.wait()
                Thread.detachNewThread {
                    self.serve(client)
                    close(client)
                    self.slots.signal()
                }
            }
        }
    }

    public func stop() {
        guard listener >= 0 else { return }
        shutdown(listener, SHUT_RDWR)
        close(listener)
        listener = -1
        unlink(path)
    }

    private func serve(_ client: Int32) {
        var on: Int32 = 1
        setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
        var wait = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        guard let peer = Self.peer(of: client) else { return }

        var request = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        let deadline = Date().addingTimeInterval(3)
        while !request.contains(10) {
            let count = read(client, &buffer, buffer.count)
            guard count > 0, Date() < deadline, request.count + count <= Request.maximumBytes else { return }
            request.append(contentsOf: buffer[0..<count])
        }
        var reply = handler(Data(request.prefix { $0 != 10 }), peer)
        reply.append(10)
        reply.withUnsafeBytes { bytes in
            var sent = 0
            while sent < bytes.count {
                let count = write(client, bytes.baseAddress! + sent, bytes.count - sent)
                guard count > 0 else { return }
                sent += count
            }
        }
    }

    /// The kernel's own record of who opened the connection. Other users are refused.
    static func peer(of descriptor: Int32) -> ClientProcess? {
        var uid = uid_t.max
        var gid = gid_t.max
        guard getpeereid(descriptor, &uid, &gid) == 0, uid == getuid() else { return nil }
        var token = audit_token_t()
        var size = socklen_t(MemoryLayout<audit_token_t>.size)
        let localPeerToken: Int32 = 6 // LOCAL_PEERTOKEN in <sys/un.h>
        guard getsockopt(descriptor, 0 /* SOL_LOCAL */, localPeerToken, &token, &size) == 0,
              size == socklen_t(MemoryLayout<audit_token_t>.size) else { return nil }
        return ClientProcess(pid: Int32(bitPattern: token.val.5), version: token.val.7)
    }

    private static func isAnswering(_ path: String) -> Bool {
        let probe = socket(AF_UNIX, SOCK_STREAM, 0)
        guard probe >= 0 else { return false }
        defer { close(probe) }
        return ((try? withAddress(path) { connect(probe, $0, $1) }) ?? -1) == 0
    }

    private static func withAddress<T>(_ path: String, _ body: (UnsafePointer<sockaddr>, socklen_t) -> T) throws -> T {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8CString)
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
            throw HelperError("socket", "The home folder path is too long for the helper's socket.")
        }
        withUnsafeMutableBytes(of: &address.sun_path) { target in bytes.withUnsafeBytes { target.copyMemory(from: $0) } }
        return withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { body($0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
    }

    private func failure(_ action: String) -> HelperError {
        HelperError("socket", "The helper could not \(action): \(String(cString: strerror(errno))).")
    }
}

public enum Reply {
    public static func success(_ result: Any) -> Data { encode(["ok": true, "result": result]) }
    public static func failure(_ error: HelperError) -> Data { encode(["ok": false, "error": error.code, "message": error.message]) }

    private static func encode(_ object: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: object)) ?? Data(#"{"ok":false,"error":"internal","message":"The reply could not be encoded."}"#.utf8)
    }
}
