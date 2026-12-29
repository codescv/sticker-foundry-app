import Foundation
import UIKit

/// Stickers iOS entry point (`dev.stickerfoundry.app`).
@main
final class StickerFoundryAppDelegate: UIResponder, UIApplicationDelegate {
  func application(
    _ application: UIApplication,
    configurationForConnecting connectingSceneSession: UISceneSession,
    options: UIScene.ConnectionOptions
  ) -> UISceneConfiguration {
    let config = UISceneConfiguration(
      name: "Default Configuration", sessionRole: connectingSceneSession.role)
    config.delegateClass = StickerFoundrySceneDelegate.self
    return config
  }

  func application(
    _ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]
  ) -> Bool {
    StickerFoundryDeepLinkRouter.open(url)
    return true
  }
}
