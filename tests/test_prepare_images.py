"""Run with python3 -m unittest discover -s tests -p test_prepare_images.py."""
import hashlib
import json
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier, Event
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import prepare_images as pub


OLD = '1' * 40
NEW = '2' * 40
DB = 'postgres-18.7'
DB_SHA = DB + '-sha-'
COLLAB = 'collaboration'
COLLAB_SHA = COLLAB + '-sha-'


def native_digest(service, sha, arch):
    return 'sha256:' + hashlib.sha256(f'{service}-{sha}-{arch}'.encode()).hexdigest()


class PrepareTest(unittest.TestCase):
    def test_prefetch_overlaps_prepare_and_rechecks_identity(self):
        digest = native_digest('postgres', OLD, 'index')
        plan = {'images': {s: dict(sha=OLD, version=tag, digest=digest if s == 'postgres' else '')
                           for s, tag in pub.TAGS.items()}}
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        started, loading = Event(), Event()
        pulls = []

        def docker(args, check, timeout=None):
            if args[1] == 'pull':
                pulls.append(args)
                self.assertTrue(timeout)
                started.set()
                self.assertTrue(loading.wait(5))
            else:
                self.assertEqual(args, ['docker', 'tag', 'example/app@' + digest, pub.SMOKE['postgres']])

        def load(*args):
            loading.set()
            return native_digest('app', OLD, 'amd64')

        invalid = json.dumps([dict(Os='linux', Architecture='amd64', Config={'Labels': {}})])
        with patch.object(pub.subprocess, 'run', docker), patch.object(pub.verified_oci, 'load', load), \
                patch.object(pub, 'run', return_value=invalid), patch.object(pub, 'print', create=True), \
                ThreadPoolExecutor(max_workers=1) as pool:
            warming = pool.submit(pub.prefetch, plan, 'example/app', root, 'amd64')
            self.assertTrue(started.wait(5))
            with self.assertRaisesRegex(ValueError, 'postgres identity mismatch'):
                pub.prepare(plan, 'example/app', root, 'amd64')
            warming.result()
        self.assertEqual(pulls, [['docker', 'pull', '--platform', 'linux/amd64', 'example/app@' + digest]])
        self.assertFalse((root / 'amd64/tested.json').exists())

    def test_failed_prefetch_retries_only_the_missing_companion(self):
        plan = {'images': {s: dict(digest=native_digest(s, OLD, 'index')) for s in pub.TAGS}}
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        pg, collab = [plan['images'][s]['digest'] for s in ('postgres', 'collaboration')]
        pulls = []

        def docker(args, check, timeout=None):
            self.assertEqual(args[1], 'pull')
            pulls.append(args[-1])
            if timeout and args[-1] == 'example/app@' + pg:
                raise subprocess.TimeoutExpired(args, timeout)

        with patch.object(pub.subprocess, 'run', docker), patch.object(pub, 'print', create=True):
            with self.assertRaises(subprocess.TimeoutExpired):
                pub.prefetch(plan, 'example/app', root, 'amd64')
            for digest in (pg, collab):
                pub.pull_pinned('example/app', digest, root, 'amd64')
            self.assertCountEqual(pulls, ['example/app@' + digest for digest in (pg, collab, pg)])
            pub.pull_pinned('example/app', collab, root, 'arm64')
            pub.pull_pinned('another/app', collab, root, 'amd64')
            self.assertEqual(pulls[3:], ['example/app@' + collab, 'another/app@' + collab])
            with self.assertRaisesRegex(ValueError, 'Invalid pinned'):
                pub.pull_pinned('example/app', 'latest', root, 'amd64')

    def test_parallel_load_waits_for_both_pinned_images_and_checks_identity(self):
        plan = {'images': {service: dict(sha=OLD, version=tag, digest=(
            '' if service == 'app' else native_digest(service, OLD, 'index')))
            for service, tag in pub.TAGS.items()}}
        started = Barrier(3, timeout=5)

        def docker(args, check, timeout=None):
            self.assertTrue(check)
            if args[1] == 'pull':
                started.wait()
            else:
                self.assertEqual(args[1], 'tag')

        def load(*args):
            started.wait()
            return native_digest('app', OLD, 'amd64')

        def inspect(*args):
            service = next(name for name, value in pub.SMOKE.items() if value == args[-1])
            labels = {pub.PREFIX + 'revision': OLD, pub.PREFIX + 'version': pub.TAGS[service]}
            if invalid and service == 'collaboration':
                labels[pub.PREFIX + 'revision'] = NEW
            return json.dumps([dict(Os='linux', Architecture='amd64', Config={'Labels': labels})])

        with patch.object(pub.verified_oci, 'load', load), patch.object(pub.subprocess, 'run', docker), \
                patch.object(pub, 'run', inspect), patch.object(pub, 'print', create=True):
            for invalid in (False, True):
                with tempfile.TemporaryDirectory() as tmp:
                    receipt = Path(tmp) / 'amd64/tested.json'
                    if invalid:
                        with self.assertRaisesRegex(ValueError, 'identity mismatch'):
                            pub.prepare(plan, 'example/app', Path(tmp), 'amd64')
                        self.assertFalse(receipt.exists())
                    else:
                        pub.prepare(plan, 'example/app', Path(tmp), 'amd64')
                        self.assertEqual(json.loads(receipt.read_text())['digests'], {
                            s: item['digest'] or native_digest(s, OLD, 'amd64') for s, item in plan['images'].items()})
