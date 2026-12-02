"""Private local IPC adapter. No shell, SSH, redirect, or transport fallback."""
import asyncio
import json
import os
import ssl
import stat
import sys
from urllib.parse import urlsplit
from websockets.asyncio.client import connect

MAX_UPLOAD = 3 * 1024 * 1024


class NoRedirect(connect):
    def process_redirect(self, exception):
        # Never authenticate a redirect destination, even one with valid TLS.
        return exception


def credential(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError("unsafe credential file")
        token = file.read(513).strip()
    if not 32 <= len(token) <= 512 or not all(33 <= b <= 126 for b in token):
        raise ValueError("invalid credential")
    return token.decode("ascii")


async def run(request):
    url = os.environ["SPEC_BRIDGE_URL"]
    parsed = urlsplit(url)
    if parsed.scheme != "wss" or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError("WSS URL required")
    context = ssl.create_default_context(cafile=os.environ.get("SPEC_WSS_CA_FILE"))
    token = credential(os.environ["SPEC_BRIDGE_TOKEN_FILE"])
    count = request.pop("upload", 0)
    if count != -1 and not 0 <= count <= MAX_UPLOAD:
        raise ValueError("upload limit")
    # Exact unbuffered reads must not swallow an early cancellation byte.
    chunks = []
    remaining = MAX_UPLOAD + 1 if count == -1 else count
    while remaining:
        chunk = os.read(sys.stdin.fileno(), min(remaining, 65536))
        if not chunk:
            break
        chunks.append(chunk)
        remaining -= len(chunk)
    payload = b"".join(chunks)
    if count != -1 and len(payload) != count:
        raise ValueError("incomplete upload")
    if len(payload) > MAX_UPLOAD:
        raise ValueError("upload limit")
    request["upload"] = len(payload)
    # proxy=None prevents environment proxies from learning service credentials.
    async with NoRedirect(url, ssl=context, proxy=None, open_timeout=10, close_timeout=1,
                       max_size=4 * 1024 * 1024, max_queue=8, compression=None) as socket:
        await socket.send(json.dumps({"token": token, "version": 1}))
        if await asyncio.wait_for(socket.recv(), 5) != '{"authenticated":true}':
            raise ValueError("authentication failed")
        await socket.send(json.dumps(request))
        await socket.send(payload)
        async def control():
            # Only the launch adapter keeps stdin open for an explicit C byte.
            if request["op"] == "start":
                loop = asyncio.get_running_loop()
                reader = asyncio.StreamReader(limit=16)
                transport, _ = await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
                try:
                    if await reader.read(1) == b"C":
                        await socket.send('{"cancel":true}')
                finally:
                    transport.close()
        task = asyncio.create_task(control())
        try:
            async for message in socket:
                if isinstance(message, bytes) and message[:1] in (b"O", b"E"):
                    stream = sys.stdout.buffer if message[:1] == b"O" else sys.stderr.buffer
                    stream.write(message[1:])
                    stream.flush()
                elif isinstance(message, str):
                    reply = json.loads(message)
                    if set(reply) != {"exit"} or type(reply["exit"]) is not int or not 0 <= reply["exit"] <= 255:
                        raise ValueError("invalid bridge response")
                    return reply["exit"]
                else:
                    raise ValueError("invalid bridge frame")
        finally:
            task.cancel()
    raise ValueError("bridge disconnected; launch outcome may be unknown")


if __name__ == "__main__":
    try:
        result = asyncio.run(run(json.loads(sys.argv[1])))
    except Exception:
        # Never echo URLs, credentials, remote frames or exception bodies.
        sys.stderr.write("WSS transport unavailable; inspect configuration or recover the saved run. No SSH fallback or automatic relaunch.\n")
        result = 125
    sys.exit(result)
