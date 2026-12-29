import UIKit

/// Window scene delegate for Stickers, adopting the `UIScene` lifecycle required by the iOS 27 SDK
/// (Xcode 27+) while remaining compatible with iOS 17+.
@MainActor
@objc(StickerFoundrySceneDelegate)
final class StickerFoundrySceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private var controller: StickerFoundryWebViewController?

  func scene(
    _ scene: UIScene,
    willConnectTo session: UISceneSession,
    options connectionOptions: UIScene.ConnectionOptions
  ) {
    guard let windowScene = scene as? UIWindowScene else { return }
    VibeDiagnosticLog.shared.installCrashHandler(storageSubdir: "StickerFoundry")
    let appInfo = AppPlugin.info()
    let version = (appInfo["version"] as? String) ?? AppPlugin.fallbackVersion
    let build = (appInfo["build"] as? String) ?? AppPlugin.fallbackBuild
    VibeDiagnosticLog.shared.log("APP", "Scene willConnect v\(version) (\(build))")
    let controller = StickerFoundryWebViewController()
    self.controller = controller
    let window = UIWindow(windowScene: windowScene)
    window.overrideUserInterfaceStyle = .light
    window.backgroundColor = StickerFoundryWebViewController.washiBackgroundColor
    window.rootViewController = controller
    window.makeKeyAndVisible()
    self.window = window
    for context in connectionOptions.urlContexts {
      controller.open(url: context.url)
    }
  }

  func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
    for context in URLContexts {
      if let controller {
        controller.open(url: context.url)
      } else {
        StickerFoundryDeepLinkRouter.open(context.url)
      }
    }
  }

  func sceneDidBecomeActive(_ scene: UIScene) {
    controller?.syncSafeArea(force: true)
  }
}
