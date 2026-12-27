package dev.stickerfoundry.app.ota;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

public class VibeOtaManagerTest {
    private static final String APP_ID = "dev.stickerfoundry.app";
    private static final String MANIFEST_URL =
        "https://github.com/codescv/sticker-foundry-app/releases/download/ota-latest/ota-manifest.json";
    private static final String BUNDLE_BASE =
        "https://github.com/codescv/sticker-foundry-app/releases/download/ota-latest/";

    private File tempDir;
    private KeyPair keyPair;
    private String pubKeySpkiB64;

    @Before
    public void setUp() throws Exception {
        tempDir = Files.createTempDirectory("vibe-ota-test").toFile();
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("EC");
        kpg.initialize(new ECGenParameterSpec("secp256r1"));
        keyPair = kpg.generateKeyPair();
        pubKeySpkiB64 = Base64.getEncoder().encodeToString(keyPair.getPublic().getEncoded());
    }

    @After
    public void tearDown() {
        VibeOtaManager.deleteRecursively(tempDir);
    }

    @Test
    public void semverValidationAndComparison() {
        assertTrue(VibeOtaSemver.isValid("0.1.0"));
        assertTrue(VibeOtaSemver.isValid("1.2.3-rc.1"));
        assertFalse(VibeOtaSemver.isValid("../0.1.0"));
        assertFalse(VibeOtaSemver.isValid("0.1.0/evil"));
        assertFalse(VibeOtaSemver.isValid("0.1"));
        assertFalse(VibeOtaSemver.isValid(""));

        assertTrue(VibeOtaSemver.compare("0.1.1", "0.1.0") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.1", "0.1.1-rc.1") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.1-rc.1", "0.1.0") > 0);
        assertTrue(VibeOtaSemver.compare("0.1.1-rc.10", "0.1.1-rc.2") > 0);
        assertEquals(0, VibeOtaSemver.compare("v0.1.0", "0.1.0"));
    }

    @Test
    public void manifestRejectsTamperedSignatureWrongAppAndDisallowedHost() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>ok</html>"));
        String sha = VibeOtaCrypto.sha256Hex(zip);
        String goodUrl = BUNDLE_BASE + "sticker-foundry-web-0.1.1.zip";
        VibeOtaConfig cfg = makeConfig("0.1.0", 1, MANIFEST_URL, false);

        String validJson = signManifestJson(APP_ID, "0.1.1", 1, goodUrl, sha, zip.length);
        VibeOtaManifest parsed = VibeOtaManifest.parseAndVerify(validJson, cfg);
        assertEquals("0.1.1", parsed.webVersion);

        String tampered = validJson.replace("\"0.1.1\"", "\"0.1.9\"");
        try {
            VibeOtaManifest.parseAndVerify(tampered, cfg);
            fail("Expected SecurityException for tampered manifest");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("signature"));
        }

        String wrongApp = signManifestJson("dev.other.app", "0.1.1", 1, goodUrl, sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(wrongApp, cfg);
            fail("Expected SecurityException for wrong appId");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("appId"));
        }

        String evilHost = signManifestJson(APP_ID, "0.1.1", 1, "https://evil.example.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(evilHost, cfg);
            fail("Expected SecurityException for disallowed host");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        String plainHttp = signManifestJson(APP_ID, "0.1.1", 1, "http://github.com/bundle.zip", sha, zip.length);
        try {
            VibeOtaManifest.parseAndVerify(plainHttp, cfg);
            fail("Expected SecurityException for plain HTTP");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("non-HTTPS"));
        }
    }

    @Test
    public void zipExtractorRejectsTraversalNativeBridgeMissingIndexAndZipBomb() throws Exception {
        VibeOtaConfig cfg = makeConfig("0.1.0", 1, MANIFEST_URL, false);

        File slipZip = writeTempFile("slip.zip", makeZip(Collections.singletonMap("../escape.txt", "pwn")));
        try {
            VibeOtaZip.extractSafe(slipZip, new File(tempDir, "out-slip"), cfg);
            fail("Expected SecurityException for Zip Slip");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("traversal"));
        }

        Map<String, String> withBridge = new LinkedHashMap<>();
        withBridge.put("index.html", "<html>hi</html>");
        withBridge.put("native-bridge.js", "evil()");
        File bridgeZip = writeTempFile("bridge.zip", makeZip(withBridge));
        try {
            VibeOtaZip.extractSafe(bridgeZip, new File(tempDir, "out-bridge"), cfg);
            fail("Expected SecurityException for native-bridge.js");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("native-bridge.js"));
        }

        File noIndexZip = writeTempFile("noindex.zip", makeZip(Collections.singletonMap("assets/app.js", "console.log(1)")));
        try {
            VibeOtaZip.extractSafe(noIndexZip, new File(tempDir, "out-noindex"), cfg);
            fail("Expected IOException for missing index.html");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("index.html"));
        }

        VibeOtaConfig tinyCfg = new VibeOtaConfig(
            APP_ID,
            "0.1.0",
            1,
            MANIFEST_URL,
            pubKeySpkiB64,
            Collections.singletonList("github.com"),
            new File(tempDir, "tiny-ota"),
            1024L * 1024L,
            64L,
            64L,
            10,
            10_000L,
            false
        );
        String bigBody = new String(new char[200]).replace('\0', 'a');
        File bombZip = writeTempFile("bomb.zip", makeZip(Collections.singletonMap("index.html", bigBody)));
        try {
            VibeOtaZip.extractSafe(bombZip, new File(tempDir, "out-bomb"), tinyCfg);
            fail("Expected SecurityException for size cap");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("cap"));
        }
    }

    @Test
    public void fullSilentNextLaunchLifecycleOverLoopbackHttp() throws Exception {
        Map<String, String> v11Files = new LinkedHashMap<>();
        v11Files.put("index.html", "<!doctype html><title>v0.1.1</title>");
        v11Files.put("assets/index-abc.js", "console.log('0.1.1');");
        byte[] v11Zip = makeZip(v11Files);
        String v11Sha = VibeOtaCrypto.sha256Hex(v11Zip);

        Map<String, byte[]> routes = new LinkedHashMap<>();
        ServerSocket server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        int port = server.getLocalPort();
        String baseUrl = "http://127.0.0.1:" + port;
        String manifestJson = signManifestJson(
            APP_ID, "0.1.1", 1, baseUrl + "/sticker-foundry-web-0.1.1.zip", v11Sha, v11Zip.length
        );
        routes.put("/ota-manifest.json", manifestJson.getBytes(StandardCharsets.UTF_8));
        routes.put("/sticker-foundry-web-0.1.1.zip", v11Zip);

        Thread serverThread = new Thread(() -> {
            while (!server.isClosed()) {
                try (Socket sock = server.accept()) {
                    BufferedReader br = new BufferedReader(
                        new InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8)
                    );
                    String reqLine = br.readLine();
                    if (reqLine == null) continue;
                    String line;
                    while ((line = br.readLine()) != null && !line.isEmpty()) {
                        // drain request headers
                    }
                    String[] parts = reqLine.split(" ");
                    String reqPath = parts.length >= 2 ? parts[1] : "/";
                    byte[] body = routes.get(reqPath);
                    OutputStream out = sock.getOutputStream();
                    if (body == null) {
                        out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                            .getBytes(StandardCharsets.US_ASCII));
                    } else {
                        String hdr = "HTTP/1.1 200 OK\r\nContent-Length: " + body.length
                            + "\r\nConnection: close\r\n\r\n";
                        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
                        out.write(body);
                    }
                    out.flush();
                } catch (IOException ignored) {
                    if (server.isClosed()) break;
                }
            }
        });
        serverThread.setDaemon(true);
        serverThread.start();

        try {
            VibeOtaConfig cfg = makeConfig("0.1.0", 1, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch1 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);

            VibeOtaManager.LaunchDecision d1 = launch1.prepareLaunch();
            assertFalse(d1.isOtaActive());
            assertEquals("0.1.0", d1.activeVersion);
            assertFalse(d1.needsConfirmation);

            VibeOtaManager.SyncResult sync1 = launch1.sync();
            assertEquals("staged", sync1.status);
            assertEquals("0.1.0", sync1.activeVersion);
            assertEquals("0.1.1", sync1.pendingVersion);

            VibeOtaManager.SyncResult sync2 = launch1.sync();
            assertEquals("already_staged", sync2.status);

            VibeOtaManager launch2 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d2 = launch2.prepareLaunch();
            assertTrue(d2.isOtaActive());
            assertEquals("0.1.1", d2.activeVersion);
            assertTrue(d2.needsConfirmation);
            assertTrue(new File(d2.otaDirectory, "index.html").isFile());
            assertTrue(new File(d2.otaDirectory, "assets/index-abc.js").isFile());

            VibeOtaManager.Status readyStatus = launch2.notifyAppReady();
            assertEquals("0.1.1", readyStatus.activeVersion);
            assertTrue(readyStatus.isOtaActive);
            assertNull(readyStatus.pendingVersion);

            VibeOtaManager launch3 = new VibeOtaManager(cfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d3 = launch3.prepareLaunch();
            assertTrue(d3.isOtaActive());
            assertEquals("0.1.1", d3.activeVersion);
            assertFalse(d3.needsConfirmation);

            VibeOtaConfig upgradedCfg = makeConfig("0.1.2", 2, baseUrl + "/ota-manifest.json", true);
            VibeOtaManager launch4 = new VibeOtaManager(upgradedCfg, new VibeOtaHttp.UrlConnectionClient(), null);
            VibeOtaManager.LaunchDecision d4 = launch4.prepareLaunch();
            assertFalse(d4.isOtaActive());
            assertEquals("0.1.2", d4.activeVersion);
            assertFalse(new File(cfg.otaRootDir, "bundles/0.1.1").exists());
        } finally {
            server.close();
        }
    }

    @Test
    public void watchdogRollbackAndCrashLoopRollbackBlockBadVersion() throws Exception {
        byte[] v11Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.1-good</html>"));
        byte[] v12Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.2-broken</html>"));
        String v11Sha = VibeOtaCrypto.sha256Hex(v11Zip);
        String v12Sha = VibeOtaCrypto.sha256Hex(v12Zip);

        final String[] currentManifest = new String[1];
        final byte[][] currentZip = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(currentManifest, currentZip);
        VibeOtaConfig cfg = makeConfig("0.1.0", 1, MANIFEST_URL, false);

        currentManifest[0] = signManifestJson(APP_ID, "0.1.1", 1, BUNDLE_BASE + "sticker-foundry-web-0.1.1.zip", v11Sha, v11Zip.length);
        currentZip[0] = v11Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.1", m2.prepareLaunch().activeVersion);
        m2.notifyAppReady();

        currentManifest[0] = signManifestJson(APP_ID, "0.1.2", 1, BUNDLE_BASE + "sticker-foundry-web-0.1.2.zip", v12Sha, v12Zip.length);
        currentZip[0] = v12Zip;
        assertEquals("staged", m2.sync().status);

        VibeOtaManager m3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision d3 = m3.prepareLaunch();
        assertEquals("0.1.2", d3.activeVersion);
        assertTrue(d3.needsConfirmation);

        VibeOtaManager.RollbackResult rb = m3.rollbackUnconfirmedLaunch("watchdog-timeout");
        assertTrue(rb.rolledBack);
        assertEquals("0.1.2", rb.failedVersion);
        assertEquals("0.1.1", rb.targetVersion);
        assertNotNull(rb.targetDirectory);
        assertTrue(rb.needsConfirmation);
        assertFalse(new File(cfg.otaRootDir, "bundles/0.1.2").exists());
        m3.notifyAppReady();

        assertEquals("blocked_version", m3.sync().status);

        byte[] v13Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.3-crash</html>"));
        currentManifest[0] = signManifestJson(APP_ID, "0.1.3", 1, BUNDLE_BASE + "sticker-foundry-web-0.1.3.zip", VibeOtaCrypto.sha256Hex(v13Zip), v13Zip.length);
        currentZip[0] = v13Zip;
        assertEquals("staged", m3.sync().status);

        VibeOtaManager crash1 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.3", crash1.prepareLaunch().activeVersion);
        VibeOtaManager crash2 = new VibeOtaManager(cfg, mockHttp, null);
        assertEquals("0.1.3", crash2.prepareLaunch().activeVersion);
        VibeOtaManager crash3 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision recovered = crash3.prepareLaunch();
        assertEquals("0.1.3", recovered.rolledBackFromVersion);
        assertEquals("0.1.1", recovered.activeVersion);
        assertTrue(recovered.needsConfirmation);
        assertEquals("blocked_version", crash3.sync().status);

        VibeOtaManager.RollbackResult toBundled = crash3.rollbackUnconfirmedLaunch("fallback-timeout");
        assertTrue(toBundled.rolledBack);
        assertEquals("0.1.1", toBundled.failedVersion);
        assertEquals("0.1.0", toBundled.targetVersion);
        assertNull(toBundled.targetDirectory);
        assertFalse(toBundled.needsConfirmation);
    }

    @Test
    public void preventsStagedDowngradeDeepJsonCrashAndUnsafeUrlFeatures() throws Exception {
        StringBuilder deep = new StringBuilder();
        for (int i = 0; i < 200; i++) deep.append("{\"a\":");
        deep.append("1");
        for (int i = 0; i < 200; i++) deep.append("}");
        try {
            VibeOtaJson.parseObject(deep.toString());
            fail("Expected IllegalArgumentException for deeply nested JSON");
        } catch (IllegalArgumentException expected) {
            assertTrue(expected.getMessage().contains("nesting"));
        }

        VibeOtaConfig emptyHosts = new VibeOtaConfig(
            APP_ID, "0.1.0", 1, MANIFEST_URL, pubKeySpkiB64,
            Collections.emptyList(), new File(tempDir, "empty-hosts")
        );
        try {
            VibeOtaManifest.validateUrl("https://github.com/bundle.zip", emptyHosts);
            fail("Expected fail-closed rejection on empty allowedBundleHosts");
        } catch (SecurityException expected) {
            assertTrue(expected.getMessage().contains("host"));
        }

        VibeOtaConfig cfg = makeConfig("0.1.0", 1, MANIFEST_URL, false);
        for (String badUrl : Arrays.asList(
            "https://user:pass@github.com/bundle.zip",
            "https://github.com:8443/bundle.zip",
            " https://github.com/bundle.zip"
        )) {
            try {
                VibeOtaManifest.validateUrl(badUrl, cfg);
                fail("Expected SecurityException for " + badUrl);
            } catch (SecurityException expected) {
                // expected
            }
        }

        byte[] v12 = makeZip(Collections.singletonMap("index.html", "<html>0.1.2</html>"));
        byte[] v11 = makeZip(Collections.singletonMap("index.html", "<html>0.1.1</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        manifestHolder[0] = signManifestJson(APP_ID, "0.1.2", 1, BUNDLE_BASE + "sticker-foundry-web-0.1.2.zip", VibeOtaCrypto.sha256Hex(v12), v12.length);
        zipHolder[0] = v12;
        assertEquals("staged", mgr.sync().status);
        assertEquals("0.1.2", mgr.getStatus().pendingVersion);

        manifestHolder[0] = signManifestJson(APP_ID, "0.1.1", 1, BUNDLE_BASE + "sticker-foundry-web-0.1.1.zip", VibeOtaCrypto.sha256Hex(v11), v11.length);
        zipHolder[0] = v11;
        assertEquals("up_to_date", mgr.sync().status);
        assertEquals("0.1.2", mgr.getStatus().pendingVersion);
    }

    @Test
    public void minNativeBridgeVersionBlocksIncompatibleOta() throws Exception {
        byte[] zip = makeZip(Collections.singletonMap("index.html", "<html>v2</html>"));
        String manifest = signManifestJson(
            APP_ID,
            "0.2.0",
            2,
            BUNDLE_BASE + "sticker-foundry-web-0.2.0.zip",
            VibeOtaCrypto.sha256Hex(zip),
            zip.length
        );
        VibeOtaHttp mockHttp = new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifest;
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes) {
                throw new AssertionError("Should not download incompatible bridge bundle");
            }
        };
        VibeOtaConfig cfg = makeConfig("0.1.0", 1, MANIFEST_URL, false);
        VibeOtaManager mgr = new VibeOtaManager(cfg, mockHttp, null);
        mgr.prepareLaunch();
        VibeOtaManager.SyncResult res = mgr.sync();
        assertEquals("incompatible_bridge", res.status);
        assertEquals(Integer.valueOf(2), res.minNativeBridgeVersion);
        assertNull(res.pendingVersion);
    }

    @Test
    public void currentLaunchDecisionDoesNotBumpCountersAndHandlesDeletedDir() throws Exception {
        byte[] v11Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.1</html>"));
        byte[] v12Zip = makeZip(Collections.singletonMap("index.html", "<html>0.1.2</html>"));
        final String[] manifestHolder = new String[1];
        final byte[][] zipHolder = new byte[1][];
        VibeOtaHttp mockHttp = makeMockHttp(manifestHolder, zipHolder);

        VibeOtaConfig cfg = makeConfig("0.1.0", 1, MANIFEST_URL, false);
        manifestHolder[0] = signManifestJson(APP_ID, "0.1.1", 1, BUNDLE_BASE + "sticker-foundry-web-0.1.1.zip", VibeOtaCrypto.sha256Hex(v11Zip), v11Zip.length);
        zipHolder[0] = v11Zip;
        VibeOtaManager m1 = new VibeOtaManager(cfg, mockHttp, null);
        m1.prepareLaunch();
        assertEquals("staged", m1.sync().status);

        VibeOtaManager m2 = new VibeOtaManager(cfg, mockHttp, null);
        VibeOtaManager.LaunchDecision initial = m2.prepareLaunch();
        assertTrue(initial.isOtaActive());
        assertEquals("0.1.1", initial.activeVersion);
        assertTrue(initial.needsConfirmation);

        manifestHolder[0] = signManifestJson(APP_ID, "0.1.2", 1, BUNDLE_BASE + "sticker-foundry-web-0.1.2.zip", VibeOtaCrypto.sha256Hex(v12Zip), v12Zip.length);
        zipHolder[0] = v12Zip;
        assertEquals("staged", m2.sync().status);

        for (int i = 0; i < 3; i++) {
            VibeOtaManager.LaunchDecision live = m2.currentLaunchDecision();
            assertEquals("0.1.1", live.activeVersion);
            assertTrue(live.needsConfirmation);
        }
        VibeOtaState persisted = VibeOtaState.load(new File(cfg.otaRootDir, "ota-state.json"));
        assertEquals(1, persisted.unconfirmedBootAttempts);
        assertEquals("0.1.2", persisted.pendingVersion);

        VibeOtaManager.deleteRecursively(initial.otaDirectory);
        VibeOtaManager.LaunchDecision fallback = m2.currentLaunchDecision();
        assertFalse(fallback.isOtaActive());
        assertEquals("0.1.0", fallback.activeVersion);
    }

    private static VibeOtaHttp makeMockHttp(String[] manifestHolder, byte[][] zipHolder) {
        return new VibeOtaHttp() {
            @Override
            public String fetchText(String url, VibeOtaConfig config, int maxBytes) {
                return manifestHolder[0];
            }

            @Override
            public long downloadToFile(String url, File targetFile, VibeOtaConfig config, long maxBytes)
                throws IOException {
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(zipHolder[0]);
                }
                return zipHolder[0].length;
            }
        };
    }

    private VibeOtaConfig makeConfig(String bundledVersion, int bridgeVersion, String manifestUrl, boolean loopback) {
        return new VibeOtaConfig(
            APP_ID,
            bundledVersion,
            bridgeVersion,
            manifestUrl,
            pubKeySpkiB64,
            Arrays.asList("github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"),
            new File(tempDir, "ota"),
            VibeOtaConfig.DEFAULT_MAX_BUNDLE_BYTES,
            VibeOtaConfig.DEFAULT_MAX_UNCOMPRESSED_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_BYTES,
            VibeOtaConfig.DEFAULT_MAX_ENTRY_COUNT,
            VibeOtaConfig.DEFAULT_WATCHDOG_TIMEOUT_MS,
            loopback
        );
    }

    private String signManifestJson(
        String appId,
        String webVersion,
        int minBridge,
        String bundleUrl,
        String sha256,
        long sizeBytes
    ) throws Exception {
        String publishedAt = "2026-12-27T01:00:00Z";
        byte[] payload = VibeOtaCrypto.canonicalSigningPayload(
            appId, webVersion, minBridge, bundleUrl, sha256, sizeBytes, publishedAt
        );
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(keyPair.getPrivate());
        signer.update(payload);
        String sigB64 = Base64.getEncoder().encodeToString(signer.sign());

        Map<String, Object> obj = new LinkedHashMap<>();
        obj.put("schema", 1);
        obj.put("appId", appId);
        obj.put("webVersion", webVersion);
        obj.put("minNativeBridgeVersion", minBridge);
        obj.put("bundleUrl", bundleUrl);
        obj.put("sha256", sha256);
        obj.put("sizeBytes", sizeBytes);
        obj.put("publishedAt", publishedAt);
        obj.put("signature", sigB64);
        return VibeOtaJson.stringifyObject(obj);
    }

    private static byte[] makeZip(Map<String, String> entries) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        try (ZipOutputStream zos = new ZipOutputStream(baos)) {
            for (Map.Entry<String, String> e : entries.entrySet()) {
                zos.putNextEntry(new ZipEntry(e.getKey()));
                zos.write(e.getValue().getBytes(StandardCharsets.UTF_8));
                zos.closeEntry();
            }
        }
        return baos.toByteArray();
    }

    private File writeTempFile(String name, byte[] bytes) throws IOException {
        File f = new File(tempDir, name);
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(bytes);
        }
        return f;
    }
}
