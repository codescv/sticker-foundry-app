package dev.stickerfoundry.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.zip.CRC32;
import java.util.zip.Deflater;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

/**
 * Comprehensive pure-JVM unit tests for {@link ZipExportValidator}.
 */
public class ZipExportValidatorTest {

    @Rule
    public final TemporaryFolder tmp = new TemporaryFolder();

    @Test
    public void validatesNormalStickerPackZip() throws Exception {
        Map<String, byte[]> entries = new LinkedHashMap<>();
        entries.put("stickers/01_hello.gif", "GIF89a-demo-payload".getBytes(StandardCharsets.UTF_8));
        entries.put("stickers/02_ok.gif", "GIF89a-demo-payload-2".getBytes(StandardCharsets.UTF_8));
        entries.put("art/banner_750x400.png", new byte[] { (byte) 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A });
        entries.put("guide.md", "# WeChat Sticker Upload Guide\n".getBytes(StandardCharsets.UTF_8));

        File zipFile = writeZip("valid_pack.zip", entries);
        ZipExportValidator.ValidationResult res = ZipExportValidator.validateZipFile(zipFile);

        assertEquals(4, res.entryCount);
        long expectedBytes = 0;
        for (byte[] b : entries.values()) expectedBytes += b.length;
        assertEquals(expectedBytes, res.uncompressedBytes);
        assertEquals(zipFile.length(), res.fileSizeBytes);
    }

    @Test
    public void rejectsZipSlipBackslashLeadingSlashNulAndDrivePaths() throws Exception {
        String[] maliciousEntries = new String[] {
            "../escape.txt",
            "stickers/../../escape.txt",
            "/etc/passwd",
            "stickers\\evil.gif",
            "stickers/bad\0name.gif",
            "stickers/bad\nname.gif",
            "C:evil.gif",
            "./dot.gif",
            "stickers//double.gif",
        };
        for (int i = 0; i < maliciousEntries.length; i++) {
            String badName = maliciousEntries[i];
            File zipFile = writeRawSingleEntryZip("bad_" + i + ".zip", badName, "payload", 3, 0x0800, 0x81A40000L);
            try {
                ZipExportValidator.validateZipFile(zipFile);
                fail("Expected SecurityException for malicious entry: " + badName);
            } catch (SecurityException expected) {
                assertTrue(expected.getMessage() != null && !expected.getMessage().isEmpty());
            }
        }
    }

    @Test
    public void rejectsSymlinkUnixModeEntriesAndEncryptedEntries() throws Exception {
        for (int hostOs : new int[] { 0, 3, 19 }) {
            File symZip = writeRawSingleEntryZip(
                "symlink_" + hostOs + ".zip",
                "stickers/link.gif",
                "/etc/passwd",
                hostOs,
                0x0800,
                0xA1FF0000L
            );
            try {
                ZipExportValidator.validateZipFile(symZip);
                fail("Expected SecurityException for symlink with hostOs=" + hostOs);
            } catch (SecurityException expected) {
                assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("symlink"));
            }
        }

