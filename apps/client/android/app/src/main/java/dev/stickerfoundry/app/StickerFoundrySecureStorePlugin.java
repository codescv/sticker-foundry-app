package dev.stickerfoundry.app;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.util.regex.Pattern;
import org.json.JSONObject;

/**
 * Hardware-backed encrypted key/value store for Sticker Foundry device credentials.
 *
 * <p>Values are persisted in {@link EncryptedSharedPreferences} (AES-256-SIV keys, AES-256-GCM
 * values) under an Android Keystore {@link MasterKey}. Excluded from cloud backup and device
 * transfer via {@code AndroidManifest.xml} and {@code res/xml/data_extraction_rules.xml}.
 *
 * <p>JS API: {@code get({key}) -> {value: string|null}}, {@code set({key, value})},
 * {@code remove({key})}.
 */
@CapacitorPlugin(name = "StickerFoundrySecureStore")
@SuppressWarnings("deprecation")
public class StickerFoundrySecureStorePlugin extends Plugin {
    private static final String LOG_TAG = "SFSecureStore";
    private static final String PREFS_NAME = "sticker_foundry_secure_store";
    private static final Pattern KEY_PATTERN = Pattern.compile("^[A-Za-z0-9._:-]{1,128}$");
    private static final int MAX_VALUE_CHARS = 64 * 1024;

    private SharedPreferences prefs;

    private synchronized SharedPreferences prefs() throws Exception {
        if (prefs != null) return prefs;
        Context context = getContext().getApplicationContext();
        try {
            prefs = open(context);
        } catch (Exception first) {
            Log.w(LOG_TAG, "Recreating encrypted secure store after keystore open failure");
            // The master key can become unusable (e.g. keystore reset after device restore).
            // Stored credentials are unrecoverable anyway: start clean so the user can re-pair.
            context.deleteSharedPreferences(PREFS_NAME);
            prefs = open(context);
        }
        return prefs;
    }

    private static SharedPreferences open(Context context) throws Exception {
        MasterKey masterKey = new MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build();
        return EncryptedSharedPreferences.create(
            context,
            PREFS_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        );
    }

    private static String validKey(PluginCall call) {
        String key = call.getString("key");
        if (key == null || !KEY_PATTERN.matcher(key).matches()) {
            call.reject("Invalid key", "INVALID_KEY");
            return null;
        }
        return key;
    }

    @PluginMethod
    public void get(PluginCall call) {
        String key = validKey(call);
        if (key == null) return;
        try {
            String value = prefs().getString(key, null);
            JSObject ret = new JSObject();
            ret.put("value", value == null ? JSONObject.NULL : value);
            call.resolve(ret);
        } catch (Exception e) {
            Log.w(LOG_TAG, "get failed: " + e.getClass().getSimpleName());
            call.reject("Secure store unavailable", "UNAVAILABLE", e);
        }
    }

    @PluginMethod
    public void set(PluginCall call) {
        String key = validKey(call);
        if (key == null) return;
        String value = call.getString("value");
        if (value == null || value.length() > MAX_VALUE_CHARS) {
            call.reject("Invalid value", "INVALID_VALUE");
            return;
        }
        try {
            if (prefs().edit().putString(key, value).commit()) {
                call.resolve();
            } else {
                call.reject("Write failed", "WRITE_FAILED");
            }
        } catch (Exception e) {
            Log.w(LOG_TAG, "set failed: " + e.getClass().getSimpleName());
            call.reject("Secure store unavailable", "UNAVAILABLE", e);
        }
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String key = validKey(call);
        if (key == null) return;
        try {
            if (prefs().edit().remove(key).commit()) {
                call.resolve();
            } else {
                call.reject("Write failed", "WRITE_FAILED");
            }
        } catch (Exception e) {
            Log.w(LOG_TAG, "remove failed: " + e.getClass().getSimpleName());
            call.reject("Secure store unavailable", "UNAVAILABLE", e);
        }
    }
}
