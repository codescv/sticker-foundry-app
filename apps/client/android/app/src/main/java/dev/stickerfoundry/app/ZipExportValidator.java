package dev.stickerfoundry.app;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Pure-JVM validator for exported sticker-pack ZIP downloads before sharing or saving via SAF.
 *
 * <p>Enforces:
 * <ul>
 *   <li>HTTPS-only download URL validation (no userinfo, no control chars; optional loopback HTTP
 *       strictly for JVM unit tests) and HTTPS-preserving redirect resolution.</li>
 *   <li>Strict {@code .zip} filename sanitization ({@code <= 80} chars, safe ASCII basename).</li>
 *   <li>ZIP local header magic ({@code PK\x03\x04}) verification.</li>
 *   <li>Central Directory inspection (with ZIP64 support) rejecting encrypted entries, Unix/macOS
 *       symlink mode ({@code S_IFLNK = 0120000}), malformed paths, and {@code > 2000} entries.</li>
 *   <li>Full streaming decompression audit enforcing {@code <= 2000} entries, {@code <= 250 MiB}
 *       total uncompressed bytes (Zip Bomb defense), and strict entry path safety (rejecting
 *       {@code ..}, {@code .}, leading {@code /}, {@code \}, NUL/control chars, empty segments, and
 *       Windows drive prefixes).</li>
 * </ul>
 */
final class ZipExportValidator {
    static final long MAX_ZIP_FILE_BYTES = 100L * 1024L * 1024L;
    static final long MAX_UNCOMPRESSED_BYTES = 250L * 1024L * 1024L;
    static final int MAX_ENTRIES = 2000;
    static final int MAX_REDIRECTS = 3;
    static final int MAX_FILENAME_LEN = 80;
    private static final int MAX_CENTRAL_DIR_BYTES = 16 * 1024 * 1024;
    private static final String DEFAULT_FILENAME = "sticker-foundry-export.zip";

    static final class ValidationResult {
        final int entryCount;
        final long uncompressedBytes;
        final long fileSizeBytes;

        ValidationResult(int entryCount, long uncompressedBytes, long fileSizeBytes) {
            this.entryCount = entryCount;
            this.uncompressedBytes = uncompressedBytes;
            this.fileSizeBytes = fileSizeBytes;
        }
    }

    private ZipExportValidator() {}

    static URI validateExportUrl(String rawUrl, boolean allowLoopbackHttpForTests) {
        if (rawUrl == null
            || rawUrl.isEmpty()
            || !rawUrl.equals(rawUrl.trim())
            || containsControlOrNul(rawUrl)) {
            throw new SecurityException("Missing or invalid export download URL");
        }
        URI uri;
        try {
            uri = URI.create(rawUrl);
        } catch (IllegalArgumentException e) {
            throw new SecurityException("Malformed export download URL", e);
        }
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
        if (host.isEmpty()) {
            throw new SecurityException("Export download URL missing host");
        }
        if (uri.getRawUserInfo() != null) {
            throw new SecurityException("Refusing export download URL with userinfo");
        }
        if ("https".equals(scheme)) {
            return uri;
        }
        if (allowLoopbackHttpForTests
            && "http".equals(scheme)
            && ("127.0.0.1".equals(host) || "localhost".equals(host))) {
            return uri;
        }
        throw new SecurityException("Refusing non-HTTPS export download URL scheme: " + scheme);
    }

    static URI resolveRedirectUrl(
        URI currentUri,
        String rawLocation,
        boolean allowLoopbackHttpForTests
    ) {
        if (rawLocation == null
            || rawLocation.trim().isEmpty()
            || containsControlOrNul(rawLocation)) {
            throw new SecurityException("Invalid export redirect Location header");
        }
        URI resolved;
        try {
            resolved = currentUri.resolve(rawLocation.trim());
        } catch (IllegalArgumentException e) {
            throw new SecurityException("Malformed export redirect Location", e);
        }
        if ("https".equalsIgnoreCase(currentUri.getScheme())
            && !"https".equalsIgnoreCase(resolved.getScheme())) {
            throw new SecurityException("Refusing HTTPS -> HTTP export redirect downgrade");
        }
        return validateExportUrl(resolved.toString(), allowLoopbackHttpForTests);
    }