        File encZip = writeRawSingleEntryZip(
            "encrypted.zip",
            "stickers/secret.gif",
            "secret",
            3,
            0x0801,
            0x81A40000L
        );
        try {
            ZipExportValidator.validateZipFile(encZip);
            fail("Expected SecurityException for encrypted entry");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("encrypted"));
        }
    }

    @Test
    public void rejectsEntryCountBombOver2000Entries() throws Exception {
        File bomb = tmp.newFile("entry_bomb.zip");
        try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(bomb))) {
            for (int i = 0; i < ZipExportValidator.MAX_ENTRIES + 1; i++) {
                zos.putNextEntry(new ZipEntry("f_" + i + ".txt"));
                zos.write('x');
                zos.closeEntry();
            }
        }
        try {
            ZipExportValidator.validateZipFile(bomb);
            fail("Expected SecurityException for > 2000 entries");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("entry count"));
        }
    }

    @Test
    public void rejectsUncompressedSizeBombOver250MiB() throws Exception {
        // Compress 251 MiB of zero bytes (~250 KiB on disk) to test the real 250 MiB cap fast.
        File bomb = tmp.newFile("size_bomb.zip");
        byte[] chunk = new byte[1024 * 1024];
        try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(bomb))) {
            zos.setLevel(Deflater.BEST_SPEED);
            zos.putNextEntry(new ZipEntry("bomb.bin"));
            for (int mb = 0; mb < 251; mb++) {
                zos.write(chunk);
            }
            zos.closeEntry();
        }
        assertTrue("Compressed bomb should stay well below 100 MiB file cap", bomb.length() < 5 * 1024 * 1024);
        try {
            ZipExportValidator.validateZipFile(bomb);
            fail("Expected SecurityException for > 250 MiB uncompressed bomb");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("uncompressed"));
        }
    }

    @Test
    public void rejectsBadMagicTruncatedAndMissingEocd() throws Exception {
        File notZip = tmp.newFile("fake.zip");
        try (FileOutputStream out = new FileOutputStream(notZip)) {
            out.write("<html><body>Not a zip archive at all!</body></html>".getBytes(StandardCharsets.UTF_8));
        }
        try {
            ZipExportValidator.validateZipFile(notZip);
            fail("Expected IOException for bad magic");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("ZIP magic"));
        }

        File truncated = tmp.newFile("trunc.zip");
        try (FileOutputStream out = new FileOutputStream(truncated)) {
            out.write(new byte[] { 0x50, 0x4B, 0x03, 0x04, 0x14 });
        }
        try {
            ZipExportValidator.validateZipFile(truncated);
            fail("Expected IOException for truncated file");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("truncated"));
        }

        File noEocd = tmp.newFile("no_eocd.zip");
        byte[] raw = new byte[48];
        raw[0] = 0x50;
        raw[1] = 0x4B;
        raw[2] = 0x03;
        raw[3] = 0x04;
        try (FileOutputStream out = new FileOutputStream(noEocd)) {
            out.write(raw);
        }
        try {
            ZipExportValidator.validateZipFile(noEocd);
            fail("Expected IOException for missing EOCD");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("end-of-central-directory"));
        }
    }

    @Test
    public void validatesExportUrlsRedirectsAndSanitizesZipFilenames() {
        URI ok = ZipExportValidator.validateExportUrl(
            "https://storage.googleapis.com/bucket/media/exports/abc.zip?X-Goog-Signature=123",
            false
        );
        assertEquals("https", ok.getScheme());

        for (String badUrl : new String[] {
            "",
            "http://storage.googleapis.com/pack.zip",
            "file:///etc/passwd",
            "https://user:pass@storage.googleapis.com/pack.zip",
            "https://storage.googleapis.com/pack.zip\r\nX-Injected: 1",
            " https://storage.googleapis.com/pack.zip",
        }) {
            try {
                ZipExportValidator.validateExportUrl(badUrl, false);
                fail("Expected SecurityException for URL: " + badUrl);
            } catch (SecurityException expected) {
                // expected
            }
        }

        // Loopback HTTP only allowed in test mode.
        URI loopback = ZipExportValidator.validateExportUrl("http://127.0.0.1:8080/pack.zip", true);
        assertEquals("http", loopback.getScheme());

        // HTTPS -> HTTP downgrade redirect must be refused.
        try {
            ZipExportValidator.resolveRedirectUrl(ok, "http://storage.googleapis.com/plain.zip", false);
            fail("Expected SecurityException on HTTPS -> HTTP downgrade");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().toLowerCase(Locale.ROOT).contains("downgrade"));
        }

        // Filename sanitization.
        assertEquals("dango_vol1.zip", ZipExportValidator.sanitizeZipFileName("../../dango_vol1.zip"));
        assertEquals("dango_vol1.zip", ZipExportValidator.sanitizeZipFileName("dango_vol1"));
        assertEquals("dango_vol1.zip", ZipExportValidator.sanitizeZipFileName("C:\\tmp\\dango_vol1.ZIP"));
        assertEquals("sticker-foundry-export.zip", ZipExportValidator.sanitizeZipFileName("..."));
        assertEquals("sticker-foundry-export.zip", ZipExportValidator.sanitizeZipFileName(""));
        String longName = new String(new char[120]).replace('\0', 'a') + ".zip";
        String sanitizedLong = ZipExportValidator.sanitizeZipFileName(longName);
        assertTrue(sanitizedLong.length() <= ZipExportValidator.MAX_FILENAME_LEN);
        assertTrue(sanitizedLong.endsWith(".zip"));
    }

    private File writeZip(String fileName, Map<String, byte[]> entries) throws IOException {
        File file = tmp.newFile(fileName);
        try (ZipOutputStream zos = new ZipOutputStream(new FileOutputStream(file))) {
            for (Map.Entry<String, byte[]> e : entries.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue());
                zos.closeEntry();
            }
        }
        return file;
    }

    private File writeRawSingleEntryZip(
        String fileName,
        String entryName,
        String content,
        int hostOs,
        int gpFlags,
        long externalAttrs
    ) throws IOException {
        byte[] nameBytes = entryName.getBytes(StandardCharsets.UTF_8);
        byte[] dataBytes = content.getBytes(StandardCharsets.UTF_8);
        CRC32 crc = new CRC32();
        crc.update(dataBytes);
        long crcVal = crc.getValue();

        ByteArrayOutputStream out = new ByteArrayOutputStream();
        // Local file header
        writeLe32(out, 0x04034B50L);
        writeLe16(out, 20);
        writeLe16(out, gpFlags);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0x21);
        writeLe32(out, crcVal);
        writeLe32(out, dataBytes.length);
        writeLe32(out, dataBytes.length);
        writeLe16(out, nameBytes.length);
        writeLe16(out, 0);
        out.write(nameBytes);
        out.write(dataBytes);

        int cdOffset = out.size();
        // Central directory header
        writeLe32(out, 0x02014B50L);
        writeLe16(out, (hostOs << 8) | 20);
        writeLe16(out, 20);
        writeLe16(out, gpFlags);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0x21);
        writeLe32(out, crcVal);
        writeLe32(out, dataBytes.length);
        writeLe32(out, dataBytes.length);
        writeLe16(out, nameBytes.length);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe32(out, externalAttrs);
        writeLe32(out, 0);
        out.write(nameBytes);

        int cdSize = out.size() - cdOffset;
        // End of central directory
        writeLe32(out, 0x06054B50L);
        writeLe16(out, 0);
        writeLe16(out, 0);
        writeLe16(out, 1);
        writeLe16(out, 1);
        writeLe32(out, cdSize);
        writeLe32(out, cdOffset);
        writeLe16(out, 0);

        File file = tmp.newFile(fileName);
        try (FileOutputStream fos = new FileOutputStream(file)) {
            fos.write(out.toByteArray());
        }
        return file;
    }

    private static void writeLe16(ByteArrayOutputStream out, int v) {
        out.write(v & 0xFF);
        out.write((v >>> 8) & 0xFF);
    }

    private static void writeLe32(ByteArrayOutputStream out, long v) {
        out.write((int) (v & 0xFF));
        out.write((int) ((v >>> 8) & 0xFF));
        out.write((int) ((v >>> 16) & 0xFF));
        out.write((int) ((v >>> 24) & 0xFF));
    }
}
