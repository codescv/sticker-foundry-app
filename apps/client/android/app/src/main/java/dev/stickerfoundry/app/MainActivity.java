package dev.stickerfoundry.app;

import android.content.Context;
import android.content.res.Configuration;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.annotation.Nullable;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.ServerPath;
import com.getcapacitor.WebViewListener;
import dev.stickerfoundry.app.ota.VibeOtaManager;
import dev.stickerfoundry.app.ota.VibeOtaWatchdog;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Edge-to-edge Warm Washi host activity for Sticker Foundry Android.
 *
 * <p>Registers all 5 hardened native plugins before {@code super.onCreate}, mounts signed OTA
 * bundles with a 10-second foreground-aware rollback watchdog, enforces
 * {@link StickerFoundryFileAccessGuard} on both {@link BridgeWebViewClient} and
 * {@link ServiceWorkerController}, locks WebView text zoom to 100%, and forwards display cutout
 * and IME insets to CSS custom properties {@code --safe-top/--safe-right/--safe-bottom/--safe-left}
 * and {@code --keyboard-height}.
 */
public class MainActivity extends BridgeActivity {
    static final int WEBVIEW_TEXT_ZOOM_PERCENT = 100;

    private float safeTopDp = 0f;
    private float safeRightDp = 0f;
    private float safeBottomDp = 0f;
    private float safeLeftDp = 0f;
    private float imeDp = 0f;
    private volatile boolean activityResumed = false;
    @Nullable private volatile File activeOtaDir = null;
    @Nullable private volatile StickerFoundryFileAccessGuard.StorageRoots baseStorageRoots = null;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean otaReadyConfirmed = new AtomicBoolean(false);
    @Nullable private Runnable otaReadyCallback;
    private final VibeOtaWatchdog otaWatchdog = new VibeOtaWatchdog(
        SystemClock::elapsedRealtime,
        new VibeOtaWatchdog.Scheduler() {
            @Override
            public void schedule(Runnable task, long delayMs) {
                mainHandler.postDelayed(task, delayMs);
            }

            @Override
            public void cancel(Runnable task) {
                mainHandler.removeCallbacks(task);
            }
        },
        this::onOtaWatchdogTimeout
    );

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Local plugins MUST be registered before super.onCreate() builds the bridge.
        // Lock Capacitor's built-in WebView plugin before JSExport so JS cannot retarget or
        // persist server paths outside Sticker Foundry's signed OTA lifecycle.
        registerPlugin(LockedWebViewPlugin.class);
        registerPlugin(StickerFoundrySecureStorePlugin.class);
        registerPlugin(StickerFoundryOtaPlugin.class);
        registerPlugin(StickerFoundryFileExportPlugin.class);
        registerPlugin(StickerFoundryFeedbackPlugin.class);
        registerPlugin(StickerFoundryUpdaterPlugin.class);

