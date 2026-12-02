#!/usr/bin/env python3
"""Check that an APK contains the exact selected bootstrap, not a stale .incbin."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import struct
import tempfile
import zipfile
from bootstrap_validation import verify_lock

ABIS = {'arm64-v8a': 'aarch64', 'armeabi-v7a': 'arm', 'x86': 'i686', 'x86_64': 'x86_64'}


def embedded_bootstrap(library):
    size = library.seek(0, 2)
    offset, overlap = size, b''
    while offset:
        start = max(0, offset - 64 * 1024)
        library.seek(start)
        block = library.read(offset - start) + overlap
        if (index := block.rfind(b'PK\x05\x06')) >= 0:
            end = start + index
            break
        offset, overlap = start, block[:3]
    else:
        raise ValueError('Missing embedded bootstrap ZIP')
    library.seek(end)
    record = library.read(22)
    if len(record) != 22:
        raise ValueError('Missing embedded bootstrap ZIP')
    fields = struct.unpack('<4s4H2LH', record)
    directory_size, directory_offset, comment_length = fields[5:8]
    start = end - directory_size - directory_offset
    finish = end + 22 + comment_length
    if start < 0 or finish > size:
        raise ValueError('Invalid embedded bootstrap ZIP boundaries')
    return start, finish


def verify(apk, bootstraps, lock_dir=None):
    manifest = json.loads((bootstraps / 'manifest.json').read_text())
    results = []
    with zipfile.ZipFile(apk) as package:
        for abi, arch in ABIS.items():
            name = f'lib/{abi}/libtermux-bootstrap.so'
            if name not in package.namelist():
                continue
            with package.open(name) as packed, tempfile.TemporaryFile() as library:
                # ZipExtFile seek can repeatedly decompress from offset 0. Spool
                # one ELF to disk instead of keeping several 80+ MiB byte copies.
                shutil.copyfileobj(packed, library, length=256 * 1024)
                start, finish = embedded_bootstrap(library)
                library.truncate(finish)
                library.seek(start)
                digest = hashlib.file_digest(library, 'sha256').hexdigest()
                if digest != manifest['sha256'].get(arch):
                    raise ValueError(f'APK has a stale or unexpected {arch} bootstrap')
                # ZipFile supports prepended bytes (the ELF prefix).
                with zipfile.ZipFile(library) as runtime:
                    metadata = json.loads(runtime.read('etc/mushi/native.json'))
                    if metadata.get('applicationId') != 'io.carmo.mushi' or metadata.get('architecture') != arch:
                        raise ValueError('Embedded runtime identity mismatch')
                    if metadata.get('runtimeExecutable') != 'bun' or 'bin/bun' not in runtime.namelist() or 'bin/node' in runtime.namelist():
                        raise ValueError('APK must contain Bun and no Node fallback')
                    if any(path.startswith('opt/aosp/') for path in runtime.namelist()):
                        raise ValueError('Test-only host Bionic libraries must not ship on Android')
                    verify_lock(metadata, manifest, arch, lock_dir)
                    results.append({'architecture': arch, 'bootstrapSha256': digest,
                                    'runtimeKind': metadata.get('runtimeKind', 'source-built'),
                                    'lockSha256': metadata.get('lockSha256'),
                                    'buildInputSha256': metadata.get('buildInputSha256')})
    if not results:
        raise ValueError('APK has no Mushi native bootstrap')
    return {'apk': str(apk), 'applicationId': 'io.carmo.mushi', 'runtimes': results, 'androidDeviceVerified': False}


def verify_outputs(apks, bootstraps, architectures=None, lock_dir=None):
    if not apks:
        raise ValueError('No APKs to verify')
    results = [verify(apk, bootstraps, lock_dir) for apk in apks]
    actual = {runtime['architecture'] for result in results for runtime in result['runtimes']}
    if architectures is not None and actual != set(architectures):
        raise ValueError(f'APK architectures {sorted(actual)} differ from requested {sorted(architectures)}')
    return results


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apk', type=Path, action='append', required=True)
    parser.add_argument('--bootstraps', type=Path, required=True)
    parser.add_argument('--architectures', help='comma-separated expected ABI set')
    parser.add_argument('--lock-dir', type=Path)
    args = parser.parse_args()
    results = verify_outputs(args.apk, args.bootstraps, args.architectures.split(',') if args.architectures else None, args.lock_dir)
    print(json.dumps(results[0] if len(results) == 1 else results, indent=2))
