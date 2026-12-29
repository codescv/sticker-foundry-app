import CryptoKit
import Foundation
import UIKit

/// Outcome of downloading an exported ZIP to a staged file on disk.
public struct ExportDownloadOutcome: Sendable, Equatable {
  public let bytes: Int64
  public let sha256: String

  public init(bytes: Int64, sha256: String) {
    self.bytes = bytes
    self.sha256 = sha256
  }
}

/// Errors thrown during `StickerFoundryFileExport` HTTPS download.
public enum ExportDownloadError: Error, LocalizedError, Sendable {
  case invalidURL(String)
  case invalidZip(String)
  case httpStatus(Int)
  case tooManyRedirects(Int)
  case failed(String)

  public var errorDescription: String? {
    switch self {
    case .invalidURL(let msg), .invalidZip(let msg), .failed(let msg):
      return msg
    case .httpStatus(let code):
      return "HTTP \(code) downloading export ZIP"
    case .tooManyRedirects(let limit):
      return "Too many export redirects (>\(limit))"
    }
  }
}

/// Single-pass HTTPS streaming downloader enforcing `<= maxRedirects` (no HTTPS -> HTTP downgrade),
/// HTTP 200, hard `maxBytes` cap (both declared `Content-Length` and received bytes), and live
/// incremental SHA-256 hashing into `destinationURL` using a serial `OperationQueue`.
final class StreamingZipDownloader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let maxBytes: Int64
  private let maxRedirects: Int
  private let allowLoopbackHttpForTests: Bool
  private let destinationURL: URL
  private let queue: OperationQueue
  private let lock = NSLock()
  private var session: URLSession?
  private var dataTask: URLSessionDataTask?
  private var continuation: CheckedContinuation<ExportDownloadOutcome, Error>?
  private var cancelled = false
  private var redirectCount = 0
  private var fileHandle: FileHandle?
  private var hasher = SHA256()
  private var totalBytes: Int64 = 0
  private var failureOverride: Error?

  init(
    destinationURL: URL,
    maxBytes: Int64 = ZipExportValidator.maxZipFileBytes,
    maxRedirects: Int = ZipExportValidator.maxRedirects,
    allowLoopbackHttpForTests: Bool = false
  ) {
    self.destinationURL = destinationURL
    self.maxBytes = maxBytes
    self.maxRedirects = maxRedirects
    self.allowLoopbackHttpForTests = allowLoopbackHttpForTests
    self.queue = OperationQueue()
    self.queue.name = "stickerfoundry.export.download"
    self.queue.maxConcurrentOperationCount = 1
    super.init()
  }

  func download(from initialURL: URL) async throws -> ExportDownloadOutcome {
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { cont in
        lock.lock()
        if cancelled {
          lock.unlock()
          cont.resume(throwing: CancellationError())
          return
        }
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.urlCache = nil
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.timeoutIntervalForRequest = 15
        config.timeoutIntervalForResource = 120
        var request = URLRequest(url: initialURL)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue(
          "application/zip, application/octet-stream, */*", forHTTPHeaderField: "Accept")
        request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        let session = URLSession(configuration: config, delegate: self, delegateQueue: queue)
        let task = session.dataTask(with: request)
        self.session = session
        self.dataTask = task
        self.continuation = cont
        lock.unlock()
        task.resume()
      }
    } onCancel: {
      self.cancel()
    }
  }

  private func isCancelled() -> Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  func cancel() {
    lock.lock()
    cancelled = true
    let task = dataTask
    dataTask = nil
    let sess = session
    session = nil
    let cont = continuation
    continuation = nil
    lock.unlock()
    task?.cancel()
    sess?.invalidateAndCancel()
    queue.addOperation { [weak self] in
      self?.closeHandle()
    }
    cont?.resume(throwing: CancellationError())
  }

  private func closeHandle() {
    if let fh = fileHandle {
      try? fh.synchronize()
      try? fh.close()
      fileHandle = nil
    }
  }

  private func recordFailureIfUnset(_ error: Error) {
    if failureOverride == nil {
      failureOverride = error
    }
  }

  private func finish(_ result: Result<ExportDownloadOutcome, Error>) {
    closeHandle()
    lock.lock()
    let cont = continuation
    continuation = nil
    let sess = session
    session = nil
    dataTask = nil
    lock.unlock()
    sess?.finishTasksAndInvalidate()
    cont?.resume(with: result)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping @Sendable (URLRequest?) -> Void
  ) {
    guard failureOverride == nil else {
      task.cancel()
      completionHandler(nil)
      return
    }
    guard redirectCount < maxRedirects else {
      recordFailureIfUnset(ExportDownloadError.tooManyRedirects(maxRedirects))
      task.cancel()
      completionHandler(nil)
      return
    }
    redirectCount += 1
    guard let currentURL = task.currentRequest?.url ?? response.url else {
      recordFailureIfUnset(ExportDownloadError.invalidURL("Missing redirect source URL"))
      task.cancel()
      completionHandler(nil)
      return
    }
    let location = response.value(forHTTPHeaderField: "Location") ?? request.url?.absoluteString
    do {
      let validated = try ZipExportValidator.resolveRedirectURL(
        currentURL: currentURL,
        rawLocation: location,
        allowLoopbackHttpForTests: allowLoopbackHttpForTests)
      var next = URLRequest(url: validated)
      next.cachePolicy = .reloadIgnoringLocalCacheData
      next.setValue(
        "application/zip, application/octet-stream, */*", forHTTPHeaderField: "Accept")
      next.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
      completionHandler(next)
    } catch {
      recordFailureIfUnset(error)
      task.cancel()
      completionHandler(nil)
    }
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
  ) {
    guard failureOverride == nil, !isCancelled() else {
      completionHandler(.cancel)
      return
    }
    guard let http = response as? HTTPURLResponse else {
      recordFailureIfUnset(ExportDownloadError.failed("Non-HTTP export response"))
      completionHandler(.cancel)
      return
    }
    guard http.statusCode == 200 else {
      recordFailureIfUnset(ExportDownloadError.httpStatus(http.statusCode))
      completionHandler(.cancel)
      return
    }
    if http.expectedContentLength > maxBytes {
      recordFailureIfUnset(
        ExportDownloadError.invalidZip(
          "Export ZIP Content-Length exceeds 100 MiB cap: \(http.expectedContentLength)"))
      completionHandler(.cancel)
      return
    }
    let fm = FileManager.default
    let parent = destinationURL.deletingLastPathComponent()
    do {
      try fm.createDirectory(at: parent, withIntermediateDirectories: true)
      if fm.fileExists(atPath: destinationURL.path) {
        try fm.removeItem(at: destinationURL)
      }
      guard fm.createFile(atPath: destinationURL.path, contents: nil) else {
        throw ExportDownloadError.failed("Failed to create staged export file")
      }
      self.fileHandle = try FileHandle(forWritingTo: destinationURL)
      completionHandler(.allow)
    } catch {
      recordFailureIfUnset(error)
      completionHandler(.cancel)
    }
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard !data.isEmpty, failureOverride == nil else { return }
    let (nextTotal, overflow) = totalBytes.addingReportingOverflow(Int64(data.count))
    if overflow || nextTotal > maxBytes {
      recordFailureIfUnset(
        ExportDownloadError.invalidZip("Export ZIP download exceeded 100 MiB cap"))
      dataTask.cancel()
      return
    }
    totalBytes = nextTotal
    hasher.update(data: data)
    do {
      try fileHandle?.write(contentsOf: data)
    } catch {
      recordFailureIfUnset(error)
      dataTask.cancel()
    }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let override = failureOverride {
      finish(.failure(override))
      return
    }
    if let error {
      finish(.failure(error))
      return
    }
    guard fileHandle != nil else {
      finish(.failure(ExportDownloadError.failed("Export download produced no data")))
      return
    }
    let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    finish(.success(ExportDownloadOutcome(bytes: totalBytes, sha256: digest)))
  }
}