    static String sanitizeZipFileName(String rawName) {
        String name = rawName == null ? "" : rawName;
        name = name.replace('\0', '_');
        int slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
        if (slash >= 0) {
            name = name.substring(slash + 1);
        }
        name = name.replace("..", "_");
        name = name.replaceAll("[^A-Za-z0-9._-]", "_");
        name = name.replaceAll("^[._-]+", "");

        if (name.toLowerCase(Locale.ROOT).endsWith(".zip")) {
            name = name.substring(0, name.length() - 4);
        }
        name = name.replaceAll("[._-]+$", "");
        if (name.isEmpty()) {
            return DEFAULT_FILENAME;
        }
        int maxStem = MAX_FILENAME_LEN - 4;
        if (name.length() > maxStem) {
            name = name.substring(0, maxStem).replaceAll("[._-]+$", "");
        }
        if (name.isEmpty()) {
            return DEFAULT_FILENAME;
        }
        return name + ".zip";
    }

    static ValidationResult validateZipFile(File zipFile) throws IOException {
        return validateZipFile(zipFile, MAX_ENTRIES, MAX_UNCOMPRESSED_BYTES, MAX_ZIP_FILE_BYTES);
    }

    static ValidationResult validateZipFile(
        File zipFile,
        int maxEntries,
        long maxUncompressedBytes,
        long maxFileBytes
    ) throws IOException {
        if (zipFile == null || !zipFile.isFile()) {
            throw new IOException("Export ZIP file does not exist");
        }
        long fileLen = zipFile.length();
        if (fileLen < 22) {
            throw new IOException("Export ZIP archive is truncated");
        }
        if (fileLen > maxFileBytes) {
            throw new SecurityException("Export ZIP archive exceeds max file size");
        }

        verifyZipMagic(zipFile);
        inspectCentralDirectory(zipFile, maxEntries);

        int entryCount = 0;
        long totalUncompressed = 0L;
        byte[] buf = new byte[32_768];

        try (ZipInputStream zis = new ZipInputStream(new BufferedInputStream(new FileInputStream(zipFile)))) {
            ZipEntry entry;
            while ((entry = zis.getNextEntry()) != null) {
                entryCount++;
                if (entryCount > maxEntries) {
                    throw new SecurityException("Export ZIP exceeds max entry count (" + maxEntries + ")");
                }
                validateEntryPath(entry.getName(), entry.isDirectory());

                if (!entry.isDirectory()) {
                    int n;
                    while ((n = zis.read(buf)) >= 0) {
                        if (n == 0) continue;
                        totalUncompressed += n;
                        if (totalUncompressed > maxUncompressedBytes) {
                            throw new SecurityException(
                                "Export ZIP exceeds uncompressed size cap (" + maxUncompressedBytes + " bytes)"
                            );
                        }
                    }
                }
                zis.closeEntry();
            }
        }

        if (entryCount == 0) {
            throw new IOException("Export ZIP archive contains no entries");
        }
        return new ValidationResult(entryCount, totalUncompressed, fileLen);
    }

