import Foundation
import MessageUI
import UIKit

/// `StickerFoundryFeedback`: native Settings "App Feedback" bridge backed by `VibeFeedbackKit`
/// (`MFMailComposeViewController`, Gmail-friendly `UIActivityViewController` Share Sheet with
/// recipient pasteboard copy and iPad popover anchor, or `googlegmail://` -> `mailto:` fallback).
@MainActor
public final class StickerFoundryFeedbackPlugin: CapacitorPlugin {
  public nonisolated static let maxAttachmentBytes = 10 * 1024 * 1024

  public var canSendMailProvider: (() -> Bool)?
  public var feedbackPresenter: VibeFeedbackPresenter = .shared
  public var diagnosticLog: VibeDiagnosticLog = .shared
  public var includeSystemOSLog: Bool = true

  private var activeCall: CapacitorPluginCall?

  public init() {
    super.init(pluginId: "StickerFoundryFeedback")
  }

  public override var promiseMethods: [String] {
    ["sendFeedbackEmail"]
  }

  public nonisolated static func isValidEmail(_ raw: String) -> Bool {
    VibeFeedbackPresenter.isValidEmail(raw)
  }

  public nonisolated static func sanitizeSubject(_ raw: String?) -> String {
    VibeFeedbackPresenter.sanitizeSubject(raw ?? "")
  }

  public nonisolated static func safeFileName(_ raw: String?) -> String {
    let base =
      (raw ?? "")
      .split(whereSeparator: { $0 == "/" || $0 == "\\" })
      .last
      .map(String.init) ?? ""
    if base.isEmpty || base.allSatisfy({ $0 == "." }) {
      return "feedback-screenshot.png"
    }
    let allowed = CharacterSet(
      charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
    let sanitized = String(
      base.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
    ).trimmingCharacters(in: CharacterSet(charactersIn: "._"))
    return sanitized.isEmpty ? "feedback-screenshot.png" : String(sanitized.suffix(80))
  }

  public override func handle(_ call: CapacitorPluginCall) {
    guard call.methodName == "sendFeedbackEmail" else {
      call.unimplemented()
      return
    }

    let email = (call.string("email") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard Self.isValidEmail(email) else {
      call.reject("Invalid email", code: "INVALID_EMAIL")
      return
    }

    let subject = Self.sanitizeSubject(call.string("subject"))
    let body = call.string("body") ?? ""
    let includeLogs = call.bool("includeLogs") ?? false
    let webLogText = call.string("webLogText")
    let rawMime = (call.string("mimeType") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let mimeType = rawMime.isEmpty ? "image/png" : rawMime
    let fileName = Self.safeFileName(call.string("fileName"))

    var attachments: [VibeFeedbackAttachment] = []
    if let base64 = call.string("base64"), !base64.isEmpty {
      guard let decoded = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
        call.reject("Invalid attachment data", code: "INVALID_ATTACHMENT")
        return
      }
      guard decoded.count <= Self.maxAttachmentBytes else {
        call.reject("Attachment exceeds 10 MB", code: "IMAGE_TOO_LARGE")
        return
      }
      attachments.append(
        VibeFeedbackAttachment(data: decoded, mimeType: mimeType, fileName: fileName))
    }

    guard activeCall == nil else {
      call.reject("Feedback composer is already open", code: "BUSY")
      return
    }

    if !includeLogs {
      deliverFeedback(
        call: call, email: email, subject: subject, body: body, attachments: attachments)
      return
    }

    activeCall = call
    let log = diagnosticLog
    let includeOSLog = includeSystemOSLog
    let info = AppPlugin.info()
    let appVersion = (info["version"] as? String) ?? AppPlugin.fallbackVersion
    let appBuild = (info["build"] as? String) ?? AppPlugin.fallbackBuild
    let baseAttachments = attachments

    Task { @MainActor [weak self] in
      guard let self else {
        call.reject("Feedback plugin deallocated")
        return
      }
      var extraSections: [VibeDiagnosticExtraSection] = []
      if let webLogText, !webLogText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        let capped = VibeDiagnosticLog.truncateNewestPreserving(webLogText, maxBytes: 64 * 1024)
        extraSections.append(
          VibeDiagnosticExtraSection(title: "WEB / JS RING BUFFER — last 10m", content: capped))
      }
      let context = VibeDiagnosticExportContext(
        appName: "Stickers",
        appSlug: "sticker-foundry",
        projectAlias: "sticker-foundry",
        appVersion: appVersion,
        appBuild: appBuild,
        subject: subject,
        userDescription: body,
        extraSections: extraSections
      )
      let logText = await log.exportRecentLogAsync(context: context, includeOSLog: includeOSLog)
      let logFileName = VibeDiagnosticLog.makeLogFileName(appSlug: "sticker-foundry")
      var allAttachments = baseAttachments
      allAttachments.append(
        VibeFeedbackAttachment(
          data: Data(logText.utf8), mimeType: "text/plain", fileName: logFileName))
      self.activeCall = nil
      self.deliverFeedback(
        call: call, email: email, subject: subject, body: body, attachments: allAttachments)
    }
  }

  private func deliverFeedback(
    call: CapacitorPluginCall,
    email: String,
    subject: String,
    body: String,
    attachments: [VibeFeedbackAttachment]
  ) {
    let hadAttachment = !attachments.isEmpty
    let payload = VibeFeedbackPayload(
      recipient: email,
      projectAlias: "sticker-foundry",
      subject: subject,
      body: body,
      attachments: attachments
    )
    activeCall = call
    if let canSendMailProvider {
      feedbackPresenter.canSendMailProvider = canSendMailProvider
    }
    feedbackPresenter.present(payload, from: bridge?.presentingViewController()) {
      [weak self] result in
      let pending = self?.activeCall ?? call
      self?.activeCall = nil
      self?.diagnosticLog.log(
        "FEEDBACK", "dispatch result=\(result) attachments=\(attachments.count)")
      switch result {
      case .mailSent, .mailSavedDraft:
        pending.resolve(["ok": true, "mode": "email"])
      case .mailCancelled:
        pending.resolve(["ok": false, "mode": "cancelled"])
      case .mailFailed(let msg):
        pending.reject(msg ?? "Failed to send feedback email")
      case .sharedViaActivitySheet(let copiedRecipient):
        pending.resolve(["ok": true, "mode": "share", "copiedRecipient": copiedRecipient])
      case .openedGmailCompose, .openedMailto:
        var out: [String: Any] = ["ok": true, "mode": "mailto"]
        if hadAttachment { out["attachmentDropped"] = true }
        pending.resolve(out)
      case .noEmailAppAvailable:
        pending.reject("No email app available", code: "NO_EMAIL_APP")
      case .invalidRecipient:
        pending.reject("Invalid email", code: "INVALID_EMAIL")
      }
    }
  }
}
