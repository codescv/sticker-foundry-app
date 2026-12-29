import Foundation
import UIKit
import WebKit

/// Full-screen, edge-to-edge Warm Washi (`#FBF8F3`) `WKWebView` controller running
/// `@sticker-foundry/client` (`Resources/www`) over `capacitor://localhost`.
@MainActor
public final class StickerFoundryWebViewController: UIViewController, UIScrollViewDelegate {
  /// Warm Tactile Paper Craft canvas (`tokens.css` `--washi: #FBF8F3`).
  public static let washiBackgroundColor = UIColor(
    red: 0xFB / 255.0, green: 0xF8 / 255.0, blue: 0xF3 / 255.0, alpha: 1.0)

  public let bridge: CapacitorBridge
  public let schemeHandler: CapacitorSchemeHandler
  public let sandbox: StickerFoundrySandboxPaths
  public let bundledAssets: CapacitorWebAssetResolver
  public let otaManager: VibeOtaManager
  public let otaLaunch: VibeOtaLaunchDecision
  public let otaWatchdog: VibeOtaWatchdog
  public let secureStore: StickerFoundrySecureStorePlugin
  public let feedback: StickerFoundryFeedbackPlugin
  public let fileExport: StickerFoundryFileExportPlugin
  public let ota: StickerFoundryOtaPlugin
  public let camera: CameraPlugin
  public let haptics: HapticsPlugin
  public let app: AppPlugin
  public let preferences: PreferencesPlugin
  public let keyboard: KeyboardPlugin
  public private(set) var webView: WKWebView!

  private var observers: [NSObjectProtocol] = []
  private var lastInsets: UIEdgeInsets?
  private var lastKeyboardHeight: Double = -1
  private var currentKeyboardHeight: Double = 0

