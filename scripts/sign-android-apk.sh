#!/usr/bin/env bash
# Sign a verified CI input without giving the signing key to Gradle or app code.
set +x
set -euo pipefail
umask 077

input=${1:?Usage: sign-android-apk.sh INPUT_APK VERSION OUTPUT_DIR}
version=${2:?Missing APK version}
output=${3:?Missing output directory}
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
root=$(cd "$(dirname "$0")/.." && pwd)
expected=$(cat "$root/.github/android-signing-cert.sha256")
[[ $expected =~ ^[0-9a-f]{64}$ ]]
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:?Missing Android SDK}}
tools=$sdk/build-tools/36.0.0
: "${MUSHI_KEYSTORE_B64:?Missing Android signing keystore}"
: "${MUSHI_KEYSTORE_PASSWORD:?Missing Android signing password}"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf '%s' "$MUSHI_KEYSTORE_B64" | base64 --decode > "$tmp/mushi.p12"
unset MUSHI_KEYSTORE_B64

"$tools/zipalign" -P 16 -f 4 "$input" "$tmp/aligned.apk"
"$tools/apksigner" sign --ks "$tmp/mushi.p12" --ks-type PKCS12 --ks-key-alias mushi \
  --ks-pass env:MUSHI_KEYSTORE_PASSWORD --key-pass env:MUSHI_KEYSTORE_PASSWORD \
  --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true \
  --v4-signing-enabled false --out "$tmp/mushi-arm64.apk" "$tmp/aligned.apk"
unset MUSHI_KEYSTORE_PASSWORD
"$tools/zipalign" -c -P 16 4 "$tmp/mushi-arm64.apk"
verification=$("$tools/apksigner" verify --verbose --print-certs "$tmp/mushi-arm64.apk")
# Android 9+ verifies the stronger v3 block when both v2 and v3 are present.
grep -Fxq 'Verified using v3 scheme (APK Signature Scheme v3): true' <<< "$verification"
grep -Fxq 'Number of signers: 1' <<< "$verification"
if ! grep -Fxq "Signer #1 certificate SHA-256 digest: $expected" <<< "$verification"; then
  echo 'APK signer does not match the pinned Mushi certificate' >&2
  exit 1
fi
badging=$("$tools/aapt2" dump badging "$tmp/mushi-arm64.apk")
package=$(grep -F "package: name='io.carmo.mushi' " <<< "$badging")
grep -Fq "versionName='$version' " <<< "$package"
grep -Fxq "minSdkVersion:'28'" <<< "$badging"
grep -Fxq "native-code: 'arm64-v8a'" <<< "$badging"

mkdir -p "$output"
install -m 0644 "$tmp/mushi-arm64.apk" "$output/mushi-arm64.apk"
(cd "$output" && sha256sum mushi-arm64.apk | tee SHA256SUMS)
printf 'Verified Mushi signing certificate SHA-256: %s\n' "$expected"
