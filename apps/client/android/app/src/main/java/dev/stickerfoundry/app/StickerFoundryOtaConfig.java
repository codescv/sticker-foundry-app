package dev.stickerfoundry.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.util.Log;
import dev.stickerfoundry.app.ota.VibeOtaConfig;
import dev.stickerfoundry.app.ota.VibeOtaHttp;
import dev.stickerfoundry.app.ota.VibeOtaManager;
import java.io.File;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

/**
 * Sticker Foundry OTA configuration mirroring {@code apps/client/ota-config.json}.
 * {@code scripts/build-android.sh} verifies {@link #PUBLIC_KEY_SPKI_BASE64} matches
 * {@code apps/client/ota-config.json} byte-for-byte before every release build.
 */
public final class StickerFoundryOtaConfig {
    private static final String LOG_TAG = "StickerFoundryOta";

    public static final String APP_ID = "dev.stickerfoundry.app";
    public static final int NATIVE_BRIDGE_VERSION = 1;
    public static final String MANIFEST_URL =
        "https://github.com/codescv/sticker-foundry-app/releases/download/ota-latest/ota-manifest.json";
    public static final String PUBLIC_KEY_SPKI_BASE64 =
        "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaoAoyRGOz9mm89wqOY6UvKcEwXbKTzFnRaqHTarIPt/d9bazvUZzX0NWkFYXzWckbn1lGxANfziYVVLl7FlXQw==";
    public static final List<String> ALLOWED_BUNDLE_HOSTS = Collections.unmodifiableList(
        Arrays.asList(
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com"
        )
    );

    private StickerFoundryOtaConfig() {}

    public static String resolveBundledVersion(Context context) {
        try {
            PackageInfo pi =
                context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            if (pi != null && pi.versionName != null && !pi.versionName.trim().isEmpty()) {
                return pi.versionName.trim();
            }
        } catch (Exception ignored) {
            // Fall back to 0.0.0 so OTA gating fails safely.
        }
        return "0.0.0";
    }

    public static VibeOtaManager createManager(Context context) {
        Context appCtx = context.getApplicationContext();
        File otaRoot = new File(appCtx.getFilesDir(), "vibe_ota");
        VibeOtaConfig cfg = new VibeOtaConfig(
            APP_ID,
            resolveBundledVersion(appCtx),
            NATIVE_BRIDGE_VERSION,
            MANIFEST_URL,
            PUBLIC_KEY_SPKI_BASE64,
            ALLOWED_BUNDLE_HOSTS,
            otaRoot
        );
        return new VibeOtaManager(
            cfg,
            new VibeOtaHttp.UrlConnectionClient(),
            msg -> Log.i(LOG_TAG, DiagnosticLogRedactor.redact(msg))
        );
    }
}