  public init(
    bundles: [Bundle]? = nil,
    pickedMediaRoot: URL? = nil,
    dataRoot: URL? = nil,
    secrets: SecretStore? = nil,
    defaults: UserDefaults = .standard,
    triggersHaptics: Bool = true,
    otaManager: VibeOtaManager? = nil
  ) {
    var searchBundles = bundles ?? [Bundle.main, Bundle(for: CapacitorBridge.self)]
    if searchBundles.isEmpty { searchBundles = [Bundle.main] }
    let bundled = CapacitorWebAssetResolver(bundles: searchBundles)

    let sb: StickerFoundrySandboxPaths
    if let created = try? StickerFoundrySandboxPaths(
      pickedMediaRoot: pickedMediaRoot, dataRoot: dataRoot)
    {
      sb = created
    } else {
      let fallbackPicked = FileManager.default.temporaryDirectory.appendingPathComponent(
        StickerFoundrySandboxPaths.pickedMediaFolderName, isDirectory: true)
      let fallbackData = FileManager.default.temporaryDirectory.appendingPathComponent(
        StickerFoundrySandboxPaths.dataFolderName, isDirectory: true)
      sb = try! StickerFoundrySandboxPaths(pickedMediaRoot: fallbackPicked, dataRoot: fallbackData)
    }

    let resolvedOtaManager =
      otaManager
      ?? StickerFoundryOtaConfig.makeManager(
        otaRoot: StickerFoundryOtaConfig.defaultOtaRoot(dataRoot: dataRoot))
    let launchDecision = resolvedOtaManager.prepareLaunch()
    let schemeAssets: CapacitorWebAssetResolver =
      launchDecision.otaDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundled

    let resolvedStore: SecretStore
    if let secrets {
      resolvedStore = secrets
    } else {
      let keychain = KeychainSecretStore()
      #if targetEnvironment(simulator)
        resolvedStore =
          keychain.probeEntitlement() == errSecMissingEntitlement
          ? InMemorySecretStore() : keychain
      #else
        resolvedStore = keychain
      #endif
    }

    self.sandbox = sb
    self.bundledAssets = bundled
    self.otaManager = resolvedOtaManager
    self.otaLaunch = launchDecision
    self.otaWatchdog = VibeOtaWatchdog(
      needsConfirmation: launchDecision.needsConfirmation,
      timeoutSeconds: resolvedOtaManager.config.watchdogTimeoutSeconds)
    self.bridge = CapacitorBridge(assets: bundled)
    self.schemeHandler = CapacitorSchemeHandler(assets: schemeAssets, sandbox: sb)
    self.secureStore = StickerFoundrySecureStorePlugin(store: resolvedStore)
    self.feedback = StickerFoundryFeedbackPlugin()
    self.fileExport = StickerFoundryFileExportPlugin()
    self.ota = StickerFoundryOtaPlugin(manager: resolvedOtaManager)
    self.camera = CameraPlugin(sandbox: sb)
    self.haptics = HapticsPlugin(triggersSystemFeedback: triggersHaptics)
    self.app = AppPlugin()
    self.preferences = PreferencesPlugin(defaults: defaults)
    self.keyboard = KeyboardPlugin()

    super.init(nibName: nil, bundle: nil)
    overrideUserInterfaceStyle = .light

    self.ota.onDisarmWatchdog = { [weak self] in
      self?.otaWatchdog.disarm()
    }
    self.otaWatchdog.bindRollback(manager: resolvedOtaManager) { [weak self] rb in
      self?.applyOtaRollback(rb)
    }

    Self.registerPlugins(
      on: bridge,
      secureStore: secureStore,
      feedback: feedback,
      fileExport: fileExport,
      ota: ota,
      camera: camera,
      haptics: haptics,
      app: app,
      preferences: preferences,
      keyboard: keyboard)
    StickerFoundryDeepLinkRouter.bind(appPlugin: app)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  isolated deinit {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    app.invalidate()
    keyboard.invalidate()
    fileExport.invalidate()
  }

  public func invalidate() {
    otaWatchdog.disarm()
    observers.forEach { NotificationCenter.default.removeObserver($0) }
    observers.removeAll()
    app.invalidate()
    keyboard.invalidate()
    fileExport.invalidate()
  }

  private func applyOtaRollback(_ rb: VibeOtaRollbackResult) {
    bridge.clearAllPluginListeners()
    schemeHandler.assets =
      rb.targetDirectory.map {
        CapacitorWebAssetResolver(roots: [$0], flatFallbackBundles: [])
      } ?? bundledAssets
    if let url = URL(string: CapacitorServer.serverURL + "/") {
      webView?.load(VibeOtaHostHelpers.makeNoCacheReloadRequest(url: url))
    }
  }

  public static func registerPlugins(
    on bridge: CapacitorBridge,
    secureStore: StickerFoundrySecureStorePlugin,
    feedback: StickerFoundryFeedbackPlugin = StickerFoundryFeedbackPlugin(),
    fileExport: StickerFoundryFileExportPlugin = StickerFoundryFileExportPlugin(),
    ota: StickerFoundryOtaPlugin? = nil,
    camera: CameraPlugin,
    haptics: HapticsPlugin,
    app: AppPlugin,
    preferences: PreferencesPlugin,
    keyboard: KeyboardPlugin
  ) {
    bridge.register(secureStore)
    bridge.register(feedback)
    bridge.register(fileExport)
    if let ota { bridge.register(ota) }
    bridge.register(camera)
    bridge.register(haptics)
    bridge.register(app)
    bridge.register(preferences)
    bridge.register(keyboard)
  }

  public override func loadView() {
    let config = bridge.makeConfiguration(schemeHandler: schemeHandler)
    let initialBounds = CGRect(x: 0, y: 0, width: 390, height: 844)
    let webView = StickerFoundryWebView(frame: initialBounds, configuration: config)
    webView.overrideUserInterfaceStyle = .light
    webView.isOpaque = false
    webView.backgroundColor = Self.washiBackgroundColor
    webView.scrollView.backgroundColor = Self.washiBackgroundColor
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.scrollView.bounces = false
    webView.scrollView.alwaysBounceVertical = false
    webView.scrollView.alwaysBounceHorizontal = false
    webView.scrollView.bouncesZoom = false
    webView.scrollView.minimumZoomScale = 1.0
    webView.scrollView.maximumZoomScale = 1.0
    webView.scrollView.showsVerticalScrollIndicator = false
    webView.scrollView.showsHorizontalScrollIndicator = false
    webView.scrollView.pinchGestureRecognizer?.isEnabled = false
    webView.scrollView.delegate = self
    webView.allowsBackForwardNavigationGestures = false
    webView.allowsLinkPreview = false
    #if DEBUG
      if #available(iOS 16.4, *) {
        webView.isInspectable = true
      }
    #endif
    webView.uiDelegate = bridge
    webView.navigationDelegate = bridge
    bridge.webView = webView
    bridge.viewController = self
    self.webView = webView

    let container = UIView(frame: initialBounds)
    container.overrideUserInterfaceStyle = .light
    container.backgroundColor = Self.washiBackgroundColor
    webView.frame = container.bounds
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    container.addSubview(webView)
    view = container
  }

