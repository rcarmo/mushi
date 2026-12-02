import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, resolve, join } from 'node:path';
import { nativeConfig, root } from './config.ts';

const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin/java') : Bun.which('java');
if (!java || !existsSync(java)) throw new Error('APK builds require JDK 21 (set JAVA_HOME)');
const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
if (!sdk || !existsSync(join(sdk, 'platforms/android-36'))) throw new Error('Install Android SDK platform 36 and set ANDROID_HOME');
const apkNdk = join(sdk, 'ndk', process.env.JITPACK_NDK_VERSION ?? '29.0.14206865');
if (!existsSync(apkNdk)) throw new Error('Install/select the APK NDK');
const runtimeNdk = resolve(process.env.MUSHI_RUNTIME_NDK ?? process.env.NDK ?? apkNdk);
if (!existsSync(join(sdk, 'build-tools', '36.0.0', 'aapt2'))) throw new Error('Install Android SDK Build-Tools 36.0.0');
const workspace = join(root, 'build/android/termux-app');
const supplied = process.env.MUSHI_BOOTSTRAP_DIR;
const directory = resolve(supplied ?? join(root, 'build/prebuilt/bootstraps'));
const lockDirectory = join(root, 'native');
const architectures = (process.env.MUSHI_ARCHITECTURES ?? 'aarch64').split(',');
if (new Set(architectures).size !== architectures.length || architectures.some(arch => !Object.hasOwn(nativeConfig.architectures, arch))) throw new Error('Invalid MUSHI_ARCHITECTURES');
const workers = process.env.MUSHI_GRADLE_WORKERS ?? '2';
if (!/^[1-9]\d{0,2}$/.test(workers)) throw new Error('MUSHI_GRADLE_WORKERS must be a positive integer (1–999)');
const env = { ...process.env, MUSHI_BOOTSTRAP_DIR: directory, MUSHI_ARCHITECTURES: architectures.join(','),
  MUSHI_BOOTSTRAP_LOCK_DIR: supplied === undefined ? lockDirectory : '' };
async function run(command: string[], cwd = root) {
  const child = Bun.spawn(command, { cwd, env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
  if (await child.exited !== 0) throw new Error(`Failed: ${command.join(' ')}`);
}
for (const architecture of architectures) {
  const exists = existsSync(join(directory, `bootstrap-${architecture}.zip`));
  if (supplied !== undefined) {
    if (!exists) throw new Error(`Missing ${architecture} bootstrap in supplied MUSHI_BOOTSTRAP_DIR`);
  } else {
    const digest = Bun.spawnSync(['python3', 'native/assemble-prebuilt.py', '--arch', architecture, '--ndk', runtimeNdk, '--print-build-input-digest'],
      { cwd: root, env, stderr: 'inherit' });
    const expected = digest.stdout.toString().trim();
    if (digest.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(expected)) throw new Error(`Cannot fingerprint the ${architecture} runtime build inputs`);
    const manifest = await Bun.file(join(directory, 'manifest.json')).json().catch(() => undefined);
    if (!exists || manifest?.buildInputSha256?.[architecture] !== expected) {
      await run([process.execPath, 'scripts/build-runtime.ts', '--arch', architecture, '--ndk', runtimeNdk]);
    }
  }
}
const locks = supplied === undefined ? ['--lock-dir', lockDirectory] : [];
await run([process.execPath, 'scripts/bundle.ts']);
await run(['python3', 'scripts/prepare-android.py']);
const output = join(workspace, 'app/build/outputs/apk/debug');
const metadataFile = Bun.file(join(output, 'output-metadata.json'));
function reportedApks(artifactMetadata: string): string[] {
  const metadata = JSON.parse(artifactMetadata);
  if (metadata.applicationId !== 'io.carmo.mushi' || !Array.isArray(metadata.elements) || !metadata.elements.length) throw new Error('Gradle did not report any Mushi APKs');
  return metadata.elements.map((element: { outputFile?: unknown }) => {
    const file = element.outputFile;
    if (typeof file !== 'string' || basename(file) !== file || !file.endsWith('.apk')) throw new Error('Invalid APK in Gradle output metadata');
    return join(output, file);
  });
}
const manifest = await Bun.file(join(directory, 'manifest.json')).json();
const packagingKey = architectures.map(arch => {
  const checksum = manifest.sha256?.[arch];
  if (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)) throw new Error(`Missing ${arch} bootstrap checksum`);
  return `${arch}:${checksum}`;
}).sort().join('\n');
const packagingStamp = Bun.file(join(workspace, 'app/build/mushi-verified-bootstrap.txt'));
const previousMetadata = await metadataFile.text().catch(() => undefined);
let previousApks: string[] = [];
if (previousMetadata && (await packagingStamp.text().catch(() => undefined)) !== packagingKey) {
  // Zipflinger can leave an archive-sized hole when the native payload grows.
  // Move only previously reported APKs aside; keep compile caches and allow rollback.
  try { previousApks = reportedApks(previousMetadata).filter(apk => existsSync(apk)); }
  catch { /* Let Gradle regenerate unusable metadata. */ }
}
let backup = previousApks.length ? await mkdtemp(join(workspace, '.mushi-apk-backup-')) : undefined;
const moved: { original: string; saved: string }[] = [];
try {
  if (backup) for (const original of previousApks) {
    const saved = join(backup, basename(original));
    await rename(original, saved);
    moved.push({ original, saved });
  }
  const aapt2 = process.env.MUSHI_AAPT2 ? resolve(process.env.MUSHI_AAPT2) : undefined;
  await run(['./gradlew', '--no-daemon', `--max-workers=${workers}`, ...(aapt2 ? [`-Pandroid.aapt2FromMavenOverride=${aapt2}`] : []), 'assembleDebug'], workspace);
  const apks = reportedApks(await metadataFile.text());
  await run(['python3', 'scripts/verify-apk-runtime.py', '--bootstraps', directory, '--architectures', architectures.join(','), ...locks,
    ...apks.flatMap(apk => ['--apk', apk])]);
  await Bun.write(packagingStamp, packagingKey);
} catch (error) {
  try {
    if (moved.length) {
      await mkdir(output, { recursive: true });
      for (const { original, saved } of moved) await rename(saved, original);
      if (previousMetadata) await Bun.write(metadataFile, previousMetadata);
    }
  } catch (restoreError) {
    const retained = backup;
    backup = undefined; // Keep any copies that could not be restored.
    throw new AggregateError([error, restoreError], `Could not restore the previous APKs; inspect ${retained}`);
  }
  throw error;
} finally {
  if (backup) await rm(backup, { force: true, recursive: true });
}
