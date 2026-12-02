#!/usr/bin/env python3
"""Fetch a signed, frozen Termux package closure. Never execute target packages."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import gzip
import hashlib
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from urllib.parse import quote, urlsplit
import urllib.request

ROOT = Path(__file__).resolve().parent.parent
REPOSITORY = 'https://packages.termux.dev/apt/termux-main/'
MIRROR = 'https://packages-cf.termux.dev/apt/termux-main/'
ROOTS = ['bun', 'bash', 'git', 'ca-certificates', 'coreutils', 'findutils', 'grep', 'sed', 'diffutils', 'util-linux', 'termux-licenses']


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fetch(url):
    if not url.startswith(REPOSITORY):
        raise ValueError('Unexpected repository URL')
    with urllib.request.urlopen(url, timeout=90) as response:
        return response.read()


def parse_packages(text):
    packages = {}
    for paragraph in text.strip().split('\n\n'):
        entry, key = {}, None
        for line in paragraph.splitlines():
            if line.startswith(' ') and key:
                entry[key] += '\n' + line
            elif ': ' in line:
                key, value = line.split(': ', 1)
                entry[key] = value
        if 'Package' in entry:
            packages[entry['Package']] = entry
    return packages


def version_matches(actual, operator, requested):
    return subprocess.run(['dpkg', '--compare-versions', actual, operator, requested]).returncode == 0


def closure(packages, roots):
    selected, todo = {}, [(root, None, None) for root in roots]
    while todo:
        name, operator, version = todo.pop()
        entry = packages.get(name)
        if entry is None:
            raise ValueError(f'Missing package: {name}')
        if operator and not version_matches(entry['Version'], operator, version):
            raise ValueError(f'Unsatisfied dependency {name} ({operator} {version})')
        if name in selected:
            continue
        selected[name] = entry
        for group in (entry.get('Pre-Depends', '') + ',' + entry.get('Depends', '')).split(','):
            if not group.strip():
                continue
            for alternative in group.split('|'):
                match = re.fullmatch(r'\s*([a-z0-9+.-]+)(?::(?:any|native))?(?:\s*\((<<|<=|=|>=|>>)\s*([^ )]+)\))?\s*', alternative)
                if not match:
                    raise ValueError(f'Unsupported dependency syntax: {alternative}')
                dep, op, ver = match.groups()
                candidate = packages.get(dep)
                if candidate and (not op or version_matches(candidate['Version'], op, ver)):
                    todo.append((dep, op, ver))
                    break
            else:
                raise ValueError(f'No satisfiable dependency alternative: {name}: {group}')
    return selected


def authenticated_release(release_file):
    keys = ROOT / 'vendor/termux-packages/packages/termux-keyring'
    command = ['gpgv', '--status-fd', '2', '--output', '-']
    for name in ['grimler.gpg', 'termux-autobuilds.gpg']:
        command += ['--keyring', str(keys / name)]
    verified = subprocess.run(command + [str(release_file)], capture_output=True)
    if verified.returncode:
        raise ValueError(f'Could not verify signed Termux metadata: {verified.stderr.decode(errors="replace").strip()}')
    signatures = re.findall(rb'^\[GNUPG:\] VALIDSIG ([A-F0-9]+)\b', verified.stderr, re.M)
    if not signatures:
        raise ValueError('Repository metadata has no valid pinned-key signature')
    return verified.stdout.decode(), [fingerprint.decode() for fingerprint in signatures]


def make_lock(architecture, destination):
    if architecture not in ('aarch64', 'arm', 'i686', 'x86_64'):
        raise ValueError('Unsupported architecture')
    release = fetch(REPOSITORY + 'dists/stable/InRelease')
    evidence = ROOT / f'build/prebuilt/{architecture}/metadata'
    evidence.mkdir(parents=True, exist_ok=True)
    release_file = evidence / 'InRelease'
    release_file.write_bytes(release)
    cleartext, signatures = authenticated_release(release_file)
    # Parse GPG's verified cleartext, not the OpenPGP transport envelope.
    text = cleartext.split('SHA256:\n', 1)[1].split('\nSHA512:', 1)[0]
    relative = f'main/binary-{architecture}/Packages.gz'
    match = re.search(r'^ ([a-f0-9]{64})\s+(\d+)\s+' + re.escape(relative) + r'$', text, re.M)
    if not match:
        raise ValueError('Signed package-index checksum is missing')
    index = fetch(REPOSITORY + 'dists/stable/' + relative)
    if digest(index) != match[1] or len(index) != int(match[2]):
        raise ValueError('Package index does not match signed repository metadata')
    (evidence / 'Packages.gz').write_bytes(index)
    packages = parse_packages(gzip.decompress(index).decode())
    runtime = closure(packages, ROOTS)
    # aosp-libs supplies host-side Bionic for testing on Linux/ARM64 only.
    # It is deliberately NOT installed in the Android APK's runtime.
    testing = closure(packages, ['aosp-libs'])
    records = []
    for name, entry in sorted((runtime | testing).items()):
        path = entry['Filename']
        if not path.startswith('pool/') or '..' in Path(path).parts:
            raise ValueError('Unsafe repository filename')
        records.append({'name': name, 'version': entry['Version'], 'architecture': entry['Architecture'],
                        'filename': path, 'size': int(entry['Size']), 'sha256': entry['SHA256'],
                        'runtime': name in runtime})
    lock = {'schema': 1, 'repository': REPOSITORY, 'architecture': architecture, 'runtimeExecutable': 'bun', 'roots': ROOTS,
            'inReleaseSha256': digest(release), 'indexSha256': digest(index), 'signatures': signatures,
            'packages': records}
    destination.write_text(json.dumps(lock, indent=2) + '\n')
    return lock


def verified_package(path, package):
    if not path.is_file() or path.stat().st_size != package['size']:
        return False
    with path.open('rb') as source:
        return hashlib.file_digest(source, 'sha256').hexdigest() == package['sha256']


def store_package(source, target, package):
    size = 0
    checksum = hashlib.sha256()
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix=f'{target.name}.', suffix='.partial', delete=False) as out:
        temporary = Path(out.name)
        try:
            while chunk := source.read(256 * 1024):
                size += len(chunk)
                if size > package['size']:
                    raise ValueError('package exceeds locked size')
                checksum.update(chunk)
                out.write(chunk)
            if size != package['size'] or checksum.hexdigest() != package['sha256']:
                raise ValueError('package does not match locked size and SHA-256')
            out.close()
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)


def fetch_locked(lock, cache, testing=False, snapshot=None):
    if lock['repository'] != REPOSITORY or lock['schema'] != 1:
        raise ValueError('Unsupported lockfile')
    selected = [p for p in lock['packages'] if p['runtime'] or testing]
    names = set()
    for package in selected:
        relative = package['filename']
        path = Path(relative)
        if not relative.startswith('pool/') or '..' in path.parts or path.suffix != '.deb' or path.name in names:
            raise ValueError(f'Unsafe or duplicate locked package filename: {relative}')
        names.add(path.name)
    if snapshot is None and (directory := os.environ.get('MUSHI_TERMUX_SNAPSHOT_DIR')):
        snapshot = Path(directory).resolve()
    if snapshot is not None and not snapshot.is_dir():
        raise ValueError(f'Package snapshot is not a directory: {snapshot}')
    snapshot_url = None if snapshot is not None else os.environ.get('MUSHI_TERMUX_SNAPSHOT_BASE_URL')
    if snapshot_url:
        parsed = urlsplit(snapshot_url)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None or parsed.query or parsed.fragment:
            raise ValueError('MUSHI_TERMUX_SNAPSHOT_BASE_URL must be an HTTPS directory URL without credentials, query, or fragment')
    cache.mkdir(parents=True, exist_ok=True)

    def download(package):
        filename = Path(package['filename']).name
        target = cache / filename
        if not verified_package(target, package):
            if snapshot is not None:
                try:
                    with (snapshot / filename).open('rb') as source:
                        store_package(source, target, package)
                except (OSError, ValueError) as error:
                    raise ValueError(f'Snapshot cannot supply {filename}: {error}') from error
            else:
                errors = []
                pool_path = quote(package['filename'], safe='/:+')
                upstreams = [REPOSITORY + pool_path, MIRROR + pool_path]
                if snapshot_url:
                    upstreams.insert(0, snapshot_url.rstrip('/') + '/' + quote(filename, safe=''))
                for url in upstreams:
                    try:
                        with urllib.request.urlopen(url, timeout=90) as source:
                            if urlsplit(source.geturl()).scheme != 'https':
                                raise ValueError('package download redirected away from HTTPS')
                            store_package(source, target, package)
                        break
                    except (OSError, HTTPException, ValueError) as error:
                        errors.append(f'{url}: {error}')
                else:
                    raise ValueError(f'Cannot fetch locked package {filename}: ' + '; '.join(errors))
        print(f'{package["name"]} {package["version"]}: verified', flush=True)

    with ThreadPoolExecutor(max_workers=3) as executor:
        list(executor.map(download, selected))
    return selected


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--arch', choices=('aarch64', 'arm', 'i686', 'x86_64'), default='aarch64')
    parser.add_argument('--refresh-lock', action='store_true')
    parser.add_argument('--testing-libs', action='store_true')
    args = parser.parse_args()
    lock_path = ROOT / f'native/prebuilt-lock.{args.arch}.json'
    lock = make_lock(args.arch, lock_path) if args.refresh_lock else json.loads(lock_path.read_text())
    packages = fetch_locked(lock, ROOT / f'build/prebuilt/{args.arch}/debs', args.testing_libs)
    print(f'Fetched {len(packages)} verified prebuilt packages; no target compilation.')
