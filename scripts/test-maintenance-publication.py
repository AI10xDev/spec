#!/usr/bin/env python3
"""Local Git + fake GitHub only. Never authenticates or publishes to a real service."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
import uuid

ROOT = Path(__file__).resolve().parent.parent


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


pub = module('publication', ROOT / 'backend/src/maintenance-publication.py')
lease = module('source_control', ROOT / 'backend/src/maintenance-source.py')
audit = module('audit', ROOT / 'backend/src/maintenance-audit.py')


def git(path, *args, data=None):
    return subprocess.check_output(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-C', str(path), *args], input=data, stderr=subprocess.DEVNULL).decode().strip()


class Fake(pub.Commands):  # type: ignore[name-defined]  # Module loaded by file path above.
    def __init__(self, root, upstream):
        super().__init__(root)
        self.upstream = str(upstream)
        self.issues = []
        self.pushes = 0
        self.wrong_user = False
        self.wrong_repo = False
        self.uncertain = False
        self.uncertain_push = False

    def git(self, *args, **kwargs):
        mapped = [self.upstream if a == 'https://github.com/AI10xDev/fixture.git' else a for a in args]
        if args[0] == 'push':
            self.pushes += 1
        result = super().git(*mapped, **kwargs)
        if args[0] == 'push' and self.uncertain_push:
            raise OSError('push response lost')
        return result

    def api(self, path, data=None):
        if path == 'user':
            return {'login': 'wrong' if self.wrong_user else 'AI10x', 'type': 'User'}
        if path == 'repos/AI10xDev/fixture':
            return {'full_name': 'AI10xDev/wrong' if self.wrong_repo else 'AI10xDev/fixture', 'permissions': {'push': True}, 'archived': False}
        if data is not None:
            value = dict(data, number=len(self.issues) + 1)
            self.issues.append(value)
            if self.uncertain:
                raise OSError('response lost after remote creation')
            return value
        if '/issues?' in path:
            return self.issues
        if '/issues/' in path:
            return self.issues[int(path.rsplit('/', 1)[1]) - 1]
        raise AssertionError(path)


class Publication(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.source = Path(self.tmp.name) / 'source'
        self.source.mkdir()
        git(self.source, 'init', '-q')
        (self.source / 'code.py').write_text('before\n')
        git(self.source, 'add', 'code.py')
        git(self.source, 'commit', '-qm', 'base')
        self.base = git(self.source, 'rev-parse', 'HEAD')
        self.upstream = Path(self.tmp.name) / 'upstream.git'
        self.upstream.mkdir()
        git(self.upstream, 'init', '--bare', '-q')
        git(self.source, 'push', '-q', str(self.upstream), 'HEAD:refs/heads/main')
        parent = self.source / '.spec-isolated'
        parent.mkdir(mode=0o700)
        self.root = parent / str(uuid.uuid4())
        self.root.mkdir(mode=0o700)
        git(self.root, 'init', '-q')
        git(self.root, 'fetch', '-q', str(self.source), 'HEAD')
        git(self.root, 'checkout', '-q', '--detach', 'FETCH_HEAD')
        record = self.root / '.spec-isolated-source'
        record.write_bytes(os.fsencode(self.source) + b'\0' + os.fsencode(self.source / '.git') + b'\0' + self.base.encode() + b'\0')
        record.chmod(0o600)
        (self.root / '.spec-runs').mkdir(mode=0o700)
        self.cmd = Fake(self.root, self.upstream)
        self.owner = {'session':str(uuid.uuid4()), 'checkout':self.root.name}

    def plan(self, action='commit_push'):
        return {'id':str(uuid.uuid4()), 'session_id':self.owner['session'], 'generation':1,
                'source_identity':'a'*64, 'spec_revision':'b'*64, 'evidence_sha256':'c'*64,
                'target':{'repository':'AI10xDev/fixture','branch':'main','login':'AI10x'},
                'action':action, 'artifact':pub.inspect(self.root), 'title':'Reviewed fix', 'body':'Sanitized validation summary'}

    def control(self, op, **changes):
        return lease.main(self.source, dict(self.owner, operation=op, **changes), audit.audit)

    def test_reviewed_patch_scoped_push_and_source_refresh(self):
        (self.root / 'code.py').write_text('after\n')
        (self.root / 'new.py').write_text('new file\n')
        plan = self.plan()
        self.assertEqual(self.cmd.pushes, 0)
        result = pub.publish(self.root, plan, self.cmd)
        self.assertEqual(result['phase'], 'published')
        self.assertEqual(self.cmd.pushes, 1)
        self.assertEqual(git(self.upstream, 'show', 'refs/heads/main:code.py'), 'after')
        self.assertEqual(git(self.upstream, 'show', 'refs/heads/main:new.py'), 'new file')
        self.assertEqual(git(self.source, 'rev-parse', 'HEAD'), self.base)
        self.assertEqual((self.source / 'code.py').read_text(), 'before\n')
        self.assertTrue(pub.reconcile(self.root, plan, self.cmd)['published'])
        self.assertFalse(pub.reconcile(self.root, plan, self.cmd)['source_current'])
        # Explicit fixture-only source update, not an automatic publisher action.
        git(self.source, 'fetch', '-q', str(self.upstream), 'refs/heads/main')
        git(self.source, 'merge', '--ff-only', '-q', 'FETCH_HEAD')
        self.assertTrue(pub.reconcile(self.root, plan, self.cmd)['source_current'])
        with self.assertRaises(ValueError):
            pub.publish(self.root, plan, self.cmd)
        self.assertEqual(self.cmd.pushes, 1)

    def test_artifact_evidence_target_validation_and_empty_commit_refusal(self):
        with self.assertRaises(ValueError):
            pub.publish(self.root, self.plan(), self.cmd)
        (self.root / 'code.py').write_text('changed\n')
        p = self.plan()
        (self.root / 'code.py').write_text('changed again\n')
        with self.assertRaises(ValueError):
            pub.publish(self.root, p, self.cmd)
        p = self.plan()
        self.cmd.wrong_user = True
        with self.assertRaises(ValueError):
            pub.publish(self.root, p, self.cmd)
        self.cmd.wrong_user = False
        self.cmd.wrong_repo = True
        with self.assertRaises(ValueError):
            pub.publish(self.root, p, self.cmd)
        self.assertEqual(self.cmd.pushes, 0)
        for target in [dict(p['target'], branch='main:other'), dict(p['target'], repository='elsewhere/repo'), dict(p['target'], login='other')]:
            with self.assertRaises(ValueError):
                pub.validate_target(target)

    def test_uncertain_issue_is_reconciled_without_duplicate_post(self):
        p = self.plan('issue')
        self.cmd.uncertain = True
        with self.assertRaises(OSError):
            pub.publish(self.root, p, self.cmd)
        self.assertEqual(len(self.cmd.issues), 1)
        self.assertTrue(pub.reconcile(self.root, p, self.cmd)['published'])
        with self.assertRaises(FileExistsError):
            pub.publish(self.root, p, self.cmd)
        self.assertEqual(len(self.cmd.issues), 1)
        altered = dict(p, body='different')
        with self.assertRaises(ValueError):
            pub.reconcile(self.root, altered, self.cmd)

    def test_uncertain_push_and_unsafe_journal_never_replay(self):
        (self.root / 'code.py').write_text('after\n')
        p = self.plan()
        self.cmd.uncertain_push = True
        with self.assertRaises(OSError):
            pub.publish(self.root, p, self.cmd)
        journal = pub.journal(self.root, p)
        self.assertEqual(json.loads(journal.read_text())['phase'], 'committed')
        self.assertTrue(pub.reconcile(self.root, p, self.cmd)['published'])
        with self.assertRaises(ValueError):
            pub.publish(self.root, p, self.cmd)
        self.assertEqual(self.cmd.pushes, 1)
        journal.chmod(0o644)
        with self.assertRaises(ValueError):
            pub.reconcile(self.root, p, self.cmd)

    def test_sensitive_paths_symlinks_and_changed_local_config_block_review(self):
        (self.root / '.env').write_text('private')
        with self.assertRaises(ValueError):
            pub.inspect(self.root)
        (self.root / '.env').unlink()
        (self.root / 'link.py').symlink_to(self.source / 'code.py')
        with self.assertRaises(OSError):
            pub.inspect(self.root)
        (self.root / 'link.py').unlink()
        git(self.root, 'config', 'filter.bad.clean', 'false')
        with self.assertRaises(ValueError):
            pub.inspect(self.root)

    def test_remote_branch_advance_is_not_rebased_or_force_pushed(self):
        (self.root / 'code.py').write_text('after\n')
        p = self.plan()
        tree = git(self.upstream, 'rev-parse', self.base + '^{tree}')
        other = git(self.upstream, 'commit-tree', tree, '-p', self.base, data=b'external\n')
        git(self.upstream, 'update-ref', 'refs/heads/main', other)
        with self.assertRaises(ValueError):
            pub.publish(self.root, p, self.cmd)
        self.assertEqual(self.cmd.pushes, 0)
        self.assertFalse(pub.journal(self.root, p).exists())

    def test_cross_backend_owner_exclusion_and_clean_only_retirement(self):
        self.assertTrue(self.control('reserve')['reserved'])
        with self.assertRaises(ValueError):
            self.control('reserve', session=str(uuid.uuid4()))
        (self.root / 'code.py').write_text('task patch\n')
        with self.assertRaises(ValueError):
            self.control('retire_clean')
        self.assertTrue(self.root.exists())
        (self.root / 'code.py').write_text('before\n')
        (self.source / 'unrelated.txt').write_text('preserve')
        self.assertTrue(self.control('retire_clean')['released'])
        self.assertFalse(self.root.exists())
        self.assertEqual((self.source / 'unrelated.txt').read_text(), 'preserve')

    def test_unsubmitted_recovery_requires_absent_checkout_and_no_unresolved_child(self):
        self.control('reserve')
        with self.assertRaises(ValueError):
            self.control('recover_unsubmitted')
        registry = self.source / '.git/spec-harness'
        child = registry / ('run-' + str(uuid.uuid4()))
        child.write_bytes(b'/not-a-proven-child\0isolated\0')
        child.chmod(0o600)
        with self.assertRaises(FileNotFoundError):
            self.control('release')
        child.unlink()
        self.assertTrue(self.control('release')['released'])
        new = str(uuid.uuid4())
        self.owner['checkout'] = new
        self.control('reserve')
        self.assertTrue(self.control('recover_unsubmitted')['released'])


if __name__ == '__main__':
    unittest.main()
