# Building Mushi

[README](../README.md) · [Testing](testing.md) · [Contributing](../CONTRIBUTING.md)

## Fresh-machine quick start

1. Use a Linux machine with Bun, Git, Python 3.11+, `dpkg-deb`, `gpgv`, `patchelf`, archive utilities, make and JDK 21.
2. Install Android SDK platform 36, build-tools 36.0.0 and NDK 29.0.14206865, then set `JAVA_HOME` and `ANDROID_HOME`.
3. Clone with `git clone --recurse-submodules https://github.com/rcarmo/mushi.git`, then `cd mushi`. For an existing checkout, run `git submodule update --init --recursive`.
4. Install JavaScript dependencies with `bun install --frozen-lockfile --ignore-scripts`; host Node/npm are unnecessary.
5. Run `bun run build`, `bun run check` and `bun test`.
6. Set `MUSHI_ARCHITECTURES=aarch64` and `TERMUX_SPLIT_APKS_FOR_DEBUG_BUILDS=0`, then run `bun run android:build`.
7. The pipeline fetches hash-locked Android packages, relocates the runtime, compiles the small native bridge, bundles the agent/UI/QuickJS assets, builds the APK and verifies its embedded bootstrap.
8. On an ARM64 Linux host, additionally configure native ARM64 LLVM/AAPT2 and the [documented NDK adapter](#native-linux-arm64-build-hosts) before building—no QEMU is required.
9. Find the APK under `build/android/termux-app/app/build/outputs/apk/debug/` and install it using `adb install -r path/to/apk`; preserving an existing installation requires the same signing key.

## Supported path

The normal build **downloads verified prebuilt Android userland packages**,
relocates a bounded runtime, compiles a tiny exec-path bridge and the Android
application, and embeds the resulting bootstrap. It does not rebuild Bun, git or
the whole Termux userland from source. It does not run QEMU or PRoot, and it does
not ship a Node fallback.

The reviewed runtime target is `aarch64` / `arm64-v8a`, minimum API 28.
Other architecture identifiers in configuration do not have reviewed runtime locks
or equivalent Android Bun verification.
Compile SDK is 36 and target SDK is 28, intentionally retaining Termux native
execution compatibility. This is not a Play Store-ready target.

## Prerequisites

Use a Linux build host with:

- Bun (CI pins host Bun 1.4.5; the current Android lock selects Bun 1.4.5).
- Git and initialized submodules.
- Python 3.11+, `dpkg-deb` / `dpkg`, `gpgv`, `patchelf`, archive utilities and make.
- JDK 21.
- Android SDK platform 36, build-tools 36.0.0 and an NDK. The ordinary default is
  NDK 29.0.14206865; select another reviewed compatible revision explicitly with
  `JITPACK_NDK_VERSION`.
- Network access on the first build to download SDK, Gradle and pinned packages.

Host JavaScript builds, type checks, tests and dependency installation use **Bun,
not host Node/npm**. Python, JDK/Gradle and native LLVM are separate required tools.
Use sufficient disk space for SDK/NDK, Gradle, package caches and the generated
source workspace; these are much larger than the small app sources.

## Checkout and checks

```sh
git submodule update --init --recursive
bun install --frozen-lockfile --ignore-scripts
bun run build
bun run check
bun test
```

`bun run build` creates `build/assets/mushi/`: `agent.mjs`,
`codemode-worker.mjs`, `quickjs.wasm`, `app.js`, HTML/CSS/SVG, startup script and
aggregated third-party notices. `bun test` tests the current tree but does not
implicitly rebuild these bundles; `bun run test` runs build and then tests.
Build first when validating bundled-daemon behavior.

The Termux repositories are Git submodules under `vendor/`. The parent repository
tracks their URLs in `.gitmodules` and their exact commits as gitlinks; upstream
files and Git history stay in the submodules. No upstream branch is followed
automatically. Do not use `git submodule update --remote` for normal builds.

To update a pin intentionally, check out a reviewed upstream commit in the
submodule, update the matching revision in `scripts/prepare-android.py` (app) or
`native/build-config.json` (packages), and commit the gitlink and configuration
together. Review overlays, notices and tests before accepting a new revision.

`make install` initializes these submodules and installs locked Bun dependencies.
`make check` bundles, type-checks, runs host tests and checks the startup shell.

The pinned upstream revisions are:

| Component | Revision / lock |
| --- | --- |
| Termux app | `8629e632fcb95da272221be327db653fb24befe9` |
| Termux packages | `ae877f2c6a2b2318abeb43699d6ec5f619c216a6` |
| Pi AI / durable / codemode / schema / Chord | Explicit `1.7.0` dependencies plus `bun.lock` |
| Android packages | `native/prebuilt-lock.aarch64.json` |
| Optional ARM64 APK host tools | `native/apk-arm64-tools.json` |

## Build the APK

```sh
export JAVA_HOME=/path/to/jdk21
export ANDROID_HOME=/path/to/android-sdk
# If the SDK tools are not already installed:
sdkmanager 'platforms;android-36' 'build-tools;36.0.0' 'ndk;29.0.14206865'
export MUSHI_ARCHITECTURES=aarch64
export TERMUX_SPLIT_APKS_FOR_DEBUG_BUILDS=0
# Optional for a low-memory host: export MUSHI_GRADLE_WORKERS=1
bun run android:build
```

The entrypoint [`scripts/build-apk.ts`](../scripts/build-apk.ts):

1. Validates JDK/SDK/NDK paths and selected architectures.
2. Rebuilds the default bootstrap when the lock, bridge, assembler or toolchain stamp changes. It can also use an explicitly supplied bootstrap.
3. Bundles the agent/UI, worker and WASM, then generates `build/android/termux-app/` from the pinned upstream and Mushi overlays.
4. Runs Gradle `assembleDebug`. The native task validates and stages bootstrap
   archives, then writes a hash stamp so the assembler recompiles when the
   staged content changes. A changed bootstrap also starts with a fresh APK
   container; the build retains Java and native compile caches.
5. Verifies the bootstrap in each Gradle-reported APK and checks that the outputs cover exactly the requested architectures. The default bootstrap must match the checkout's lock.

Default output directory:

```text
build/android/termux-app/app/build/outputs/apk/debug/
```

With universal debug output selected, the current filename is
`termux-app_apt-android-7-debug_universal.apk`. The upstream filename is not the
application ID. Copy/rename the artifact for distribution as desired; copying it
to `build/mushi-arm64-debug.apk` is a convenience, not a separate build step.

## Runtime fetch, assembly and lock updates

```sh
# Download only the runtime packages fixed by the checked-in lock:
bun run runtime:fetch

# Relocate the runtime, compile the exec bridge and create bootstrap artifacts:
NDK=/path/to/ndk bun run runtime:build

# Explicitly refresh package versions, then review the resulting diff:
bun run runtime:fetch -- --refresh-lock
```

Normal fetch verifies archive sizes and SHA-256, including for cache hits and the official Termux fallback mirror. An intentional lock refresh uses `gpgv` with the pinned keyrings, reads the authenticated `InRelease` text and checks the package index against its signed checksum. The lock includes `Depends` and `Pre-Depends`; it excludes recommendations.

Termux's live repository can drop older archives. When refreshing the lock,
retain the exact `.deb` files in immutable storage keyed by the SHA-256 of
`native/prebuilt-lock.aarch64.json`. Use `bun run runtime:fetch -- --refresh-lock
--testing-libs` to collect the test-only packages too. Archive the `.deb` files
from `build/prebuilt/aarch64/debs/` alongside the lock and the `InRelease` and
`Packages.gz` evidence from `build/prebuilt/aarch64/metadata/`. Keep the `.deb`
files at the snapshot directory's top level.

```sh
export MUSHI_TERMUX_SNAPSHOT_DIR=/path/to/unpacked/locked-snapshot
bun run runtime:fetch              # verifies and seeds a cold cache offline
NDK=/path/to/ndk bun run runtime:build
```

With `MUSHI_TERMUX_SNAPSHOT_DIR` set, normal package fetches do not use the
network. A missing or invalid package fails the build if it is not already in
the verified cache. Lock refresh, Gradle and the SDK may still need their own
network access. CI caches `.deb` files by lock digest; the cache can expire, so
retain the immutable snapshot separately.

[`native/assemble-prebuilt.py`](../native/assemble-prebuilt.py) extracts packages
without running target maintainer scripts, relocates text paths and symlinks,
repairs ELF lookup paths and builds `native/exec-prefix.c`. The bridge redirects
specific demonstrated compiled-in stock-prefix exec paths; it is not universal
binary rewriting or a general Linux compatibility layer. `pkg`, repository app
integration and target package-maintainer scripts are disabled.

Artifacts include:

| Location | Contents |
| --- | --- |
| `build/prebuilt/aarch64/debs/` | Verified archive cache |
| `build/prebuilt/aarch64/assembled/data/data/com.termux/files/usr/` | Host extraction layout; files are relocated for Mushi |
| `build/prebuilt/bootstraps/bootstrap-aarch64.zip` | APK bootstrap payload |
| `build/prebuilt/bootstraps/manifest.json` | Architecture/hash manifest |
| `build/prebuilt/staged/` | Validated bootstrap staging |

The `com.termux` extraction directory is not permission to install under that
identity. Runtime metadata and installed paths must name `io.carmo.mushi`.

### Environment reference

| Variable | Use |
| --- | --- |
| `JAVA_HOME` | JDK 21 root |
| `ANDROID_HOME` / `ANDROID_SDK_ROOT` | SDK root; APK preflight accepts either |
| `JITPACK_NDK_VERSION` | NDK directory revision used by the Android build |
| `NDK` / `MUSHI_RUNTIME_NDK` | Explicit NDK for runtime bridge assembly |
| `MUSHI_ARCHITECTURES` | Comma-separated APK architectures; reviewed value is `aarch64` |
| `MUSHI_BOOTSTRAP_DIR` | Use an explicitly supplied bootstrap directory with its own manifest |
| `MUSHI_TERMUX_SNAPSHOT_DIR` | Offline directory of exact hash-locked `.deb` archives |
| `MUSHI_TERMUX_SNAPSHOT_BASE_URL` | HTTPS directory that serves the same `.deb` filenames; tried before the live Termux repository on cache misses |
| `MUSHI_GRADLE_WORKERS` | Positive worker limit, default `2`; use `1` under tight RAM limits |
| `MUSHI_AAPT2` | Override AAPT2 executable for the APK host |
| `MUSHI_RUNTIME_CC`, `MUSHI_RUNTIME_LD` | Native compiler/linker overrides for the small bridge |
| `GRADLE_USER_HOME` | Optional Gradle cache directory |
| `TERMUX_SPLIT_APKS_FOR_DEBUG_BUILDS` | Set `0` for universal debug output |

`MUSHI_HOME` belongs to the running daemon, not the APK build; on Android the
startup script sets it to `$HOME/.mushi`.

## Native Linux ARM64 build hosts

Google's Linux NDK host executables and ordinary AAPT2 downloads are typically
x86-64. Do not introduce an emulator to make them run on ARM64. The project has a
narrow adapter for the application's JNI build using native ARM64 LLVM 21 with
the original NDK's target headers, libraries and compiler runtime:

```sh
python3 native/prepare-arm64-apk-tools.py \
  --ndk /path/to/original-ndk \
  --output /path/to/new-adapted-ndk \
  --llvm /usr/lib/llvm-21
```

The output must be a new directory. The adapter retains an upstream host directory
tag where NDK make scripts expect it, but its executable tools are ARM64 or
fail-closed stubs. It hard-links untouched inputs and avoids modifying them when
writing wrappers. Make the resulting NDK selectable under the SDK and set
`JITPACK_NDK_VERSION` accordingly. Use a native ARM64 AAPT2 via `MUSHI_AAPT2`.
See `native/apk-arm64-tools.json` for the pinned optional APK tool archive.

## Verification, signing and installation

```sh
python3 scripts/verify-apk-runtime.py \
  --apk path/to/mushi.apk \
  --bootstraps build/prebuilt/bootstraps
"$ANDROID_HOME/build-tools/36.0.0/apksigner" verify --verbose path/to/mushi.apk
adb -s DEVICE_SERIAL install -r path/to/mushi.apk
```

Runtime verification extracts the ZIP inside `libtermux-bootstrap.so`, compares
its exact hash with the selected manifest and checks identity/architecture,
Android Bun presence, absence of a Node fallback and exclusion of host-only
Bionic test libraries. This catches stale native `.incbin` payloads; the mere
existence of a fresh ZIP outside the APK is insufficient.

Local debug builds use the builder's debug key, not Termux's public test key.
The ordinary Android CI job also creates a debug APK; its signing certificate
can change between runs. The separate signing workflow gives distributed APKs a
stable certificate. They are still debug builds, not Play Store builds.

For an in-place update, the package ID and signing certificate must match the
installed app. A new stable certificate cannot update an older APK signed with
a different CI debug key. Uninstalling erases app-private data.

## CI

[Android CI](../.github/workflows/android.yml) runs on pushes, pull requests and
manual dispatches. It runs `make -j1 check` and checks overlay idempotency, then
uses JDK 21 and the hosted runner's SDK manager to install the required SDK and
NDK versions. It does not install the retired Android `tools` package.

The `mushi-apk-arm64` artifact contains `mushi-arm64-debug.apk` and `SHA256SUMS`.
Download it from the workflow run's **Artifacts** section. Before upload,
[`scripts/ci-apk.sh`](../scripts/ci-apk.sh) checks the embedded runtime hash, the
debug signature, the application ID and the exact ARM64 ABI. With the build
prerequisites installed, run the same entrypoint locally:

```sh
bun install --frozen-lockfile --ignore-scripts
bash scripts/ci-apk.sh
(cd build/ci-apk && sha256sum -c SHA256SUMS)
```

To keep cold CI builds working after a Termux mirror drops old packages, host
the exact snapshot files at an immutable HTTPS directory (for example one named
by the lock digest) and set the repository Actions variable
`MUSHI_TERMUX_SNAPSHOT_BASE_URL` to that directory. The fetcher checks the size
and SHA-256 of every archive, regardless of source. Without a configured mirror,
a cache miss uses the live Termux repositories.

### Sign an APK for distribution

Run [Sign Android APK and stage release assets](../.github/workflows/release.yml)
from `main`. With no tag, pass a successful Android workflow run ID for the same
commit on `main`. The signed `mushi-arm64.apk` and `SHA256SUMS` are uploaded as the
`mushi-apk-arm64-signed` workflow artifact. No GitHub Release is created.

To stage a public release, first create a draft for the existing `vX.Y.Z` tag.
Run the signing workflow with the tag and its successful Android workflow run
ID. The workflow checks the tag is in `main`'s history and the Android run
belongs to that exact tag and commit, then attaches the signed files to the
existing draft. Review and publish the draft separately.

The `android-signing` GitHub environment is restricted to `main`. It holds
`MUSHI_KEYSTORE_B64` (a base64-encoded PKCS#12 keystore with alias `mushi`) and
`MUSHI_KEYSTORE_PASSWORD` (the store and key password). The signing job decodes
the keystore only in a temporary directory, removes it on exit, and checks the
APK against the public certificate fingerprint in
[`.github/android-signing-cert.sha256`](../.github/android-signing-cert.sha256).
The build job does not receive signing secrets. Keep a recoverable private backup
of the keystore and its password outside GitHub; never commit either or rotate
the signing key without an upgrade plan.

CI does not run Android device or live-provider tests. See [Testing](testing.md)
for Android runtime verification.