/// Native iOS ZIP download, verification, Share Sheet, and Files export plugin
/// (`StickerFoundryFileExport`), mirroring Android `StickerFoundryFileExportPlugin.java`.
///
/// Stages files under `<Caches>/exports/<uuid>/<safeName>` so AirDrop / WeChat / Files always see
/// the clean `<safeName>` without a UUID prefix. Expired `<uuid>` directories older than 24h are
/// purged lazily; `share` leaves the staged file intact after dismissal so async Share Extensions
/// can finish reading it.
@MainActor
public final class StickerFoundryFileExportPlugin: CapacitorPlugin {
  public nonisolated static let exportCacheTTLSeconds: TimeInterval = 24 * 60 * 60

  /// Optional custom staging root (defaults to `<Caches>/exports`).
  public var exportsRoot: URL?
  /// Optional clock hook for deterministic 24h purge tests.
  public var nowProvider: () -> Date = { Date() }
  /// Test-only switch allowing loopback `http://127.0.0.1` URLs.
  public var allowLoopbackHttpForTests = false

  /// Optional injectable downloader for deterministic unit tests (writes ZIP bytes to `destURL`).
  public var downloadHandler:
    (@Sendable (_ url: URL, _ destURL: URL) async throws -> ExportDownloadOutcome)?
  /// Optional injectable Share Sheet presenter for unit tests (return `true` if presented).
  public var presentShareHandler: ((_ fileURL: URL, _ fileName: String) -> Bool)?
  /// Optional injectable Files export picker for unit tests (invoke completion with `URL?`, nil =
  /// cancel).
  public var presentSaveHandler:
    (
      (_ fileURL: URL, _ fileName: String, _ completion: @escaping @MainActor (URL?) -> Void) ->
        Void
    )?

