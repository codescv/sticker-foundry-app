package dev.stickerfoundry.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import dev.stickerfoundry.app.ota.VibeOtaCrypto;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android ZIP download, verification, share-sheet, and Storage Access Framework save plugin
 * ({@code StickerFoundryFileExport}).
 *
 * <p>JS API: {@code downloadAndExportZip({ url, fileName, expectedSha256?, mode: 'share' | 'save' })}.
 * Downloads strictly over HTTPS (manual redirect loop {@code <= 3} hops) into
 * {@code <cacheDir>/exports/} (24h lazy purge, 100 MiB hard cap, streaming SHA-256 verification),
 * validates archive safety via {@link ZipExportValidator}, then either launches an
 * {@code ACTION_SEND} FileProvider share sheet or Storage Access Framework
 * {@code ACTION_CREATE_DOCUMENT} picker without requiring {@code WRITE_EXTERNAL_STORAGE}.
 */
@CapacitorPlugin(name = "StickerFoundryFileExport")
public class StickerFoundryFileExportPlugin extends Plugin {
    private static final long EXPORT_CACHE_TTL_MS = 24L * 60L * 60L * 1000L;
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int READ_TIMEOUT_MS = 60_000;

    private final ExecutorService executor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "sticker-foundry-export");
        t.setDaemon(true);
        return t;
    });
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Map<String, PendingSave> pendingSaves = new ConcurrentHashMap<>();

    private static final class DownloadOutcome {
        final File file;
        final long bytes;
        final String sha256;

        DownloadOutcome(File file, long bytes, String sha256) {
            this.file = file;
            this.bytes = bytes;
            this.sha256 = sha256;
        }
    }

    private static final class PendingSave {
        final File stagedFile;
        final String fileName;
        final long bytes;
        final String sha256;
        final int entryCount;

        PendingSave(File stagedFile, String fileName, long bytes, String sha256, int entryCount) {
            this.stagedFile = stagedFile;
            this.fileName = fileName;
            this.bytes = bytes;
            this.sha256 = sha256;
            this.entryCount = entryCount;
        }
    }

    @Override
    protected void handleOnDestroy() {
        for (PendingSave pending : pendingSaves.values()) {
            deleteQuietly(pending.stagedFile);
        }
        pendingSaves.clear();
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void downloadAndExportZip(PluginCall call) {
        final String rawUrl = call.getString("url", "");
        final String rawFileName = call.getString("fileName", "");
        final String rawSha256 = call.getString("expectedSha256");
        final String rawMode = call.getString("mode", "share");

        final String mode = rawMode == null || rawMode.trim().isEmpty()
            ? "share"
            : rawMode.trim().toLowerCase(Locale.ROOT);
        if (!"share".equals(mode) && !"save".equals(mode)) {
            call.reject("Invalid export mode: " + rawMode, "INVALID_MODE");
            return;
        }

        final URI initialUri;
        try {
            initialUri = ZipExportValidator.validateExportUrl(rawUrl, false);
        } catch (SecurityException e) {
            call.reject(e.getMessage(), "INVALID_URL", e);
            return;
        }

        final String expectedSha256;
        if (rawSha256 != null && !rawSha256.trim().isEmpty()) {
            String normalized = rawSha256.trim().toLowerCase(Locale.ROOT);
            if (!VibeOtaCrypto.isValidSha256Hex(normalized)) {
                call.reject("Invalid expectedSha256", "INVALID_SHA256");
                return;
            }
            expectedSha256 = normalized;
        } else {
            expectedSha256 = null;
        }

        final String safeName = ZipExportValidator.sanitizeZipFileName(rawFileName);

        executor.execute(() -> {
            File stagedFile = null;
            boolean keepStagedFile = false;
            try {
                Context ctx = getContext();
                if (ctx == null) {
                    call.reject("Context unavailable", "UNAVAILABLE");
                    return;
                }
                File exportsDir = new File(ctx.getCacheDir(), "exports");
                if (!exportsDir.exists() && !exportsDir.mkdirs()) {
                    call.reject("Failed to create exports cache directory", "CACHE_ERROR");
                    return;
                }
                purgeExpiredExports(exportsDir, System.currentTimeMillis(), EXPORT_CACHE_TTL_MS);

                String canonicalDir = exportsDir.getCanonicalPath() + File.separator;
                stagedFile = new File(exportsDir, UUID.randomUUID().toString() + "_" + safeName);
                if (!stagedFile.getCanonicalPath().startsWith(canonicalDir)) {
                    call.reject("Invalid export staging path", "INVALID_PATH");
                    return;
                }

                DownloadOutcome downloaded =
                    downloadFollowingHttpsRedirects(initialUri, stagedFile, ZipExportValidator.MAX_ZIP_FILE_BYTES);

                if (expectedSha256 != null
                    && !VibeOtaCrypto.constantTimeEquals(downloaded.sha256, expectedSha256)) {
                    call.reject("Export ZIP SHA-256 verification failed", "SHA256_MISMATCH");
                    return;
                }

                ZipExportValidator.ValidationResult validation =
                    ZipExportValidator.validateZipFile(stagedFile);

                final File verifiedFile = stagedFile;
                keepStagedFile = true;

                if ("share".equals(mode)) {
                    mainHandler.post(() -> launchShareIntent(
                        call,
                        verifiedFile,
                        safeName,
                        downloaded.bytes,
                        downloaded.sha256,
                        validation.entryCount
                    ));
                } else {
                    PendingSave pending = new PendingSave(
                        verifiedFile,
                        safeName,
                        downloaded.bytes,
                        downloaded.sha256,
                        validation.entryCount
                    );
                    pendingSaves.put(call.getCallbackId(), pending);
                    mainHandler.post(() -> launchSafSavePicker(call, pending));
                }
            } catch (SecurityException e) {
                call.reject(e.getMessage(), "INVALID_ZIP", e);
            } catch (IOException e) {
                call.reject("Export ZIP download/validation failed: " + e.getMessage(), "EXPORT_FAILED", e);
            } catch (Exception e) {
                call.reject("Export ZIP failed: " + e.getMessage(), "EXPORT_FAILED", e);
            } finally {
                if (!keepStagedFile && stagedFile != null) {
                    deleteQuietly(stagedFile);
                }
            }
        });
    }

    private void launchShareIntent(
        PluginCall call,
        File stagedFile,
        String fileName,
        long bytes,
        String sha256,
        int entryCount
    ) {
        Context ctx = getContext();
        if (ctx == null) {
            deleteQuietly(stagedFile);
            call.reject("Context unavailable", "UNAVAILABLE");
            return;
        }
        try {
            String authority = ctx.getPackageName() + ".fileprovider";
            Uri contentUri = FileProvider.getUriForFile(ctx, authority, stagedFile);

            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType("application/zip");
            send.putExtra(Intent.EXTRA_STREAM, contentUri);
            send.putExtra(Intent.EXTRA_SUBJECT, fileName);
            send.putExtra(Intent.EXTRA_TITLE, fileName);
            send.setClipData(ClipData.newRawUri(fileName, contentUri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(send, localizedExportChooserTitle(ctx, fileName));
            chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            ctx.startActivity(chooser);

            JSObject ret = new JSObject();
            ret.put("ok", true);
            ret.put("mode", "share");
            ret.put("fileName", fileName);
            ret.put("bytes", bytes);
            ret.put("sha256", sha256);
            ret.put("entryCount", entryCount);
            call.resolve(ret);
        } catch (ActivityNotFoundException | SecurityException e) {
            deleteQuietly(stagedFile);
            call.reject("No app available to share ZIP file", "SHARE_FAILED", e);
        } catch (Exception e) {
            deleteQuietly(stagedFile);
            call.reject("Failed to share ZIP file: " + e.getMessage(), "SHARE_FAILED", e);
        }
    }

    private void launchSafSavePicker(PluginCall call, PendingSave pending) {
        try {
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType("application/zip");
            intent.putExtra(Intent.EXTRA_TITLE, pending.fileName);
            startActivityForResult(call, intent, "handleSaveDocumentResult");
        } catch (ActivityNotFoundException | SecurityException e) {
            pendingSaves.remove(call.getCallbackId());
            deleteQuietly(pending.stagedFile);
            call.reject("No document provider available to save ZIP", "SAVE_UNAVAILABLE", e);
        } catch (Exception e) {
            pendingSaves.remove(call.getCallbackId());
            deleteQuietly(pending.stagedFile);
            call.reject("Failed to open save dialog: " + e.getMessage(), "SAVE_FAILED", e);
        }
    }

    @ActivityCallback
    private void handleSaveDocumentResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }
        PendingSave pending = pendingSaves.remove(call.getCallbackId());
        if (pending == null) {
            call.reject("No pending ZIP export found", "SAVE_STATE_LOST");
            return;
        }
        if (result == null
            || result.getResultCode() != Activity.RESULT_OK
            || result.getData() == null
            || result.getData().getData() == null) {
            deleteQuietly(pending.stagedFile);
            JSObject ret = new JSObject();
            ret.put("ok", false);
            ret.put("cancelled", true);
            ret.put("mode", "cancelled");
            ret.put("fileName", pending.fileName);
            call.resolve(ret);
            return;
        }

        final Uri destUri = result.getData().getData();
        executor.execute(() -> {
            try {
                Context ctx = getContext();
                if (ctx == null) {
                    call.reject("Context unavailable", "UNAVAILABLE");
                    return;
                }
                try (InputStream in = new FileInputStream(pending.stagedFile);
                     OutputStream out = ctx.getContentResolver().openOutputStream(destUri, "w")) {
                    if (out == null) {
                        throw new IOException("Cannot open destination document URI for writing");
                    }
                    byte[] buf = new byte[32_768];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        if (n > 0) {
                            out.write(buf, 0, n);
                        }
                    }
                    out.flush();
                }

                JSObject ret = new JSObject();
                ret.put("ok", true);
                ret.put("mode", "save");
                ret.put("fileName", pending.fileName);
                ret.put("bytes", pending.bytes);
                ret.put("sha256", pending.sha256);
                ret.put("entryCount", pending.entryCount);
                ret.put("uri", destUri.toString());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Failed to write ZIP to selected location: " + e.getMessage(), "SAVE_WRITE_FAILED", e);
            } finally {
                deleteQuietly(pending.stagedFile);
            }
        });
    }

    private static DownloadOutcome downloadFollowingHttpsRedirects(
        URI initialUri,
        File targetFile,
        long maxBytes
    ) throws IOException {
        URI currentUri = initialUri;
        HttpURLConnection conn = null;
        try {
            for (int redirect = 0; ; redirect++) {
                URL currentUrl = currentUri.toURL();
                if (currentUrl.getHost() == null
                    || !currentUrl.getHost().equalsIgnoreCase(currentUri.getHost())) {
                    throw new SecurityException("Export URL/URI host mismatch");
                }
                conn = (HttpURLConnection) currentUrl.openConnection();
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);
                conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
                conn.setReadTimeout(READ_TIMEOUT_MS);
                conn.setRequestProperty("Accept", "application/zip, application/octet-stream, */*");
                conn.setRequestProperty("Accept-Encoding", "identity");

                int status = conn.getResponseCode();
                if (status == HttpURLConnection.HTTP_MOVED_PERM
                    || status == HttpURLConnection.HTTP_MOVED_TEMP
                    || status == HttpURLConnection.HTTP_SEE_OTHER
                    || status == 307
                    || status == 308) {
                    if (redirect >= ZipExportValidator.MAX_REDIRECTS) {
                        throw new IOException("Too many export redirects (>" + ZipExportValidator.MAX_REDIRECTS + ")");
                    }
                    String location = conn.getHeaderField("Location");
                    conn.disconnect();
                    conn = null;
                    currentUri = ZipExportValidator.resolveRedirectUrl(currentUri, location, false);
                    continue;
                }
                if (status != HttpURLConnection.HTTP_OK) {
                    throw new IOException("HTTP " + status + " downloading export ZIP");
                }
                break;
            }

            long declared = conn.getContentLengthLong();
            if (declared > maxBytes) {
                throw new SecurityException("Export ZIP Content-Length exceeds 100 MiB cap: " + declared);
            }

            MessageDigest md;
            try {
                md = MessageDigest.getInstance("SHA-256");
            } catch (Exception e) {
                throw new IOException("SHA-256 unavailable", e);
            }

            long total = 0L;
            byte[] buf = new byte[32_768];
            try (InputStream in = conn.getInputStream();
                 FileOutputStream out = new FileOutputStream(targetFile)) {
                int n;
                while ((n = in.read(buf)) >= 0) {
                    if (n == 0) continue;
                    total += n;
                    if (total > maxBytes) {
                        throw new SecurityException("Export ZIP download exceeded 100 MiB cap");
                    }
                    md.update(buf, 0, n);
                    out.write(buf, 0, n);
                }
                out.flush();
                out.getFD().sync();
            }
            return new DownloadOutcome(targetFile, total, VibeOtaCrypto.toHex(md.digest()));
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static void purgeExpiredExports(File dir, long nowMs, long ttlMs) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File file : files) {
            if (file != null && file.isFile() && nowMs - file.lastModified() > ttlMs) {
                deleteQuietly(file);
            }
        }
    }

    private String localizedExportChooserTitle(Context context, String fallback) {
        try {
            int id = context.getResources().getIdentifier(
                "export_zip_chooser_title", "string", context.getPackageName()
            );
            if (id != 0) return context.getString(id);
        } catch (Exception ignored) {
            // Fall back below.
        }
        return fallback;
    }

    private static void deleteQuietly(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }
}
