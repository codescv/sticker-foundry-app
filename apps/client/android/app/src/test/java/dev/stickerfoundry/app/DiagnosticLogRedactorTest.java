package dev.stickerfoundry.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class DiagnosticLogRedactorTest {

    @Test
    public void redactsAllSecretClassesAndIsStrictlyIdempotent() {
        String[] samples = new String[] {
            "WIFI:T:WPA;S:GuestNet;P:MySecretPass123;;",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
            "Authorization: Basic dXNlcjpwYXNzMTIz",
            "header Bearer abcdefgh12345678 and Basic MTIzNDU2Nzg5MA==",
            "sfdt1.ZGV2X0FCQ0QxMjM0fDE3NjY4MDAwMDB8cGFpcg.abcdef0123456789ABCDEF",
            "https://alice:s3cr3tPass@dav.example.org/sync/data",
            "wss://bob:hunter2@relay.example.net/ws",
            "{\"password\":\"p1\",\"engine_token\":\"et1\",\"api_key\":\"k1\",\"client_secret\":\"cs1\",\"access_token\":\"at1\",\"refresh_token\":\"rt1\",\"id_token\":\"it1\",\"device_token\":\"dt1\",\"pin\":\"9988\",\"x_goog_api_key\":\"gk1\"}",
            "x-goog-api-key: AIzaSyDemoKey1234567890abcdefg x-api-key: secret999",
            "https://relay.example.net/v1/pair?key=secretKey123&code=123456&X-Goog-Signature=deadbeef99&token=sess987654321&tok=xy",
            "{\"token\":\"abcdef123456\",\"tok\":\"abcd\"}",
            "standalone AIzaSyD1234567890abcdefghijk in error message"
        };

        for (String sample : samples) {
            String once = DiagnosticLogRedactor.redact(sample);
            String twice = DiagnosticLogRedactor.redact(once);
            assertEquals("Expected idempotency for: " + sample, once, twice);
        }

        assertEquals(
            "WIFI:T:WPA;S:GuestNet;P:<redacted>;;",
            DiagnosticLogRedactor.redact("WIFI:T:WPA;S:GuestNet;P:MySecretPass123;;")
        );
        assertEquals(
            "Authorization: Bearer <redacted>",
            DiagnosticLogRedactor.redact("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc")
        );
        assertEquals(
            "token <redacted> sent",
            DiagnosticLogRedactor.redact("token sfdt1.ZGV2X0FCQ0QxMjM0fDE3NjY4MDAwMDB8cGFpcg.abcdef0123456789ABCDEF sent")
        );
        assertEquals(
            "wss://bob:<redacted>@relay.example.net/ws",
            DiagnosticLogRedactor.redact("wss://bob:hunter2@relay.example.net/ws")
        );
        String queryRedacted = DiagnosticLogRedactor.redact(
            "https://relay.example.net/v1/pair?key=secretKey123&code=123456&X-Goog-Signature=deadbeef99&token=sess987654321&tok=xy"
        );
        assertEquals(
            "https://relay.example.net/v1/pair?key=<redacted>&code=<redacted>&X-Goog-Signature=<redacted>&token=sess\u2026&tok=\u2026",
            queryRedacted
        );
        String jsonRedacted = DiagnosticLogRedactor.redact(
            "{\"engine_token\":\"et1\",\"device_token\":\"dt1\",\"token\":\"abcdef123456\",\"tok\":\"xy\"}"
        );
        assertTrue(jsonRedacted.contains("\"engine_token\":\"<redacted>\""));
        assertTrue(jsonRedacted.contains("\"device_token\":\"<redacted>\""));
        assertTrue(jsonRedacted.contains("\"token\":\"abcd\u2026\""));
        assertTrue(jsonRedacted.contains("\"tok\":\"\u2026\""));
        assertFalse(jsonRedacted.contains("abcdef123456"));
    }

    @Test
    public void redactsEscapedNewlineBoundariesQuotedKvValuesAndLargeStringsWithoutStackOverflow() {
        assertEquals("err\\npassword=<redacted>", DiagnosticLogRedactor.redact("err\\npassword=nlPw"));
        assertEquals("err\\nBearer <redacted>", DiagnosticLogRedactor.redact("err\\nBearer abcdefghijkl1234"));
        assertEquals("err\\ntoken=nlTo\u2026", DiagnosticLogRedactor.redact("err\\ntoken=nlTok12345"));
        assertEquals("password=\"<redacted>\"", DiagnosticLogRedactor.redact("password=\"hunter2\""));
        assertEquals("api_key='<redacted>'", DiagnosticLogRedactor.redact("api_key='AKEY987654'"));
        assertEquals("access-token: <redacted>", DiagnosticLogRedactor.redact("access-token: hypSecret99"));

        StringBuilder huge = new StringBuilder(5000);
        for (int i = 0; i < 5000; i++) huge.append('a');
        assertEquals(
            "{\"password\":\"<redacted>\"}",
            DiagnosticLogRedactor.redact("{\"password\":\"" + huge + "\"}")
        );
        assertEquals(
            "WIFI:T:WPA;S:Net;P:<redacted>;;",
            DiagnosticLogRedactor.redact("WIFI:T:WPA;S:Net;P:" + huge + ";;")
        );
    }
}
