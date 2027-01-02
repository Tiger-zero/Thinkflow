"""Prepare verified native images and receipts for the service checks."""
import fcntl
import json
import os
import re
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from scripts import verified_oci

PREFIX = 'org.opencontainers.image.'
SHA = re.compile('[0-9a-f]{40}')
DIGEST = re.compile('sha256:[0-9a-f]{64}')
PLATFORMS = {'amd64', 'arm64'}
TAGS = {'app': 'latest', 'postgres': 'postgres-18.7', 'collaboration': 'collaboration'}
SMOKE = {'app': 'new-level:smoke', 'postgres': 'new-level:postgres-smoke',
         'collaboration': 'new-level:collaboration-smoke'}
HUB_IMAGE = re.compile(r'[a-z0-9]+(?:[-_]+[a-z0-9]+)*/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*')


def run(*args):
    return subprocess.check_output(args, text=True).strip()


def pull_pinned(image, digest, root, arch, *, background=False):
    if arch not in PLATFORMS or not DIGEST.fullmatch(digest):
        raise ValueError('Invalid pinned image or architecture')
    reference = f'{image}@{digest}'
    # Job-local locks live outside the uploaded architecture directories.
    # Only a successful pull can satisfy a concurrent prepare for this ref.
    with (root / f'.pull-{arch}-{digest}').open('a+') as marker:
        fcntl.flock(marker, fcntl.LOCK_EX)
        marker.seek(0)
        if marker.read() == reference:
            print(f'{arch} using prefetched {reference}')
        else:
            print(f'{arch} pulling {reference}')
            subprocess.run(['docker', 'pull', '--platform', f'linux/{arch}', reference],
                           check=True, timeout=60 if background else None)
            marker.truncate(0)
            marker.write(reference)
    return reference


def prefetch(plan, image, root, arch):
    """Warm pinned dependencies while the verification job sets up Node and downloads artifacts."""
    root.mkdir(exist_ok=True, parents=True)

    def warm(service):
        digest = plan['images'][service]['digest']
        if digest:
            pull_pinned(image, digest, root, arch, background=True)

    with ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(warm, ('postgres', 'collaboration')))


def prepare(plan, image, root, arch):
    """Load each candidate once, before any of the three-service tests run."""
    if arch not in PLATFORMS:
        raise ValueError('Unknown architecture')
    path = root / arch
    path.mkdir(exist_ok=True, parents=True)

    def load_service(service):
        tag = SMOKE[service]
        item = plan['images'][service]
        digest = item['digest']
        if digest:
            reference = pull_pinned(image, digest, root, arch)
            subprocess.run(['docker', 'tag', reference, tag], check=True)
            info = json.loads(run('docker', 'image', 'inspect', tag))[0]
            labels = info['Config']['Labels']
            if (info['Os'] != 'linux' or info['Architecture'] != arch or
                    labels.get(PREFIX + 'revision') != item['sha'] or labels.get(PREFIX + 'version') != item['version']):
                raise ValueError(f'Published {service} identity mismatch')
        else:
            digest = verified_oci.load(path / (service + '.tar'), tag, arch, item['sha'], item['version'])
        print(f'{arch} {service}: tested input {digest}')
        return service, digest

    # Each task owns a distinct tag. Finish all three checks before issuing
    # any receipt, including on partial retries with a failed pull or load.
    with ThreadPoolExecutor(max_workers=len(SMOKE)) as pool:
        tested = dict(pool.map(load_service, SMOKE))
    (path / 'tested.json').write_text(json.dumps({'arch': arch, 'plan': plan, 'digests': tested}))


def main():
    command = sys.argv[1]
    root = Path(os.environ['RUNNER_TEMP']) / 'tested'
    image = os.environ['DOCKERHUB_IMAGE']
    if not HUB_IMAGE.fullmatch(image) or len(image) > 255 or image.startswith('localhost/'):
        raise ValueError('Expected a Docker Hub namespace/repository')
    plan = json.loads(os.environ['IMAGE_PLAN'])
    if plan['commit'] != os.environ['GITHUB_SHA'] or not SHA.fullmatch(plan['commit']):
        raise ValueError('Unexpected plan commit')
    if command == 'prefetch':
        prefetch(plan, image, root, os.environ['ARCH'])
    elif command == 'prepare':
        prepare(plan, image, root, os.environ['ARCH'])
    else:
        raise ValueError('Unknown command')


if __name__ == '__main__':
    try:
        main()
    except (ValueError, KeyError, RuntimeError, subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
        sys.exit(str(error))