    static void validateEntryPath(String rawName, boolean isDirectory) {
        if (rawName == null || rawName.isEmpty()) {
            throw new SecurityException("Empty ZIP entry name");
        }
        if (rawName.indexOf('\0') >= 0 || rawName.indexOf('\\') >= 0) {
            throw new SecurityException("Illegal character in ZIP entry: " + rawName);
        }
        for (int i = 0; i < rawName.length(); i++) {
            if (rawName.charAt(i) < 0x20) {
                throw new SecurityException("Control character in ZIP entry");
            }
        }
        if (rawName.startsWith("/")) {
            throw new SecurityException("Absolute path in ZIP entry: " + rawName);
        }
        if (rawName.length() >= 2 && rawName.charAt(1) == ':') {
            throw new SecurityException("Drive-qualified path in ZIP entry: " + rawName);
        }
        String trimmed = isDirectory && rawName.endsWith("/")
            ? rawName.substring(0, rawName.length() - 1)
            : rawName;
        if (trimmed.isEmpty()) {
            throw new SecurityException("Invalid empty path in ZIP entry: " + rawName);
        }
        String[] parts = trimmed.split("/", -1);
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                throw new SecurityException("Path traversal or invalid segment in ZIP entry: " + rawName);
            }
        }
    }

    private static void verifyZipMagic(File zipFile) throws IOException {
        byte[] magic = new byte[4];
        try (FileInputStream in = new FileInputStream(zipFile)) {
            int n = in.read(magic);
            if (n < 4
                || magic[0] != 0x50
                || magic[1] != 0x4B
                || magic[2] != 0x03
                || magic[3] != 0x04) {
                throw new IOException("Export file does not start with ZIP magic (PK\\x03\\x04)");
            }
        }
    }

    private static void inspectCentralDirectory(File zipFile, int maxEntries) throws IOException {
        try (RandomAccessFile raf = new RandomAccessFile(zipFile, "r")) {
            long fileLen = raf.length();
            int tailLen = (int) Math.min(fileLen, 65_557L);
            long tailStart = fileLen - tailLen;
            byte[] tail = new byte[tailLen];
            raf.seek(tailStart);
            raf.readFully(tail);

            int eocdOffset = -1;
            for (int pos = tailLen - 22; pos >= 0; pos--) {
                if (u32(tail, pos) == 0x06054B50L) {
                    int commentLen = u16(tail, pos + 20);
                    if (pos + 22 + commentLen == tailLen) {
                        eocdOffset = pos;
                        break;
                    }
                }
            }
            if (eocdOffset < 0) {
                throw new IOException("Export ZIP missing end-of-central-directory record");
            }

            long totalEntries = u16(tail, eocdOffset + 10);
            long cdSize = u32(tail, eocdOffset + 12);
            long cdOffset = u32(tail, eocdOffset + 16);

            if ((totalEntries == 0xFFFFL || cdSize == 0xFFFFFFFFL || cdOffset == 0xFFFFFFFFL)
                && eocdOffset >= 20
                && u32(tail, eocdOffset - 20) == 0x07064B50L) {
                long z64Offset = u64(tail, eocdOffset - 12);
                if (z64Offset < 0 || z64Offset > fileLen - 56) {
                    throw new IOException("Corrupt ZIP64 EOCD offset");
                }
                byte[] z64 = new byte[56];
                raf.seek(z64Offset);
                raf.readFully(z64);
                if (u32(z64, 0) != 0x06064B50L) {
                    throw new IOException("Corrupt ZIP64 EOCD signature");
                }
                totalEntries = u64(z64, 32);
                cdSize = u64(z64, 40);
                cdOffset = u64(z64, 48);
            }

            if (totalEntries <= 0) {
                throw new IOException("Export ZIP archive has no central directory entries");
            }
            if (totalEntries > maxEntries) {
                throw new SecurityException("Export ZIP exceeds max entry count (" + maxEntries + ")");
            }
            if (cdOffset < 0 || cdSize < 0 || cdSize > MAX_CENTRAL_DIR_BYTES || cdOffset > fileLen - cdSize) {
                throw new IOException("Export ZIP central directory out of bounds");
            }

            byte[] cd = new byte[(int) cdSize];
            raf.seek(cdOffset);
            raf.readFully(cd);

            int cursor = 0;
            for (long i = 0; i < totalEntries; i++) {
                if (cursor > cd.length - 46 || u32(cd, cursor) != 0x02014B50L) {
                    throw new IOException("Corrupt export ZIP central directory entry");
                }
                int versionMadeBy = u16(cd, cursor + 4);
                int gpFlags = u16(cd, cursor + 8);
                int nameLen = u16(cd, cursor + 28);
                int extraLen = u16(cd, cursor + 30);
                int commentLen = u16(cd, cursor + 32);
                long externalAttrs = u32(cd, cursor + 38);

                int next = cursor + 46 + nameLen + extraLen + commentLen;
                if (next > cd.length) {
                    throw new IOException("Truncated export ZIP central directory entry");
                }
                String entryName = new String(cd, cursor + 46, nameLen, StandardCharsets.UTF_8);
                if ((gpFlags & 0x0041) != 0) {
                    throw new SecurityException("Encrypted ZIP entries are forbidden: " + entryName);
                }
                int hostOs = (versionMadeBy >>> 8) & 0xFF;
                if (hostOs == 0 || hostOs == 3 || hostOs == 19) {
                    long mode = (externalAttrs >>> 16) & 0xF000L;
                    if (mode == 0xA000L) {
                        throw new SecurityException("Symlink entries are forbidden in export ZIP: " + entryName);
                    }
                }
                validateEntryPath(entryName, entryName.endsWith("/"));
                cursor = next;
            }
        }
    }

    private static boolean containsControlOrNul(String value) {
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c < 0x20 || c == 0x7F) {
                return true;
            }
        }
        return false;
    }

    private static int u16(byte[] b, int o) {
        return (b[o] & 0xFF) | ((b[o + 1] & 0xFF) << 8);
    }

    private static long u32(byte[] b, int o) {
        return ((long) (b[o] & 0xFF))
            | (((long) (b[o + 1] & 0xFF)) << 8)
            | (((long) (b[o + 2] & 0xFF)) << 16)
            | (((long) (b[o + 3] & 0xFF)) << 24);
    }

    private static long u64(byte[] b, int o) {
        return u32(b, o) | (u32(b, o + 4) << 32);
    }
}
