import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function python(code: string, ...args: string[]) {
  const run = Bun.spawnSync(['python3', '-c', code, ...args], { stdout: 'pipe', stderr: 'pipe' });
  expect(new TextDecoder().decode(run.stderr)).toBe(''); expect(run.exitCode).toBe(0);
  return new TextDecoder().decode(run.stdout);
}

test('frozen prebuilt lock pins the minimal runtime and not npm or the host Bionic libraries', async () => {
  const lock = JSON.parse(await readFile('native/prebuilt-lock.aarch64.json', 'utf8'));
  expect(lock.signatures).toContain('CC72CF8BA7DBFA0182877D045A897D96E57CF20C');
  expect(lock.indexSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(lock.runtimeExecutable).toBe('bun');
  expect(lock.packages.find((p: any) => p.name === 'bun').version).toMatch(/^1\.4\./);
  expect(lock.packages.some((p: any) => p.runtime && p.name.startsWith('nodejs'))).toBe(false);
  expect(lock.packages.find((p: any) => p.name === 'aosp-libs').runtime).toBe(false);
  expect(lock.packages.some((p: any) => p.name === 'npm' && p.runtime)).toBe(false);
  expect(lock.packages.some((p: any) => p.name === 'termux-licenses' && p.runtime)).toBe(true);
  for (const record of lock.packages) {
    expect(record.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(record.filename).toStartWith('pool/');
    expect(record.size).toBeGreaterThan(0);
  }
  expect(await readFile('scripts/build-apk.ts', 'utf8')).toContain("'scripts/build-runtime.ts'");
  expect(await readFile('.github/workflows/android.yml', 'utf8')).not.toContain('SYS_ADMIN');
});

test('dependency resolution enforces versions and alternatives, excludes recommendations, and text relocation does not patch binary strings', async () => {
  const temporary = await mkdtemp(join(tmpdir(), 'mushi-prebuilt-unit-'));
  try {
    const output = python(`
import importlib.util, pathlib, sys

def load(name, file):
 s = importlib.util.spec_from_file_location(name, file); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); return m
fetch = load('fetcher', 'native/prebuilt-runtime.py')
packages = fetch.parse_packages('Package: node\\nVersion: 24.0\\nDepends: absent | shell (>= 5), libc\\nRecommends: npm\\n\\nPackage: shell\\nVersion: 5.3\\n\\nPackage: libc\\nVersion: 1\\n\\nPackage: npm\\nVersion: 1\\n')
assert set(fetch.closure(packages, ['node'])) == {'node', 'shell', 'libc'}
packages['shell']['Version'] = '4.0'
try: fetch.closure(packages, ['node'])
except ValueError: pass
else: raise AssertionError('unsatisfied dependency was accepted')
assembly = load('assembly', 'native/assemble-prebuilt.py')
p = pathlib.Path(sys.argv[1]); (p / 'bin').mkdir(); (p / 'etc').mkdir()
script = p / 'bin/tool'; script.write_text('#!/data/data/com.termux/files/usr/bin/sh\\necho /data/data/com.termux/files/home\\n')
binary = p / 'etc/binary'; binary.write_bytes(b'\\x00/data/data/com.termux/files/usr')
(p / 'etc/link').symlink_to('/data/data/com.termux/files/home')
report = assembly.relocate_tree(p)
assert '/data/data/io.carmo.mushi/files/home' in script.read_text()
assert (p / 'etc/link').readlink() == pathlib.Path('/data/data/io.carmo.mushi/files/home')
assert binary.read_bytes() == b'\\x00/data/data/com.termux/files/usr'
assert report['textPaths'] == ['bin/tool']
print('dependency and relocation checks passed')
`, temporary);
    expect(output.trim()).toBe('dependency and relocation checks passed');
  } finally { await rm(temporary, { recursive: true, force: true }); }
});

test('lock refresh uses only authenticated metadata and the build stamp tracks bridge changes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mushi-runtime-inputs-'));
  try {
    const output = python(`
import gzip, hashlib, importlib.util, pathlib, subprocess, sys

def load(name, file):
 s = importlib.util.spec_from_file_location(name, file); m = importlib.util.module_from_spec(s); s.loader.exec_module(m); return m
p = pathlib.Path(sys.argv[1]); fetch = load('fetcher', 'native/prebuilt-runtime.py'); fetch.ROOT = p
fetch.ROOTS = ['bun']
index = gzip.compress(b'Package: bun\\nVersion: 1\\nArchitecture: aarch64\\nFilename: pool/bun_1.deb\\nSize: 1\\nSHA256: abc\\n\\nPackage: aosp-libs\\nVersion: 2\\nArchitecture: aarch64\\nFilename: pool/aosp-libs_2.deb\\nSize: 1\\nSHA256: def\\n')
raw = b'raw OpenPGP envelope (not parseable metadata)'
clear = f'SHA256:\\n {fetch.digest(index)} {len(index)} main/binary-aarch64/Packages.gz\\nSHA512:\\n'.encode()
fetch.fetch = lambda url: raw if url.endswith('InRelease') else index
def verified(command, **kwargs):
 assert command[:5] == ['gpgv', '--status-fd', '2', '--output', '-']
 assert pathlib.Path(command[-1]).read_bytes() == raw
 assert len([item for item in command if item.endswith('.gpg')]) == 2
 return subprocess.CompletedProcess(command, 0, clear, b'[GNUPG:] VALIDSIG AABB validated\\n')
fetch.subprocess.run = verified
record = fetch.make_lock('aarch64', p / 'lock.json')
assert record['signatures'] == ['AABB'] and record['inReleaseSha256'] == fetch.digest(raw)
assert {entry['name'] for entry in record['packages']} == {'bun', 'aosp-libs'}
assembly = load('assembly', 'native/assemble-prebuilt.py'); assembly.ROOT = p
native = p / 'native'; native.mkdir(); ndk = p / 'ndk'; ndk.mkdir()
for file in ('exec-prefix.c', 'assemble-prebuilt.py', 'prebuilt-runtime.py', 'build-config.json', 'prebuilt-lock.aarch64.json'):
 (native / file).write_text(file)
(ndk / 'source.properties').write_text('Pkg.Revision = test')
assembly.bridge_tools = lambda ndk: (ndk, 'clang', 'lld')
assembly.subprocess.check_output = lambda command, **kwargs: command[0] + ' version'
first = assembly.build_input_digest('aarch64', ndk)
(native / 'exec-prefix.c').write_text('new bridge code')
assert assembly.build_input_digest('aarch64', ndk) != first
print('authenticated metadata and build stamp checks passed')
`, directory);
    expect(output.trim()).toBe('authenticated metadata and build stamp checks passed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('offline Termux snapshot verifies bytes before replacing the package cache', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mushi-termux-cache-'));
  try {
    const output = python(`
import hashlib, importlib.util, pathlib, sys
s = importlib.util.spec_from_file_location('fetcher', 'native/prebuilt-runtime.py'); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
p = pathlib.Path(sys.argv[1]); snapshot = p / 'snapshot'; cache = p / 'cache'; snapshot.mkdir(); cache.mkdir()
m.urllib.request.urlopen = lambda *a, **k: (_ for _ in ()).throw(AssertionError('offline tried the network'))
fixture = '日本語、検証'.encode(); name = 'example_1_all.deb'
record = {'name': 'example', 'version': '1', 'runtime': True, 'filename': 'pool/main/e/example/' + name, 'size': len(fixture), 'sha256': m.digest(fixture)}
lock = {'repository': m.REPOSITORY, 'schema': 1, 'packages': [record]}
(snapshot / name).write_bytes(fixture); (cache / name).write_bytes(b'wrong')
m.fetch_locked(lock, cache, snapshot=snapshot)
assert (cache / name).read_bytes() == fixture
(snapshot / name).write_bytes(bytes(len(fixture))); (cache / name).unlink()
try: m.fetch_locked(lock, cache, snapshot=snapshot)
except ValueError as error: assert name in str(error) and 'SHA-256' in str(error)
else: raise AssertionError('bad snapshot bytes accepted')
assert not list(cache.iterdir())
print('offline snapshot verified')
`, directory);
    expect(output.trim().split('\n').at(-1)).toBe('offline snapshot verified');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('HTTPS package snapshot is preferred but its packages still need locked hashes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mushi-https-snapshot-'));
  try {
    const output = python(`
import importlib.util, io, os, pathlib, sys
s = importlib.util.spec_from_file_location('fetcher', 'native/prebuilt-runtime.py'); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
p = pathlib.Path(sys.argv[1]); os.environ.pop('MUSHI_TERMUX_SNAPSHOT_DIR', None)
base = 'https://snapshot.example.test/lock-digest'; os.environ['MUSHI_TERMUX_SNAPSHOT_BASE_URL'] = base
fixture = '日本語、検証'.encode(); name = 'example_1_all.deb'; relative = 'pool/main/e/example/' + name
record = {'name': 'example', 'version': '1', 'runtime': True, 'filename': relative, 'size': len(fixture), 'sha256': m.digest(fixture)}
lock = {'repository': m.REPOSITORY, 'schema': 1, 'packages': [record]}
urls = []
class Response(io.BytesIO):
 def __init__(self, value, url): super().__init__(value); self.url = url
 def geturl(self): return self.url
def request(url, **kwargs):
 urls.append(url)
 return Response(b'0' * len(fixture) if url.startswith(base) else fixture, url)
m.urllib.request.urlopen = request
m.fetch_locked(lock, p / 'cache')
assert urls == [base + '/' + name, m.REPOSITORY + relative]
assert (p / 'cache' / name).read_bytes() == fixture
urls.clear()
m.urllib.request.urlopen = lambda url, **kwargs: (urls.append(url) or Response(fixture, url))
m.fetch_locked(lock, p / 'fresh')
assert urls == [base + '/' + name]
os.environ['MUSHI_TERMUX_SNAPSHOT_BASE_URL'] = 'http://snapshot.example.test/unsafe'
try: m.fetch_locked(lock, p / 'invalid')
except ValueError as error: assert 'HTTPS directory' in str(error)
else: raise AssertionError('non-HTTPS snapshot URL was accepted')
print('snapshot preference and hash fallback passed')
`, directory);
    expect(output.trim().split('\n').at(-1)).toBe('snapshot preference and hash fallback passed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('APK verification rejects stale checksums, lock digests, and wrong ABI sets', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mushi-apk-payload-'));
  try {
    const output = python(`
import hashlib, importlib.util, json, os, pathlib, sys, zipfile
sys.path[:0] = ['test', 'scripts']; from native_fixtures import bootstrap, PREFIX
p = pathlib.Path(sys.argv[1]); lock = p / 'prebuilt-lock.aarch64.json'; lock.write_text('{}')
lock_sha = hashlib.sha256(lock.read_bytes()).hexdigest()
blob = bootstrap(p, lock_sha=lock_sha).read_bytes()
manifest = {'applicationId': 'io.carmo.mushi', 'prefix': PREFIX,
            'sha256': {'aarch64': hashlib.sha256(blob).hexdigest()}, 'lockSha256': {'aarch64': lock_sha}}
(p / 'manifest.json').write_text(json.dumps(manifest))
apk = p / 'test.apk'
with zipfile.ZipFile(apk, 'w') as z: z.writestr('lib/arm64-v8a/libtermux-bootstrap.so', b'synthetic ELF prefix' + blob + b'synthetic ELF suffix')
s = importlib.util.spec_from_file_location('verifier', 'scripts/verify-apk-runtime.py'); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
assert m.verify_outputs([apk], p, ['aarch64'], p)[0]['runtimes'][0]['lockSha256'] == lock_sha
s = importlib.util.spec_from_file_location('staging', 'scripts/prepare-bootstraps.py'); staging = importlib.util.module_from_spec(s); s.loader.exec_module(staging)
staged = p / 'staged'; staging.stage(p, staged, lock_dir=p, ndk_stamp=True)
target = staged / 'bootstrap-aarch64.zip'; stamp = staged / 'mushi-bootstrap-stamp.h'
os.utime(target, ns=(1000, 1000)); os.utime(stamp, ns=(1000, 1000))
staging.stage(p, staged, lock_dir=p, ndk_stamp=True)
assert target.stat().st_mtime_ns == stamp.stat().st_mtime_ns == 1000, 'unchanged bootstrap was overwritten'
target.write_bytes(b'old file'); staging.stage(p, staged, lock_dir=p, ndk_stamp=True); assert target.read_bytes() == blob
assert hashlib.sha256(blob).hexdigest() in stamp.read_text()
for outputs, architectures, message in [([], ['aarch64'], 'No APKs'), ([apk], ['x86_64'], 'differ from requested')]:
 try: m.verify_outputs(outputs, p, architectures, p)
 except ValueError as e: assert message in str(e)
 else: raise AssertionError(message)
lock.write_text('[]')
try: m.verify(apk, p, p)
except ValueError as e: assert 'current lock' in str(e)
else: raise AssertionError('bootstrap with stale lock accepted')
(p / 'manifest.json').write_text(json.dumps({'sha256': {'aarch64': '0' * 64}}))
try: m.verify(apk, p)
except ValueError as e: assert 'stale' in str(e)
else: raise AssertionError('stale APK bootstrap accepted')
lock.write_text('{}')
with zipfile.ZipFile(p / 'bootstrap-aarch64.zip', 'a') as z: z.comment = 'updated'.encode()
changed = (p / 'bootstrap-aarch64.zip').read_bytes()
manifest['sha256']['aarch64'] = hashlib.sha256(changed).hexdigest()
(p / 'manifest.json').write_text(json.dumps(manifest))
staging.stage(p, staged, lock_dir=p, ndk_stamp=True)
assert target.read_bytes() == changed and manifest['sha256']['aarch64'] in stamp.read_text()
assert stamp.stat().st_mtime_ns != 1000
print('APK payload checks passed')
`, directory);
    expect(output.trim()).toBe('APK payload checks passed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('exec bridge redirects only the exact stock prefix, using a native host-C fixture', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mushi-exec-bridge-'));
  try {
    const output = python(`
import os, pathlib, subprocess, sys
p = pathlib.Path(sys.argv[1]); prefix = p / 'usr'; (prefix / 'bin').mkdir(parents=True)
(prefix / 'bin/sh').symlink_to('/bin/sh')
subprocess.run(['cc', '-shared', '-fPIC', '-O2', '-D_GNU_SOURCE', '-DMUSHI_PREFIX="' + str(prefix) + '"', 'native/exec-prefix.c', '-ldl', '-o', str(p / 'bridge.so')], check=True, stderr=subprocess.PIPE)
(p / 'caller.c').write_text('#include <unistd.h>\\nint main(int argc, char **argv) { char *args[] = {"sh", "-c", "printf bridge-ok", 0}; if (argc != 2) return 2; execvp(argv[1], args); return 19; }\\n')
subprocess.run(['cc', str(p / 'caller.c'), '-o', str(p / 'caller')], check=True)
env = dict(os.environ, LD_PRELOAD=str(p / 'bridge.so'))
ok = subprocess.run([str(p / 'caller'), '/data/data/com.termux/files/usr/bin/sh'], env=env, capture_output=True, text=True)
assert ok.returncode == 0 and ok.stdout == 'bridge-ok', (ok.returncode, ok.stdout, ok.stderr)
wrong = subprocess.run([str(p / 'caller'), '/data/data/com.termux/files/usrevil/bin/sh'], env=env, capture_output=True)
assert wrong.returncode == 19
print('native exec bridge checks passed')
`, directory);
    expect(output.trim()).toBe('native exec bridge checks passed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
