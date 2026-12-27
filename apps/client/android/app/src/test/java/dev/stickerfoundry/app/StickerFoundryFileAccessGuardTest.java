package dev.stickerfoundry.app;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Pure-JVM regression tests for {@link StickerFoundryFileAccessGuard}.
 */
public class StickerFoundryFileAccessGuardTest {
    private static final String PKG = "dev.stickerfoundry.app";

    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    private File dataDir;
    private File filesDir;
    private File vibeOtaDir;
    private File activeOtaDir;
    private File otaAssetsDir;
    private File cacheDir;
    private File feedbackDir;
    private File exportsDir;
    private File webViewCacheDir;
    private File sharedPrefsDir;
    private File databasesDir;
    private File appWebViewDir;

    private File extStorageReal;
    private Path sdcardMountLink;
    private File extAppFilesDir;
    private File extPicturesDir;
    private File extCacheDir;
    private File otherAppExtDataDir;
    private File otherAppObbDir;
    private File dcimDir;
    private File pickerDir;

    private StickerFoundryFileAccessGuard.StorageRoots roots;

    @Before
    public void setUp() throws IOException {
        File userRoot = tmp.newFolder("data_user_0");
        dataDir = new File(userRoot, PKG);
        filesDir = new File(dataDir, "files");
        vibeOtaDir = new File(filesDir, "vibe_ota");
        activeOtaDir = new File(vibeOtaDir, "bundles/0.1.1");
        otaAssetsDir = new File(activeOtaDir, "assets");
        cacheDir = new File(dataDir, "cache");
        feedbackDir = new File(cacheDir, "feedback");
        exportsDir = new File(cacheDir, "exports");
        webViewCacheDir = new File(cacheDir, "WebView");
        sharedPrefsDir = new File(dataDir, "shared_prefs");
        databasesDir = new File(dataDir, "databases");
        appWebViewDir = new File(dataDir, "app_webview");

        assertTrue(otaAssetsDir.mkdirs());
        assertTrue(feedbackDir.mkdirs());
        assertTrue(exportsDir.mkdirs());
        assertTrue(webViewCacheDir.mkdirs());
        assertTrue(sharedPrefsDir.mkdirs());
        assertTrue(databasesDir.mkdirs());
        assertTrue(appWebViewDir.mkdirs());

        extStorageReal = tmp.newFolder("storage_emulated_0");
        sdcardMountLink = tmp.getRoot().toPath().resolve("sdcard");
        Files.createSymbolicLink(sdcardMountLink, extStorageReal.toPath());

        extAppFilesDir = new File(extStorageReal, "Android/data/" + PKG + "/files");
        extPicturesDir = new File(extAppFilesDir, "Pictures");
        extCacheDir = new File(extStorageReal, "Android/data/" + PKG + "/cache");
        otherAppExtDataDir = new File(extStorageReal, "Android/data/com.other.app/files");
        otherAppObbDir = new File(extStorageReal, "Android/obb/com.other.game");
        dcimDir = new File(extStorageReal, "DCIM/Camera");
        pickerDir = new File(
            extStorageReal,
            ".transforms/synthetic/picker/0/com.android.providers.media.photopicker/media"
        );

        assertTrue(extPicturesDir.mkdirs());
        assertTrue(extCacheDir.mkdirs());
        assertTrue(otherAppExtDataDir.mkdirs());
        assertTrue(otherAppObbDir.mkdirs());
        assertTrue(dcimDir.mkdirs());
        assertTrue(pickerDir.mkdirs());

        roots = new StickerFoundryFileAccessGuard.StorageRoots(
            dataDir,
            filesDir,
            cacheDir,
            extAppFilesDir,
            extPicturesDir,
            extCacheDir,
            extStorageReal,
            activeOtaDir
        );
    }

    private static File writeFile(File file, String content) throws IOException {
        File parent = file.getParentFile();
        if (parent != null && !parent.exists()) {
            assertTrue(parent.mkdirs());
        }
        Files.write(file.toPath(), content.getBytes(StandardCharsets.UTF_8));
        return file;
    }