  public override func viewDidLoad() {
    super.viewDidLoad()
    let center = NotificationCenter.default
    for name in [
      UIResponder.keyboardWillShowNotification,
      UIResponder.keyboardWillChangeFrameNotification,
    ] {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
          let endFrame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
          MainActor.assumeIsolated { self?.updateKeyboardFrame(endFrame) }
        })
    }
    observers.append(
      center.addObserver(
        forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.keyboardDidHide() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.otaWatchdog.pause() }
      })
    observers.append(
      center.addObserver(
        forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated {
          self?.syncSafeArea(force: true)
          self?.otaWatchdog.armIfNeeded()
        }
      })

    otaWatchdog.armIfNeeded()
    webView.load(URLRequest(url: URL(string: CapacitorServer.serverURL + "/")!))
  }

  public func viewForZooming(in scrollView: UIScrollView) -> UIView? { nil }

  public func scrollViewDidZoom(_ scrollView: UIScrollView) {
    if scrollView.zoomScale != 1.0 {
      scrollView.setZoomScale(1.0, animated: false)
    }
  }

  public override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    syncSafeArea()
  }

  public override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    syncSafeArea()
  }

  public override func viewWillTransition(
    to size: CGSize, with coordinator: any UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { [weak self] _ in
      self?.syncSafeArea(force: true)
    }
  }

  private func updateKeyboardFrame(_ endFrameInScreen: CGRect?) {
    guard isViewLoaded, let endFrame = endFrameInScreen, let window = view.window else {
      syncSafeArea()
      return
    }
    let converted = view.convert(endFrame, from: window.screen.coordinateSpace)
    let overlap = max(0, view.bounds.maxY - converted.minY)
    currentKeyboardHeight = Double(overlap.isFinite ? overlap : 0)
    syncSafeArea()
  }

  public var hardwareSafeAreaInsets: UIEdgeInsets {
    guard let webView else { return .zero }
    let raw = webView.window?.safeAreaInsets ?? view.safeAreaInsets
    let c = CapacitorBridgeScript.clampedSafeArea(
      top: Double(raw.top), right: Double(raw.right),
      bottom: Double(raw.bottom), left: Double(raw.left))
    return UIEdgeInsets(
      top: CGFloat(c.top), left: CGFloat(c.left),
      bottom: CGFloat(c.bottom), right: CGFloat(c.right))
  }

  public func syncSafeArea(force: Bool = false) {
    guard isViewLoaded, let webView else { return }
    let insets = hardwareSafeAreaInsets
    let kb = currentKeyboardHeight
    if !force, insets == lastInsets, kb == lastKeyboardHeight, !webView.isLoading { return }
    lastInsets = insets
    lastKeyboardHeight = kb
    let effectiveBottom = kb > 0 ? 0.0 : Double(insets.bottom)
    webView.evaluateJavaScript(
      CapacitorBridgeScript.safeAreaJS(
        top: Double(insets.top), right: Double(insets.right),
        bottom: effectiveBottom, left: Double(insets.left), keyboardHeight: kb),
      completionHandler: nil)
  }

  public func keyboardDidHide() {
    currentKeyboardHeight = 0
    guard isViewLoaded, let webView else { return }
    if webView.scrollView.contentOffset != .zero {
      webView.scrollView.setContentOffset(.zero, animated: false)
    }
    syncSafeArea(force: true)
  }

  public override var preferredStatusBarStyle: UIStatusBarStyle { .darkContent }

  public func open(url: URL) {
    app.handleOpenURL(url)
  }
}
