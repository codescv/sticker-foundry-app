import Foundation

/// Native UI string lookup following the in-app language chosen in Web settings (`Preferences` key
/// `sf_ui_lang`) and otherwise the system language: `zh*` -> `zh-Hans`, `ja*` -> `ja`, else `en`.
public enum StickerFoundryLocalizer {
  public static let uiLanguagePreferenceKey = "sf_ui_lang"
  public static let supportedLocalizations = ["en", "zh-Hans", "ja"]

  public static let table: [String: [String: String]] = [
    "en": [
      "qr.hint": "Point at the sf-bridge pair QR code in your terminal",
      "qr.cancel": "Cancel",
      "qr.pick_from_library": "Choose QR from Photos",
      "qr.not_found": "No QR code found in the selected photo",
      "dialog.cancel": "Cancel",
      "dialog.ok": "OK",
    ],
    "zh-Hans": [
      "qr.hint": "对准终端上的 sf-bridge pair 配对二维码",
      "qr.cancel": "取消",
      "qr.pick_from_library": "从相册识别二维码",
      "qr.not_found": "未在所选图片中识别到二维码",
      "dialog.cancel": "取消",
      "dialog.ok": "确定",
    ],
    "ja": [
      "qr.hint": "ターミナルの sf-bridge pair QRコードに向けてください",
      "qr.cancel": "キャンセル",
      "qr.pick_from_library": "写真からQRコードを読み取る",
      "qr.not_found": "選択した画像からQRコードを検出できませんでした",
      "dialog.cancel": "キャンセル",
      "dialog.ok": "OK",
    ],
  ]

  private final class BundleToken {}

  public static func normalize(_ raw: String?) -> String? {
    guard let s = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !s.isEmpty,
      s != "system"
    else { return nil }
    if s.hasPrefix("zh") { return "zh-Hans" }
    if s.hasPrefix("ja") { return "ja" }
    return "en"
  }

  public static func resolve(
    _ lang: String?, preferred: [String] = Locale.preferredLanguages
  ) -> String {
    normalize(lang) ?? normalize(preferred.first) ?? "en"
  }

  public static func string(
    _ key: String, lang: String?, preferred: [String] = Locale.preferredLanguages
  ) -> String {
    let code = resolve(lang, preferred: preferred)
    let missing = "\u{0}"
    var seen = Set<String>()
    for bundle in [Bundle.main, Bundle(for: BundleToken.self)]
    where seen.insert(bundle.bundlePath).inserted {
      if let path = bundle.path(forResource: code, ofType: "lproj"), let lproj = Bundle(path: path)
      {
        let value = lproj.localizedString(forKey: key, value: missing, table: "Localizable")
        if value != missing, value != key, !value.isEmpty { return value }
      }
    }
    return table[code]?[key] ?? table["en"]?[key] ?? key
  }
}
