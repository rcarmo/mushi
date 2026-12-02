#!/usr/bin/env python3
"""Stage validated Mushi bootstraps; never silently substitute a runtime."""
import argparse
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import zipfile
from bootstrap_validation import APP_ID, PREFIX, ARCHES, validate_archive, verify_lock


def checksum(path):
    with path.open('rb') as data:
        return hashlib.file_digest(data, 'sha256').hexdigest()


def replace_from(target, source):
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=f'{target.name}.', suffix='.partial', delete=False) as copy:
        temporary = Path(copy.name)
        try:
            shutil.copyfileobj(source, copy, length=256 * 1024)
            copy.close()
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)


def stage(source: Path, destination: Path, architectures=('aarch64',), lock_dir=None, ndk_stamp=False):
    manifest = json.loads((source / 'manifest.json').read_text())
    if manifest.get('applicationId') != APP_ID or manifest.get('prefix') != PREFIX:
        raise ValueError(f'Bootstraps must be rebuilt for {APP_ID} ({PREFIX})')
    if not architectures or any(arch not in ARCHES for arch in architectures):
        raise ValueError('Unsupported or empty MUSHI_ARCHITECTURES')
    # Validate the complete selected set before overwriting any archive.
    for arch in architectures:
        archive = source / f'bootstrap-{arch}.zip'
        expected = manifest.get('sha256', {}).get(arch)
        if not isinstance(expected, str) or expected != checksum(archive):
            raise ValueError(f'Checksum mismatch for {archive.name}')
        verify_lock(validate_archive(archive, arch), manifest, arch, lock_dir)
    destination.mkdir(parents=True, exist_ok=True)
    for arch in architectures:
        name = f'bootstrap-{arch}.zip'
        target = destination / name
        if target.is_file() and checksum(target) == manifest['sha256'][arch]:
            continue
        with (source / name).open('rb') as archive:
            replace_from(target, archive)
    if ndk_stamp:
        # Clang records #includes in the assembly depfile but not .incbin paths.
        # Change the generated header only after all selected archives are staged.
        stamp = destination / 'mushi-bootstrap-stamp.h'
        contents = ''.join(f'/* {arch}: {manifest["sha256"][arch]} */\n' for arch in sorted(architectures)).encode()
        if not stamp.is_file() or stamp.read_bytes() != contents:
            replace_from(stamp, BytesIO(contents))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--destination', type=Path, required=True)
    parser.add_argument('--lock-dir', type=Path, default=os.environ.get('MUSHI_BOOTSTRAP_LOCK_DIR') or None,
                        help='require the specified directory’s current prebuilt lock')
    parser.add_argument('--ndk-stamp', action='store_true', help='write the dependency header for .incbin')
    args = parser.parse_args()
    source = os.environ.get('MUSHI_BOOTSTRAP_DIR')
    if not source:
        raise ValueError('Set MUSHI_BOOTSTRAP_DIR or run bun run runtime:build to assemble the Bun runtime.')
    stage(Path(source).resolve(), args.destination.resolve(), tuple(os.environ.get('MUSHI_ARCHITECTURES', 'aarch64').split(',')), args.lock_dir, args.ndk_stamp)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, zipfile.BadZipFile) as error:
        sys.exit(f'Mushi bootstrap error: {error}')
