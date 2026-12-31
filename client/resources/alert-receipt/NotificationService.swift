import UserNotifications

/// Tells the Waves server that an alert showed up on this iPhone (docs/mobile/alert-receipts.md).
///
/// iOS runs this for an alert that carries `mutable-content`, before it shows it. The alert is never changed, and it
/// shows whether or not the server answers. iOS skips this when alerts are off for Waves, so no answer means not shown.
final class NotificationService: UNNotificationServiceExtension {
    private static let endpoint = URL(string: "https://portal.wavespestcontrol.com/api/alert-arrivals")!
    private static let timeLimit: TimeInterval = 4

    private let lock = NSLock()
    private var show: (() -> Void)?

    override func didReceive(
        _ request: UNNotificationRequest,
        withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
    ) {
        let content = request.content
        lock.lock()
        show = { contentHandler(content) }
        lock.unlock()

        guard let token = content.userInfo["arrivalToken"] as? String,
              let body = try? JSONSerialization.data(withJSONObject: ["token": token]) else {
            finish()
            return
        }
        var post = URLRequest(url: Self.endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeLimit)
        post.httpMethod = "POST"
        post.setValue("application/json", forHTTPHeaderField: "Content-Type")
        post.httpBody = body
        URLSession.shared.dataTask(with: post) { [weak self] _, _, _ in self?.finish() }.resume()
    }

    override func serviceExtensionTimeWillExpire() {
        finish()
    }

    /// Hands the alert to iOS once, whichever of the answer and the time limit comes first.
    private func finish() {
        lock.lock()
        let handOver = show
        show = nil
        lock.unlock()
        handOver?()
    }
}
