import WebKit

/// Custom `WKWebView` subclass for Stickers (reserved for clean host typing and future menu
/// adjustments while preserving native editing menus inside `<input>` and `<textarea>`).
@MainActor
public final class StickerFoundryWebView: WKWebView {}
