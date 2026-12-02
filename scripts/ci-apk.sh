#!/usr/bin/env bash
# Build and stage the same verified debug APK locally and on GitHub Actions.
set -euo pipefail
cd "$(dirname "$0")/.."

export MUSHI_ARCHITECTURES=aarch64 TERMUX_SPLIT_APKS_FOR_DEBUG_BUILDS=0
export MUSHI_GRADLE_WORKERS=${MUSHI_GRADLE_WORKERS:-1}
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}
: "${sdk:?Set ANDROID_HOME or ANDROID_SDK_ROOT}"
tools=$sdk/build-tools/36.0.0
version=$(jq -er '.version | strings' package.json)
if [[ ${GITHUB_REF_TYPE:-} == tag && ${GITHUB_REF_NAME:-} == v* && ${GITHUB_REF_NAME:-} != "v$version" ]]; then
  printf 'Release tag %s does not match package version %s\n' "$GITHUB_REF_NAME" "$version" >&2
  exit 1
fi

bun run android:build
output=build/android/termux-app/app/build/outputs/apk/debug
name=$(jq -er '
  if .applicationId == "io.carmo.mushi" and (.elements | length) == 1
    and (.elements[0].outputFile | test("^[A-Za-z0-9._-]+[.]apk$"))
  then .elements[0].outputFile else error("expected one Mushi debug APK") end
' "$output/output-metadata.json")
apk=$output/$name
test -s "$apk"

signature=$("$tools/apksigner" verify --verbose "$apk")
printf '%s\n' "$signature"
grep -Fxq 'Verified using v2 scheme (APK Signature Scheme v2): true' <<< "$signature"
badging=$("$tools/aapt2" dump badging "$apk")
grep -Fq "package: name='io.carmo.mushi' " <<< "$badging"
grep -Fq "versionName='$version' " <<< "$badging"
grep -Fxq "native-code: 'arm64-v8a'" <<< "$badging"

mkdir -p build/ci-apk
install -m 0644 "$apk" build/ci-apk/mushi-arm64-debug.apk
(cd build/ci-apk && sha256sum mushi-arm64-debug.apk | tee SHA256SUMS)
