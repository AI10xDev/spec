"""Authenticated VM execution bridge; deploy beside this revision's fixed helpers.

The service owns one configured workspace. It does not accept shell commands,
helper source, workspace paths, URLs, or executable paths from clients.
"""
import argparse
import asyncio
import hashlib
import hmac
import importlib.util
import json
import os
from pathlib import Path
import re
import signal
import ssl
import stat
import sys
from websockets.asyncio.server import serve

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("client", HERE / "wss-client.py")
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)
MAX_UPLOAD = 3 * 1024 * 1024


def source(name):
    return (HERE / name).read_text()


def private_directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    info = os.fstat(fd)
    if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
        os.close(fd)
        raise ValueError("unsafe storage")
    return fd


class Bridge:
    def __init__(self, workspace, token, computeruse_file=None):
        self.workspace = str(Path(workspace).resolve(strict=True))
        workspace_info = os.stat(self.workspace)
        if workspace_info.st_uid != os.getuid() or workspace_info.st_mode & 0o022:
            raise ValueError("workspace must be owned and not group/other writable")
        for parent in Path(self.workspace).parents:
            info = parent.stat()
            sticky = info.st_uid == 0 and info.st_mode & stat.S_ISVTX
            if info.st_uid not in (0, os.getuid()) or (info.st_mode & 0o022 and not sticky):
                raise ValueError("unsafe workspace ancestor")
        self.token = token
        self.computeruse_file = computeruse_file
        self.ledger = private_directory(Path(self.workspace) / ".spec-wss")
        self.slots = asyncio.Semaphore(16)
        self.connections = asyncio.Semaphore(32)
        self.tasks = set()

    def close(self):
        os.close(self.ledger)

    def reserve(self, request, payload):
        """Durable immutable reservation before spawn. Unknown is never retried."""
        key = ("performance-" if request["performance"] else "spec-") + request["id"] + ".json"
        digest = hashlib.sha256(json.dumps(request, sort_keys=True).encode() + b"\0" + payload).hexdigest().encode()
        try:
            fd = os.open(key, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=self.ledger)
        except FileExistsError:
            fd = os.open(key, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=self.ledger)
            with os.fdopen(fd, "rb") as file:
                info = os.fstat(file.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
                    raise ValueError("unsafe reservation")
                if file.read(65) != digest:
                    raise ValueError("conflicting operation ID")
            return False
        with os.fdopen(fd, "wb") as file:
            file.write(digest)
            file.flush()
            os.fsync(file.fileno())
        os.fsync(self.ledger)
        return True

    def command(self, r, payload):
        op = r.get("op")
        common = {"op", "performance", "upload", "workspace"}
        fields = {
            "start": {"bytes", "id", "name", "mode", "session", "config_bytes", "profile_bytes", "stage", "handoff_bytes"},
            "snapshot": {"id", "name", "cancel"}, "result": {"id", "name"},
            "session": {"id", "name"}, "retained": {"id", "name", "full"},
            "repository": set(), "search": set(), "computeruse": set(), "capabilities": set(),
        }
        if op not in fields or set(r) != common | fields[op] or type(r["performance"]) is not bool or type(r["upload"]) is not int or r["upload"] != len(payload):
            raise ValueError("invalid request")
        if r["workspace"] != self.workspace:
            raise ValueError("workspace mismatch")
        performance = r["performance"]
        if "id" in r and not (op == "retained" and r["id"] == "") and not re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", r["id"]):
            raise ValueError("invalid ID")
        if "name" in r and (not isinstance(r["name"], str) or not 1 <= len(r["name"].encode()) <= 180 or r["name"].startswith(".") or r["name"].strip() != r["name"] or any(c in r["name"] for c in "/\\:") or not r["name"].isprintable()):
            raise ValueError("invalid name")
        if op not in {"start", "search", "computeruse"} and payload:
            raise ValueError("unexpected payload")
        if performance and op not in {"start", "snapshot", "session", "capabilities"}:
            raise ValueError("unsupported capability")
        def bash(script, *args):
            return ["bash", "--noprofile", "--norc", "-c", script, "--", *map(str, args)]
        def scoped(name):
            text = source(name)
            return text.replace(".spec-runs", ".performance-runs") if performance else text
        if op == "start":
            for key, maximum in [("bytes", 1048576), ("config_bytes", 1048576), ("profile_bytes", 65536), ("handoff_bytes", 738304)]:
                if type(r[key]) is not int or not 0 <= r[key] <= maximum:
                    raise ValueError("invalid size")
            if sum(r[key] for key in ("bytes", "config_bytes", "profile_bytes", "handoff_bytes")) != len(payload):
                raise ValueError("incomplete upload")
            mode = r["mode"]
            if mode not in {"build", "continue", "repository-save", "optimize", "performance"} or performance != (mode == "performance"):
                raise ValueError("invalid mode")
            if mode in {"build", "continue"}:
                if r["stage"] not in {"builder", "integrator"} or (r["stage"] == "integrator") != (r["handoff_bytes"] > 0) or r["profile_bytes"] or r["bytes"] > 120 * 1024:
                    raise ValueError("invalid workflow")
            elif r["stage"] or r["handoff_bytes"]:
                raise ValueError("invalid workflow")
            if mode == "continue":
                if not re.fullmatch("ses_[A-Za-z0-9]{1,123}", r["session"]):
                    raise ValueError("invalid session")
            elif r["session"]:
                raise ValueError("unexpected session")
            if mode in {"optimize", "performance"}:
                # These legacy uploads are executable. Accept ONLY this installed
                # revision, never arbitrary code from an authenticated caller.
                snapshot = payload[:r["bytes"]].decode()
                trusted = [source("optimize.py"), source("performance-session.py")]
                support = json.dumps(source("optimize.py"), ensure_ascii=False, separators=(",", ":"))
                trusted.append("import sys, types\noptimize = types.ModuleType('optimize')\noptimize.__file__ = __file__\nsys.modules['optimize'] = optimize\nexec(" + support + ", optimize.__dict__)\n" + source("performance.py"))
                if snapshot not in trusted or (mode == "performance" and snapshot != trusted[1]):
                    raise ValueError("untrusted executable upload")
            alias = source("remote-alias.bash")
            if performance:
                alias = alias.replace("performance-request.json", "performance-launch.json")
            return bash(source("remote-build.bash"), self.workspace, r["bytes"], alias,
                        source("remote-supervisor.bash"), r["id"], r["name"], mode,
                        source("remote-repository.bash"), r["session"], r["config_bytes"],
                        r["profile_bytes"], source("remote-provider.bash"), r["stage"], r["handoff_bytes"]), payload
        if op == "snapshot":
            if type(r["cancel"]) is not bool:
                raise ValueError("invalid cancel")
            return bash(scoped("remote-recover.bash"), self.workspace, r["id"], "cancel" if r["cancel"] else "snapshot", r["name"]), payload
        if op == "session":
            return bash(scoped("remote-session.bash"), self.workspace, r["id"], r["name"]), payload
        if op == "repository":
            return bash(source("remote-repository.bash"), self.workspace), payload
        if op == "result":
            return ["python3", "-I", "-B", str(HERE / "remote-result.py"), self.workspace, r["id"], r["name"]], payload
        if op == "retained":
            if type(r["full"]) is not bool:
                raise ValueError("invalid full")
            return ["python3", "-I", "-B", str(HERE / "remote-retained.py"), self.workspace, r["name"], r["id"], "full" if r["full"] else "tail"], payload
        if op == "search":
            data = json.loads(payload)
            if set(data) != {"query", "profile", "provider_script"}:
                raise ValueError("invalid search")
            data["provider_script"] = source("remote-provider.bash")
            return ["python3", "-I", "-B", str(HERE / "project-search.py"), self.workspace], json.dumps(data).encode()
        if op == "computeruse":
            if not self.computeruse_file:
                raise ValueError("computeruse disabled")
            data = json.loads(payload)
            if data.get("path") != self.computeruse_file:
                raise ValueError("computeruse path mismatch")
            return ["python3", "-I", "-B", str(HERE / "computeruse-file.py")], payload
        return None, payload

    async def execute(self, socket, request, payload):
        async with self.slots:
            try:
                argv, payload = self.command(request, payload)
                if argv is None:
                    await socket.send(b'O' + json.dumps({"version": 1, "operations": ["start", "snapshot", "result", "session", "retained", "repository", "search"], "computeruse": bool(self.computeruse_file)}).encode())
                    await socket.send('{"exit":0}')
                    return
                if request["op"] == "start" and not self.reserve(request, payload):
                    await socket.send(b'EOperation already reserved; recover this run ID. It will not be relaunched.\n')
                    await socket.send('{"exit":125}')
                    return
                environment = {k: v for k, v in os.environ.items() if not k.startswith(("SPEC_WSS_", "SPEC_BRIDGE_"))}
                process = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                    start_new_session=True, env=environment, cwd=self.workspace)
                connected = True
                async def send(message):
                    nonlocal connected
                    if connected:
                        try:
                            await asyncio.wait_for(socket.send(message), 2)
                        except Exception:
                            connected = False
                            await socket.close()
                async def drain(pipe, channel):
                    while chunk := await pipe.read(16384):
                        await send(channel + chunk)
                async def upload():
                    try:
                        process.stdin.write(payload)
                        await process.stdin.drain()
                        if request["op"] == "start":
                            # Disconnect detaches; never infer cancellation from EOF.
                            try:
                                if await socket.recv() == '{"cancel":true}':
                                    process.stdin.write(b"C")
                                    await process.stdin.drain()
                                    # Keep attachment control open after Stop so its
                                    # authoritative status can arrive before EOF.
                                    await process.wait()
                            except Exception:
                                pass
                    except (BrokenPipeError, ConnectionResetError):
                        pass
                    finally:
                        process.stdin.close()
                control = asyncio.create_task(upload())
                try:
                    timeout = None if request["op"] == "start" else 50
                    async with asyncio.timeout(timeout):
                        await asyncio.gather(drain(process.stdout, b'O'), drain(process.stderr, b'E'), process.wait())
                    await send(json.dumps({"exit": max(0, process.returncode) if process.returncode >= 0 else 125}))
                finally:
                    control.cancel()
                    if process.returncode is None:
                        os.killpg(process.pid, signal.SIGKILL)
                        await process.wait()
            except Exception:
                try:
                    await socket.send(b'EBridge rejected or could not complete operation; inspect service configuration and recover saved state.\n')
                    await socket.send('{"exit":125}')
                except Exception:
                    pass

    async def handler(self, socket):
        if self.connections.locked():
            await socket.close(1013, "Busy")
            return
        await self.connections.acquire()
        try:
            auth = json.loads(await asyncio.wait_for(socket.recv(), 5))
            if set(auth) != {"token", "version"} or auth["version"] != 1 or not isinstance(auth["token"], str) or not hmac.compare_digest(auth["token"], self.token):
                await socket.close(1008, "Unauthorized")
                return
            await socket.send('{"authenticated":true}')
            request = json.loads(await asyncio.wait_for(socket.recv(), 10))
            payload = await asyncio.wait_for(socket.recv(), 15)
            if not isinstance(payload, bytes) or len(payload) > MAX_UPLOAD:
                raise ValueError("invalid upload")
            task = asyncio.create_task(self.execute(socket, request, payload))
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)
            await asyncio.shield(task)
        except Exception:
            await socket.close(1008, "Invalid request")
        finally:
            self.connections.release()


async def main(args):
    os.umask(0o077)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(args.cert, args.key)
    bridge = Bridge(args.workspace, client.credential(args.token_file), args.computeruse_file)
    async def admission(connection, request):
        # VM service is backend-only. Browsers must use the authenticated relay.
        if request.path != "/bridge" or request.headers.get("Origin") is not None or request.headers.get("Host") != args.authority:
            return connection.respond(403, "Forbidden\n")
    async with serve(bridge.handler, args.host, args.port, ssl=context, process_request=admission,
                     max_size=MAX_UPLOAD, max_queue=8, compression=None, close_timeout=1,
                     ping_interval=20, ping_timeout=20):
        print("Spec WSS bridge listening", flush=True)
        await asyncio.Future()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--workspace", required=True)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--cert", required=True)
    parser.add_argument("--key", required=True)
    parser.add_argument("--authority", required=True, help="Exact public host:port from WSS URL")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=4790)
    parser.add_argument("--computeruse-file")
    try:
        asyncio.run(main(parser.parse_args()))
    except KeyboardInterrupt:
        pass
