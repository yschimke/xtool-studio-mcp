import Carbon.HIToolbox
import Foundation

/// Finds the physical key that types "s". Its position differs between layouts, and pressing the wrong key with
/// Command held could reload or open something instead of saving.
final class KeyboardLayout {
    static let shared = KeyboardLayout()

    private let lock = NSLock()
    private var code: CGKeyCode?
    var keyCodeForS: CGKeyCode? { lock.lock(); defer { lock.unlock() }; return code }

    /// Call on the main thread, which the input source functions require.
    func follow() {
        update()
        DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name(kTISNotifySelectedKeyboardInputSourceChanged as String), object: nil, queue: .main
        ) { [weak self] _ in self?.update() }
    }

    private func update() {
        let found = Self.find()
        lock.lock(); code = found; lock.unlock()
    }

    private static func find() -> CGKeyCode? {
        // The ASCII-capable layout is the one shortcuts use when the user types in, say, Chinese or Russian.
        guard let source = TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(),
              let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return nil }
        let data = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue() as Data
        return data.withUnsafeBytes { bytes -> CGKeyCode? in
            guard let layout = bytes.bindMemory(to: UCKeyboardLayout.self).baseAddress else { return nil }
            let command = UInt32(cmdKey >> 8) & 0xFF
            return (0..<CGKeyCode(128)).first { key in
                var dead: UInt32 = 0
                var length = 0
                var characters = [UniChar](repeating: 0, count: 4)
                let status = UCKeyTranslate(layout, key, UInt16(kUCKeyActionDown), command, UInt32(LMGetKbdType()),
                                            OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, characters.count, &length, &characters)
                return status == noErr && length == 1 && characters[0] == UniChar(UnicodeScalar("s").value)
            }
        }
    }
}
