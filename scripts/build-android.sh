#!/usr/bin/env bash
# Build a signed release APK of the Sticker Foundry Android client.
#
#   scripts/build-android.sh
#
# Steps:
#   1. Enforce OTA public key parity between apps/client/ota-config.json and
#      StickerFoundryOtaConfig.java.
#   2. Create a local gitignored PKCS12 release keystore + keystore.properties (0600)
#      on first run (random password passed via -storepass:env, never printed).
#   3. Build the web client and run scripts/check-terms.mjs (pre-sync gate).
#   4. Run `cap sync android` and run scripts/check-terms.mjs (post-sync APK asset gate).
#   5. Run `./gradlew --no-daemon testDebugUnitTest assembleRelease`.
#   6. Verify the APK signature with `apksigner verify` and write
#      sticker-foundry-<version>-release.apk.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=scripts/dev-env.sh
. "$ROOT/scripts/dev-env.sh"

CLIENT="$ROOT/apps/client"
ANDROID_DIR="$CLIENT/android"
PROPS="$ANDROID_DIR/keystore.properties"
KEYSTORE_NAME="sticker-foundry-release.jks"
KEY_ALIAS="stickerfoundry"
APK_DIR="$ANDROID_DIR/app/build/outputs/apk/release"
OTA_JSON="$CLIENT/ota-config.json"
OTA_JAVA="$ANDROID_DIR/app/src/main/java/dev/stickerfoundry/app/StickerFoundryOtaConfig.java"

log() { printf '\033[1;34m[build-android]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[build-android]\033[0m %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null 2>&1 || die "node not found on PATH"
command -v pnpm >/dev/null 2>&1 || die "pnpm not found on PATH"
if [[ -n "${JAVA_HOME:-}" ]]; then
  KEYTOOL="$JAVA_HOME/bin/keytool"
else
  KEYTOOL="$(command -v keytool || true)"
fi
[[ -x "$KEYTOOL" ]] || die "keytool not found (set JAVA_HOME to a JDK 21 install)"

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
[[ -n "$SDK" && -d "$SDK" ]] || die "Android SDK not found (set ANDROID_HOME)"
if [[ ! -f "$ANDROID_DIR/local.properties" ]]; then
  printf 'sdk.dir=%s\n' "$SDK" > "$ANDROID_DIR/local.properties"
fi

# 1. OTA Public Key Parity Gate: ota-config.json === StickerFoundryOtaConfig.java
log "Verifying OTA public key parity (ota-config.json === StickerFoundryOtaConfig.java)"
[[ -f "$OTA_JSON" ]] || die "Missing $OTA_JSON"
[[ -f "$OTA_JAVA" ]] || die "Missing $OTA_JAVA"
node - "$OTA_JSON" "$OTA_JAVA" <<'EOF'
const fs = require('node:fs');
const [jsonPath, javaPath] = process.argv.slice(2);
const otaCfg = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
const javaSrc = fs.readFileSync(javaPath, 'utf8');

const jsonKey = typeof otaCfg.publicKeySpkiBase64 === 'string' ? otaCfg.publicKeySpkiBase64.trim() : '';
const mKey = javaSrc.match(/PUBLIC_KEY_SPKI_BASE64\s*=\s*"([^"]+)"/);
const javaKey = mKey ? mKey[1].trim() : '';

if (!jsonKey || !javaKey) {
  console.error('OTA public key missing in ota-config.json or StickerFoundryOtaConfig.java');
  process.exit(1);
}
if (jsonKey !== javaKey) {
  console.error('OTA public key mismatch between ota-config.json and StickerFoundryOtaConfig.java');
  process.exit(1);
}

const jsonAppId = typeof otaCfg.appId === 'string' ? otaCfg.appId.trim() : '';
const mAppId = javaSrc.match(/APP_ID\s*=\s*"([^"]+)"/);
const javaAppId = mAppId ? mAppId[1].trim() : '';
if (!jsonAppId || jsonAppId !== javaAppId) {
  console.error('OTA appId mismatch between ota-config.json and StickerFoundryOtaConfig.java');
  process.exit(1);
}
EOF

# 2. Release keystore (local, self-managed; gitignored).
if [[ ! -f "$PROPS" ]]; then
  [[ -f "$ANDROID_DIR/$KEYSTORE_NAME" ]] && die "$KEYSTORE_NAME exists but keystore.properties is missing; restore it or move the keystore away"
  log "Generating local release keystore ($KEYSTORE_NAME)"
  umask 077
  PASS="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 40)"
  [[ ${#PASS} -ge 32 ]] || die "failed to generate keystore password"
  {
    printf 'storeFile=%s\n' "$KEYSTORE_NAME"
    printf 'storePassword=%s\n' "$PASS"
    printf 'keyAlias=%s\n' "$KEY_ALIAS"
    printf 'keyPassword=%s\n' "$PASS"
  } > "$PROPS"
  chmod 600 "$PROPS"
  SF_KS_PASS="$PASS" "$KEYTOOL" -genkeypair -noprompt \
    -keystore "$ANDROID_DIR/$KEYSTORE_NAME" -storetype PKCS12 \
    -storepass:env SF_KS_PASS -keypass:env SF_KS_PASS \
    -alias "$KEY_ALIAS" -keyalg RSA -keysize 4096 -validity 10000 \
    -dname "CN=Sticker Foundry, O=Sticker Foundry" >/dev/null 2>&1 || { rm -f "$PROPS" "$ANDROID_DIR/$KEYSTORE_NAME"; die "keytool failed"; }
  chmod 600 "$ANDROID_DIR/$KEYSTORE_NAME"
  unset PASS
  log "Keystore created. Back up apps/client/android/$KEYSTORE_NAME and keystore.properties privately."
fi

# 3. Build web client (and workspace dependencies like @sticker-foundry/protocol) & pre-sync leak check.
log "Building web client"
(cd "$ROOT" && pnpm --filter @sticker-foundry/client... build)

log "Running pre-sync check-terms.mjs"
(cd "$ROOT" && node "$ROOT/scripts/check-terms.mjs")

# 4. Sync web assets + plugin config into Android project & post-sync leak check.
log "cap sync android"
(cd "$CLIENT" && pnpm exec cap sync android)

log "Running post-sync check-terms.mjs"
(cd "$ROOT" && node "$ROOT/scripts/check-terms.mjs")

# 5. Pure-JVM unit tests + signed release APK build.
log "gradlew testDebugUnitTest assembleRelease"
(cd "$ANDROID_DIR" && ./gradlew --no-daemon testDebugUnitTest assembleRelease)

APK="$APK_DIR/app-release.apk"
[[ -f "$APK" ]] || die "release APK not found at $APK (is keystore.properties valid?)"

# 6. Verify APK signature.
APKSIGNER="$(ls -1d "$SDK"/build-tools/*/apksigner 2>/dev/null | sort -V | tail -n 1 || true)"
[[ -x "$APKSIGNER" ]] || die "apksigner not found under $SDK/build-tools"
"$APKSIGNER" verify --print-certs "$APK" | grep -E 'Signer #1 certificate (DN|SHA-256)' || die "apksigner verification failed"

VERSION="$(grep -m1 'versionName' "$ANDROID_DIR/app/build.gradle" | sed -E 's/.*"([^"]+)".*/\1/')"
OUT_APK="$APK_DIR/sticker-foundry-$VERSION-release.apk"
cp -f "$APK" "$OUT_APK"
log "Done: $OUT_APK"
