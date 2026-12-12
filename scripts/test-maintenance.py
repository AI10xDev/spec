#!/usr/bin/env python3
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

ROOT = Path(__file__).resolve().parent.parent


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


dispatcher = module('dispatcher', ROOT / 'scripts/maintenance-dispatch.py')
audit = module('audit', ROOT / 'backend/src/maintenance-audit.py')


class Maintenance(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config = self.root / 'config.json'

    def write_config(self, url):
        self.config.write_text(json.dumps({'backend_url': url, 'token': 'fixture-token'}))
        self.config.chmod(0o600)

    def test_config_private_and_no_redirect_or_plaintext_remote(self):
        self.write_config('http://127.0.0.1:3000')
        self.assertEqual(dispatcher.config(self.config)[0], 'http://127.0.0.1:3000/api/maintenance/tick')
        for url in ['http://example.invalid', 'https://user:password@example.invalid', 'https://example.invalid/?token=fixture', 'https://example.invalid/path']:
            self.write_config(url)
            with self.assertRaises(ValueError):
                dispatcher.config(self.config)
        self.write_config('https://example.invalid')
        self.config.chmod(0o644)
        with self.assertRaises(ValueError):
            dispatcher.config(self.config)
        self.config.unlink()
        self.config.symlink_to(self.root / 'absent')
        with self.assertRaises(OSError):
            dispatcher.config(self.config)

    def test_dispatch_uses_authenticated_backend_only_and_does_not_log_findings(self):
        calls = []

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                calls.append((self.path, self.headers.get('Authorization'), self.rfile.read(2)))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"session":{"report":"PRIVATE FINDING"}}')

            def log_message(self, *args):
                pass

        server = HTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.write_config('http://127.0.0.1:' + str(server.server_port))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            dispatcher.dispatch(self.config)
        self.assertEqual(calls, [('/api/maintenance/tick', 'Bearer fixture-token', b'{}')])
        self.assertNotIn('PRIVATE', output.getvalue())
        self.assertNotIn('fixture-token', output.getvalue())

    def test_redirect_cannot_forward_authorization(self):
        with self.assertRaises(ValueError):
            dispatcher.NoRedirect().redirect_request(None, None, 302, '', {}, 'https://example.invalid')

    def git(self, path, *args):
        return subprocess.check_output(['git', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-C', str(path), *args], stderr=subprocess.DEVNULL).strip()

    def checkout(self):
        source = self.root / 'source'
        source.mkdir()
        self.git(source, 'init', '-q')
        (source / 'source.txt').write_text('original\n')
        self.git(source, 'add', 'source.txt')
        self.git(source, 'commit', '-qm', 'base')
        isolated = source / '.spec-isolated' / 'fixture'
        isolated.mkdir(parents=True)
        self.git(isolated, 'init', '-q')
        self.git(isolated, 'fetch', '-q', str(source), 'HEAD')
        self.git(isolated, 'checkout', '-q', '--detach', 'FETCH_HEAD')
        record = isolated / '.spec-isolated-source'
        record.write_bytes(os.fsencode(source) + b'\0' + self.git(source, 'rev-parse', '--absolute-git-dir') + b'\0' + self.git(source, 'rev-parse', 'HEAD') + b'\0')
        record.chmod(0o600)
        return source, isolated

    def test_audit_rejects_dirty_untracked_committed_and_advanced_source(self):
        source, isolated = self.checkout()
        self.assertTrue(audit.audit(isolated))
        (isolated / 'new.txt').write_text('new')
        self.assertFalse(audit.audit(isolated))
        (isolated / 'new.txt').unlink()
        (isolated / 'source.txt').write_text('changed')
        self.assertFalse(audit.audit(isolated))
        self.git(isolated, 'add', 'source.txt')
        self.git(isolated, 'commit', '-qm', 'unreviewed')
        self.assertFalse(audit.audit(isolated))
        (source / 'source.txt').write_text('advanced')
        self.git(source, 'add', 'source.txt')
        self.git(source, 'commit', '-qm', 'external')
        self.assertFalse(audit.audit(isolated))

    def test_unsafe_checkout_binding_fails_closed(self):
        _, isolated = self.checkout()
        binding = isolated / '.spec-isolated-source'
        binding.chmod(0o644)
        with self.assertRaises(ValueError):
            audit.audit(isolated)
        binding.unlink()
        binding.symlink_to(isolated / 'source.txt')
        with self.assertRaises(OSError):
            audit.audit(isolated)

    def test_inert_templates_have_one_dispatch_path(self):
        unit = (ROOT / 'scripts/spec-maintenance-dispatch.service.in').read_text()
        cron = (ROOT / 'scripts/spec-maintenance.cron.in').read_text()
        self.assertIn('Type=oneshot', unit)
        self.assertIn('RemainAfterExit=no', unit)
        self.assertIn('@DISPATCHER@', unit)
        lines = [x for x in cron.splitlines() if x and not x.startswith('#')]
        self.assertEqual(lines, ['* * * * * /usr/bin/systemctl --user start --no-block spec-maintenance-dispatch.service'])
        self.assertNotIn('spec build', unit + cron)


if __name__ == '__main__':
    unittest.main()