        // Evaluate silent next-launch OTA state once per process before Capacitor mounts web root.
        VibeOtaManager.LaunchDecision otaLaunch =
            StickerFoundryOtaRuntime.prepareLaunchOnce(getApplicationContext());
        this.activeOtaDir = otaLaunch.otaDirectory;
        if (otaLaunch.otaDirectory != null) {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.BASE_PATH, otaLaunch.otaDirectory.getAbsolutePath())
            );
        } else {
            bridgeBuilder.setServerPath(
                new ServerPath(ServerPath.PathType.ASSET_PATH, Bridge.DEFAULT_WEB_ASSET_DIR)
            );
        }
        otaReadyConfirmed.set(!otaLaunch.needsConfirmation);
        long initialWatchdogTimeoutMs = 0L;
        if (otaLaunch.needsConfirmation) {
            initialWatchdogTimeoutMs =
                StickerFoundryOtaRuntime.getManager(getApplicationContext())
                    .getConfig()
                    .watchdogTimeoutMs;
            otaReadyCallback = () -> {
                otaReadyConfirmed.set(true);
                otaWatchdog.disarm();
                mainHandler.post(otaWatchdog::disarm);
            };
            StickerFoundryOtaRuntime.setOnAppReadyCallback(otaReadyCallback);
        } else {
            StickerFoundryOtaRuntime.setOnAppReadyCallback(null);
        }

        super.onCreate(savedInstanceState);

        StickerFoundryUpdaterPlugin.cleanupStaleUpdateFiles(getApplicationContext());
        this.baseStorageRoots = captureBaseStorageRoots(getApplicationContext());
        installGuardedServiceWorkerClient();

        if (otaLaunch.needsConfirmation && !otaReadyConfirmed.get()) {
            otaWatchdog.arm(initialWatchdogTimeoutMs);
        }

        Window window = getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            window.setStatusBarColor(Color.TRANSPARENT);
            window.setNavigationBarColor(Color.TRANSPARENT);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.setStatusBarContrastEnforced(false);
                window.setNavigationBarContrastEnforced(false);
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                WindowManager.LayoutParams lp = window.getAttributes();
                lp.layoutInDisplayCutoutMode =
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                        ? WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                        : WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
                window.setAttributes(lp);
            }
            applySystemBarAppearance();

            View decorView = window.getDecorView();
            View content = findViewById(android.R.id.content);
            if (content != null) {
                content.setPadding(0, 0, 0, 0);
            }

            float initDensity = getResources().getDisplayMetrics().density;
            if (initDensity <= 0f) initDensity = 1f;
            int statusBarResId = getResources().getIdentifier("status_bar_height", "dimen", "android");
            int fallbackStatusBarPx = statusBarResId > 0 ? getResources().getDimensionPixelSize(statusBarResId) : 0;
            if (fallbackStatusBarPx > 0) {
                safeTopDp = fallbackStatusBarPx / initDensity;
            }

            ViewCompat.setOnApplyWindowInsetsListener(decorView, (v, windowInsets) -> {
                Insets bars = windowInsets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets stableBars = windowInsets.getInsetsIgnoringVisibility(
                    WindowInsetsCompat.Type.statusBars() | WindowInsetsCompat.Type.displayCutout()
                );
                Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
                boolean kbVisible = windowInsets.isVisible(WindowInsetsCompat.Type.ime());
                float density = getResources().getDisplayMetrics().density;
                if (density <= 0f) density = 1f;

                int topPx = Math.max(bars.top, Math.max(stableBars.top, fallbackStatusBarPx));
                int rightPx = Math.max(bars.right, stableBars.right);
                int leftPx = Math.max(bars.left, stableBars.left);
                safeTopDp = topPx / density;
                safeRightDp = rightPx / density;
                safeBottomDp = (kbVisible ? 0 : bars.bottom) / density;
                safeLeftDp = leftPx / density;

                int imePadBottom = kbVisible && ime.bottom > 0 ? ime.bottom : 0;
                imeDp = imePadBottom / density;
                v.setPadding(0, 0, 0, imePadBottom);
                if (content != null) {
                    content.setPadding(0, 0, 0, 0);
                }
                syncSafeAreaCssVars();

                return new WindowInsetsCompat.Builder(windowInsets)
                    .setInsets(
                        WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(),
                        Insets.of(0, 0, 0, 0)
                    )
                    .build();
            });
            ViewCompat.requestApplyInsets(decorView);
        }

        if (getBridge() != null) {
            getBridge().addWebViewListener(new WebViewListener() {
                @Override
                public void onPageCommitVisible(WebView view, String url) {
                    syncSafeAreaCssVars();
                }

                @Override
                public void onPageLoaded(WebView view) {
                    syncSafeAreaCssVars();
                }
            });
            WebView webView = getBridge().getWebView();
            if (webView != null) {
                getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
                    @Override
                    public WebResourceResponse shouldInterceptRequest(
                        WebView view,
                        WebResourceRequest request
                    ) {
                        WebResourceResponse blocked = interceptDisallowedLocalRequest(request);
                        if (blocked != null) {
                            return blocked;
                        }
                        return super.shouldInterceptRequest(view, request);
                    }
                });
                applyWebViewTypography(webView);
                webView.setBackgroundColor(Color.TRANSPARENT);
                webView.postDelayed(this::syncSafeAreaCssVars, 150);
                webView.postDelayed(this::syncSafeAreaCssVars, 600);
            }
        }
    }

    @Override
    public void onStart() {
        super.onStart();
        if (!otaReadyConfirmed.get()) {
            otaWatchdog.resume();
        }
    }

    @Override
    public void onStop() {
        otaWatchdog.pause();
        super.onStop();
    }

    @Override
    public void onDestroy() {
        otaWatchdog.disarm();
        StickerFoundryOtaRuntime.clearOnAppReadyCallback(otaReadyCallback);
        otaReadyCallback = null;
        super.onDestroy();
    }

    private void onOtaWatchdogTimeout() {
        if (otaReadyConfirmed.get() || isFinishing() || isDestroyed()) return;
        VibeOtaManager mgr = StickerFoundryOtaRuntime.getManager(getApplicationContext());
        VibeOtaManager.RollbackResult rb =
            StickerFoundryOtaRuntime.rollbackUnconfirmedLaunch(getApplicationContext(), "watchdog-timeout");
        if (rb.rolledBack && getBridge() != null) {
            WebView wv = getBridge().getWebView();
            if (wv != null) {
                wv.clearCache(true);
            }
            if (rb.targetDirectory != null) {
                this.activeOtaDir = rb.targetDirectory;
                getBridge().setServerBasePath(rb.targetDirectory.getAbsolutePath());
            } else {
                this.activeOtaDir = null;
                getBridge().setServerAssetPath(Bridge.DEFAULT_WEB_ASSET_DIR);
            }
            if (rb.needsConfirmation) {
                otaWatchdog.arm(mgr.getConfig().watchdogTimeoutMs);
            } else {
                otaReadyConfirmed.set(true);
                otaWatchdog.disarm();
                otaReadyCallback = null;
            }
        } else if (!rb.needsConfirmation) {
            otaReadyConfirmed.set(true);
            otaWatchdog.disarm();
            otaReadyCallback = null;
        }
    }

    boolean isActivityResumed() {
        return activityResumed;
    }

    @Override
    public void onResume() {
        activityResumed = true;
        super.onResume();
        StickerFoundryUpdaterPlugin.resumePendingApkInstall(this);
        if (getWindow() != null) {
            ViewCompat.requestApplyInsets(getWindow().getDecorView());
        }
        syncSafeAreaCssVars();
    }

    @Override
    public void onPause() {
        activityResumed = false;
        super.onPause();
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        super.onConfigurationChanged(newConfig);
        applySystemBarAppearance();
        if (getBridge() != null) {
            applyWebViewTypography(getBridge().getWebView());
        }
        if (getWindow() != null) {
            ViewCompat.requestApplyInsets(getWindow().getDecorView());
        }
    }

    /**
     * Lock Chromium WebView text zoom to 100% so Android system font scaling never distorts
     * the 480x480 Canvas editor or Warm Paper Craft cardstock layout.
     */
    private void applyWebViewTypography(WebView webView) {
        if (webView == null) return;
        WebSettings settings = webView.getSettings();
        if (settings != null) {
            settings.setTextZoom(WEBVIEW_TEXT_ZOOM_PERCENT);
        }
    }

    /** Dark espresso icons over Warm Washi #FBF8F3 chrome. */
    private void applySystemBarAppearance() {
        Window window = getWindow();
        if (window == null) return;
        WindowInsetsControllerCompat controller =
            WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(true);
        controller.setAppearanceLightNavigationBars(true);
    }

    private void syncSafeAreaCssVars() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        WebView webView = getBridge().getWebView();
        String js = String.format(
            Locale.US,
            "(function(){var r=document.documentElement.style;"
                + "r.setProperty('--safe-top','%.2fpx');"
                + "r.setProperty('--safe-right','%.2fpx');"
                + "r.setProperty('--safe-bottom','%.2fpx');"
                + "r.setProperty('--safe-left','%.2fpx');"
                + "r.setProperty('--keyboard-height','%.2fpx');"
                + "})();",
            safeTopDp, safeRightDp, safeBottomDp, safeLeftDp, imeDp
        );
        webView.post(() -> webView.evaluateJavascript(js, null));
    }

    @SuppressWarnings("deprecation")
    private static StickerFoundryFileAccessGuard.StorageRoots captureBaseStorageRoots(Context appCtx) {
        return new StickerFoundryFileAccessGuard.StorageRoots(
            appCtx.getDataDir(),
            appCtx.getFilesDir(),
            appCtx.getCacheDir(),
            appCtx.getExternalFilesDir(null),
            appCtx.getExternalFilesDir(Environment.DIRECTORY_PICTURES),
            appCtx.getExternalCacheDir(),
            Environment.getExternalStorageDirectory(),
            null
        );
    }

    private StickerFoundryFileAccessGuard.StorageRoots currentStorageRoots() {
        StickerFoundryFileAccessGuard.StorageRoots base = this.baseStorageRoots;
        if (base == null) {
            base = captureBaseStorageRoots(getApplicationContext());
            this.baseStorageRoots = base;
        }
        return base.withActiveOtaDir(this.activeOtaDir);
    }

    /**
     * Defense-in-depth ServiceWorkerController guard: blocks disallowed local requests with 403
     * and never forwards ServiceWorker traffic to Capacitor's unguarded WebViewLocalServer.
     */
    private void installGuardedServiceWorkerClient() {
        try {
            ServiceWorkerController.getInstance().setServiceWorkerClient(
                new ServiceWorkerClient() {
                    @Nullable
                    @Override
                    public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                        WebResourceResponse blocked = interceptDisallowedLocalRequest(request);
                        if (blocked != null) {
                            return blocked;
                        }
                        return null;
                    }
                }
            );
        } catch (Throwable ignored) {
            // WebView provider without ServiceWorkerController support.
        }
    }

    @Nullable
    private WebResourceResponse interceptDisallowedLocalRequest(WebResourceRequest request) {
        if (request == null || request.getUrl() == null) return null;
        Uri url = request.getUrl();
        String bridgeHost = getBridge() != null ? getBridge().getHost() : "localhost";
        if (!StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            url.getScheme(),
            url.getHost(),
            url.getEncodedAuthority(),
            url.getEncodedPath(),
            url.getPath(),
            bridgeHost,
            getPackageName(),
            currentStorageRoots()
        )) {
            return buildForbiddenResponse();
        }
        return null;
    }

    private static WebResourceResponse buildForbiddenResponse() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Cache-Control", "no-store");
        return new WebResourceResponse(
            "text/plain",
            "UTF-8",
            403,
            "Forbidden",
            headers,
            new ByteArrayInputStream("Forbidden".getBytes(StandardCharsets.UTF_8))
        );
    }
}