    @Test
    public void rejectsAllCapacitorContentRequestsUnconditionally() {
        String[] contentPaths = new String[] {
            "/_capacitor_content_/dev.stickerfoundry.app.fileprovider/export_zips/pack.zip",
            "/_capacitor_content_/dev.stickerfoundry.app.fileprovider/feedback_attachments/log.txt",
            "/_capacitor_content_/dev.stickerfoundry.app.camera.provider/files/vibe_ota/ota-state.json",
            "/_capacitor_content_/0@dev.stickerfoundry.app.camera.provider/files/vibe_ota/ota-state.json",
            "/_capacitor_content_/com.android.externalstorage.documents/document/primary:DCIM/a.jpg",
            "/_capacitor_content_/media/external/images/media/123",
            "/%5fcapacitor_content_/dev.stickerfoundry.app.fileprovider/export_zips/pack.zip",
            "/_CAPACITOR_CONTENT_/dev.stickerfoundry.app.camera.provider/files/vibe_ota/ota-state.json",
            "/prefix/_capacitor_content_/media/1",
        };
        for (String p : contentPaths) {
            assertFalse(
                "All /_capacitor_content_ requests must be rejected: " + p,
                StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(p, p, roots)
            );
        }
    }

    @Test
    public void blocksOtaTraversalBackslashNulNativeBridgeAndOtaSymlinks() throws IOException {
        File otaIndex = writeFile(new File(activeOtaDir, "index.html"), "<html>ota</html>");
        File otaAsset = writeFile(new File(otaAssetsDir, "app-123.js"), "console.log(1);");
        File otaState = writeFile(new File(vibeOtaDir, "ota-state.json"), "{\"schema\":1}");
        Path otaEscapeLink = otaAssetsDir.toPath().resolve("leak.json");
        Files.createSymbolicLink(otaEscapeLink, otaState.toPath());
        Path otaInternalLink = otaAssetsDir.toPath().resolve("alias.html");
        Files.createSymbolicLink(otaInternalLink, otaIndex.toPath());

        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath("", "", roots));
        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath("/", "/", roots));
        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath("/index.html", "/index.html", roots));
        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/" + otaAsset.getName(), "/assets/" + otaAsset.getName(), roots
        ));
        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath("/board/proj-1", "/board/proj-1", roots));

        // Traversal across raw, decoded, and double-encoded paths.
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/%2e%2e/%2e%2e/ota-state.json", "/../../ota-state.json", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/%252e%252e/ota-state.json", "/%2e%2e/ota-state.json", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/..%2f..%2fota-state.json", "/assets/../../ota-state.json", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%5cb.js", "/assets/a\\b.js", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%255cb.js", "/assets/a%5cb.js", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%00.js", "/assets/a\0.js", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/a%0d%0a.js", "/assets/a\r\n.js", roots
        ));

        // Symlink inside activeOtaDir (escaping or internal) is blocked.
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/leak.json", "/assets/leak.json", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/alias.html", "/assets/alias.html", roots
        ));

        // native-bridge.js blocked by basename across case & encoding variants.
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/native-bridge.js", "/native-bridge.js", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/assets/Native-Bridge.JS", "/assets/Native-Bridge.JS", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/%6eative-bridge.js", "/native-bridge.js", roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(
            "/native-bridge.js/", "/native-bridge.js/", roots
        ));
    }

    @Test
    public void capacitorFileAllowsCameraAndGallerySafeRootsIncludingOsMountSymlinks() throws IOException {
        File cacheJpg = writeFile(new File(cacheDir, "IMG_20261226_120000.jpg"), "jpg");
        File cachePng = writeFile(new File(cacheDir, "ref_1234.PNG"), "png");
        File cacheWebp = writeFile(new File(cacheDir, "shot.webp"), "webp");
        File cacheHeic = writeFile(new File(cacheDir, "shot.heic"), "heic");
        File cacheDat = writeFile(new File(cacheDir, "550e8400-e29b-41d4-a716-446655440000.dat"), "raw");

        File extPicJpg = writeFile(new File(extPicturesDir, "JPEG_20261226_120000_123.jpg"), "jpg");
        File extCachePng = writeFile(new File(extCacheDir, "thumb.png"), "png");

        File dcimPhoto = writeFile(new File(dcimDir, "a.jpg"), "jpg");
        File unicodePhoto = writeFile(new File(dcimDir, "My Photo 团子.jpeg"), "jpeg");
        File pickerPhoto = writeFile(new File(pickerDir, "1000000123.jpg"), "jpg");

        File[] allowedFiles = new File[] {
            cacheJpg, cachePng, cacheWebp, cacheHeic, cacheDat,
            extPicJpg, extCachePng, dcimPhoto, unicodePhoto, pickerPhoto,
        };
        for (File f : allowedFiles) {
            String path = "/_capacitor_file_" + f.getAbsolutePath();
            assertTrue("Expected allowed: " + path,
                StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(path, path, roots));
        }

        String sdcardDcim =
            "/_capacitor_file_" + sdcardMountLink.resolve("DCIM/Camera/a.jpg").toString();
        assertTrue("OS mount symlink /sdcard -> /storage/emulated/0 must work for DCIM",
            StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(sdcardDcim, sdcardDcim, roots));

        String sdcardPicker =
            "/_capacitor_file_"
                + sdcardMountLink.resolve(
                    ".transforms/synthetic/picker/0/com.android.providers.media.photopicker/media/1000000123.jpg"
                ).toString();
        assertTrue("OS mount symlink /sdcard must work for Android 13+ Photo Picker FUSE paths",
            StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(sdcardPicker, sdcardPicker, roots));
    }

    @Test
    public void capacitorFileUnconditionallyDeniesPrivateDirsExportsFeedbackAndAndroidData()
        throws IOException {
        File otaState = writeFile(new File(vibeOtaDir, "ota-state.json"), "{}");
        File otaImage = writeFile(new File(activeOtaDir, "icon.png"), "png");
        File filesRootImg = writeFile(new File(filesDir, "avatar.jpg"), "jpg");
        File securePrefs = writeFile(new File(sharedPrefsDir, "sticker_foundry_secure_store.xml"), "<map/>");
        File prefsDisguisedImg = writeFile(new File(sharedPrefsDir, "fake.jpg"), "jpg");
        File dbFile = writeFile(new File(databasesDir, "app.db"), "sqlite");
        File webViewCookies = writeFile(new File(appWebViewDir, "Default/Cookies"), "cookies");
        File feedbackScreenshot = writeFile(new File(feedbackDir, "screenshot.png"), "png");
        File feedbackLog = writeFile(new File(feedbackDir, "diag.txt"), "log");
        File exportZip = writeFile(new File(exportsDir, "pack.zip"), "zip");
        File exportDisguisedImg = writeFile(new File(exportsDir, "sneaky.jpg"), "jpg");
        File webViewCacheImg = writeFile(new File(webViewCacheDir, "cached.jpg"), "jpg");
        File hiddenCacheImg = writeFile(new File(cacheDir, ".hidden.jpg"), "jpg");
        File cacheNonImageTxt = writeFile(new File(cacheDir, "secret.txt"), "txt");
        File otherAppImg = writeFile(new File(otherAppExtDataDir, "x.jpg"), "jpg");
        File ownExtFilesNonPictures = writeFile(new File(extAppFilesDir, "secret.jpg"), "jpg");
        File obbImg = writeFile(new File(otherAppObbDir, "cover.jpg"), "jpg");
        File systemOutsideImg = writeFile(tmp.newFile("outside.jpg"), "jpg");

        File[] deniedFiles = new File[] {
            otaState, otaImage, filesRootImg, securePrefs, prefsDisguisedImg,
            dbFile, webViewCookies, feedbackScreenshot, feedbackLog,
            exportZip, exportDisguisedImg, webViewCacheImg, hiddenCacheImg,
            cacheNonImageTxt, otherAppImg, ownExtFilesNonPictures, obbImg, systemOutsideImg,
            cacheDir, dcimDir, extPicturesDir,
        };

        for (File f : deniedFiles) {
            String path = "/_capacitor_file_" + f.getAbsolutePath();
            assertFalse("Expected DENIED: " + path,
                StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(path, path, roots));
        }

        String sdcardAndroidData =
            "/_capacitor_file_" + sdcardMountLink.resolve("Android/data/com.other.app/files/x.jpg").toString();
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(sdcardAndroidData, sdcardAndroidData, roots));
    }

    @Test
    public void rejectsSymlinksInsideAppPrivateDirsEvenWhenTargetingValidGalleryImages() throws IOException {
        File validDcimPhoto = writeFile(new File(dcimDir, "real.jpg"), "jpg");
        File otaState = writeFile(new File(vibeOtaDir, "ota-state.json"), "{}");

        Path cacheFileLink = cacheDir.toPath().resolve("link_to_dcim.jpg");
        Files.createSymbolicLink(cacheFileLink, validDcimPhoto.toPath());
        String p1 = "/_capacitor_file_" + cacheFileLink.toString();
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(p1, p1, roots));

        Path cacheOtaLink = cacheDir.toPath().resolve("sneaky.dat");
        Files.createSymbolicLink(cacheOtaLink, otaState.toPath());
        String p2 = "/_capacitor_file_" + cacheOtaLink.toString();
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(p2, p2, roots));

        Path cacheDirLink = cacheDir.toPath().resolve("dcim_dir_link");
        Files.createSymbolicLink(cacheDirLink, dcimDir.toPath());
        String p3 = "/_capacitor_file_" + cacheDirLink.resolve("real.jpg").toString();
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(p3, p3, roots));

        Path dcimToOta = dcimDir.toPath().resolve("sneaky.jpg");
        Files.createSymbolicLink(dcimToOta, otaState.toPath());
        String p4 = "/_capacitor_file_" + dcimToOta.toString();
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewLocalPath(p4, p4, roots));
    }

    @Test
    public void requestLevelGuardBlocksDirectFileAndOwnContentSchemesWhileAllowingExternalHttps()
        throws IOException {
        File cacheJpg = writeFile(new File(cacheDir, "photo.jpg"), "jpg");

        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            "https", "relay.example.com", "relay.example.com", "/ws", "/ws",
            "localhost", PKG, roots
        ));

        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            "https", "localhost", "localhost", "/index.html", "/index.html",
            "localhost", PKG, roots
        ));
        assertTrue(StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            "https", "localhost", "localhost",
            "/_capacitor_file_" + cacheJpg.getAbsolutePath(),
            "/_capacitor_file_" + cacheJpg.getAbsolutePath(),
            "localhost", PKG, roots
        ));

        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            "https", "localhost", "localhost",
            "/_capacitor_content_/dev.stickerfoundry.app.fileprovider/export_zips/pack.zip",
            "/_capacitor_content_/dev.stickerfoundry.app.fileprovider/export_zips/pack.zip",
            "localhost", PKG, roots
        ));

        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            "file", "", "", "/data/user/0/dev.stickerfoundry.app/files/vibe_ota/ota-state.json",
            "/data/user/0/dev.stickerfoundry.app/files/vibe_ota/ota-state.json",
            "localhost", PKG, roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            "content", "dev.stickerfoundry.app.fileprovider", "dev.stickerfoundry.app.fileprovider",
            "/export_zips/pack.zip", "/export_zips/pack.zip",
            "localhost", PKG, roots
        ));
        assertFalse(StickerFoundryFileAccessGuard.isAllowedWebViewRequest(
            "content", "dev.stickerfoundry.app.camera.provider", "0@dev.stickerfoundry.app.camera.provider",
            "/files/vibe_ota/ota-state.json", "/files/vibe_ota/ota-state.json",
            "localhost", PKG, roots
        ));
    }
}
