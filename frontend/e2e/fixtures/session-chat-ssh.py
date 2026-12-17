#!/usr/bin/python3 -I
"""Run the backend's embedded chat helper without SSH or network I/O."""

import io
import json
import os
from email.message import Message
from pathlib import Path
import shlex
import sys
from typing import Any
from unittest.mock import patch
import urllib.error


root = Path(__file__).resolve().parent
workspace = root / "execution"
args = shlex.split(sys.argv[-1])
# Only the trusted backend's chat invocation is supported. Never execute its
# shell command (or any build command); run just the embedded Python helper.
if (len(args) != 12 or args[:2] != ["timeout", "--kill-after=1s"]
        or args[3:7] != ["bash", "--noprofile", "--norc", "-c"]
        or args[8:10] != ["--", str(workspace)] or args[11] not in ("probe", "answer")):
    sys.exit(125)
os.chdir(workspace)
os.environ.clear()
os.environ.update(HOME=str(root), PATH="/usr/bin:/bin", SPEC_OPENCODE="/bin/true", OPENCODE_DB=":memory:")


class Response(io.BytesIO):
    status = 200
    headers: dict[str, str] = {}

    def __init__(self, url):
        self.url = url
        super().__init__(json.dumps({"status": "completed", "output": [{
            "type": "message", "role": "assistant",
            "content": [{"type": "output_text", "text": "A deterministic Azure fixture answer."}],
        }]}).encode())

    def geturl(self):
        return self.url


class Provider:
    def open(self, request, *, timeout):
        payload = json.loads(request.data)
        with (root / "provider-calls.jsonl").open("a") as calls:
            calls.write(json.dumps(payload) + "\n")
        if payload["model"] != "fixture-deployment" or (root / "provider-unavailable").exists():
            raise urllib.error.HTTPError(request.full_url, 503, "fixture failure", Message(), None)
        return Response(request.full_url)


helper: dict[str, Any] = {"__name__": "session_chat_helper"}
with patch("urllib.request.build_opener", side_effect=lambda *handlers: Provider()):
    exec(compile(args[10], "<embedded remote-chat.py>", "exec"), helper)
    sys.exit(helper["main"]([args[11]]))