  private nonisolated static let ioQueue = DispatchQueue(
    label: "stickerfoundry.export.io", qos: .userInitiated)

  private var activeSaveCoordinator: SaveDocumentCoordinator?
  private var activeSaveToken: UUID?
  private var activeDownloadTask: Task<Void, Never>?
  private var activeDownloadToken: UUID?

  public init() {
    super.init(pluginId: "StickerFoundryFileExport")
  }

  public func invalidate() {
    activeDownloadToken = nil
    activeDownloadTask?.cancel()
    activeDownloadTask = nil
    activeSaveToken = nil
    let coordinator = activeSaveCoordinator
    activeSaveCoordinator = nil
    coordinator?.cancel()
  }

  private nonisolated static func runOnIoQueue<T: Sendable>(
    _ work: @escaping @Sendable () throws -> T
  ) async throws -> T {
    try Task.checkCancellation()
    return try await withCheckedThrowingContinuation { cont in
      ioQueue.async {
        do {
          cont.resume(returning: try work())
        } catch {
          cont.resume(throwing: error)
        }
      }
    }
  }

  public override var promiseMethods: [String] {
    ["downloadAndExportZip"]
  }

  public func resolvedExportsRoot() throws -> URL {
    if let exportsRoot {
      try FileManager.default.createDirectory(at: exportsRoot, withIntermediateDirectories: true)
      return exportsRoot
    }
    let caches = try FileManager.default.url(
      for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
    let dir = caches.appendingPathComponent("exports", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  public nonisolated static func purgeExpiredExports(
    in root: URL, now: Date = Date(), ttl: TimeInterval = exportCacheTTLSeconds
  ) {
    let fm = FileManager.default
    guard
      let items = try? fm.contentsOfDirectory(
        at: root, includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles])
    else { return }
    for item in items {
      let mod = (try? item.resourceValues(forKeys: [.contentModificationDateKey]))?
        .contentModificationDate
      if let mod, now.timeIntervalSince(mod) > ttl {
        try? fm.removeItem(at: item)
      }
    }
  }

  public override func handle(_ call: CapacitorPluginCall) {
    guard call.methodName == "downloadAndExportZip" else {
      call.unimplemented()
      return
    }
    guard activeSaveCoordinator == nil, activeDownloadTask == nil else {
      call.reject("Another export is already in progress", code: "BUSY")
      return
    }

    let rawURL = call.string("url") ?? ""
    let rawFileName = call.string("fileName") ?? ""
    let rawSha256 = call.string("expectedSha256")
    let rawMode = (call.string("mode") ?? "share").trimmingCharacters(in: .whitespacesAndNewlines)
    let mode = rawMode.isEmpty ? "share" : rawMode.lowercased()
    guard mode == "share" || mode == "save" else {
      call.reject("Invalid export mode: \(rawMode)", code: "INVALID_MODE")
      return
    }

    let initialURL: URL
    do {
      initialURL = try ZipExportValidator.validateExportURL(
        rawURL, allowLoopbackHttpForTests: allowLoopbackHttpForTests)
    } catch {
      call.reject(error.localizedDescription, code: "INVALID_URL")
      return
    }

    var expectedSha256: String?
    if let rawSha256, !rawSha256.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      let normalized = rawSha256.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard VibeOtaCrypto.isValidSha256Hex(normalized) else {
        call.reject("Invalid expectedSha256", code: "INVALID_SHA256")
        return
      }
      expectedSha256 = normalized
    }

    let safeName = ZipExportValidator.sanitizeZipFileName(rawFileName)
    let root: URL
    do {
      root = try resolvedExportsRoot()
    } catch {
      call.reject("Failed to create exports cache directory", code: "CACHE_ERROR")
      return
    }

    let stageDir = root.appendingPathComponent(UUID().uuidString.lowercased(), isDirectory: true)
    let stagedFile = stageDir.appendingPathComponent(safeName, isDirectory: false)
    let now = nowProvider()
    let allowLoopback = allowLoopbackHttpForTests
    let customDownload = downloadHandler
    let shaToVerify = expectedSha256

    let downloadToken = UUID()
    activeDownloadToken = downloadToken
    activeDownloadTask = Task { @MainActor [weak self] in
      defer {
        if let self, self.activeDownloadToken == downloadToken {
          self.activeDownloadTask = nil
          self.activeDownloadToken = nil
        }
      }
      do {
        try await Self.runOnIoQueue {
          Self.purgeExpiredExports(in: root, now: now, ttl: Self.exportCacheTTLSeconds)
          try FileManager.default.createDirectory(at: stageDir, withIntermediateDirectories: true)
        }
        try Task.checkCancellation()
        let outcome: ExportDownloadOutcome
        if let customDownload {
          outcome = try await customDownload(initialURL, stagedFile)
        } else {
          let downloader = StreamingZipDownloader(
            destinationURL: stagedFile, allowLoopbackHttpForTests: allowLoopback)
          outcome = try await downloader.download(from: initialURL)
        }
        try Task.checkCancellation()
        if let shaToVerify,
          !VibeOtaCrypto.constantTimeEquals(outcome.sha256.lowercased(), shaToVerify)
        {
          throw ExportDownloadError.invalidZip("Export ZIP SHA-256 verification failed")
        }
        let validation = try await Self.runOnIoQueue {
          try ZipExportValidator.validateZipFile(stagedFile)
        }
        try Task.checkCancellation()

        guard let self, self.activeDownloadToken == downloadToken else {
          try? FileManager.default.removeItem(at: stageDir)
          call.reject("Export cancelled", code: "CANCELLED")
          return
        }

        if mode == "share" {
          self.presentShare(
            call: call, stageDir: stageDir, fileURL: stagedFile, fileName: safeName,
            outcome: outcome, entryCount: validation.entryCount)
        } else {
          self.presentSave(
            call: call, stageDir: stageDir, fileURL: stagedFile, fileName: safeName,
            outcome: outcome, entryCount: validation.entryCount)
        }
      } catch is CancellationError {
        try? FileManager.default.removeItem(at: stageDir)
        call.reject("Export cancelled", code: "CANCELLED")
      } catch {
        try? FileManager.default.removeItem(at: stageDir)
        let code: String
        if let zipErr = error as? ZipExportValidationError {
          switch zipErr {
          case .invalidURL: code = "INVALID_URL"
          case .invalidZip: code = "INVALID_ZIP"
          case .ioError: code = "EXPORT_FAILED"
          }
        } else if let dlErr = error as? ExportDownloadError {
          switch dlErr {
          case .invalidURL: code = "INVALID_URL"
          case .invalidZip(let msg):
            code = msg.contains("SHA-256") ? "SHA256_MISMATCH" : "INVALID_ZIP"
          case .httpStatus, .tooManyRedirects, .failed:
            code = "EXPORT_FAILED"
          }
        } else {
          code = "EXPORT_FAILED"
        }
        call.reject(error.localizedDescription, code: code)
      }
    }
  }

  private func presentShare(
    call: CapacitorPluginCall,
    stageDir: URL,
    fileURL: URL,
    fileName: String,
    outcome: ExportDownloadOutcome,
    entryCount: Int
  ) {
    if let presentShareHandler {
      if presentShareHandler(fileURL, fileName) {
        call.resolve([
          "ok": true,
          "mode": "share",
          "fileName": fileName,
          "bytes": outcome.bytes,
          "sha256": outcome.sha256,
          "entryCount": entryCount,
        ])
      } else {
        try? FileManager.default.removeItem(at: stageDir)
        call.reject("Failed to share ZIP file", code: "SHARE_FAILED")
      }
      return
    }

    guard let presenter = bridge?.presentingViewController(),
      presenter.viewIfLoaded?.window != nil,
      presenter.presentedViewController == nil
    else {
      try? FileManager.default.removeItem(at: stageDir)
      call.reject("Unable to present share sheet", code: "SHARE_FAILED")
      return
    }

    let sheet = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
    if let popover = sheet.popoverPresentationController {
      popover.sourceView = presenter.view
      popover.sourceRect = CGRect(
        x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
      popover.permittedArrowDirections = []
    }
    // Intentionally keep `stageDir` until the 24h lazy purge so async Share Extensions (e.g.
    // WeChat / AirDrop) can finish copying the ZIP after the sheet dismisses.
    presenter.present(sheet, animated: true) {
      call.resolve([
        "ok": true,
        "mode": "share",
        "fileName": fileName,
        "bytes": outcome.bytes,
        "sha256": outcome.sha256,
        "entryCount": entryCount,
      ])
    }
  }

  private func presentSave(
    call: CapacitorPluginCall,
    stageDir: URL,
    fileURL: URL,
    fileName: String,
    outcome: ExportDownloadOutcome,
    entryCount: Int
  ) {
    let saveToken = UUID()
    let finishSave: @MainActor (URL?) -> Void = { [weak self] savedURL in
      if let self, self.activeSaveToken == saveToken {
        self.activeSaveCoordinator = nil
        self.activeSaveToken = nil
      }
      try? FileManager.default.removeItem(at: stageDir)
      if let savedURL {
        call.resolve([
          "ok": true,
          "mode": "save",
          "fileName": fileName,
          "bytes": outcome.bytes,
          "sha256": outcome.sha256,
          "entryCount": entryCount,
          "uri": savedURL.absoluteString,
        ])
      } else {
        call.resolve([
          "ok": false,
          "cancelled": true,
          "mode": "cancelled",
          "fileName": fileName,
        ])
      }
    }

    if let presentSaveHandler {
      presentSaveHandler(fileURL, fileName, finishSave)
      return
    }

    guard let presenter = bridge?.presentingViewController(),
      presenter.viewIfLoaded?.window != nil,
      presenter.presentedViewController == nil
    else {
      try? FileManager.default.removeItem(at: stageDir)
      call.reject("Unable to present document picker", code: "SAVE_UNAVAILABLE")
      return
    }

    let picker = UIDocumentPickerViewController(forExporting: [fileURL], asCopy: true)
    let coordinator = SaveDocumentCoordinator(completion: finishSave)
    picker.delegate = coordinator
    picker.presentationController?.delegate = coordinator
    if let popover = picker.popoverPresentationController {
      popover.sourceView = presenter.view
      popover.sourceRect = CGRect(
        x: presenter.view.bounds.midX, y: presenter.view.bounds.midY, width: 1, height: 1)
      popover.permittedArrowDirections = []
    }
    activeSaveCoordinator = coordinator
    activeSaveToken = saveToken
    presenter.present(picker, animated: true)
  }
}

@MainActor
private final class SaveDocumentCoordinator: NSObject, UIDocumentPickerDelegate,
  UIAdaptivePresentationControllerDelegate
{
  private var completion: (@MainActor (URL?) -> Void)?

  init(completion: @escaping @MainActor (URL?) -> Void) {
    self.completion = completion
    super.init()
  }

  func cancel() {
    finish(nil)
  }

  private func finish(_ url: URL?) {
    guard let done = completion else { return }
    completion = nil
    done(url)
  }

  nonisolated func documentPicker(
    _ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]
  ) {
    let first = urls.first
    onMain { [self] in finish(first) }
  }

  nonisolated func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    onMain { [self] in finish(nil) }
  }

  nonisolated func presentationControllerDidDismiss(
    _ presentationController: UIPresentationController
  ) {
    onMain { [self] in finish(nil) }
  }
}
