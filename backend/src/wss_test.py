"""Real TLS bridge + Rust API acceptance tests. Fake staged runner; no model/SSH calls.
Run after cargo build: .venv/bin/python -m unittest discover -s backend/src -p wss_test.py -v
"""
import asyncio
from datetime import datetime, timedelta, timezone
import importlib.util
import ipaddress
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
import uuid
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import NameOID
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed, InvalidStatus

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("bridge", HERE / "wss-bridge.py")
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def certificate(root):
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(datetime.now(timezone.utc) - timedelta(minutes=1))
            .not_valid_after(datetime.now(timezone.utc) + timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost"), x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), critical=False)
            .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True).sign(key, hashes.SHA256()))
    (root / "cert.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (root / "key.pem").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))


class BridgeValidation(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.bridge = bridge.Bridge(self.root, "t" * 48)

    def tearDown(self):
        self.bridge.close()
        self.temp.cleanup()

    def request(self, **extra):
        return {"op": "start", "workspace": str(self.root), "performance": False, "upload": 1,
                "id": str(uuid.uuid4()), "name": "a.md", "bytes": 1, "mode": "build", "session": "",
                "config_bytes": 0, "profile_bytes": 0, "stage": "builder", "handoff_bytes": 0, **extra}

    def test_immutable_durable_reservation_and_unknown_restart(self):
        request = self.request()
        self.assertTrue(self.bridge.reserve(request, b"x"))
        self.assertFalse(self.bridge.reserve(request, b"x"))
        with self.assertRaises(ValueError): self.bridge.reserve(request, b"y")
        self.bridge.close()
        self.bridge = bridge.Bridge(self.root, "t" * 48)
        self.assertFalse(self.bridge.reserve(request, b"x"))
        self.assertEqual(list((self.root / ".spec-wss").iterdir())[0].stat().st_mode & 0o777, 0o600)

    def test_untrusted_scripts_paths_stages_and_capabilities_rejected(self):
        for change in ({"script": "touch BAD"}, {"workspace": "/tmp"}, {"id": "../a"}, {"name": "../a"},
                       {"stage": "integrator"}, {"profile_bytes": 1}, {"performance": True}, {"upload": 0},
                       {"session": "ses_x"}, {"mode": "shell"}):
            with self.subTest(change=change), self.assertRaises((ValueError, TypeError)):
                self.bridge.command(self.request(**change), b"x")
        request = self.request(mode="optimize", stage="", config_bytes=1, upload=2)
        with self.assertRaises(ValueError): self.bridge.command(request, b"xx")
        for op in ("computeruse", "shell"):
            with self.assertRaises(ValueError): self.bridge.command({"op": op, "workspace": str(self.root), "performance": False, "upload": 2}, b"{}")

    def test_unsafe_ledger_and_credentials_rejected(self):
        request = self.request()
        target = self.root / ".spec-wss" / ("spec-" + request["id"] + ".json")
        target.symlink_to(self.root / "elsewhere")
        with self.assertRaises(OSError): self.bridge.reserve(request, b"x")
        token = self.root / "token"
        token.write_text("t" * 48)
        token.chmod(0o644)
        with self.assertRaises(ValueError): bridge.client.credential(token)
        token.chmod(0o600)
        self.assertEqual(bridge.client.credential(token), "t" * 48)


class EndToEnd(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        binary = HERE.parent / "target/debug/spec"
        if not binary.is_file(): self.skipTest("cargo build required for real backend acceptance")
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.vm = self.root / "vm"
        self.local = self.root / "editor"
        self.vm.mkdir(mode=0o700)
        self.local.mkdir(mode=0o700)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        certificate(self.root)
        self.secret = "fixture-only-" + uuid.uuid4().hex
        token = self.root / "token"
        token.write_text(self.secret)
        token.chmod(0o600)
        sentinel = self.bin / "ssh"
        sentinel.write_text('#!/bin/sh\nprintf called >> "$HOME/ssh-called"\nexit 99\n')
        sentinel.chmod(0o700)
        runner = self.root / "runner"
        runner.write_text('''#!/bin/bash
set -eu
if [[ ${1:-} == --workflow-version ]]; then printf 'spec-workflow-v1\\n'; exit; fi
printf '%s\\n' "$SPEC_BUILD_STAGE" >> "$HOME/launches"
printf 'ses_fixture\\n' > "$SPEC_BUILD_SESSION_FILE"
printf 'streaming stdout €\\n'
printf 'streaming stderr\\n' >&2
while [[ -f "$HOME/wait" ]]; do sleep .05; done
python3 - "$SPEC_BUILD_RESULT_FILE" "$SPEC_BUILD_STAGE" <<'PY'
import json, sys
with open(sys.argv[1], 'w') as f: json.dump({'version':1,'stage':sys.argv[2],'report':'Validated fixture report'},f)
PY
''')
        runner.chmod(0o700)
        (self.root / ".bash_aliases").write_text(f'export SPEC_WORKFLOW_RUNNER="{runner}"\n')
        self.env = {"PATH": str(self.bin) + ":" + os.environ["PATH"], "HOME": str(self.root),
                    "SPEC_WORKSPACE": str(self.local), "SPEC_PORT": str(port()),
                    "SPEC_UI_DIR": str(HERE.parents[1] / "frontend/dist"),
                    "SPEC_WSS_PYTHON": sys.executable, "SPEC_WSS_TOKEN_FILE": str(token),
                    "SPEC_WSS_WORKSPACE": str(self.vm), "SPEC_WSS_CA_FILE": str(self.root / "cert.pem"),
                    "SPEC_SSH_BINARY": str(sentinel), "SPEC_SSH_TARGET": "sentinel@host", "SPEC_SSH_WORKSPACE": str(self.vm)}
        self.bridge_port = port()
        self.env["SPEC_WSS_URL"] = f"wss://127.0.0.1:{self.bridge_port}/bridge"
        self.context = ssl.create_default_context(cafile=str(self.root / "cert.pem"))
        self.processes = []
        await self.start_bridge()
        self.binary = binary
        await self.start_backend()

    async def start_bridge(self):
        self.bridge = await asyncio.create_subprocess_exec(sys.executable, str(HERE / "wss-bridge.py"),
            "--workspace", str(self.vm), "--token-file", str(self.root / "token"), "--cert", str(self.root / "cert.pem"),
            "--key", str(self.root / "key.pem"), "--port", str(self.bridge_port), "--authority", f"127.0.0.1:{self.bridge_port}",
            env=self.env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        self.processes.append(self.bridge)
        self.assertIn(b"listening", await asyncio.wait_for(self.bridge.stdout.readline(), 10))

    async def start_backend(self):
        self.backend = await asyncio.create_subprocess_exec(str(self.binary), env=self.env,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        self.processes.append(self.backend)
        first = await asyncio.wait_for(self.backend.stdout.readline(), 10)
        self.assertIn(b"#token=", first, first)
        self.access = first.decode().strip().split("#token=")[1]
        self.origin = "http://127.0.0.1:" + self.env["SPEC_PORT"]

    async def asyncTearDown(self):
        (self.root / "wait").unlink(missing_ok=True)
        for process in reversed(self.processes):
            if process.returncode is None:
                process.terminate()
                try: await asyncio.wait_for(process.communicate(), 12)
                except TimeoutError:
                    process.kill()
                    await process.communicate()
        self.assertFalse((self.root / "ssh-called").exists(), "WSS executed SSH sentinel")
        self.temp.cleanup()

    async def api(self, path, body=None, method=None, origin=None):
        def request():
            req = urllib.request.Request(self.origin + "/api" + path, data=None if body is None else json.dumps(body).encode(),
                headers={"Authorization": "Bearer " + self.access, "Content-Type": "application/json", "Origin": origin or self.origin},
                method=method or ("GET" if body is None else "POST"))
            try:
                with urllib.request.urlopen(req, timeout=20) as response: return response.status, json.load(response)
            except urllib.error.HTTPError as error: return error.code, json.load(error)
        return await asyncio.to_thread(request)

    async def start(self):
        code, doc = await self.api("/files/a.md", {"content": "Fixture spec", "revision": None}, "PUT")
        self.assertEqual(code, 200, doc)
        code, job = await self.api("/runs", {"name": "a.md", "revision": doc["revision"]})
        self.assertEqual(code, 200, job)
        return job["id"]

    async def finished(self, id):
        async with asyncio.timeout(25):
            while True:
                code, result = await self.api("/runs/" + id)
                self.assertEqual(code, 200, result)
                if not result["recoverable"]: return result
                await asyncio.sleep(.15)

    async def rpc(self, request, payload=b"", token=None):
        async with connect(self.env["SPEC_WSS_URL"], ssl=self.context, proxy=None, compression=None) as ws:
            await ws.send(json.dumps({"version": 1, "token": token or self.secret}))
            self.assertEqual(await ws.recv(), '{"authenticated":true}')
            await ws.send(json.dumps({"workspace": str(self.vm), "performance": False, "upload": len(payload), **request}))
            await ws.send(payload)
            output = b""
            async for message in ws:
                if isinstance(message, str): return json.loads(message)["exit"], output
                output += message[1:]

    async def test_tls_auth_origin_and_no_arbitrary_rpc(self):
        with self.assertRaises((ssl.SSLError, OSError)):
            async with connect(self.env["SPEC_WSS_URL"], proxy=None): pass
        with self.assertRaises((ssl.SSLError, OSError)):
            async with connect(self.env["SPEC_WSS_URL"], ssl=self.context, server_hostname="wrong.invalid", proxy=None): pass
        server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_context.load_cert_chain(self.root / "cert.pem", self.root / "key.pem")
        def redirect(connection, request):
            response = connection.respond(302, "Redirect")
            response.headers["Location"] = self.env["SPEC_WSS_URL"]
            return response
        async def unused(socket):
            self.fail("redirect must not upgrade")
        async with serve(unused, "127.0.0.1", 0, ssl=server_context, process_request=redirect) as redirected:
            address = redirected.sockets[0].getsockname()[1]
            with self.assertRaises(InvalidStatus):
                async with bridge.client.NoRedirect(f"wss://127.0.0.1:{address}/bridge", ssl=self.context, proxy=None): pass
        with self.assertRaises(InvalidStatus):
            async with connect(self.env["SPEC_WSS_URL"], ssl=self.context, proxy=None, origin="https://evil.example"): pass
        with self.assertRaises(ConnectionClosed): await self.rpc({"op": "capabilities"}, token="wrong-token")
        code, out = await self.rpc({"op": "capabilities"})
        self.assertEqual(code, 0)
        self.assertIn(b'"start"', out)
        code, _ = await self.rpc({"op": "shell", "command": "touch BAD"})
        self.assertEqual(code, 125)
        self.assertFalse((self.vm / "BAD").exists())
        code, _ = await self.rpc({"op": "repository", "workspace": "/wrong"})
        self.assertEqual(code, 125)

    async def test_auxiliary_reads_and_browser_first_frame_limits(self):
        code, output = await self.rpc({"op": "repository"})
        self.assertEqual(code, 0, output)
        self.assertIn(b"SPEC-REPOSITORY-1", output)
        code, output = await self.rpc({"op": "search"}, json.dumps({"query": "no-such-project", "profile": None, "provider_script": "untrusted-source"}).encode())
        self.assertEqual(code, 0, output)
        self.assertEqual(json.loads(output)["projects"], [])
        code, _ = await self.rpc({"op": "computeruse"}, b'{}')
        self.assertEqual(code, 125)
        ws_url = self.origin.replace("http:", "ws:") + "/api/events"
        async with connect(ws_url, origin=self.origin, proxy=None) as ws:
            with self.assertRaises(TimeoutError):
                await asyncio.wait_for(ws.recv(), .1)
            await ws.send(json.dumps({"ticket": "invalid"}))
            with self.assertRaises(ConnectionClosed): await ws.recv()
        async with connect(ws_url, origin=self.origin, proxy=None) as ws:
            await ws.send("x" * 2048)
            with self.assertRaises(ConnectionClosed): await ws.recv()
        with self.assertRaises(InvalidStatus):
            async with connect(ws_url, origin="http://wrong-origin.invalid", proxy=None): pass

    async def test_unconfigured_wss_never_falls_back_and_local_disables_both(self):
        self.backend.terminate()
        await self.backend.wait()
        del self.env["SPEC_WSS_URL"]
        await self.start_backend()
        code, config = await self.api("/config")
        self.assertTrue(config["execution"])  # Old SSH records can still be recovered.
        self.assertFalse(config["newExecution"])
        code, doc = await self.api("/files/a.md", {"content": "Do not execute", "revision": None}, "PUT")
        code, result = await self.api("/runs", {"name": "a.md", "revision": doc["revision"]})
        self.assertEqual(code, 400)
        self.assertIn("no automatic fallback", result["error"])
        self.assertFalse((self.root / "launches").exists())
        self.backend.terminate()
        await self.backend.wait()
        self.env["SPEC_EXECUTION_DISABLED"] = "1"
        await self.start_backend()
        code, config = await self.api("/config")
        self.assertFalse(config["execution"])
        self.assertFalse(config["newExecution"])

    async def test_real_stream_feedback_approval_default_switch_and_restart(self):
        code, settings = await self.api("/settings/execution")
        self.assertEqual(settings["selected"], "wss")
        (self.root / "wait").touch()
        id = await self.start()
        code, ticket = await self.api("/events/ticket", {"id": id})
        self.assertEqual(code, 200, ticket)
        ws_url = self.origin.replace("http:", "ws:") + "/api/events"
        async with connect(ws_url, origin=self.origin, proxy=None) as ws:
            await ws.send(json.dumps({"ticket": ticket["ticket"]}))
            async with asyncio.timeout(15):
                while True:
                    message = json.loads(await ws.recv())
                    output = message["snapshot"].get("run", {}).get("output", "")
                    if "streaming stderr" in output: break
            self.assertIn("streaming stdout €", output)
            self.assertEqual(message["snapshot"]["transport"], "wss")
        # Ticket cannot be replayed, and disconnect did not cancel execution.
        async with connect(ws_url, origin=self.origin, proxy=None) as ws:
            await ws.send(json.dumps({"ticket": ticket["ticket"]}))
            with self.assertRaises(ConnectionClosed): await ws.recv()
        code, _ = await self.api("/events/ticket", {"id": id}, origin="http://evil.example")
        self.assertEqual(code, 403)
        code, _ = await self.api("/runs/" + id + "/approve", {})
        self.assertEqual(code, 409)
        (self.root / "wait").unlink()
        result = await self.finished(id)
        self.assertEqual(result["status"], "completed", result)
        self.assertTrue(result["approvable"])
        self.assertEqual(result["report"], "Validated fixture report")
        # Preference changes do not redirect this run or its approval/feedback.
        code, _ = await self.api("/settings/execution", {"selected": "ssh"}, "PUT")
        self.assertEqual(code, 200)
        self.backend.terminate(); await self.backend.wait()
        await self.start_backend()
        code, settings = await self.api("/settings/execution")
        self.assertEqual(settings["selected"], "ssh")
        code, next = await self.api("/runs/" + id + "/continue", {"message": "Revise, not approval"})
        self.assertEqual(code, 200, next)
        result = await self.finished(next["id"])
        self.assertEqual(result["stage"], "builder")
        code, integrated = await self.api("/runs/" + next["id"] + "/approve", {})
        self.assertEqual(code, 200, integrated)
        result = await self.finished(integrated["id"])
        self.assertEqual(result["stage"], "integrator")
        code, _ = await self.api("/runs/" + next["id"] + "/approve", {})
        self.assertEqual(code, 409)
        self.assertEqual((self.root / "launches").read_text().splitlines(), ["builder", "builder", "integrator"])
        code, retained = await self.api("/files/a.md/retained-runs")
        self.assertEqual(code, 200, retained)
        code, _ = await self.api("/files/a.md/retained-runs/" + id + "/log")
        self.assertEqual(code, 200)

    async def test_bridge_restart_backend_restart_cancel_and_missing_retained(self):
        (self.root / "wait").touch()
        id = await self.start()
        async with asyncio.timeout(15):
            while not (self.root / "launches").exists(): await asyncio.sleep(.05)
        self.bridge.kill(); await self.bridge.wait()
        self.backend.kill(); await self.backend.wait()
        await self.start_bridge()
        await self.start_backend()
        code, run = await self.api("/runs/" + id)
        self.assertEqual(code, 200, run)
        self.assertTrue(run["recoverable"])
        code, _ = await self.api("/runs/" + id + "/cancel", {})
        self.assertEqual(code, 200)
        result = await self.finished(id)
        self.assertEqual(result["status"], "cancelled", result)
        self.assertEqual((self.root / "launches").read_text().splitlines(), ["builder"])
        shutil.rmtree(self.vm / ".spec-runs" / ("run-" + id))
        code, result = await self.api("/files/a.md/run/log")
        self.assertEqual(code, 200)
        self.assertTrue(result["status"].startswith("unavailable"), result)
        self.assertIn("streaming", result["output"])
        self.assertEqual((self.root / "launches").read_text().splitlines(), ["builder"])

    async def test_deduplicated_launch_unknown_ack_and_no_reexecution(self):
        request = {"op": "start", "id": str(uuid.uuid4()), "name": "a.md", "bytes": 1, "mode": "build", "session": "",
                   "config_bytes": 0, "profile_bytes": 0, "stage": "builder", "handoff_bytes": 0}
        code, output = await self.rpc(request, b"x")
        self.assertEqual(code, 0, output)
        code, _ = await self.rpc(request, b"x")
        self.assertEqual(code, 125)
        code, _ = await self.rpc(request, b"y")
        self.assertEqual(code, 125)
        self.assertEqual((self.root / "launches").read_text().splitlines(), ["builder"])

    async def test_early_cancel_byte_is_not_swallowed_by_upload_buffering(self):
        (self.root / "wait").touch()
        request = {"op": "start", "workspace": str(self.vm), "performance": False, "upload": 1,
                   "id": str(uuid.uuid4()), "name": "a.md", "bytes": 1, "mode": "build", "session": "",
                   "config_bytes": 0, "profile_bytes": 0, "stage": "builder", "handoff_bytes": 0}
        process = await asyncio.create_subprocess_exec(sys.executable, str(HERE / "wss-client.py"), json.dumps(request),
            env={**self.env, "SPEC_BRIDGE_URL": self.env["SPEC_WSS_URL"], "SPEC_BRIDGE_TOKEN_FILE": str(self.root / "token")},
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        self.processes.append(process)
        out, err = await asyncio.wait_for(process.communicate(b"xC"), 15)
        self.assertEqual(process.returncode, 130, (out, err))
        code, snapshot = await self.rpc({"op": "snapshot", "id": request["id"], "name": "a.md", "cancel": False})
        self.assertEqual(code, 0)
        self.assertTrue(snapshot.startswith(b"SPEC-RUN-1 130 "), snapshot)
