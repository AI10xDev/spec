#!/usr/bin/env python3
"""Offline temporary-repository tests; never invoke SSH, providers or GitHub."""
import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
import uuid
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('task', ROOT / 'backend/src/maintenance-task.py')
assert spec is not None and spec.loader is not None
task = importlib.util.module_from_spec(spec)
spec.loader.exec_module(task)
source_spec = importlib.util.spec_from_file_location('source', ROOT / 'backend/src/maintenance-source.py')
assert source_spec is not None and source_spec.loader is not None
source = importlib.util.module_from_spec(source_spec)
source_spec.loader.exec_module(source)

class TaskTests(unittest.TestCase):
    def git(self, root, *args):
        return subprocess.check_output(['git','-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-C',str(root),*args], stderr=subprocess.DEVNULL).decode().strip()
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.source=Path(self.tmp.name)/'source'
        self.source.mkdir(mode=0o700)
        self.git(self.source,'init','-q')
        (self.source/'a.txt').write_text('base')
        self.git(self.source,'add','a.txt')
        self.git(self.source,'commit','-qm','base')
        self.base=self.git(self.source,'rev-parse','HEAD')
        self.registry=self.source/'.git/spec-harness'
        self.registry.mkdir(mode=0o700)
        home=self.source/'.spec-isolated'
        home.mkdir(mode=0o700)
        self.root=home/str(uuid.uuid4())
        self.root.mkdir(mode=0o700)
        self.git(self.root,'-c','init.templateDir=','init','-q')
        self.git(self.root,'fetch','-q',str(self.source),self.base)
        self.git(self.root,'checkout','-q','--detach',self.base)
        record=self.root/'.spec-isolated-source'
        record.write_bytes(os.fsencode(self.source)+b'\0'+os.fsencode(self.source/'.git')+b'\0'+self.base.encode()+b'\0')
        record.chmod(0o600)
        (self.root/'.spec-runs').mkdir(mode=0o700)
        self.owner=str(uuid.uuid4())
        self.run_id = str(uuid.uuid4())
        task.setup(self.root,{'session':self.owner,'base':self.base},self.run_id)
    def plan(self, content='changed'):
        (self.root/'a.txt').write_text(content)
        return dict(id=str(uuid.uuid4()),run=self.run_id,session=self.owner,batch=str(uuid.uuid4()),generation=1,source_identity='a'*64,spec_revision='b'*64,evidence_sha256='c'*64,artifact=task.inspect(self.root),started=int(time.time())-1,deadline=int(time.time())+100,author_name='Fixture',author_email='fixture@example.invalid')
    def test_two_commits_are_cumulative_and_source_untouched(self):
        first=task.commit(self.root,self.plan())['head']
        p=self.plan('second')
        second=task.commit(self.root,p)['head']
        self.assertNotEqual(first,second)
        self.assertEqual(self.git(self.root,'rev-parse','HEAD^'),first)
        self.assertEqual(self.git(self.source,'rev-parse','HEAD'),self.base)
        self.assertEqual((self.source/'a.txt').read_text(),'base')
        self.assertEqual(self.git(self.root,'remote'), '')
        self.assertEqual(task.inspect(self.root)['files'],[])
    def test_changed_artifact_expiry_and_cancel_block_commit(self):
        p=self.plan()
        (self.root/'a.txt').write_text('not reviewed')
        with self.assertRaises(ValueError):
            task.commit(self.root,p)
        (self.root/'a.txt').write_text('changed')
        p['deadline']=int(time.time())-1
        with self.assertRaises(ValueError):
            task.commit(self.root,p)
        p['deadline']=int(time.time())+100
        run=self.root/'.spec-runs'/('run-'+self.run_id)
        run.mkdir(mode=0o700)
        (run/'cancel').touch()
        with self.assertRaises(ValueError):
            task.commit(self.root,p)
        self.assertEqual(self.git(self.root,'rev-parse','HEAD'),self.base)
    def test_no_empty_commit_and_secret_or_symlink_artifacts(self):
        p=self.plan()
        task.commit(self.root,p)
        p['id']=str(uuid.uuid4())
        p['artifact']=task.inspect(self.root)
        with self.assertRaises(ValueError):
            task.commit(self.root,p)
        (self.root/'secret.txt').write_text('not allowed')
        with self.assertRaises(ValueError):
            task.inspect(self.root)
        (self.root/'secret.txt').unlink()
        (self.root/'link.txt').symlink_to('a.txt')
        with self.assertRaises((ValueError,OSError)):
            task.inspect(self.root)
    def test_crash_before_ref_blocks_replay(self):
        p=self.plan()
        original=task.Git.run
        def fail(cmd,*args,**kwargs):
            if args[0]=='update-ref':
                raise RuntimeError('synthetic crash before ref')
            return original(cmd,*args,**kwargs)
        with patch.object(task.Git,'run',fail), self.assertRaises(RuntimeError):
            task.commit(self.root,p)
        self.assertEqual(self.git(self.root,'rev-parse','HEAD'),self.base)
        with self.assertRaises(ValueError):
            task.commit(self.root,p)
        self.assertTrue((self.root/'.spec-runs'/('commit-'+p['id']+'.json')).exists())
    def test_crash_after_ref_reconciles_on_next_setup_without_duplicate(self):
        p=self.plan()
        original=task.Git.run
        def fail(cmd,*args,**kwargs):
            if args[0]=='read-tree' and not kwargs.get('extra'):
                raise RuntimeError('synthetic crash after ref')
            return original(cmd,*args,**kwargs)
        with patch.object(task.Git,'run',fail), self.assertRaises(RuntimeError):
            task.commit(self.root,p)
        head=self.git(self.root,'rev-parse','HEAD')
        self.assertNotEqual(head,self.base)
        self.assertEqual(task.state(self.root)[0]['head'],head)
        task.setup(self.root,{'session':self.owner,'base':self.base},str(uuid.uuid4()))
        self.assertIsNone(task.state(self.root)[0]['pending'])
        self.assertEqual(task.inspect(self.root)['files'],[])
        with self.assertRaises(ValueError):
            task.commit(self.root,p)
        self.assertEqual(self.git(self.root,'rev-list','--count','HEAD'), '2')
    def test_retained_marker_blocks_legacy_clean_retirement(self):
        request={'session':self.owner,'checkout':self.root.name,'operation':'reserve'}
        source.main(str(self.source),request,lambda _:True)
        request['operation']='retire_clean'
        with self.assertRaises(ValueError):
            source.main(str(self.source),request,lambda _:True)
        self.assertTrue(self.root.exists())
        request['operation']='release'
        source.main(str(self.source),request,lambda _:True)
        self.assertTrue((self.registry/('retained-'+self.root.name)).exists())
    def test_corrupt_pin_and_config_fail_closed(self):
        marker=self.registry/('retained-'+self.root.name)
        marker.write_text('{}')
        with self.assertRaises((ValueError,KeyError)):
            task.inspect(self.root)
        self.git(self.root,'config','core.hooksPath','/not-allowed')
        with self.assertRaises(ValueError):
            task.inspect(self.root)
    def test_pin_limit_preserves_existing_records(self):
        path=self.root/'.spec-runs/task-v1.json'
        s=task.state(self.root)[0]
        s['runs']=[str(uuid.uuid4()) for _ in range(128)]
        task.atomic(path,s)
        before=path.read_bytes()
        with self.assertRaises(ValueError):
            task.setup(self.root,{'session':self.owner,'base':self.base},str(uuid.uuid4()))
        self.assertEqual(path.read_bytes(),before)

if __name__=='__main__':
    os.umask(0o077)
    unittest.main(verbosity=2)
