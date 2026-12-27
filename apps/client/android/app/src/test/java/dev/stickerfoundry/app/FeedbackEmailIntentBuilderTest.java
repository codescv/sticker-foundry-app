package dev.stickerfoundry.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.junit.Test;

public class FeedbackEmailIntentBuilderTest {

    @Test
    public void plansZeroAttachmentsAsSendtoWithRfc822ChooserFallback() {
        List<FeedbackEmailIntentBuilder.Spec> specs = FeedbackEmailIntentBuilder.plan(
            Collections.emptyList(),
            Collections.emptyList()
        );
        assertEquals(2, specs.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.SENDTO, specs.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SENDTO, specs.get(0).action);
        assertFalse(specs.get(0).hasSelector());

        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, specs.get(1).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND, specs.get(1).action);
        assertEquals("message/rfc822", specs.get(1).type);
        assertFalse(specs.get(1).hasSelector());
    }

    @Test
    public void singleTextPlainOrGifUsesActionSendWithoutClamping() {
        assertEquals("text/plain", FeedbackEmailIntentBuilder.normalizeMime("TEXT/PLAIN"));
        assertEquals("image/gif", FeedbackEmailIntentBuilder.normalizeMime("IMAGE/GIF"));
        assertEquals("*/*", FeedbackEmailIntentBuilder.normalizeMime(null));
        assertEquals(
            Arrays.asList("text/plain", "text/*", "*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendTypeCandidates("text/plain")
        );
        assertEquals(
            Arrays.asList("image/gif", "image/*", "*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendTypeCandidates("IMAGE/GIF")
        );

        List<FeedbackEmailIntentBuilder.ResolvedActivity> mailtoApps = Collections.singletonList(
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.google.android.gm", "ComposeActivityGmail")
        );
        List<FeedbackEmailIntentBuilder.SendTarget> targets = FeedbackEmailIntentBuilder.resolveTargets(
            "com.google.android.gm",
            "ComposeActivityGmail",
            mailtoApps,
            "dev.stickerfoundry.app",
            Collections.singletonList("text/plain"),
            (pkg, action, mime) -> {
                assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND, action);
                assertFalse("Must never probe image/* for text/plain", mime.startsWith("image/"));
                if ("com.google.android.gm".equals(pkg) && "text/plain".equals(mime)) {
                    return Collections.singletonList(
                        new FeedbackEmailIntentBuilder.ResolvedActivity(pkg, "ComposeActivityGmail")
                    );
                }
                return Collections.emptyList();
            }
        );

        assertEquals(1, targets.size());
        assertEquals("com.google.android.gm", targets.get(0).packageName);
        assertEquals("ComposeActivityGmail", targets.get(0).className);
        assertEquals("text/plain", targets.get(0).type);

        List<FeedbackEmailIntentBuilder.Spec> specs = FeedbackEmailIntentBuilder.plan(
            targets,
            Collections.singletonList("text/plain")
        );
        assertEquals(2, specs.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.DIRECT_PACKAGE, specs.get(0).strategy);
        assertTrue(specs.get(0).hasType());
        assertFalse(specs.get(0).hasSelector());
        assertEquals("email", specs.get(0).mode());

        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, specs.get(1).strategy);
        assertEquals("chooser", specs.get(1).mode());
    }

    @Test
    public void multiAttachmentResolvesDifferentActivityClassAndFallsThroughWhenUnsupported() {
        List<String> mixedMimes = Arrays.asList("image/gif", "text/plain");
        assertEquals("*/*", FeedbackEmailIntentBuilder.commonMime(mixedMimes));
        assertEquals(
            Arrays.asList("*/*", "message/rfc822"),
            FeedbackEmailIntentBuilder.sendMultipleMimeCandidates(mixedMimes)
        );

        List<FeedbackEmailIntentBuilder.ResolvedActivity> mailtoApps = Arrays.asList(
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.android.intentresolver", "ResolverActivity"),
            new FeedbackEmailIntentBuilder.ResolvedActivity("dev.stickerfoundry.app", "MainActivity"),
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.legacy.mail", "LegacyMailtoActivity"),
            new FeedbackEmailIntentBuilder.ResolvedActivity("com.google.android.gm", "ComposeActivityGmail")
        );

        List<FeedbackEmailIntentBuilder.SendTarget> targets = FeedbackEmailIntentBuilder.resolveTargets(
            "com.legacy.mail",
            "LegacyMailtoActivity",
            mailtoApps,
            "dev.stickerfoundry.app",
            mixedMimes,
            (pkg, action, mime) -> {
                assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, action);
                if ("com.google.android.gm".equals(pkg) && "*/*".equals(mime)) {
                    return Collections.singletonList(
                        new FeedbackEmailIntentBuilder.ResolvedActivity(pkg, "ComposeActivityMulti")
                    );
                }
                return Collections.emptyList();
            }
        );

        assertEquals(1, targets.size());
        assertEquals("com.google.android.gm", targets.get(0).packageName);
        assertEquals("ComposeActivityMulti", targets.get(0).className);

        List<FeedbackEmailIntentBuilder.SendTarget> none = FeedbackEmailIntentBuilder.resolveTargets(
            "com.legacy.mail",
            "LegacyMailtoActivity",
            mailtoApps,
            "dev.stickerfoundry.app",
            mixedMimes,
            (pkg, action, mime) -> Collections.emptyList()
        );
        assertTrue(none.isEmpty());
        List<FeedbackEmailIntentBuilder.Spec> chooserOnly = FeedbackEmailIntentBuilder.plan(none, mixedMimes);
        assertEquals(1, chooserOnly.size());
        assertEquals(FeedbackEmailIntentBuilder.Strategy.CHOOSER, chooserOnly.get(0).strategy);
        assertEquals(FeedbackEmailIntentBuilder.ACTION_SEND_MULTIPLE, chooserOnly.get(0).action);
    }

    @Test
    public void orderEmailPackagesSkipsSystemResolversAndSelfAndPrefersDefaultThenGmail() {
        List<String> ordered = FeedbackEmailIntentBuilder.orderEmailPackages(
            "com.example.defaultmail",
            "com.example.defaultmail.Compose",
            Arrays.asList(
                "com.android.intentresolver",
                "dev.stickerfoundry.app",
                "com.other.mail",
                "com.google.android.gm",
                "com.example.defaultmail"
            ),
            "dev.stickerfoundry.app"
        );
        assertEquals(
            Arrays.asList("com.example.defaultmail", "com.google.android.gm", "com.other.mail"),
            ordered
        );
    }

    @Test
    public void sanitizeAndValidationRejectControlCharsLeadingDashAndMalformedEmails() {
        assertTrue(FeedbackEmailIntentBuilder.isValidEmail("agent+sticker@example.com"));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail(""));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail("-flag@example.com"));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail("bad\n@example.com"));
        assertFalse(FeedbackEmailIntentBuilder.isValidEmail("User <bad@example.com>"));
        assertEquals("Line1 Line2", FeedbackEmailIntentBuilder.sanitizeSingleLine("Line1\r\nLine2\u0000"));
        assertTrue(FeedbackEmailIntentBuilder.mailtoUri("agent+sticker@example.com").contains("+"));
        assertEquals(
            "sticker.gif",
            StickerFoundryFeedbackPlugin.sanitizeFeedbackFileName("../../sticker", "image/gif")
        );
        assertEquals(
            "feedback_image.png",
            StickerFoundryFeedbackPlugin.sanitizeFeedbackFileName("...", "image/png")
        );
        assertEquals(
            "diag.txt",
            StickerFoundryFeedbackPlugin.sanitizeFeedbackFileName("../diag", "text/plain")
        );
    }
}
