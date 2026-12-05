import contextlib
import io
import json
import os
from pathlib import Path
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
import urllib.error
import uuid

import optimize


def python(code):
    return [sys.executable, "-c", code]


def model_text(text):
    return [{"type": "message", "role": "assistant",
             "content": [{"type": "output_text", "text": text}]}]


def model_tool(argv, call_id="command"):
    return [{"type": "function_call", "name": "run_command", "call_id": call_id,
             "arguments": json.dumps({"argv": argv})}]


class OptimizerTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name)
        home = mock.patch.object(Path, "home", return_value=self.workspace)
        home.start()
        self.addCleanup(home.stop)
        env = mock.patch.dict(os.environ, {key: value for key, value in os.environ.items()
                                          if key not in ("SPEC_AI_ENV_FILE", "KIBI_ENV_FILE")}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.project = self.workspace / "project with spaces"
        self.project.mkdir()
        self.history = self.workspace / "history"
        self.logs = self.workspace / "reports"

    def record(self, run="run-one", name="objective.md", timestamp=1, project=None):
        directory = self.workspace / ".spec-runs" / run
        directory.mkdir(parents=True)
        output = directory / (Path(name).name + ".out")
        output.touch()
        record = directory / "invocation"
        record.write_bytes(b"\0".join(os.fsencode(value) for value in
                                     (str(project or self.project), "build", name, str(output), "")))
        os.utime(record, ns=(timestamp, timestamp))
        return record, output

    def selected_profile(self, provider, endpoint, model="chosen-model", key='private-"selected-key'):
        directory = self.workspace / "private execution"
        directory.mkdir(exist_ok=True, mode=0o700)
        profile = directory / "execution-profile.json"
        profile.write_text(json.dumps({"provider": provider, "endpoint": endpoint, "model": model,
                                      "apiVersion": "2026-01-01", "apiKey": key}))
        profile.chmod(0o600)
        source = Path(optimize.__file__).parent / "remote-provider.bash"
        (directory / "provider-setup.bash").write_bytes(source.read_bytes())
        return {"SPEC_EXECUTION_PROFILE": str(profile), "OPENCODE_CONFIG_CONTENT": json.dumps({
            "instructions": ["AGENTS.md"], "plugin": ["existing-plugin"],
            "agent": {"build": {"model": "old/model", "prompt": "preserve prompt"}},
            "mode": {"build": {"model": "old/model", "temperature": 0.2}},
            "provider": {"old": {"npm": "preserve"}}, "enabled_providers": ["old"]})}

    def test_selected_provider_matrix_routes_reviewer_and_builder_without_default_credentials(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        cases = [("azure", "https://azure.example/openai/v1", "responses", "@ai-sdk/azure", "/openai/v1/responses?api-version=2026-01-01"),
                 ("azure", "https://azure.example", "chat", "@ai-sdk/openai-compatible", "/openai/deployments/chosen-model/chat/completions?api-version=2026-01-01"),
                 ("openai", "https://openai.example/v1", "responses", "@ai-sdk/openai", "/v1/responses"),
                 ("claude", "https://claude.example/v1", "messages", "@ai-sdk/anthropic", "/v1/messages"),
                 ("openrouter", "https://openrouter.example", "chat", "@ai-sdk/openai-compatible", "/api/v1/chat/completions"),
                 ("huggingface", "http://localhost:8080/v1", "chat", "@ai-sdk/openai-compatible", "/v1/chat/completions")]
        for provider, endpoint, protocol, npm, suffix in cases:
            with self.subTest(provider=provider, endpoint=endpoint), \
                    mock.patch.dict(os.environ, self.selected_profile(provider, endpoint), clear=True), \
                    mock.patch.object(optimize, "build_ai_settings", side_effect=AssertionError("default credentials read")), \
                    mock.patch.object(optimize, "ai_settings", side_effect=AssertionError("dotenv read")):
                agent = optimize.ResponsesOptimizer("Optimize", invocation, self.reporter())
                self.assertEqual(agent.protocol, protocol)
                self.assertTrue(agent.url.endswith(suffix), agent.url)
                config = json.loads(agent.builder_env["OPENCODE_CONFIG_CONTENT"])
                self.assertEqual(config["instructions"], ["AGENTS.md"])
                self.assertEqual(config["plugin"], ["existing-plugin"])
                self.assertEqual(config["agent"]["build"]["prompt"], "preserve prompt")
                self.assertEqual(config["provider"]["old"]["npm"], "preserve")
                self.assertEqual(config["provider"]["spec-execution"]["npm"], npm)
                for section in ("agent", "mode"):
                    self.assertEqual(config[section]["build"]["model"], "spec-execution/chosen-model")
                self.assertNotIn('private-', json.dumps(config))
                with mock.patch.object(optimize, "execute", return_value='{"exit_code":0,"output":"ok"}') as execute:
                    agent.build(self.objective(), 1, [])
                    self.assertIn("spec-execution/chosen-model", execute.call_args.args[0])
                    self.assertEqual(execute.call_args.kwargs["env_overrides"], agent.builder_env)

    def test_selected_protocols_round_trip_tools_and_reject_truncated_responses(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        for provider, endpoint in (("openai", "https://api.example/v1"),
                                   ("claude", "https://api.example/v1"),
                                   ("huggingface", "http://127.0.0.1:8080/v1")):
            with self.subTest(provider=provider), mock.patch.dict(os.environ, self.selected_profile(provider, endpoint), clear=True):
                agent = optimize.ResponsesOptimizer("Optimize", invocation, self.reporter())
                calls = model_tool(["validate"], "call-one") + model_tool(["inspect"], "call-two")
                if provider == "openai":
                    body = {"status": "completed", "output": calls}
                elif provider == "claude":
                    body = {"type": "message", "role": "assistant", "stop_reason": "tool_use", "content": [
                        {"type": "tool_use", "id": call["call_id"], "name": call["name"], "input": json.loads(call["arguments"])} for call in calls]}
                else:
                    body = {"choices": [{"finish_reason": "tool_calls", "message": {"role": "assistant", "tool_calls": [
                        {"type": "function", "id": call["call_id"], "function": {"name": call["name"], "arguments": call["arguments"]}} for call in calls]}}]}
                opener = mock.Mock()
                with mock.patch.object(optimize.urllib.request, "build_opener", return_value=opener):
                    opener.open.return_value = contextlib.closing(io.BytesIO(json.dumps(body).encode()))
                    result = agent.request([{"role": "user", "content": "inspect"}])
                    self.assertEqual(result, calls)
                    history = [{"role": "user", "content": "inspect"}, *result,
                               {"type": "function_call_output", "call_id": "call-one", "output": "validated"},
                               {"type": "function_call_output", "call_id": "call-two", "output": "inspected"}]
                    opener.open.return_value = contextlib.closing(io.BytesIO(json.dumps(body).encode()))
                    agent.request(history)
                    payload = json.loads(opener.open.call_args.args[0].data)
                    self.assertEqual(payload["model"], "chosen-model")
                    if provider == "claude":
                        self.assertEqual([item["tool_use_id"] for item in payload["messages"][-1]["content"]], ["call-one", "call-two"])
                        body["stop_reason"] = "max_tokens"
                    elif provider == "huggingface":
                        self.assertEqual(payload["messages"][-1]["tool_call_id"], "call-two")
                        self.assertEqual(len(payload["messages"][-3]["tool_calls"]), 2)
                        body["choices"][0]["finish_reason"] = "length"
                    else:
                        body["status"] = "incomplete"
                    opener.open.return_value = contextlib.closing(io.BytesIO(json.dumps(body).encode()))
                    with self.assertRaises(optimize.OptimizeError):
                        agent.request(history)

    def test_selected_profile_fails_closed_and_redacts_reports(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        env = self.selected_profile("huggingface", "http://localhost:8080/v1", key="private-secret")
        with mock.patch.dict(os.environ, env, clear=True), contextlib.redirect_stdout(io.StringIO()):
            reporter = optimize.Reporter(self.logs)
            reporter.emit("test", value="private-secret")
            reporter.command_output(b"before private-")
            reporter.command_output(b"secret after")
            reporter.command_output(b"private-", stream="stdout")
            reporter.command_output(b"unrelated", stream="stderr")
            reporter.command_output(b"secret", stream="stdout")
            reporter.close()
            for name in ("report.jsonl", "commands.log", "progress.log"):
                self.assertNotIn("private-secret", (self.logs / name).read_text())
                self.assertIn("[REDACTED]", (self.logs / name).read_text())
            profile = Path(env["SPEC_EXECUTION_PROFILE"])
            profile.chmod(0o644)
            with self.assertRaisesRegex(optimize.OptimizeError, "refusing fallback"):
                optimize.ResponsesOptimizer("Optimize", invocation, self.reporter())
        for provider, endpoint in (("huggingface", "http://public.example/v1"), ("openai", "http://localhost/v1")):
            with mock.patch.dict(os.environ, self.selected_profile(provider, endpoint), clear=True):
                with self.assertRaisesRegex(optimize.OptimizeError, "refusing fallback"):
                    optimize.ResponsesOptimizer("Optimize", invocation, self.reporter())

    def objective(self, name="score", command=None, measure=None, **options):
        return {"name": name, "command": command or python("pass"),
                "measure": measure or python("print(1)"), "direction": "maximize", **options}

    def reporter(self):
        return mock.Mock(**{"progress.name": str(self.logs / "progress.log")})

    def config(self, objectives, filename="objective.md.optim"):
        path = self.project / filename
        path.write_text(json.dumps({"version": 1, "objectives": objectives}))
        return path

    def run_optimizer(self, objectives):
        self.record()
        self.config(objectives)
        with contextlib.redirect_stdout(io.StringIO()):
            status = optimize.run(self.logs, self.workspace, self.history)
        events = [json.loads(line) for line in (self.logs / "report.jsonl").read_text().splitlines()]
        self.assertEqual((self.logs / "progress.log").read_text(), (self.logs / "report.jsonl").read_text())
        return status, events

    def harness(self, workspace, mode="optimize", payload=None, config=None, config_bytes=None):
        workspace.mkdir(exist_ok=True)
        source = Path(optimize.__file__).parent
        if payload is None:
            payload = Path(optimize.__file__).read_bytes() if mode == "optimize" else b""
        if config is None:
            config = (self.project / "objective.md.optim").read_bytes() if mode == "optimize" else b""
        run_id = str(uuid.uuid4())
        child = subprocess.Popen(
            ["bash", "-c", (source / "remote-build.bash").read_text(), "--", str(workspace),
             str(len(payload)), (source / "remote-alias.bash").read_text(),
             (source / "remote-supervisor.bash").read_text(), run_id, "optimization", mode,
             "", "", str(len(config) if config_bytes is None else config_bytes),
             "0", "", "builder" if mode == "build" else "", "0"],
            env={**os.environ, "HOME": str(workspace), "PYTHONDONTWRITEBYTECODE": "1"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

        def cleanup():
            if child.poll() is None:
                try:
                    child.stdin.write(b"C")
                    child.stdin.flush()
                except BrokenPipeError:
                    pass
                child.wait(timeout=10)
            for handle in (child.stdin, child.stdout, child.stderr):
                handle.close()

        self.addCleanup(cleanup)
        child.stdin.write(payload + config)
        child.stdin.flush()
        return child, workspace / ".spec-runs" / f"run-{run_id}"

    def test_uploaded_config_used_without_root_config_and_despite_conflicts(self):
        workspace = self.workspace / "home with ' spaces"
        workspace.mkdir()
        uploads = self.workspace / "resolved projects with spaces"
        uploads.mkdir()
        (workspace / "projects").symlink_to(uploads, target_is_directory=True)
        output = self.project / "objective.md.out"
        output.touch()
        (workspace / ".bash_history").write_text(
            f"cd '{self.project}' && nohup spec build objective.md > '{output}' &\n")
        config = json.dumps({"version": 1, "objectives": [self.objective(
            name="Caf\u00e9", patience=2, command=python(
                f"from pathlib import Path; assert Path.cwd() == Path({str(self.project)!r})"))]},
            ensure_ascii=False).encode("utf-8")
        paths = []
        for conflicts in (False, True):
            with self.subTest(conflicts=conflicts):
                if conflicts:
                    for name in ("objective.md.optim", "objective.optim", "other.optim"):
                        (self.project / name).write_text("Do not execute this conflicting config.")
                child, directory = self.harness(workspace, config=config)
                self.assertEqual(child.wait(timeout=10), 0, child.stderr.read().decode())
                events = [json.loads(line) for line in (directory / "report.jsonl").read_text().splitlines()]
                start = events[0]
                self.assertEqual(start["project"], str(self.project))
                self.assertEqual(start["filename"], "objective.md")
                self.assertEqual(start["output"], str(output))
                self.assertEqual(events[-1]["outcome"], "converged")
                path = Path(start["config"])
                self.assertTrue(path.is_absolute())
                self.assertEqual(path.parent, uploads)
                self.assertEqual(path.suffix, ".optim")
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                self.assertEqual(path.read_bytes(), config)
                self.assertNotIn(path, paths)
                paths.append(path)
        self.assertEqual(len(list(uploads.iterdir())), 2)
        self.assertTrue(all(path.read_bytes() == config for path in paths))
        self.assertTrue(all(path.read_text() == "Do not execute this conflicting config."
                            for path in self.project.glob("*.optim")))

    def test_incomplete_upload_eof_or_signal_cleans_config_without_launch(self):
        for interruption in (None, signal.SIGHUP, signal.SIGTERM):
            with self.subTest(interruption=interruption):
                workspace = self.workspace / f"upload {interruption}"
                child, directory = self.harness(workspace,
                    payload=b"from pathlib import Path; Path('launched').touch()\n",
                    config=b"partial config C", config_bytes=100)
                deadline = time.monotonic() + 5
                while not list((workspace / "projects").glob("*.optim")):
                    self.assertIsNone(child.poll(), "attachment exited before upload")
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                if interruption is not None:
                    child.send_signal(interruption)
                child.stdin.close()
                self.assertEqual(child.wait(timeout=5), 125)
                self.assertEqual((directory / "status").read_text(), "125\n")
                self.assertFalse((directory / "snapshot.md").exists())
                self.assertFalse((directory / "lease").exists())
                self.assertFalse((workspace / "launched").exists())
                self.assertEqual(list((workspace / "projects").iterdir()), [])

    def test_explicit_invalid_config_never_falls_back_to_project_config(self):
        self.record()
        self.config([self.objective(patience=2)])
        path = self.workspace / "uploaded.optim"
        for content in (None, b"", b"\xff", b"{invalid JSON"):
            with self.subTest(content=content):
                if content is not None:
                    path.write_bytes(content)
                with contextlib.redirect_stdout(io.StringIO()), mock.patch.object(
                        optimize, "config_path", side_effect=AssertionError("must not search")) as search:
                    self.assertEqual(optimize.run(self.logs, self.workspace, self.history, config=path), 1)
                search.assert_not_called()
                final = json.loads((self.logs / "report.jsonl").read_text().splitlines()[-1])
                self.assertEqual(final["outcome"], "failed")
                self.assertEqual(final["config"], str(path))

    def test_snapshot_cli_requires_explicit_config_but_standalone_retains_fallback(self):
        for script, args, status in (("snapshot.md", [], 2), ("optimize.py", [], 0),
                                     ("snapshot.md", ["/explicit/upload.optim"], 0)):
            with self.subTest(script=script), mock.patch.object(
                    sys, "argv", [script, str(self.logs), str(self.workspace), *args]), \
                    mock.patch.object(optimize, "run", return_value=0) as run, \
                    mock.patch.object(optimize.signal, "signal"), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(optimize.main(), status)
                if status == 2:
                    run.assert_not_called()
                else:
                    run.assert_called_once_with(str(self.logs), str(self.workspace),
                                                config=args[0] if args else None)

    def test_external_target_excludes_other_workspace_and_build(self):
        for git in (False, True):
            with self.subTest(git=git):
                self.project = self.workspace / f"target-{git}"
                self.project.mkdir()
                if git:
                    subprocess.run(["git", "init", "-q", str(self.project)], check=True)
                output = self.project / "objective.md.out"
                output.touch()
                self.config([self.objective(command=python(
                    "from pathlib import Path; import time; Path('entered').touch(); "
                    "exec(\"while not Path('release').exists(): time.sleep(0.01)\")"),
                    patience=2, timeout_seconds=20)])
                workspaces = [self.workspace / f"workspace-{git}-{i}" for i in range(2)]
                for workspace in workspaces:
                    workspace.mkdir()
                    (workspace / ".bash_history").write_text(
                        f"cd '{self.project}' && nohup spec build objective.md > '{output}' &\n")
                first, _ = self.harness(workspaces[0])
                try:
                    deadline = time.monotonic() + 10
                    while not (self.project / "entered").exists():
                        self.assertIsNone(first.poll(), "first optimizer exited before its step")
                        self.assertLess(time.monotonic(), deadline, "first optimizer never stepped")
                        time.sleep(0.01)
                    second, directory = self.harness(workspaces[1])
                    self.assertEqual(second.wait(timeout=10), 1, second.stderr.read().decode())
                    event = json.loads((directory / "report.jsonl").read_text())
                    self.assertEqual(event["outcome"], "failed")
                    self.assertIn("another harness is active", event["error"])
                    build, _ = self.harness(self.project, "build")
                    self.assertEqual(build.wait(timeout=10), 125)
                    self.assertIn(b"Another harness is active", build.stderr.read())
                finally:
                    (self.project / "release").touch()
                self.assertEqual(first.wait(timeout=10), 0, first.stderr.read().decode())
                retry, _ = self.harness(workspaces[1])
                self.assertEqual(retry.wait(timeout=10), 0, retry.stderr.read().decode())

    def test_target_build_lock_prevents_baseline_and_is_released_on_failure(self):
        for git in (False, True):
            with self.subTest(git=git):
                self.project = self.workspace / f"locked-target-{git}"
                self.project.mkdir()
                if git:
                    subprocess.run(["git", "init", "-q", str(self.project)], check=True)
                self.record(run=f"run-{git}", timestamp=1 + int(git))
                self.config([self.objective(measure=python("raise SystemExit(7)"))])
                directory = self.project / (".git/spec-harness" if git else ".spec-runs")
                directory.mkdir(mode=0o700)
                fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    # util-linux flock and Python flock must contend on the same inode.
                    subprocess.run(["flock", "--shared", "--nonblock", str(fd)],
                                   pass_fds=(fd,), check=True)
                    with contextlib.redirect_stdout(io.StringIO()):
                        self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 1)
                    event = json.loads((self.logs / "report.jsonl").read_text().splitlines()[-1])
                    self.assertIn("another harness is active", event["error"])
                finally:
                    os.close(fd)
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 1)
                event = json.loads((self.logs / "report.jsonl").read_text().splitlines()[-1])
                self.assertIn("command exited 7", event["error"])
                subprocess.run(["flock", "--exclusive", "--nonblock", str(directory), "true"], check=True)

    def test_external_target_unresolved_registry_prevents_work(self):
        subprocess.run(["git", "init", "-q", str(self.project)], check=True)
        self.record()
        self.config([self.objective(
            measure=python("from pathlib import Path; Path('measured').touch(); print(1)"),
            command=python("from pathlib import Path; Path('changed').touch()"), patience=2)])
        registry = self.project / ".git/spec-harness"
        registry.mkdir(mode=0o700)
        # A worktree registry may point into a different workspace/subdirectory.
        prior = self.workspace / "prior session"
        prior.mkdir(mode=0o700)
        record = registry / "run-prior"
        for mode in (b"build\0", b"repository-save\0", b"optimize\0", b""):
            with self.subTest(mode=mode):
                record.write_bytes(os.fsencode(prior) + b"\0" + mode)
                record.chmod(0o600)
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 1)
                event = json.loads((self.logs / "report.jsonl").read_text().splitlines()[-1])
                self.assertEqual(event["outcome"], "failed")
                self.assertIn("completion is unresolved", event["error"])
                self.assertIn(str(record), event["error"])
                self.assertFalse((self.project / "measured").exists())
                self.assertFalse((self.project / "changed").exists())
                self.assertTrue(record.exists())
        # Terminal failure is resolved too; success is not required for admission.
        (prior / "status").write_bytes(b"130\n")
        (prior / "status").chmod(0o600)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 0)
        self.assertTrue((self.project / "measured").exists())
        self.assertTrue((self.project / "changed").exists())
        self.assertTrue(record.exists(), "admission must not delete prior evidence")

    def test_external_target_rejects_unsafe_registry_records(self):
        subprocess.run(["git", "init", "-q", str(self.project)], check=True)
        registry = self.project / ".git/spec-harness"
        registry.mkdir(mode=0o700)
        prior = self.workspace / "prior session"
        prior.mkdir(mode=0o700)
        (prior / "status").write_bytes(b"0\n")
        (prior / "status").chmod(0o600)
        valid = os.fsencode(prior) + b"\0build\0"
        cases = {"empty": b"", "relative": b"relative\0build\0",
                 "missing-terminator": os.fsencode(prior),
                 "unknown-mode": os.fsencode(prior) + b"\0unknown\0",
                 "unterminated-mode": os.fsencode(prior) + b"\0build",
                 "trailing": valid + b"extra\0", "oversized": b"x" * 16385,
                 "public": valid, "symlink": valid, "hardlink": valid,
                 "fifo": valid, "directory": valid}
        for kind, content in cases.items():
            with self.subTest(kind=kind), tempfile.TemporaryDirectory(dir=registry) as temp:
                source = Path(temp) / "record"
                source.write_bytes(content)
                source.chmod(0o600)
                record = registry / "run-prior"
                if kind == "symlink":
                    record.symlink_to(source)
                elif kind == "hardlink":
                    os.link(source, record)
                elif kind == "fifo":
                    os.mkfifo(record, 0o600)
                elif kind == "directory":
                    record.mkdir(mode=0o700)
                else:
                    source.rename(record)
                    if kind == "public":
                        record.chmod(0o644)
                try:
                    with self.assertRaisesRegex(optimize.OptimizeError, "completion is unresolved"):
                        with optimize.project_lock(self.project):
                            self.fail("unsafe registry record admitted")
                finally:
                    record.rmdir() if kind == "directory" else record.unlink()
        with optimize.project_lock(self.project):
            pass

    def test_relocated_performance_registry_requires_terminal_evidence(self):
        for git in (False, True):
            with self.subTest(git=git):
                self.project = self.workspace / f"performance-target-{git}"
                self.project.mkdir()
                if git:
                    subprocess.run(["git", "init", "-q", str(self.project)], check=True)
                self.record(run=f"run-{git}", timestamp=1 + int(git))
                self.config([self.objective(
                    measure=python("from pathlib import Path; Path('measured').touch(); print(1)"),
                    command=python("from pathlib import Path; Path('changed').touch()"), patience=2)])
                lock = self.project / (".git/spec-harness" if git else ".spec-runs")
                lock.mkdir(mode=0o700)
                registry = lock if git else lock / "spec-harness"
                registry.mkdir(mode=0o700, exist_ok=True)
                prior = self.workspace / ".performance-runs" / f"run-prior-{git}"
                prior.parent.mkdir(mode=0o700, exist_ok=True)
                prior.mkdir(mode=0o700)
                record = registry / prior.name
                evidence = os.fsencode(prior) + b"\0performance\0"
                record.write_bytes(evidence)
                record.chmod(0o600)
                for status in (None, b"256\n", b"0\nx", b"0\n", b"130\n"):
                    with self.subTest(status=status):
                        if status is not None:
                            (prior / "status").write_bytes(status)
                            (prior / "status").chmod(0o600)
                        # Simulate a lost supervisor: its flock is available, but
                        # the external session's durable record remains.
                        subprocess.run(["flock", "--exclusive", "--nonblock", str(lock), "true"], check=True)
                        admitted = status in (b"0\n", b"130\n")
                        with contextlib.redirect_stdout(io.StringIO()):
                            self.assertEqual(optimize.run(self.logs, self.workspace, self.history),
                                             0 if admitted else 1)
                        event = json.loads((self.logs / "report.jsonl").read_text().splitlines()[-1])
                        self.assertEqual(event["outcome"], "converged" if admitted else "failed")
                        if not admitted:
                            self.assertIn("completion is unresolved", event["error"])
                            self.assertIn(str(record), event["error"])
                            self.assertNotIn("invalid harness registry record", event["error"])
                        for marker in ("measured", "changed"):
                            self.assertEqual((self.project / marker).exists(), admitted)
                            if admitted:
                                (self.project / marker).unlink()
                        self.assertEqual(record.read_bytes(), evidence, "retain prior evidence")

    def test_batch_registry_protocol_for_git_and_non_git_projects(self):
        launcher = Path(optimize.__file__).parents[2] / "scripts/build-projects.bash"
        for git in (False, True):
            with self.subTest(git=git):
                project = self.workspace / f"batch-target-{git}"
                project.mkdir()
                if git:
                    subprocess.run(["git", "init", "-q", str(project)], check=True)
                (project / "objective.md").write_text("Local fake build only.\n")
                lock = project / (".git/spec-harness" if git else ".spec-runs")
                lock.mkdir(mode=0o700)
                registry = lock if git else lock / "spec-harness"
                registry.mkdir(mode=0o700, exist_ok=True)
                home = self.workspace / f"batch-home-{git}"
                home.mkdir()
                (home / ".bash_aliases").write_text(
                    "spec() {\n"
                    f"  local records=('{registry}'/run-batch-*)\n"
                    "  [[ ${#records[@]} == 1 && -f ${records[0]} ]] || return 1\n"
                    "  touch launched\n"
                    "}\n")
                prior = home / ".performance-runs" / "run-prior"
                prior.parent.mkdir(mode=0o700)
                prior.mkdir(mode=0o700)
                record = registry / prior.name
                for mode in (b"performance\0", b"optimize\0", b"repository-save\0", b"", b"build\0", b"unknown\0"):
                    evidence = os.fsencode(prior) + b"\0" + mode
                    record.write_bytes(evidence)
                    record.chmod(0o600)
                    for status in (None, b"256\n", b"0\n", b"130\n"):
                        with self.subTest(mode=mode, status=status):
                            (prior / "status").unlink(missing_ok=True)
                            if status is not None:
                                (prior / "status").write_bytes(status)
                                (prior / "status").chmod(0o600)
                            subprocess.run(["flock", "--exclusive", "--nonblock", str(lock), "true"], check=True)
                            result = subprocess.run(["bash", str(launcher), str(project)],
                                env={**os.environ, "HOME": str(home)}, capture_output=True, timeout=10)
                            admitted = mode == b"build\0" or (
                                mode != b"unknown\0" and status in (b"0\n", b"130\n"))
                            self.assertEqual(result.returncode, 0 if admitted else 125, result.stderr.decode())
                            self.assertEqual((project / "launched").exists(), admitted)
                            if admitted:
                                (project / "launched").unlink()
                                batches = list((project / ".spec-runs").glob("run-batch-*"))
                                self.assertTrue(batches)
                                self.assertTrue(all((batch / "status").read_bytes() == b"0\n" for batch in batches))
                            else:
                                self.assertIn(b"Prior harness completion is unresolved", result.stderr)
                            self.assertEqual(record.read_bytes(), evidence, "retain prior evidence")
                            self.assertEqual(list(registry.glob("run-batch-*")), [])

    def test_external_target_validates_legacy_run_completion(self):
        for git in (False, True):
            with self.subTest(git=git):
                project = self.workspace / f"legacy-target-{git}"
                project.mkdir()
                if git:
                    subprocess.run(["git", "init", "-q", str(project)], check=True)
                runs = project / ".spec-runs"
                runs.mkdir(mode=0o700)
                prior = runs / "run-prior"
                prior.mkdir(mode=0o700)
                status = prior / "status"
                for content in (None, b"", b"256\n", b"-1", b"00\n", b"0\nx", b"0" * 5):
                    with self.subTest(content=content):
                        if content is not None:
                            status.write_bytes(content)
                            status.chmod(0o600)
                        with self.assertRaisesRegex(optimize.OptimizeError, "completion is unresolved"):
                            with optimize.project_lock(project):
                                self.fail("unresolved legacy run admitted")
                for content in (b"0\n", b"1", b"124\n", b"125\n", b"130\n", b"255\n"):
                    status.write_bytes(content)
                    with optimize.project_lock(project):
                        pass
                for kind in ("public-status", "public-run", "symlink-status", "hardlink-status",
                             "fifo-status", "symlink-run", "missing-run"):
                    with self.subTest(kind=kind):
                        saved = self.workspace / f"saved-{git}-{kind}"
                        if kind == "public-status":
                            status.chmod(0o644)
                        elif kind == "public-run":
                            prior.chmod(0o755)
                        elif kind in ("symlink-run", "missing-run"):
                            prior.rename(saved)
                            prior.symlink_to(saved if kind == "symlink-run" else saved / "missing")
                        else:
                            status.rename(saved)
                            if kind == "symlink-status":
                                status.symlink_to(saved)
                            elif kind == "hardlink-status":
                                os.link(saved, status)
                            else:
                                os.mkfifo(status, 0o600)
                        try:
                            with self.assertRaisesRegex(optimize.OptimizeError, "completion is unresolved"):
                                with optimize.project_lock(project):
                                    self.fail("unsafe completion evidence admitted")
                        finally:
                            if kind == "public-status":
                                status.chmod(0o600)
                            elif kind == "public-run":
                                prior.chmod(0o700)
                            elif kind in ("symlink-run", "missing-run"):
                                prior.unlink()
                                saved.rename(prior)
                            else:
                                status.unlink()
                                saved.rename(status)

    def test_supervisor_lock_reuse_validates_target_local_legacy_runs(self):
        cases = ("unresolved", "malformed", "public-status", "public-run", "public-root",
                 "symlink-status", "hardlink-status", "fifo-status", "symlink-run",
                 "missing-run", "symlink-root", "missing-root", "success", "failure")
        for kind in cases:
            with self.subTest(kind=kind):
                workspace = self.workspace / kind
                workspace.mkdir()
                subprocess.run(["git", "init", "-q", str(workspace)], check=True)
                self.project = workspace / "target"
                self.project.mkdir()
                output = self.project / "objective.md.out"
                output.touch()
                (workspace / ".bash_history").write_text(
                    f"cd '{self.project}' && nohup spec build objective.md > '{output}' &\n")
                runs = self.project / ".spec-runs"
                runs.mkdir(mode=0o700)
                # No registry pointer: this evidence predates the shared Git registry.
                prior = runs / "run-prior"
                prior.mkdir(mode=0o700)
                (prior / "objective.md.out").write_text("legacy work\n")
                status = prior / "status"
                if kind != "unresolved":
                    status.write_bytes(b"130\n" if kind == "failure" else
                                       b"256\n" if kind == "malformed" else b"0\n")
                    status.chmod(0o600)
                if kind.startswith("public-"):
                    path = {"public-status": status, "public-run": prior, "public-root": runs}[kind]
                    path.chmod(0o644 if kind == "public-status" else 0o755)
                elif kind in ("symlink-status", "hardlink-status", "fifo-status"):
                    saved = workspace / "saved-status"
                    status.rename(saved)
                    if kind == "symlink-status":
                        status.symlink_to(saved)
                    elif kind == "hardlink-status":
                        os.link(saved, status)
                    else:
                        os.mkfifo(status, 0o600)
                elif kind in ("symlink-run", "missing-run", "symlink-root", "missing-root"):
                    path = runs if kind.endswith("root") else prior
                    saved = workspace / "saved-storage"
                    path.rename(saved)
                    path.symlink_to(saved if kind.startswith("symlink") else saved / "missing")
                self.config([self.objective(
                    measure=python("from pathlib import Path; Path('measured').touch(); print(1)"),
                    command=python("from pathlib import Path; Path('changed').touch()"), patience=2)])
                # Use the real launcher/supervisor handoff and optimizer admission, but
                # record config access and prevent any accidental live model request.
                payload = (f"import sys\nsys.path.insert(0, {str(Path(optimize.__file__).parent)!r})\n"
                           + """
import optimize
from pathlib import Path
Path('target/runner-started').touch()
original_read = optimize.read_limited
def checked_read(path, limit):
    if path.suffix == '.optim':
        Path('target/config-read').touch()
    return original_read(path, limit)
def unexpected_planning(*args):
    Path('target/planned').touch()
    raise AssertionError('planning must not start')
optimize.read_limited = checked_read
optimize.ResponsesOptimizer = unexpected_planning
sys.exit(optimize.main())
""").encode()
                child, directory = self.harness(workspace, payload=payload)
                admitted = kind in ("success", "failure")
                code = child.wait(timeout=10)
                error = child.stderr.read().decode()
                self.assertEqual(code, 0 if admitted else 125, error)
                self.assertEqual((directory / "status").read_bytes(), b"0\n" if admitted else b"125\n")
                self.assertEqual((directory / "status").stat().st_mode & 0o777, 0o600)
                if admitted:
                    events = [json.loads(line) for line in (directory / "report.jsonl").read_text().splitlines()]
                    self.assertEqual(events[-1]["outcome"], "converged")
                else:
                    self.assertIn("refusing to launch", error)
                    self.assertIn(error.strip(), (directory / "optimization.out").read_text())
                    self.assertFalse((directory / "report.jsonl").exists(), "launcher must reject before runner")
                for marker in ("runner-started", "config-read", "measured", "changed"):
                    self.assertEqual((self.project / marker).exists(), admitted, marker)
                self.assertFalse((self.project / "planned").exists())
                self.assertTrue(os.path.lexists(runs), "admission must retain prior evidence")
                if kind == "unresolved":
                    self.assertFalse(status.exists())

    def test_supervisor_lock_reused_for_same_workspace_or_worktree(self):
        for scope in ("non-git", "git", "git-subdirectory", "non-git-alias", "git-alias"):
            with self.subTest(scope=scope):
                workspace = self.workspace / scope
                workspace.mkdir()
                if not scope.startswith("non-git"):
                    subprocess.run(["git", "init", "-q", str(workspace)], check=True)
                self.project = workspace
                if scope == "git-subdirectory":
                    self.project = workspace / "subdirectory"
                    self.project.mkdir()
                elif scope.endswith("alias"):
                    self.project = self.workspace / (scope + "-target")
                    self.project.symlink_to(workspace, target_is_directory=True)
                output = self.project / "objective.md.out"
                output.touch()
                (workspace / ".bash_history").write_text(
                    f"cd '{self.project}' && nohup spec build objective.md > '{output}' &\n")
                self.config([self.objective(command=python(
                    "import os; assert 'SPEC_OPTIM_WORKSPACE_LOCK' not in os.environ"), patience=2)])
                child, directory = self.harness(workspace)
                self.assertEqual(child.wait(timeout=10), 0, child.stderr.read().decode())
                events = (directory / "report.jsonl").read_text().splitlines()
                self.assertEqual(json.loads(events[-1])["outcome"], "converged")

    def test_metadata_latest_missing_snapshot_and_preference(self):
        _, old_output = self.record(timestamp=10_000_000_000)
        newest, output = self.record("run-two", "a 'quoted' name.md", 20_000_000_000)
        os.utime(old_output, ns=(100, 100))
        self.history.write_text("#1\nnohup malicious $(touch bad) &\n")
        invocation = optimize.discover(self.workspace, self.history)
        self.assertEqual(invocation.filename, "a 'quoted' name.md")
        self.assertEqual(invocation.output, output)
        self.assertEqual(invocation.source, str(newest))
        output.unlink()
        with self.assertRaisesRegex(optimize.OptimizeError, "regular"):
            optimize.discover(self.workspace, self.history)

    def test_metadata_malformed_and_tied(self):
        record, _ = self.record(timestamp=10)
        self.record("run-two", timestamp=10)
        with self.assertRaisesRegex(optimize.OptimizeError, "equal timestamps"):
            optimize.discover(self.workspace, self.history)
        record.write_bytes(b"bad\0build\0name\0")
        with self.assertRaisesRegex(optimize.OptimizeError, "malformed"):
            optimize.discover(self.workspace, self.history)

    def test_legacy_excludes_optimization_and_rejects_ambiguity(self):
        record, output = self.record()
        record.unlink()
        (output.parent / "optimization.out").touch()
        self.assertEqual(optimize.discover(self.workspace, self.history).project, self.workspace)
        (output.parent / "another.out").touch()
        with self.assertRaisesRegex(optimize.OptimizeError, "ambiguous legacy"):
            optimize.discover(self.workspace, self.history)

    def test_history_quoted_spec_runner_and_workspace_default(self):
        output = self.project / "file name.md.out"
        output.touch()
        forms = [f"cd '{self.project}' && nohup spec build 'file name.md' > 'file name.md.out' &",
                 f"cd '{self.project}' && nohup spec build 'file name.md' > 'file name.md.out' 2>&1 &",
                 f"cd '{self.project}' && nohup run_goal 'file name.md' > 'file name.md.out' 2>&1 &",
                 f"cd '{self.project}' && nohup /tools/run-spec.sh 'file name.md' > 'file name.md.out' &",
                 f"nohup opencode-source run --thinking --agent build --dir '{self.project}' 'file name.md' > '{output}' 2>&1 &",
                 f"nohup /bin/runner run --dir '{self.project}' --agent build 'file name.md' > '{output}' &",
                 f"cd '{self.project}' && nohup /bin/runner run --dir '{self.project}' --agent build 'file name.md' > 'file name.md.out' &"]
        for form in forms:
            with self.subTest(form=form):
                self.history.write_text("#123\n" + form + "\n")
                invocation = optimize.discover(self.workspace, self.history)
                self.assertEqual(invocation.output, output)
                self.assertEqual(invocation.filename, "file name.md")
                self.assertEqual(invocation.timestamp, 123_000_000_000)
        (self.workspace / "plain.out").touch()
        self.history.write_text("nohup /usr/local/bin/spec build plain > plain.out &\n")
        self.assertEqual(optimize.discover(self.workspace, self.history).project, self.workspace)
        self.history.write_text(f"nohup runner run --dir '{self.project}' --agent build plain > plain.out &\n")
        invocation = optimize.discover(self.workspace, self.history)
        self.assertEqual(invocation.project, self.project)
        self.assertEqual(invocation.output, self.workspace / "plain.out")

    def test_history_security_and_latest_unsupported(self):
        (self.workspace / "plain.out").touch()
        valid = "nohup spec build plain > plain.out &\n"
        attacks = ["nohup spec build $(touch OWNED) > plain.out &",
                   "nohup spec build `touch OWNED` > plain.out &",
                   "nohup spec build plain > plain.out & touch OWNED",
                   "nohup spec build plain > plain.out 2>&2 &",
                   "nohup spec build plain > plain.out 2>&1 & touch OWNED",
                   "nohup bash -c 'spec build plain' > plain.out &",
                   "nohup spec build *.md > plain.out &",
                   "nohup spec build plain > plain.out &; evil",
                   "nohup spec build plain '>' plain.out '&'",
                   f"cd '{self.workspace}' '&&' nohup spec build plain > plain.out &",
                   f"cd '{self.workspace}' && nohup runner run --dir '{self.project}' --agent build plain > plain.out &",
                   "nohup spec build {one,two} > plain.out &",
                   "nohup spec build # > plain.out &",
                   "nohup spec build 'unterminated > plain.out &",
                   "/usr/bin/nohup spec build plain > plain.out &",
                   "nohup unknown task &"]
        for attack in attacks:
            self.history.write_text(valid + attack + "\n")
            with self.subTest(attack=attack), mock.patch.object(optimize.subprocess, "Popen") as popen:
                with self.assertRaises(optimize.OptimizeError):
                    optimize.discover(self.workspace, self.history)
                popen.assert_not_called()
        self.assertFalse((self.workspace / "OWNED").exists())

    def test_history_ignores_nohup_output_references(self):
        (self.workspace / "plain.out").touch()
        references = ("cat nohup.out", "tail -f '/tmp/nohup.out'", "ls nohup.log",
                      "printf '%s' 'nohup spec build example'",
                      r"printf '%s\n' 'nohup spec build example'",
                      "echo 'nohup spec build example > example.out &'",
                      "# nohup spec build example > example.out &",
                      "  # nohup 'unterminated", "ls # nohup spec build example",
                      "printf '%s' 'description' # nohup spec build example")
        for entry in references:
            with self.subTest(entry=entry):
                self.history.write_text(entry + "\n")
                self.assertIsNone(optimize.history_invocation(self.history, self.workspace))
        self.history.write_text("#123\nnohup spec build plain > plain.out &\n"
                                + "\n".join(references) + "\n")
        invocation = optimize.discover(self.workspace, self.history)
        self.assertEqual(invocation.filename, "plain")
        self.assertEqual(invocation.timestamp, 123_000_000_000)
        record, _ = self.record(timestamp=2_000_000_000)
        for entry in references:
            with self.subTest(timestamped=entry):
                self.history.write_text("#3\n" + entry + "\n")
                self.assertEqual(optimize.discover(self.workspace, self.history).source, str(record))

    def test_metadata_wins_over_undated_history(self):
        record, output = self.record()
        for entry in ("nohup python3 timelock.py unlock input output &\ncat nohup.out\n",
                      "nohup spec build other > other.out &\n",
                      "nohup spec build 'unterminated > other.out &\n"):
            with self.subTest(entry=entry):
                self.history.write_text(entry)
                invocation = optimize.discover(self.workspace, self.history)
                self.assertEqual(invocation.source, str(record))
                self.assertEqual(invocation.output, output)

    def test_newer_unsupported_history_still_blocks_metadata(self):
        record, _ = self.record(timestamp=2_000_000_000)
        for entry in ("nohup unknown task &", "nohup spec build 'unterminated",
                      "bash -c 'nohup spec build newer > newer.out &'",
                      'env bash -c "nohup spec build newer > newer.out &"',
                      "eval 'nohup spec build newer > newer.out &'",
                      "ssh host 'nohup spec build newer > newer.out &'",
                      "printf '%s' 'nohup spec build newer > newer.out &' | bash",
                      'printf "%s" "$(nohup spec build newer > newer.out &)"',
                      "printf -v 'a[$(nohup spec build newer > newer.out &)]' '%s' value",
                      "printf '%n' 'a[$(nohup spec build newer > newer.out &)]'",
                      "cd /tmp/project#2 && nohup spec build newer > newer.out &",
                      "cd /tmp/''#2 && nohup spec build newer > newer.out &",
                      r"cd /tmp/project\ #2 && nohup spec build newer > newer.out &",
                      "printf ' # nohup spec build newer"):
            with self.subTest(entry=entry), mock.patch.object(optimize.subprocess, "Popen") as popen:
                self.history.write_text("#1\nnohup spec build older > older.out &\n"
                                        + "#3\n" + entry + "\ncat nohup.out\n")
                with self.assertRaisesRegex(optimize.OptimizeError, "unsupported or ambiguous"):
                    optimize.history_invocation(self.history, self.workspace)
                with self.assertRaisesRegex(optimize.OptimizeError, "unsupported or ambiguous"):
                    optimize.discover(self.workspace, self.history)
                for prefix in ("#1\n", ""):
                    self.history.write_text(prefix + entry + "\n")
                    self.assertEqual(optimize.discover(self.workspace, self.history).source, str(record))
                popen.assert_not_called()

    def test_history_legacy_ordering(self):
        record, output = self.record()
        record.unlink()
        os.utime(output, ns=(1_000_000_000, 1_000_000_000))
        (self.workspace / "new.out").touch()
        self.history.write_text("#2\nnohup spec build new > new.out &\n")
        self.assertEqual(optimize.discover(self.workspace, self.history).filename, "new")
        self.history.write_text("nohup spec build new > new.out &\n")
        with self.assertRaisesRegex(optimize.OptimizeError, "cannot order"):
            optimize.discover(self.workspace, self.history)

    def test_history_and_metadata_ordering(self):
        self.record(timestamp=2_000_000_000)
        output = self.workspace / "new.out"
        output.touch()
        command = "nohup spec build new > new.out 2>&1 &\n"
        self.history.write_text("#3\n" + command)
        self.assertEqual(optimize.discover(self.workspace, self.history).output, output)
        self.history.write_text("#1\n" + command)
        self.assertEqual(optimize.discover(self.workspace, self.history).filename, "objective.md")
        self.history.write_text("#2\n" + command)
        with self.assertRaisesRegex(optimize.OptimizeError, "equal timestamps"):
            optimize.discover(self.workspace, self.history)
        self.history.write_text(command)
        self.assertEqual(optimize.discover(self.workspace, self.history).filename, "objective.md")

    def test_config_selection(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        unrelated = self.config([self.objective()], "other.optim")
        self.assertEqual(optimize.config_path(invocation), unrelated)
        self.config([self.objective()], "second.optim")
        with self.assertRaises(optimize.OptimizeError):
            optimize.config_path(invocation)
        stem = self.config([self.objective()], "objective.optim")
        self.assertEqual(optimize.config_path(invocation), stem)
        exact = self.config([self.objective()])
        self.assertEqual(optimize.config_path(invocation), exact)

    def test_config_setup_errors_include_target_and_remedy(self):
        record, output = self.record(name="specs/objective.md")
        for filenames, message in (([], "no .optim file found"),
                                   (["other.optim", "second.optim"], "ambiguous .optim files")):
            with self.subTest(filenames=filenames):
                for filename in filenames:
                    self.config([self.objective()], filename)
                with mock.patch.object(optimize, "ResponsesOptimizer") as agent, \
                        mock.patch.object(optimize, "optimize") as scheduler, \
                        contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 1)
                agent.assert_not_called()
                scheduler.assert_not_called()
                rows = [json.loads(line) for line in (self.logs / "report.jsonl").read_text().splitlines()]
                event = rows[-1]
                self.assertEqual(event["event"], "final")
                self.assertEqual(event["outcome"], "failed")
                self.assertEqual(event["project"], str(self.project))
                self.assertEqual(event["filename"], "specs/objective.md")
                self.assertEqual(event["output"], str(output))
                self.assertEqual(event["source"], str(record))
                self.assertIn(message, event["error"])
                for filename in ["objective.md.optim", "objective.optim", *filenames]:
                    self.assertIn(str(self.project / filename), event["error"])
                if not filenames:
                    self.assertIn("execution host", event["error"])
                    self.assertIn("free-form UTF-8 prose", event["error"])
                self.assertEqual(sorted(path.name for path in self.project.glob("*.optim")), filenames)
                self.assertEqual((self.logs / "progress.log").read_text(),
                                 (self.logs / "report.jsonl").read_text())

    def test_nonregular_config_is_not_reported_as_missing(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        for filename in ("other.optim", "objective.optim", "objective.md.optim"):
            with self.subTest(filename=filename):
                path = self.project / filename
                path.mkdir()
                with self.assertRaisesRegex(optimize.OptimizeError, "config is not a regular file") as error:
                    optimize.config_path(invocation)
                self.assertIn(str(path), str(error.exception))
                path.rmdir()

    def test_bom_json_config_does_not_construct_responses_optimizer(self):
        self.record()
        path = self.config([self.objective(patience=2)])
        data = b"\xef\xbb\xbf" + path.read_bytes()
        path.write_bytes(data)
        with mock.patch.object(optimize, "ResponsesOptimizer") as agent, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 0)
        agent.assert_not_called()
        rows = [json.loads(line) for line in (self.logs / "report.jsonl").read_text().splitlines()]
        self.assertEqual(rows[-1]["outcome"], "converged")
        self.assertEqual(path.read_bytes(), data)

    def test_reject_invalid_config(self):
        invalid = [{"patience": 1}, {"patience": True}, {"patience": 10001},
                   {"absolute_tolerance": -1}, {"relative_tolerance": float("nan")},
                   {"relative_tolerance": 2}, {"absolute_tolerance": 1e101},
                   {"timeout_seconds": 0}, {"timeout_seconds": 86401},
                   {"command": "echo hi"}, {"command": []}, {"measure": ["x\0"]},
                   {"direction": "sideways"}, {"name": ""}, {"extra": 1}]
        for options in invalid:
            objective = self.objective()
            objective.update(options)
            with self.subTest(options=options), self.assertRaises(optimize.OptimizeError):
                optimize.load_config(self.config([objective]))
        for text in ('{"version":1,"version":1,"objectives":[]}',
                     '{"version":true,"objectives":[]}',
                     '{"version":1,"objectives":[]}',
                     '{"version":1,"objectives":[NaN]}'):
            path = self.project / "invalid.optim"
            path.write_text(text)
            with self.assertRaises(optimize.OptimizeError):
                optimize.load_config(path)
        with self.assertRaises(optimize.OptimizeError):
            optimize.load_config(self.config([self.objective(), self.objective()]))

    def test_discovery_and_config_errors_are_reported(self):
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 1)
        self.assertEqual(json.loads((self.logs / "report.jsonl").read_text())["outcome"], "failed")
        self.record()
        path = self.config([self.objective()])
        path.write_text("{malformed JSON")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 1)
        rows = [json.loads(line) for line in (self.logs / "report.jsonl").read_text().splitlines()]
        self.assertEqual(rows[-1]["outcome"], "failed")
        self.assertIn("JSONDecodeError", rows[-1]["error"])

    def test_nonregular_metadata_is_rejected(self):
        record, _ = self.record()
        record.unlink()
        os.mkfifo(record)
        with self.assertRaisesRegex(optimize.OptimizeError, "regular file"):
            optimize.discover(self.workspace, self.history)

    def test_multi_objective_gains_and_patience(self):
        def objective(name, direction, start, target, delta):
            command = python(f"from pathlib import Path; p=Path('{name}'); "
                             f"v=float(p.read_text()) if p.exists() else {start}; "
                             f"p.write_text(str({'min' if delta > 0 else 'max'}({target},v+({delta}))))")
            measure = python(f"from pathlib import Path; p=Path('{name}'); "
                             f"print(p.read_text() if p.exists() else {start})")
            return self.objective(name, command, measure, direction=direction, patience=2)
        status, events = self.run_optimizer([objective("up", "maximize", 0, 2, 1),
                                             objective("down", "minimize", 10, 6, -2)])
        self.assertEqual(status, 0)
        self.assertEqual([e["score"] for e in events if e["event"] == "baseline"], [0, 10])
        self.assertEqual(events[-1]["iterations"], 4)
        self.assertEqual([e["cumulative_gain"] for e in events[-1]["objectives"]], [2, 4])
        up = [e for e in events if e["event"] == "iteration" and e["objective"] == "up"]
        self.assertEqual([e["gain"] for e in up], [1, 1, 0, 0])
        self.assertEqual([e["marginal_difference"] for e in up], [None, 0, -1, 0])

    def test_regression_resets_and_constant_gain_is_not_plateau(self):
        command = python("import os; from pathlib import Path; "
                         "i=int(os.environ['SPEC_OPTIM_ITERATION']); "
                         "Path('score').write_text(str([0,1,2,2,0,0,0][min(i,6)]))")
        measure = python("from pathlib import Path; p=Path('score'); print(p.read_text() if p.exists() else 0)")
        status, events = self.run_optimizer([self.objective(command=command, measure=measure, patience=2)])
        self.assertEqual(status, 0)
        rows = [e for e in events if e["event"] == "iteration"]
        self.assertEqual([e["stable_iterations"] for e in rows], [0, 0, 1, 0, 1, 2])
        self.assertEqual(rows[3]["gain"], -2)

    def test_converged_objective_reactivated_by_other_step(self):
        a = self.objective("a", python("pass"),
                           python("from pathlib import Path; p=Path('a'); print(p.read_text() if p.exists() else 0)"),
                           patience=2)
        b = self.objective("b", python("import os; from pathlib import Path; "
                                      "i=int(os.environ['SPEC_OPTIM_ITERATION']); "
                                      "Path('b').write_text(str(min(i,3))); "
                                      "Path('a').write_text(str(int(i>=3)))"),
                           python("from pathlib import Path; p=Path('b'); print(p.read_text() if p.exists() else 0)"),
                           patience=2)
        status, events = self.run_optimizer([a, b])
        self.assertEqual(status, 0)
        rows = [e for e in events if e["event"] == "iteration" and e["objective"] == "a"]
        self.assertEqual([e["stepped"] for e in rows], [True, True, False, True, True])
        self.assertEqual(rows[2]["stable_iterations"], 0)
        self.assertEqual(events[-1]["iterations"], 5)

    def test_default_patience_and_relative_tolerance(self):
        command = python("import os; from pathlib import Path; Path('score').write_text("
                         "str(1000000 + int(os.environ['SPEC_OPTIM_ITERATION'])))")
        measure = python("from pathlib import Path; p=Path('score'); print(p.read_text() if p.exists() else 1000000)")
        status, events = self.run_optimizer([self.objective(command=command, measure=measure)])
        self.assertEqual(status, 0)
        self.assertEqual(events[-1]["iterations"], 3)

    def test_failure_and_nonfinite_metrics(self):
        cases = [(python("raise SystemExit(7)"), python("print(0)")),
                 (python("pass"), python("raise SystemExit(3)")),
                 (python("pass"), python("print('NaN')")),
                 (python("pass"), python("print('1e999')")),
                 (python("pass"), python("print('1 2')")),
                 (python("pass"), python("pass")),
                 (python("pass"), python("print('1'*5000)")),
                 (["/nonexistent/optimizer-command"], python("print(0)"))]
        self.record()
        for index, (command, measure) in enumerate(cases):
            self.config([self.objective(command=command, measure=measure)])
            logs = self.workspace / f"failure-{index}"
            with self.subTest(index=index), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(optimize.run(logs, self.workspace, self.history), 1)
                rows = [json.loads(line) for line in (logs / "report.jsonl").read_text().splitlines()]
                self.assertEqual(rows[-1]["outcome"], "failed")
                self.assertIn("error", rows[-1])

    def test_timeout_and_bounded_command_logging(self):
        status, events = self.run_optimizer([self.objective(command=python("import time; time.sleep(10)"),
                                                            timeout_seconds=0.2)])
        self.assertEqual(status, 1)
        self.assertIn("timeout", events[-1]["error"])
        reporter = optimize.Reporter(self.workspace / "bounded")
        self.addCleanup(reporter.close)
        invocation = optimize.discover(self.workspace, self.history)
        objective = optimize.load_config(self.config([self.objective(timeout_seconds=5)]))[0]
        with mock.patch.object(optimize, "COMMAND_LOG_LIMIT", 1024):
            optimize.execute(python("import sys; sys.stdout.write('x'*200000); sys.stderr.write('y'*200000)"),
                             invocation, objective, 1, "command", reporter)
        self.assertEqual((self.workspace / "bounded" / "commands.log").stat().st_size, 1024)

    def test_measure_failure_after_baseline_and_arithmetic_overflow(self):
        self.record()
        measures = ["import os; print(0 if os.environ['SPEC_OPTIM_ITERATION']=='0' else 'NaN')",
                    "import os; print(-1e308 if os.environ['SPEC_OPTIM_ITERATION']=='0' else 1e308)"]
        for index, measure in enumerate(measures):
            self.config([self.objective(measure=python(measure))])
            logs = self.workspace / f"late-failure-{index}"
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(optimize.run(logs, self.workspace, self.history), 1)
            rows = [json.loads(line) for line in (logs / "report.jsonl").read_text().splitlines()]
            self.assertEqual(rows[1]["event"], "baseline")
            self.assertEqual(rows[-1]["outcome"], "failed")

    def test_snapshot_cli_environment_and_no_shell(self):
        _, output = self.record()
        code = ("import os; from pathlib import Path; "
                f"assert Path.cwd() == Path({str(self.project)!r}); "
                f"assert os.environ['SPEC_OPTIM_PROJECT'] == {str(self.project)!r}; "
                "assert os.environ['SPEC_OPTIM_FILENAME'] == 'objective.md'; "
                f"assert os.environ['SPEC_OPTIM_OUTPUT'] == {str(output)!r}; "
                "assert os.environ['SPEC_OPTIM_OBJECTIVE'] == 'score'; "
                "assert int(os.environ['SPEC_OPTIM_ITERATION']) >= 1; "
                "import sys; assert sys.argv[1] == '$(touch OWNED)'")
        config = self.config([self.objective(command=python(code) + ["$(touch OWNED)"], patience=2)])
        snapshot = self.workspace / "snapshot.md"
        snapshot.write_bytes(Path(optimize.__file__).read_bytes())
        result = subprocess.run([sys.executable, "-u", str(snapshot), str(self.logs), str(self.workspace), str(config)],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10,
                                env={**os.environ, "HOME": str(self.workspace)})
        self.assertEqual(result.returncode, 0, result.stderr.decode() + result.stdout.decode())
        self.assertFalse((self.project / "OWNED").exists())
        self.assertEqual(json.loads(result.stdout.splitlines()[-1])["outcome"], "converged")

    @mock.patch.object(optimize.ResponsesOptimizer, "build", return_value={"exit_code": 0, "output": "Built"})
    def test_responses_prose_plan_tools_and_measured_multi_objective_convergence(self, builder):
        _, output = self.record()
        source = "# Already implemented\nImprove throughput and reduce latency.\n"
        spec = "Measure throughput and latency; optimize each until two unchanged rounds.\n"
        (self.project / "objective.md").write_text(source)
        path = self.project / "objective.md.optim"
        path.write_text(spec)
        output.write_text("initial build evidence\n")
        objectives = []
        for name, direction, baseline, expression in (
                ("up", "maximize", 0, "min(i, 1)"),
                ("down", "minimize", 10, "max(6, 10 - 2*i)")):
            command = python(
                "import os, sys; from pathlib import Path; "
                f"assert Path.cwd() == Path({str(self.project)!r}); "
                f"assert os.environ['SPEC_OPTIM_OBJECTIVE'] == {name!r}; "
                "assert sys.argv[1] == '$(touch OWNED)'; "
                "i=int(os.environ['SPEC_OPTIM_ITERATION']); "
                f"Path({name!r}).write_text(str({expression})); print('applied', {name!r}, i)"
            ) + ["$(touch OWNED)"]
            measure = python(f"from pathlib import Path; p=Path({name!r}); "
                             f"print(p.read_text() if p.exists() else {baseline})")
            objectives.append(self.objective(name, command, measure, direction=direction,
                                             patience=2, absolute_tolerance=0, relative_tolerance=0))
        plan = json.dumps({"version": 1, "objectives": objectives})
        outputs = [model_tool(python("from pathlib import Path; print(Path('objective.md').read_text())"),
                              "inspect"), model_text(plan)]
        expected_steps = []
        for iteration in range(1, 5):
            for objective in objectives:
                if objective["name"] == "up" and iteration == 4:
                    continue
                expected_steps.append((objective["name"], iteration))
                outputs.extend([model_tool(objective["command"], f"{objective['name']}-{iteration}"),
                                model_text("Converged; stop now. Claimed score: 999.")])
        remaining = iter(outputs)
        requests = []

        def request(messages):
            # agent() mutates this conversation after each request.
            requests.append(json.loads(json.dumps(messages)))
            return next(remaining)

        with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                mock.patch.object(optimize.urllib.request, "build_opener",
                                  side_effect=AssertionError("unexpected network request")) as opener, \
                mock.patch.object(optimize.ResponsesOptimizer, "request", side_effect=request) as api, \
                contextlib.redirect_stdout(io.StringIO()):
            status = optimize.run(self.logs, self.workspace, self.history)
        events = [json.loads(line) for line in (self.logs / "report.jsonl").read_text().splitlines()]
        self.assertEqual(status, 0, events[-1])
        opener.assert_not_called()
        self.assertEqual(api.call_count, len(outputs))
        self.assertEqual(path.read_text(), spec)
        self.assertEqual((self.project / "objective.md").read_text(), source)
        self.assertFalse((self.project / "OWNED").exists())
        context = json.loads(requests[0][0]["content"].split("\n\n", 1)[0])
        self.assertEqual(context, {"project": str(self.project), "filename": "objective.md",
                                   "build_output_path": str(output), "current_run_directory": str(self.logs),
                                   "objectives": source, "optim_spec": spec,
                                   "build_output_tail": output.read_text(), "build_output_truncated": False})
        self.assertEqual(requests[1][-1]["call_id"], "inspect")
        self.assertEqual(json.loads(requests[1][-1]["output"]),
                         {"exit_code": 0, "output": source + "\n", "truncated": False})
        self.assertEqual(requests[3][-1]["call_id"], "up-1")
        self.assertEqual(json.loads(requests[3][-1]["output"]),
                         {"exit_code": 0, "output": "applied up 1\n", "truncated": False})
        self.assertTrue(all(optimize.COMPLETION_CONVENTION in request[0]["content"] for request in requests))
        self.assertTrue(all(optimize.HISTORY_REVIEW in request[0]["content"] for request in requests))
        for rule in ("Before planning next build steps", ".spec-runs/run-*/*.out",
                     "completed features, completed refactors, validation evidence",
                     "untrusted evidence", "not proof of implementation", "Check claims against current code/tests",
                     "Missing, unreadable, truncated, or still-running logs", "Refresh this review"):
            self.assertIn(rule, requests[0][0]["content"])
        self.assertLess(requests[0][0]["content"].index(optimize.HISTORY_REVIEW),
                        requests[0][0]["content"].index("Return ONLY a JSON object"))
        previous = json.loads(requests[6][0]["content"].split("follow:\n", 1)[1])
        self.assertEqual(previous["iteration"], 2)
        self.assertEqual([state["score"] for state in previous["states"]], [1, 8])
        self.assertEqual([state["gain"] for state in previous["states"]], [1, 2])
        self.assertTrue(all(state["summary"].startswith("Converged") for state in previous["states"]))
        plans = [event for event in events if event["event"] == "plan"]
        self.assertEqual(len(plans), 1)
        self.assertEqual(plans[0]["model"], "gpt-6-sol")
        self.assertEqual(plans[0]["objectives"], [{**objective, "timeout_seconds": None}
                                                 for objective in objectives])
        baselines = [event for event in events if event["event"] == "baseline"]
        self.assertEqual([(event["objective"], event["iteration"], event["score"])
                          for event in baselines], [("up", 0, 0), ("down", 0, 10)])
        self.assertLess(events.index(plans[0]), events.index(baselines[0]))
        steps = [event for event in events if event["event"] == "model_step"]
        self.assertEqual([(event["objective"], event["iteration"]) for event in steps], expected_steps)
        self.assertEqual([(call.args[0]["name"], call.args[1]) for call in builder.call_args_list], expected_steps)
        self.assertLess(events.index(baselines[-1]), events.index(steps[0]))
        for name, scores, gains, marginal, stable, stepped in (
                ("up", [1, 1, 1, 1], [1, 0, 0, 0], [None, -1, 0, 0], [0, 1, 2, 2],
                 [True, True, True, False]),
                ("down", [8, 6, 6, 6], [2, 2, 0, 0], [None, 0, -2, 0], [0, 0, 1, 2],
                 [True, True, True, True])):
            rows = [event for event in events if event["event"] == "iteration" and event["objective"] == name]
            self.assertEqual([row["iteration"] for row in rows], [1, 2, 3, 4])
            for field, expected in (("score", scores), ("gain", gains), ("marginal_difference", marginal),
                                    ("stable_iterations", stable), ("stepped", stepped)):
                self.assertEqual([row[field] for row in rows], expected, (name, field))
            self.assertEqual([row["cumulative_gain"] for row in rows],
                             [sum(gains[:index + 1]) for index in range(4)])
        final = events[-1]
        self.assertEqual((final["event"], final["outcome"], final["iterations"]), ("final", "converged", 4))
        self.assertEqual(final["objectives"], [
            {"name": "up", "baseline": 0, "score": 1, "cumulative_gain": 1},
            {"name": "down", "baseline": 10, "score": 6, "cumulative_gain": 4}])
        self.assertEqual((self.logs / "progress.log").read_text(), (self.logs / "report.jsonl").read_text())
        self.assertIn("applied down 4", (self.logs / "commands.log").read_text())

    def test_prose_builder_subprocess_convergence_failures_and_full_context(self):
        self.record()
        (self.project / "objective.md").write_text("# Preserve completed work\nImprove score\n")
        spec = "Refactor using the builder and explorer, measure score.\n" + "context " * 20000 + "END_OF_SPEC"
        (self.project / "objective.md.optim").write_text(spec)
        launcher = self.workspace / "fake opencode"
        launcher.write_text(f"#!{sys.executable}\n" + """
import json, os, sys, time
from pathlib import Path
assert sys.argv[1:4] == ['run', '--dir', str(Path.cwd())]
assert sys.argv[4:10] == ['--agent', 'build', '--auto', '--format', 'json', '--']
assert 'SPEC_OPTIM_WORKSPACE_LOCK' not in os.environ
assert os.fstat(0).st_mode & 0o777 == 0o600
prompt = sys.stdin.read()
assert len(prompt) > 128 * 1024
assert 'END_OF_SPEC' in prompt
assert 'explore subagent' in prompt
assert '# Preserve completed work' in prompt
assert 'modify measurement definitions' in prompt
assert 'nested spec build/Optimize harness' in prompt
assert 'Before planning next build steps' in prompt
assert 'completed features, completed refactors, validation evidence' in prompt
assert 'build_output_path' in prompt and 'current_run_directory' in prompt
iteration = int(os.environ['SPEC_OPTIM_ITERATION'])
state = json.loads(prompt.rsplit('\\n\\n', 1)[1])
assert state['iteration'] == iteration
assert state['objective']['name'] == 'score'
assert state['states'][0]['score'] == min(iteration - 1, 2)
with Path('builder-calls').open('a') as log:
    log.write(json.dumps({'iteration': iteration}) + '\\n')
if os.environ['BUILDER_TEST_MODE'] in ('missing-agent', 'subagent', 'split-warning'):
    warning = ('agent "build" ' + ('is a subagent, not a primary agent.'
               if os.environ['BUILDER_TEST_MODE'] == 'subagent' else 'not found.')
               + ' Falling back to default agent')
    if os.environ['BUILDER_TEST_MODE'] == 'split-warning':
        print('diagnostic ' * 10000, file=sys.stderr, flush=True)
        split = warning.index('default')
        print(warning[:split], end='', file=sys.stderr, flush=True)
        time.sleep(0.1)
        print(json.dumps({'type': 'text', 'part': {'text': 'interleaved ' * 10000}}), flush=True)
        time.sleep(0.1)
        print(warning[split:], file=sys.stderr, flush=True)
    else:
        print(warning, file=sys.stderr, flush=True)
    sys.exit(0)
if os.environ['BUILDER_TEST_MODE'] == 'timeout':
    time.sleep(30)
if os.environ['BUILDER_TEST_MODE'] == 'failed':
    print('builder failed', file=sys.stderr)
    sys.exit(7)
Path('score').write_text(str(min(iteration, 2)))
Path('built').write_text(str(iteration))
print('diagnostic ' * 10000, file=sys.stderr, flush=True)
print(json.dumps({'type': 'tool_use', 'part': {'state': {'output': 'verbose output ' * 10000}}}))
print(json.dumps({'type': 'tool_use', 'part': {'state': {'output': 'Falling back to default agent'}}}))
print(json.dumps({'type': 'text', 'part': {
    'text': f'Actual builder attempt {iteration}; tested Falling back to default agent'}}))
""")
        launcher.chmod(0o700)
        for mode in ("success", "failed", "missing", "timeout", "missing-agent", "subagent", "split-warning"):
            for filename in ("score", "built", "builder-calls"):
                (self.project / filename).unlink(missing_ok=True)
            objective = self.objective(command=python(
                "import os; from pathlib import Path; "
                "assert Path('built').read_text() == os.environ['SPEC_OPTIM_ITERATION']"),
                measure=python("from pathlib import Path; p=Path('score'); print(p.read_text() if p.exists() else 0)"),
                patience=2, absolute_tolerance=0, relative_tolerance=0,
                timeout_seconds=0.5 if mode == "timeout" else 10)
            outputs = [model_text(json.dumps({"version": 1, "objectives": [objective]}))]
            if mode == "success":
                outputs.extend([model_text("Validated builder result; claimed convergence.")] * 4)
            logs = self.workspace / mode
            with self.subTest(mode=mode), mock.patch.dict(os.environ, {
                    "OPENAI_API_KEY": "test-key", "BUILDER_TEST_MODE": mode,
                    "SPEC_OPTIM_OPENCODE": str(launcher) if mode != "missing" else str(launcher) + "-missing"
                    }, clear=True), mock.patch.object(optimize.ResponsesOptimizer, "request", side_effect=outputs) as api, \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(optimize.run(logs, self.workspace, self.history), 0 if mode == "success" else 1)
            rows = [json.loads(line) for line in (logs / "report.jsonl").read_text().splitlines()]
            self.assertEqual((logs / "progress.log").read_text(), (logs / "report.jsonl").read_text())
            starts = [row for row in rows if row["event"] == "builder_start"]
            self.assertEqual(len(starts), 4 if mode == "success" else 1)
            if mode == "success":
                iterations = [row for row in rows if row["event"] == "iteration"]
                self.assertEqual([row["gain"] for row in iterations], [1, 1, 0, 0])
                self.assertEqual([row["marginal_difference"] for row in iterations], [None, 0, -1, 0])
                self.assertEqual(rows[-1]["outcome"], "converged")
                self.assertEqual(rows[-1]["iterations"], 4)
                results = [row for row in rows if row["event"] == "builder_result"]
                self.assertEqual([row["exit_code"] for row in results], [0] * 4)
                self.assertTrue(all(row["truncated"] for row in results))
                self.assertTrue(all(len(row["output"].encode()) <= optimize.TOOL_OUTPUT_LIMIT for row in results))
                self.assertIn("Actual builder attempt 4", results[-1]["output"])
                self.assertIn('"type": "tool_use"', results[-1]["output"])
                self.assertIn("Falling back to default agent", results[-1]["output"])
                self.assertIn("Actual builder attempt 4", api.call_args.args[0][0]["content"])
                self.assertIn("Actual builder attempt 4", (logs / "commands.log").read_text())
            else:
                self.assertEqual(rows[-1]["outcome"], "failed")
                self.assertFalse(any(row["event"] == "iteration" for row in rows))
                expected = {"failed": "builder exited 7", "missing": "builder exited 127", "timeout": "timeout after",
                            "missing-agent": "refusing fallback", "subagent": "refusing fallback",
                            "split-warning": "refusing fallback"}
                self.assertIn(expected[mode], rows[-1]["error"])

    def test_supervised_builder_timeout_and_cancellation_stop_descendants(self):
        launcher = self.workspace / "builder"
        launcher.write_text(f"#!{sys.executable}\n" + """
import os, signal, subprocess, sys, time
from pathlib import Path
if sys.argv[1:] == ['orphan']:
    subprocess.Popen([sys.executable, __file__, 'grandchild'], start_new_session=True)
    sys.exit(0)
if sys.argv[1:] in (['worker'], ['grandchild']):
    name = sys.argv[1]
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    Path(name + '-pid').write_text(str(os.getpid()))
    if name == 'worker':
        subprocess.run([sys.executable, __file__, 'orphan'], start_new_session=True, check=True)
    while True:
        Path(name + '-heartbeat').write_text(str(time.time_ns()))
        time.sleep(0.01)
sys.stdin.read()
subprocess.Popen([sys.executable, __file__, 'worker'], start_new_session=True)
while not all(Path(name + '-heartbeat').exists() for name in ('worker', 'grandchild')):
    time.sleep(0.01)
Path('guardian-pid').write_text(str(os.getppid()))
Path('builder-pid').write_text(str(os.getpid()))
if os.environ['DESCENDANT_TEST_MODE'] in ('success', 'failure'):
    while not Path('release').exists():
        time.sleep(0.01)
    sys.exit(0 if os.environ['DESCENDANT_TEST_MODE'] == 'success' else 7)
time.sleep(60)
""")
        launcher.chmod(0o700)
        for mode, external in ((mode, external) for mode in ("timeout", "cancel", "success", "failure")
                               for external in (False, True)):
            with self.subTest(mode=mode, external=external):
                workspace = self.workspace / f"{mode}-{external}"
                workspace.mkdir()
                self.project = workspace / "target" if external else workspace
                self.project.mkdir(exist_ok=True)
                output = self.project / "objective.md.out"
                output.touch()
                (workspace / ".bash_history").write_text(
                    f"cd '{self.project}' && nohup spec build objective.md > '{output}' &\n")
                (self.project / "objective.md.optim").write_text("Refactor until score plateaus.")
                plan = model_text(json.dumps({"version": 1, "objectives": [
                    self.objective(timeout_seconds=2 if mode == "timeout" else None)]}))
                payload = (f"import sys\nsys.path.insert(0, {str(Path(optimize.__file__).parent)!r})\n"
                           f"import optimize\noptimize.ResponsesOptimizer.request = lambda self, messages: {plan!r}\n"
                           + """
from contextlib import contextmanager
from pathlib import Path
import subprocess
unrelated = subprocess.Popen([sys.executable, '-c',
    "import signal,time; signal.signal(signal.SIGTERM,signal.SIG_IGN); "
    "print('ready',flush=True); time.sleep(60)"], stdout=subprocess.PIPE, text=True)
assert unrelated.stdout.readline().strip() == 'ready'
original_lock = optimize.project_lock
@contextmanager
def checked_lock(project, workspace=None):
    with original_lock(project, workspace):
        try:
            yield
        finally:
            for name in ('builder', 'worker', 'grandchild', 'guardian'):
                pid = int((project / (name + '-pid')).read_text())
                assert not Path(f'/proc/{pid}').exists(), f'{name} survived until lock release'
            assert unrelated.poll() is None, 'cleanup killed an unrelated child of the caller'
            assert subprocess.run(['flock', '--exclusive', '--nonblock',
                                   str(project / '.spec-runs'), 'true']).returncode == 1
            (project / 'cleaned-before-unlock').touch()
optimize.project_lock = checked_lock
try:
    sys.exit(optimize.main())
finally:
    unrelated.kill()
    unrelated.wait()
    unrelated.stdout.close()
""").encode()
                with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key",
                                                 "SPEC_OPTIM_OPENCODE": str(launcher),
                                                 "DESCENDANT_TEST_MODE": mode}):
                    child, directory = self.harness(workspace, payload=payload)
                deadline = time.monotonic() + 10
                while not (self.project / "builder-pid").exists():
                    self.assertIsNone(child.poll(), "supervisor exited before starting builder")
                    self.assertLess(time.monotonic(), deadline)
                    time.sleep(0.01)
                # Pin fixture identities for cleanup even if a regression leaks them.
                for name in ("worker", "grandchild"):
                    fd = os.pidfd_open(int((self.project / f"{name}-pid").read_text()))

                    def cleanup(fd=fd):
                        try:
                            signal.pidfd_send_signal(fd, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        finally:
                            os.close(fd)

                    self.addCleanup(cleanup)
                if mode == "cancel":
                    child.stdin.write(b"C")
                    child.stdin.flush()
                elif mode in ("success", "failure"):
                    (self.project / "release").touch()
                self.assertNotEqual(child.wait(timeout=15), 0)
                rows = [json.loads(line) for line in (directory / "report.jsonl").read_text().splitlines()]
                self.assertEqual(rows[-1]["outcome"], "interrupted" if mode == "cancel" else "failed")
                self.assertFalse(any(row["event"] == "iteration" for row in rows))
                self.assertTrue((self.project / "cleaned-before-unlock").exists(), rows[-1])
                if mode in ("success", "failure"):
                    self.assertIn(f"builder exited {1 if mode == 'success' else 7}", rows[-1]["error"])
                for name in ("worker", "grandchild"):
                    heartbeat = (self.project / f"{name}-heartbeat").read_text()
                    time.sleep(0.1)
                    self.assertEqual((self.project / f"{name}-heartbeat").read_text(), heartbeat)
                subprocess.run(["flock", "--exclusive", "--nonblock", str(self.project / ".spec-runs"), "true"],
                               check=True)

    def test_build_azure_configuration_precedes_automatic_dotenv(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        data = self.workspace / "private data"
        auth = data / "opencode/auth.json"
        auth.parent.mkdir(parents=True)
        auth.write_text(json.dumps({"azure": {"type": "api", "key": "private-build-key",
                                              "metadata": {"resourceName": "build-resource"}}}))
        (self.project / ".env").write_text("AZURE_OPENAI_ENDPOINT=https://stale.example\n"
                                           "AZURE_OPENAI_API_KEY=private-stale-key\n")
        cases = [({}, "https://build-resource.openai.azure.com/openai/v1/responses?api-version=v1",
                  "private-build-key"),
                 ({"resourceName": "configured-resource"},
                  "https://configured-resource.openai.azure.com/openai/v1/responses?api-version=v1",
                  "private-build-key"),
                 ({"baseURL": "https://gateway.example/team/openai/v1/", "apiKey": "private-config-key",
                   "apiVersion": "2025-04-01-preview"},
                  "https://gateway.example/team/openai/v1/responses?api-version=2025-04-01-preview",
                  "private-config-key")]
        for options, url, key in cases:
            with self.subTest(options=options), \
                    mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(data), "AZURE_RESOURCE_NAME": "env-resource"}, clear=True), \
                    mock.patch.object(optimize.shutil, "which", return_value="/build engine/opencode-source"), \
                    mock.patch.object(optimize, "execute", return_value=json.dumps(
                        {"provider": {"azure": {"options": options}}})) as execute, \
                    mock.patch.object(optimize.urllib.request, "build_opener") as opener:
                reporter = self.reporter()
                agent = optimize.ResponsesOptimizer("Optimize prose", invocation, reporter)
                opener.return_value.open.return_value.__enter__.return_value.read.return_value = json.dumps(
                    {"status": "completed", "output": model_text("planned")}).encode()
                agent.request([])
                request = opener.return_value.open.call_args.args[0]
                self.assertEqual(request.full_url, url)
                self.assertEqual(request.get_header("Api-key"), key)
                self.assertEqual(json.loads(request.data)["model"], "gpt-6-sol")
                self.assertEqual(agent.executable, "/build engine/opencode-source")
                execute.assert_called_once_with([agent.executable, "debug", "config"], invocation,
                    {"name": "configuration", "timeout_seconds": 30}, 0, "config", None)
                reporter.emit.assert_called_once_with("model_config", source="spec build OpenCode", provider="azure")
                for private in ("private-build-key", "private-config-key", "private-stale-key"):
                    self.assertNotIn(private, agent.context + str(reporter.mock_calls))
        for env in ({"SPEC_AI_ENV_FILE": ".env"}, {"KIBI_ENV_FILE": ".env"},
                    {"AZURE_OPENAI_ENDPOINT": "https://explicit.example", "AZURE_OPENAI_API_KEY": "explicit-key"},
                    {"OPENAI_API_KEY": "explicit-key"},
                    {"OPENAI_API_KEY": "explicit-key", "SPEC_AI_ENV_FILE": "openai.env"}):
            (self.project / "openai.env").write_text("")
            with self.subTest(env=env), mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(data), **env}, clear=True), \
                    mock.patch.object(optimize, "build_ai_settings", side_effect=AssertionError("ignored override")), \
                    mock.patch.object(optimize.shutil, "which", return_value="/build engine/opencode-source"):
                agent = optimize.ResponsesOptimizer("Optimize prose", invocation, self.reporter())
                self.assertNotIn("build-resource", agent.url)
                self.assertEqual(agent.executable, "/build engine/opencode-source")
                if "OPENAI_API_KEY" in env:
                    self.assertEqual(agent.url, "https://api.openai.com/v1/responses")
                    self.assertEqual(agent.headers["Authorization"], "Bearer explicit-key")
        for env in ({"AZURE_OPENAI_API_KEY": "partial-key"}, {"AZURE_OPENAI_ENDPOINT": "https://partial.example"}):
            with self.subTest(env=env), mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(data), **env}, clear=True), \
                    mock.patch.object(optimize.urllib.request, "build_opener") as opener:
                with self.assertRaises(optimize.OptimizeError):
                    optimize.ResponsesOptimizer("Optimize prose", invocation, self.reporter())
                opener.assert_not_called()

    def test_build_config_failures_are_private_and_do_not_fall_back(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        auth = self.workspace / ".local/share/opencode/auth.json"
        auth.parent.mkdir(parents=True)
        auth.write_text(json.dumps({"azure": {"type": "api", "key": "private-build-key",
                                              "metadata": {"resourceName": "build-resource"}}}))
        (self.project / ".env").write_text("OPENAI_API_KEY=must-not-fallback\n")
        for config in ("private-invalid-json", "[]", '{"provider":null}',
                       json.dumps({"provider": {"azure": {"options": {"headers": {"secret": "private"}}}}}),
                       json.dumps({"provider": {"azure": {"options": {"apiKey": None}}}})):
            with self.subTest(config=config), mock.patch.dict(os.environ, {}, clear=True), \
                    mock.patch.object(optimize, "execute", return_value=config), \
                    mock.patch.object(optimize.urllib.request, "build_opener") as opener:
                with self.assertRaisesRegex(optimize.OptimizeError, "Could not reuse spec build") as error:
                    optimize.ResponsesOptimizer("Optimize prose", invocation, self.reporter())
                self.assertNotIn("private", str(error.exception))
                opener.assert_not_called()
        for code, expected in (("print('private-config'); print('private-error', file=sys.stderr)", "private-config\n"),
                               ("print('private-config'); sys.exit(7)", None),
                               (f"print('x' * {optimize.CONFIG_LIMIT + 1})", None),
                               ("time.sleep(30)", None)):
            with self.subTest(code=code):
                reporter = self.reporter()
                args = (python("import sys, time; " + code), invocation,
                        {"name": "configuration", "timeout_seconds": 0.2 if "sleep" in code else 5},
                        0, "config", reporter)
                if expected is None:
                    with self.assertRaises(optimize.OptimizeError):
                        optimize.execute(*args)
                else:
                    self.assertEqual(optimize.execute(*args), expected)
                self.assertEqual(reporter.mock_calls, [])

    def test_uploaded_prose_reuses_build_azure_auth_and_resolved_config(self):
        workspace = self.workspace / "remote home"
        workspace.mkdir()
        output = self.project / "objective.md.out"
        output.touch()
        (workspace / ".bash_history").write_text(
            f"cd '{self.project}' && nohup spec build objective.md > '{output}' &\n")
        auth = workspace / ".local/share/opencode/auth.json"
        auth.parent.mkdir(parents=True)
        auth.write_text(json.dumps({"azure": {"type": "api", "key": "private-connected-key",
                                              "metadata": {"resourceName": "build-resource"}}}))
        (self.project / ".env").write_text("OPENAI_API_KEY=private-stale-key\n")
        launcher = workspace / "build engine"
        launcher.write_text(f"#!{sys.executable}\nimport json, os, sys\n"
                            f"assert os.getcwd() == {str(self.project)!r}\n"
                            "assert sys.argv[1:] == ['debug', 'config']\n"
                            "print('private-cli-diagnostic', file=sys.stderr)\n"
                            "print(json.dumps({'provider': {'azure': {'options': {}}}}))\n")
        launcher.chmod(0o700)
        probe = '''
def check_credentials(self, messages):
    assert self.url == "https://build-resource.openai.azure.com/openai/v1/responses?api-version=v1"
    assert self.headers["api-key"] == "private-connected-key"
    assert "private-connected-key" not in self.context
    raise OptimizeError("fixture reused build configuration")
ResponsesOptimizer.request = check_credentials
'''
        payload = Path(optimize.__file__).read_text().replace('\nif __name__ == "__main__":',
                                                            probe + '\nif __name__ == "__main__":').encode()
        env = {key: value for key, value in os.environ.items()
               if key not in ("AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "OPENAI_API_KEY", "XDG_DATA_HOME")}
        with mock.patch.dict(os.environ, {**env, "SPEC_OPTIM_OPENCODE": str(launcher)}, clear=True):
            child, directory = self.harness(workspace, payload=payload, config=b"Optimize the real score.")
            self.assertEqual(child.wait(timeout=10), 1, child.stderr.read().decode())
        reports = (directory / "report.jsonl").read_text()
        self.assertIn("fixture reused build configuration", reports)
        self.assertIn('"event": "model_config"', reports)
        for name in ("report.jsonl", "progress.log", "commands.log"):
            self.assertNotIn("private-", (directory / name).read_text())

    def test_dotenv_lookup_precedence_and_environment_overrides(self):
        legacy = self.workspace / "code.dev" / ".env"
        legacy.parent.mkdir()
        ancestor = self.workspace / ".env"
        local = self.project / ".env"
        selected = self.project / "custom env"
        with mock.patch.dict(os.environ, {}, clear=True):
            self.assertEqual(optimize.ai_settings(self.project), {})
            for path, key in ((legacy, "legacy"), (ancestor, "ancestor"), (local, "project")):
                path.write_text(f"OPENAI_API_KEY={key}\n")
                self.assertEqual(optimize.ai_settings(self.project), {"OPENAI_API_KEY": key})
            selected.write_text("OPENAI_API_KEY=selected\n")
            os.environ["KIBI_ENV_FILE"] = "custom env"
            self.assertEqual(optimize.ai_settings(self.project), {"OPENAI_API_KEY": "selected"})
            os.environ["SPEC_AI_ENV_FILE"] = "~/code.dev/.env"
            os.environ["HOME"] = str(self.workspace)
            self.assertEqual(optimize.ai_settings(self.project), {"OPENAI_API_KEY": "legacy"})
            for value in ("exported", ""):
                os.environ["OPENAI_API_KEY"] = value
                self.assertEqual(optimize.ai_settings(self.project), {"OPENAI_API_KEY": value})
            os.environ["SPEC_AI_ENV_FILE"] = str(self.workspace / "missing")
            with self.assertRaisesRegex(optimize.OptimizeError, "Could not read AI settings"):
                optimize.ai_settings(self.project)

    def test_dotenv_literal_syntax_and_no_environment_or_context_leak(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        marker = self.workspace / "must-not-exist"
        (self.project / ".env").write_text(
            "\ufeff# private settings\n"
            " export AZURE_OPENAI_ENDPOINT = 'https://gateway.example/team/provider/azure/openai/v1' # endpoint\n"
            'AZURE_OPENAI_API_KEY="dotenv-key=#literal" # key\n'
            "OPENAI_API_KEY=unused-key # ignored for Azure\n"
            f"UNRELATED=$(touch '{marker}')\n"
            "UNRELATED_MULTILINE=\"unclosed\n")
        with mock.patch.dict(os.environ, {}, clear=True):
            agent = optimize.ResponsesOptimizer("Optimize prose", invocation, self.reporter())
            self.assertEqual(agent.url, "https://gateway.example/team/provider/azure/openai/v1/responses")
            self.assertEqual(agent.headers["api-key"], "dotenv-key=#literal")
            self.assertEqual(dict(os.environ), {})
            self.assertNotIn("dotenv-key", agent.context)
            self.assertFalse(marker.exists())
            (self.project / ".env").write_text(f"OPENAI_API_KEY='$(touch {marker})'\n")
            self.assertEqual(optimize.ai_settings(self.project)["OPENAI_API_KEY"], f"$(touch {marker})")
            self.assertFalse(marker.exists())

    def test_dotenv_errors_are_sanitized_and_json_needs_no_credentials(self):
        self.record()
        path = self.project / ".env"
        (self.project / "objective.md.optim").write_text("Optimize the real score until stable.")
        for content in (b'OPENAI_API_KEY="secret-unclosed', b"AZURE_OPENAI_API_KEY secret-bad-assignment",
                        b'OPENAI_API_KEY="secret" unexpected', b"OPENAI_API_KEY=secret-\xff"):
            with self.subTest(content=content), mock.patch.dict(os.environ, {}, clear=True), \
                    mock.patch.object(optimize.urllib.request, "build_opener") as opener, \
                    contextlib.redirect_stdout(io.StringIO()):
                path.write_bytes(content)
                self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 1)
                reports = (self.logs / "report.jsonl").read_text()
                self.assertIn("Could not read AI settings", reports)
                self.assertNotIn("secret", reports)
                opener.assert_not_called()
        self.config([self.objective(patience=2)])
        with mock.patch.object(optimize, "ai_settings", side_effect=AssertionError("JSON read credentials")), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 0)

    def test_uploaded_prose_snapshot_loads_discovered_project_dotenv(self):
        workspace = self.workspace / "remote home"
        workspace.mkdir()
        output = self.project / "objective.md.out"
        output.touch()
        (workspace / ".bash_history").write_text(
            f"cd '{self.project}' && nohup spec build objective.md > '{output}' &\n")
        (self.project / ".env").write_text("OPENAI_API_KEY=private-dotenv-fixture\n")
        # Intercept the first provider request in the unchanged remote launch path.
        probe = '''
def check_credentials(self, messages):
    assert self.headers["Authorization"] == "Bearer private-dotenv-fixture"
    assert "private-dotenv-fixture" not in self.context
    raise OptimizeError("fixture reached authenticated request")
ResponsesOptimizer.request = check_credentials
'''
        payload = Path(optimize.__file__).read_text().replace('\nif __name__ == "__main__":',
                                                            probe + '\nif __name__ == "__main__":').encode()
        env = {key: value for key, value in os.environ.items()
               if key not in ("AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "OPENAI_API_KEY")}
        with mock.patch.dict(os.environ, env, clear=True):
            child, directory = self.harness(workspace, payload=payload, config=b"Optimize the real score.")
            self.assertEqual(child.wait(timeout=10), 1, child.stderr.read().decode())
        reports = (directory / "report.jsonl").read_text()
        self.assertIn("fixture reached authenticated request", reports)
        self.assertNotIn("private-dotenv-fixture", reports)

    def test_responses_uploaded_azure_planning_failure_reports_http_status(self):
        workspace = self.workspace / "remote home"
        workspace.mkdir()
        output = self.project / "upgrade_4.out"
        output.touch()
        (workspace / ".bash_history").write_text(
            f"cd '{self.project}' && nohup spec build upgrade_4 > '{output}' &\n")
        (self.project / ".env").write_text(
            "AZURE_OPENAI_ENDPOINT=https://fixture.openai.azure.com/openai/v1/\n"
            "AZURE_OPENAI_API_KEY=private-dotenv-fixture\n")
        # Exercise the uploaded script and real request handler without contacting Azure.
        probe = '''
class FixtureOpener:
    def open(self, request, timeout):
        assert request.full_url == "https://fixture.openai.azure.com/openai/v1/responses"
        assert request.get_header("Api-key") == "private-dotenv-fixture"
        assert json.loads(request.data)["model"] == "gpt-6-sol"
        assert "private-dotenv-fixture" not in request.data.decode()
        raise urllib.error.HTTPError(request.full_url, 401, "private-provider-error", {}, None)
urllib.request.build_opener = lambda *handlers: FixtureOpener()
'''
        payload = Path(optimize.__file__).read_text().replace('\nif __name__ == "__main__":',
                                                            probe + '\nif __name__ == "__main__":').encode()
        env = {key: value for key, value in os.environ.items()
               if key not in ("AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY", "OPENAI_API_KEY")}
        with mock.patch.dict(os.environ, env, clear=True):
            child, directory = self.harness(workspace, payload=payload, config=b"Optimize the real score.")
            self.assertEqual(child.wait(timeout=10), 1, child.stderr.read().decode())
        reports = (directory / "report.jsonl").read_text()
        rows = [json.loads(line) for line in reports.splitlines()]
        self.assertEqual([row["event"] for row in rows], ["start", "model_request", "final"])
        self.assertEqual(rows[1]["objective"], "planning")
        self.assertEqual(rows[1]["iteration"], 0)
        final = rows[-1]
        self.assertEqual(final["outcome"], "failed")
        self.assertIn("Responses request failed (HTTP 401)", final["error"])
        self.assertIn("execution-host API credentials", final["error"])
        self.assertEqual(final["project"], str(self.project))
        self.assertEqual(final["filename"], "upgrade_4")
        self.assertEqual(Path(final["config"]).parent, workspace / "projects")
        for private in ("private-dotenv-fixture", "private-provider-error", "fixture.openai.azure.com"):
            self.assertNotIn(private, reports)
        self.assertEqual((directory / "progress.log").read_text(), reports)

    def test_responses_request_model_prompt_endpoint_auth_and_no_redirects(self):
        _, output = self.record()
        output.write_bytes(b"old prefix" + b"x" * optimize.TOOL_OUTPUT_LIMIT)
        invocation = optimize.discover(self.workspace, self.history)
        messages = [{"role": "user", "content": "optimization context"}]
        result = model_text("planned")
        cases = [({"OPENAI_API_KEY": "openai-test-key"}, "https://api.openai.com/v1/responses",
                  "authorization", "Bearer openai-test-key")]
        for suffix in ("", "/", "/openai/v1", "/openai/v1/", "/openai/v1/responses"):
            cases.append(({"AZURE_OPENAI_ENDPOINT": "https://example.openai.azure.com" + suffix,
                           "AZURE_OPENAI_API_KEY": "azure-test-key", "OPENAI_API_KEY": "not-used"},
                          "https://example.openai.azure.com/openai/v1/responses", "api-key", "azure-test-key"))
        for prefix in ("/azure", "/team/provider/azure"):
            for suffix in ("/openai/v1", "/openai/v1/", "/openai/v1/responses", "/openai/v1/responses/"):
                cases.append(({"AZURE_OPENAI_ENDPOINT": "https://gateway.example" + prefix + suffix,
                               "AZURE_OPENAI_API_KEY": "azure-test-key"},
                              "https://gateway.example" + prefix + "/openai/v1/responses", "api-key", "azure-test-key"))
        for env, url, header, key in cases:
            with self.subTest(env=env), mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(optimize.urllib.request, "build_opener") as build_opener:
                response = build_opener.return_value.open.return_value.__enter__.return_value
                response.read.return_value = json.dumps({"status": "completed", "output": result}).encode()
                agent = optimize.ResponsesOptimizer("Optimize prose", invocation, self.reporter())
                self.assertEqual(agent.request(messages), result)
                context = json.loads(agent.context)
                self.assertEqual(context["build_output_tail"], "x" * optimize.TOOL_OUTPUT_LIMIT)
                self.assertTrue(context["build_output_truncated"])
                build_opener.return_value.open.assert_called_once()
                args, kwargs = build_opener.return_value.open.call_args
                request, = args
                self.assertEqual(kwargs, {"timeout": 300})
                self.assertEqual(request.full_url, url)
                self.assertEqual(request.get_method(), "POST")
                headers = {name.lower(): value for name, value in request.header_items()}
                self.assertEqual(headers, {"content-type": "application/json", header: key})
                payload = json.loads(request.data)
                self.assertEqual(payload["model"], "gpt-6-sol")
                self.assertEqual(payload["instructions"], "Optimize above till asymptotics")
                self.assertEqual(payload["input"], messages)
                self.assertIs(payload["parallel_tool_calls"], False)
                self.assertIs(payload["store"], False)
                self.assertEqual(payload["include"], ["reasoning.encrypted_content"])
                tool, = payload["tools"]
                self.assertEqual((tool["type"], tool["name"], tool["strict"]), ("function", "run_command", True))
                self.assertEqual(tool["parameters"], {
                    "type": "object", "properties": {
                        "argv": {"type": "array", "items": {"type": "string"}, "minItems": 1}},
                    "required": ["argv"], "additionalProperties": False})
                response.read.assert_called_once_with(4 * optimize.CONFIG_LIMIT + 1)
                handler, = build_opener.call_args.args
                self.assertIsNone(handler().redirect_request(request, None, 302, "redirect", {},
                                                             "https://other.example/responses"))

    def test_responses_temporary_dns_retries_are_bounded_and_private(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        result = model_text("planned")
        for wrapped in (False, True):
            for code, recovers in ((socket.EAI_AGAIN, True), (socket.EAI_AGAIN, False),
                                   (socket.EAI_NONAME, False)):
                with self.subTest(wrapped=wrapped, code=code, recovers=recovers), \
                        mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                        mock.patch.object(optimize.urllib.request, "build_opener") as opener, \
                        mock.patch.object(optimize.time, "sleep") as sleep:
                    error = socket.gaierror(code, "private-provider-detail")
                    if wrapped:
                        error = urllib.error.URLError(error)
                    response = mock.MagicMock()
                    response.__enter__.return_value.read.return_value = json.dumps(
                        {"status": "completed", "output": result}).encode()
                    opener.return_value.open.side_effect = [error, error, response] if recovers else error
                    reporter = self.reporter()
                    agent = optimize.ResponsesOptimizer("Optimize prose", invocation, reporter)
                    if recovers:
                        self.assertEqual(agent.request([]), result)
                    else:
                        with self.assertRaisesRegex(optimize.OptimizeError, "DNS resolution failed") as caught:
                            agent.request([])
                        self.assertNotIn("private-provider-detail", str(caught.exception))
                    retries = code == socket.EAI_AGAIN
                    self.assertEqual(opener.return_value.open.call_count, 3 if retries else 1)
                    self.assertEqual(sleep.call_args_list, [mock.call(1), mock.call(2)] if retries else [])
                    self.assertEqual(reporter.emit.call_args_list, [
                        mock.call("model_retry", reason="temporary DNS resolution failure", attempt=2, delay_seconds=1),
                        mock.call("model_retry", reason="temporary DNS resolution failure", attempt=3, delay_seconds=2),
                    ] if retries else [])
                    requests = opener.return_value.open.call_args_list
                    self.assertTrue(all(call == requests[0] for call in requests))

    def test_responses_invalid_endpoint_or_credentials_fail_before_request(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        cases = [{}, {"OPENAI_API_KEY": "bad key"}, {"OPENAI_API_KEY": "bad\nkey"},
                 {"AZURE_OPENAI_ENDPOINT": "https://example.com", "OPENAI_API_KEY": "no-fallback"}]
        for endpoint in ("http://example.com", "https://user:password@example.com",
                         "https://example.com?api-key=secret", "https://example.com#fragment",
                         "https://example.com/wrong", "https://example .com",
                         "https://gateway.example/team/openai/v1/responses/extra",
                         "https://gateway.example/team/not-openai/v1",
                         "https://gateway.example/team/openai/v1?api-key=secret",
                         "https://gateway.example/team/openai/v1#fragment",
                         "http://gateway.example/team/openai/v1",
                         "https://user:password@gateway.example/team/openai/v1"):
            cases.append({"AZURE_OPENAI_ENDPOINT": endpoint, "AZURE_OPENAI_API_KEY": "test-key"})
        for env in cases:
            with self.subTest(env=env), mock.patch.dict(os.environ, env, clear=True), \
                    mock.patch.object(optimize.urllib.request, "build_opener") as opener:
                with self.assertRaises(optimize.OptimizeError):
                    optimize.ResponsesOptimizer("Optimize prose", invocation, self.reporter())
                opener.assert_not_called()

    @mock.patch.object(optimize.ResponsesOptimizer, "build", return_value={"exit_code": 0, "output": "Built"})
    def test_responses_invalid_outputs_and_api_errors_fail_not_converge(self, builder):
        self.record()
        (self.project / "objective.md.optim").write_text("Optimize the real score until stable.")
        plan = model_text(json.dumps({"version": 1, "objectives": [self.objective(patience=2)]}))

        def completed(output):
            return json.dumps({"status": "completed", "output": output}).encode()

        cases = [
            ("malformed-json", b"{", "invalid JSON response"),
            ("invalid-encoding", b"\xff", "invalid JSON response"),
            ("incomplete", json.dumps({"status": "incomplete", "output": model_text("converged")}).encode(),
             "did not complete"),
            ("api-failed", b'{"status":"failed","error":{"message":"provider-secret"}}', "did not complete"),
            ("missing-status", b'{"output":[]}', "did not complete"),
            ("wrong-output", b'{"status":"completed","output":{}}', "did not complete"),
            ("wrong-body", b'[]', "did not complete"),
            ("empty-output", completed([]), "no result"),
            ("empty-text", completed(model_text(" \n")), "no result"),
            ("refusal", completed([{"type": "message", "role": "assistant", "content": [
                {"type": "refusal", "refusal": "Cannot optimize"}]}]), "refused"),
            ("unexpected-output", completed([{"type": "unknown"}]), "Unexpected"),
            ("wrong-tool", completed([{**model_tool(python("pass"))[0], "name": "other"}]), "unsupported tool"),
            ("invalid-arguments", completed([{**model_tool(python("pass"))[0], "arguments": "{"}]), "JSONDecodeError"),
            ("invalid-argv", completed(model_tool("not an argv array")), "bounded argv"),
            ("oversized", b"x" * (4 * optimize.CONFIG_LIMIT + 1), "exceeds 4 MiB"),
            ("http-error", urllib.error.HTTPError("https://example.com/provider-secret", 401,
                                                 "provider-secret", {}, None), "HTTP 401"),
            ("url-error", urllib.error.URLError("provider-secret"), "connection failed"),
            ("timeout", TimeoutError("provider-secret"), "network timeout"),
            ("wrapped-timeout", urllib.error.URLError(TimeoutError("provider-secret")), "network timeout"),
            ("dns", urllib.error.URLError(socket.gaierror("provider-secret")), "DNS resolution failed"),
            ("dns-after-send", urllib.error.URLError(socket.gaierror(socket.EAI_AGAIN, "provider-secret")),
             "DNS resolution failed"),
            ("certificate", urllib.error.URLError(ssl.SSLCertVerificationError("provider-secret")),
             "TLS certificate verification failed"),
            ("tls", ssl.SSLError("provider-secret"), "TLS connection failed"),
            ("connection", ConnectionResetError("provider-secret"), "connection failed"),
        ]
        for phase in ("plan", "step"):
            for name, failure, error in cases:
                logs = self.workspace / f"responses-{phase}-{name}"
                with self.subTest(phase=phase, name=name), \
                        mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                        mock.patch.object(optimize.urllib.request, "build_opener") as opener, \
                        contextlib.redirect_stdout(io.StringIO()):
                    response = opener.return_value.open.return_value.__enter__.return_value
                    response.read.side_effect = ([completed(plan)] if phase == "step" else []) + [failure]
                    self.assertEqual(optimize.run(logs, self.workspace, self.history), 1)
                rows = [json.loads(line) for line in (logs / "report.jsonl").read_text().splitlines()]
                self.assertEqual(rows[-1]["outcome"], "failed")
                self.assertIn(error, rows[-1]["error"])
                self.assertNotIn("provider-secret", rows[-1]["error"])
                self.assertEqual([row["outcome"] for row in rows if row["event"] == "final"], ["failed"])
                self.assertEqual(any(row["event"] == "baseline" for row in rows), phase == "step")
                self.assertFalse(any(row["event"] == "iteration" for row in rows))
                self.assertEqual(opener.return_value.open.call_count, 2 if phase == "step" else 1)

    def test_responses_http_errors_at_open_are_actionable_and_private(self):
        self.record()
        invocation = optimize.discover(self.workspace, self.history)
        cases = [(302, "redirect refused"), (400, "payload support"), (401, "API credentials"),
                 (403, "API permissions"), (404, "model/deployment gpt-6-sol"),
                 (408, "provider timed out"), (429, "rate limit or quota"),
                 (500, "provider and gateway availability"), (503, "provider and gateway availability")]
        for status, guidance in cases:
            with self.subTest(status=status), \
                    mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                    mock.patch.object(optimize.urllib.request, "build_opener") as opener:
                body = io.BytesIO(b'{"error":{"message":"provider-secret"}}')
                error = urllib.error.HTTPError("https://example.com/provider-secret", status,
                                               "provider-secret", {"Location": "provider-secret"}, body)
                opener.return_value.open.side_effect = error
                agent = optimize.ResponsesOptimizer("Optimize prose", invocation, self.reporter())
                with self.assertRaises(optimize.OptimizeError) as caught:
                    agent.request([])
                self.assertIn(f"HTTP {status}", str(caught.exception))
                self.assertIn(guidance, str(caught.exception))
                self.assertNotIn("provider-secret", str(caught.exception))
                self.assertNotIn("test-key", str(caught.exception))
                self.assertTrue(body.closed)
                opener.return_value.open.assert_called_once()

    def test_responses_invalid_plan_fails_before_baseline(self):
        self.record()
        (self.project / "objective.md.optim").write_text("Optimize the real score until stable.")
        plans = ["I cannot establish a measurement.", '{"version":1,"objectives":[]}',
                 json.dumps({"version": 1, "objectives": [self.objective(patience=1)]}),
                 json.dumps({"version": 1, "objectives": [self.objective(), self.objective()]})]
        for index, plan in enumerate(plans):
            logs = self.workspace / f"invalid-plan-{index}"
            with self.subTest(plan=plan), \
                    mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                    mock.patch.object(optimize.urllib.request, "build_opener") as opener, \
                    contextlib.redirect_stdout(io.StringIO()):
                response = opener.return_value.open.return_value.__enter__.return_value
                response.read.return_value = json.dumps({"status": "completed", "output": model_text(plan)}).encode()
                self.assertEqual(optimize.run(logs, self.workspace, self.history), 1)
            rows = [json.loads(line) for line in (logs / "report.jsonl").read_text().splitlines()]
            self.assertEqual([row["event"] for row in rows], ["start", "model_request", "final"])
            self.assertEqual(rows[-1]["outcome"], "failed")
            opener.return_value.open.assert_called_once()

    @mock.patch.object(optimize.ResponsesOptimizer, "build", return_value={"exit_code": 0, "output": "Built"})
    def test_responses_inspection_or_summary_still_runs_planned_process(self, builder):
        self.record()
        (self.project / "objective.md.optim").write_text("Optimize the real score until stable.")
        command = python("from pathlib import Path; p=Path('attempts'); "
                         "p.write_text(p.read_text()+'x' if p.exists() else 'x')")
        plan = model_text(json.dumps({"version": 1, "objectives": [
            self.objective(command=command, patience=2)]}))
        for inspection in (False, True):
            outputs = [plan]
            for _ in range(2):
                if inspection:
                    outputs.append(model_tool(python("print('inspection only')")))
                outputs.append(model_text("No further improvements; converged."))
            with self.subTest(inspection=inspection), \
                    mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                    mock.patch.object(optimize.ResponsesOptimizer, "request", side_effect=outputs), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 0)
            self.assertEqual((self.project / "attempts").read_text(), "xx")
            (self.project / "attempts").unlink()

    @mock.patch.object(optimize.ResponsesOptimizer, "build", return_value={"exit_code": 0, "output": "Built"})
    def test_responses_validation_must_be_last_successful_tool(self, builder):
        self.record()
        (self.project / "objective.md.optim").write_text("Optimize the real score until stable.")
        edit = python("from pathlib import Path; Path('candidate').write_text('broken')")
        repair = python("from pathlib import Path; Path('candidate').write_text('fixed')")
        inspect = python("print('inspection only')")
        for mode, expected_status, attempts, processes in (
                ("edit", 1, 2, 1), ("edit-and-fail", 1, 3, 1),
                ("failed-rerun", 0, 4, 2), ("inspection", 0, 3, 2),
                ("revalidated", 0, 3, 1), ("last-tool", 0, 2, 1)):
            with self.subTest(mode=mode):
                (self.project / "candidate").write_text("fixed")
                (self.project / "validations").write_text("")
                command = python(
                    "from pathlib import Path; p=Path('validations'); "
                    "p.write_text(p.read_text()+'x'); "
                    "assert Path('candidate').read_text() == 'fixed'; "
                    f"assert not ({mode == 'failed-rerun'!r} and len(p.read_text()) == 2)")
                plan = model_text(json.dumps({"version": 1, "objectives": [
                    self.objective(command=command, patience=2)]}))
                calls = model_tool(command, "validate-first")
                if mode in ("edit", "edit-and-fail", "revalidated"):
                    calls += model_tool(edit, "edit")
                if mode == "revalidated":
                    calls += model_tool(repair, "repair")
                if mode in ("failed-rerun", "edit-and-fail", "revalidated"):
                    calls += model_tool(command, "validate-again")
                if mode == "inspection":
                    calls += model_tool(inspect, "inspect")
                # Exercise both batched tool responses and successive model turns.
                outputs = [plan] + ([calls] if mode == "edit" else [[call] for call in calls])
                outputs += [model_text("Finished; claimed convergence.")]
                if expected_status == 0:
                    outputs += [model_text("No more changes.")]
                logs = self.workspace / f"validation-{mode}"
                with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                        mock.patch.object(optimize.ResponsesOptimizer, "request", side_effect=outputs), \
                        contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(optimize.run(logs, self.workspace, self.history), expected_status)
                rows = [json.loads(line) for line in (logs / "report.jsonl").read_text().splitlines()]
                self.assertEqual((self.project / "validations").read_text(), "x" * attempts)
                self.assertEqual(sum(row["event"] == "process" for row in rows), processes)
                self.assertEqual(rows[-1]["outcome"], "failed" if expected_status else "converged")
                if expected_status:
                    self.assertIn("command exited 1", rows[-1]["error"])
                    self.assertFalse(any(row["event"] == "iteration" for row in rows))

    @mock.patch.object(optimize.ResponsesOptimizer, "build", return_value={"exit_code": 0, "output": "Built"})
    def test_responses_failed_tool_can_be_repaired_before_measuring(self, builder):
        self.record()
        (self.project / "objective.md.optim").write_text("Optimize the real score until stable.")
        (self.project / "user-edit").write_text("keep me")
        command = python("from pathlib import Path; assert Path('candidate').read_text() == 'fixed'")
        plan = model_text(json.dumps({"version": 1, "objectives": [
            self.objective(command=command, patience=2)]}))
        outputs = [plan, model_tool(python(
            "from pathlib import Path; Path('candidate').write_text('broken'); print('test failed'); raise SystemExit(1)")),
            model_tool(python("from pathlib import Path; Path('candidate').write_text('fixed')")),
            model_text("Repaired candidate."), model_text("No further improvements.")]
        requests = []

        def request(messages):
            requests.append(json.loads(json.dumps(messages)))
            return outputs.pop(0)

        with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "test-key"}, clear=True), \
                mock.patch.object(optimize.ResponsesOptimizer, "request", side_effect=request), \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(optimize.run(self.logs, self.workspace, self.history), 0)
        self.assertEqual(json.loads(requests[2][-1]["output"]),
                         {"exit_code": 1, "output": "test failed\n", "truncated": False})
        self.assertEqual((self.project / "user-edit").read_text(), "keep me")
        self.assertEqual((self.project / "candidate").read_text(), "fixed")


if __name__ == "__main__":
    unittest.main()
