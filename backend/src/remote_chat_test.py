import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock
import urllib.error
import urllib.request


HELPER = Path(__file__).with_name("remote-chat.py")
SPEC = importlib.util.spec_from_file_location("remote_chat_helper", HELPER)
chat = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(chat)
LEGACY_IDENTITY = {"version": 1, "provider": "azure", "model": "gpt-6-astra", "available": True}


def request():
    return {"version": 1, "instructions": "Read-only helper.",
            "messages": [{"role": "user", "content": "Context"},
                         {"role": "assistant", "content": "Prior answer"},
                         {"role": "user", "content": "Question?"}], "max_tokens": 4096}


def response(text="  Answer\n"):
    return {"status": "completed", "output": [
        {"type": "reasoning", "summary": []},
        {"type": "message", "role": "assistant", "status": "completed",
         "content": [{"type": "output_text", "text": text}]}]}


class Reply(io.BytesIO):
    def __init__(self, body, url, status=200, headers=None):
        super().__init__(body if isinstance(body, bytes) else json.dumps(body).encode())
        self.url, self.status, self.headers = url, status, headers or {}
        self.read_sizes = []

    def geturl(self):
        return self.url

    def read(self, size=-1):
        self.read_sizes.append(size)
        return super().read(size)


class RemoteChatTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.home = self.root / "home"
        self.workspace = self.root / "workspace"
        self.global_dir = self.home / ".config/opencode"
        self.data = self.home / ".local/share"
        self.global_dir.mkdir(parents=True)
        (self.data / "opencode").mkdir(parents=True)
        (self.workspace / ".git").mkdir(parents=True)
        self.binary = self.root / "engine with spaces"
        self.binary.write_text("#!/bin/sh\nexit 99\n")
        self.binary.chmod(0o700)
        self.environment = mock.patch.dict(os.environ, {
            "HOME": str(self.home), "SPEC_OPENCODE": str(self.binary),
            "AZURE_API_KEY": "private-env-key", "AZURE_RESOURCE_NAME": "environment-resource",
            "OPENCODE_DISABLE_CHANNEL_DB": "1",
            "PATH": str(self.root),
        }, clear=True)
        self.environment.start()
        self.addCleanup(self.environment.stop)
        cwd = mock.patch.object(chat.Path, "cwd", return_value=self.workspace)
        self.cwd = cwd.start()
        self.addCleanup(cwd.stop)

    def write(self, value, path=None):
        path = path or self.global_dir / "opencode.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value if isinstance(value, str) else json.dumps(value))
        return path

    def v2(self, body=None, model=None, **extra):
        return {"providers": {"azure": {"request": {"body": body or {}},
                "models": {chat.LEGACY_MODEL: model or {}}, **extra}}}

    def route(self):
        return chat.configuration()[1]

    def credential(self, value, created=100, integration="azure", path=None, active=0):
        path = path or self.data / "opencode/opencode.db"
        path.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE IF NOT EXISTS credential (id TEXT PRIMARY KEY, integration_id TEXT, "
                       "label TEXT NOT NULL, value TEXT NOT NULL, connector_id TEXT, method_id TEXT, "
                       "active INTEGER, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL)")
            db.execute("INSERT INTO credential VALUES (?, ?, 'default', ?, NULL, NULL, ?, ?, ?)",
                       (str(created) + integration, integration, json.dumps(value), active, created, created))
        return path

    def run_main(self, mode="probe", raw=b""):
        stdout, stderr = io.StringIO(), io.StringIO()
        if mode == "answer":
            raw = b"SPEC_CHAT_V1 " + str(len(raw)).encode() + b"\n" + raw
        code = chat.main([mode], io.BytesIO(raw), stdout, stderr)
        return code, stdout.getvalue(), stderr.getvalue()

    def assert_unavailable(self, result):
        self.assertEqual(result, (1, "", chat.ERROR + "\n"))

    def test_probe_protocol_without_cli_or_http(self):
        self.write(self.v2({"resourceName": "configured", "apiKey": "private-config-key"}))
        with mock.patch.object(subprocess, "Popen", side_effect=AssertionError("no child")), \
                mock.patch.object(urllib.request, "build_opener", side_effect=AssertionError("no HTTP")):
            code, stdout, stderr = self.run_main()
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), LEGACY_IDENTITY)
        self.assertEqual(stderr, "")
        self.assertNotIn("private", stdout)

    def test_isolated_c_contents_interface(self):
        process = subprocess.run([sys.executable, "-I", "-B", "-c", HELPER.read_text(), "probe"],
                                 cwd=self.workspace, env=dict(os.environ), input=b"",
                                 capture_output=True, timeout=8)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(json.loads(process.stdout), LEGACY_IDENTITY)
        self.assertEqual(process.stderr, b"")

    def test_engine_explicit_single_string_wins_over_unknown_runner(self):
        os.environ["SPEC_WORKFLOW_RUNNER"] = "/unknown-wrapper --unsafe"
        self.assertEqual(chat.engine(), self.binary)
        os.environ["SPEC_OPENCODE"] = str(self.binary) + " --argument"
        with self.assertRaises(chat.Unavailable):
            chat.engine()

    def test_runner_resolves_symlink_bundled_arch_and_fallback(self):
        os.environ["SPEC_OPENCODE"] = ""
        runner = self.write("#!/bin/sh\nexit 99\n", self.root / "checkout/script/run-spec.sh")
        runner.chmod(0o700)
        link = self.root / "spec-build"
        link.symlink_to(runner)
        os.environ["SPEC_WORKFLOW_RUNNER"] = str(link)
        fallback = self.root / "opencode-source"
        fallback.symlink_to(self.binary)
        for machine, arch in (("x86_64", "x64"), ("aarch64", "arm64")):
            with self.subTest(machine=machine), mock.patch.object(chat.platform, "machine", return_value=machine):
                bundled = self.write("fake", self.root / "checkout/packages/opencode/dist" /
                                     ("opencode-linux-" + arch) / "bin/opencode")
                bundled.chmod(0o700)
                self.assertEqual(chat.engine(), bundled)
                bundled.chmod(0o600)
                with self.assertRaises(chat.Unavailable):
                    chat.engine()
                bundled.unlink()
                self.assertEqual(chat.engine(), self.binary)
        os.environ["SPEC_WORKFLOW_RUNNER"] = str(self.binary)
        with self.assertRaises(chat.Unavailable):
            chat.engine()
        del os.environ["SPEC_WORKFLOW_RUNNER"]
        self.assertEqual(chat.engine(), self.binary)

    def test_nested_v2_alias_and_request_precedence_not_default_model(self):
        del os.environ["AZURE_API_KEY"]
        self.write({**self.v2({"apiKey": "private-provider", "resourceName": "provider"},
                             {"api": {"id": "astra-deployment"}, "request": {"body": {"apiKey": "private-model"}}}),
                    "model": "azure/gpt-6-sol",
                    "agents": {"build": {"model": "other/not-used"}}})
        self.assertEqual(self.route(), (
            "https://provider.openai.azure.com/openai/v1/responses?api-version=v1",
            "private-model", "astra-deployment"))

    def test_api_replacement_shallow_model_merge_and_catalog_projection(self):
        api = {"type": "aisdk", "package": "@ai-sdk/azure",
               "settings": {"resourceName": "old", "apiVersion": "old"},
               "url": "https://old.openai.azure.com/openai"}
        model_api = {"id": "alias", "type": "aisdk", "package": "@ai-sdk/azure",
                     "settings": {"apiVersion": "model-old", "apiKey": "private-model"}}
        self.write(self.v2(model={"api": model_api}, api=api))
        self.write(self.v2(model={"api": {**model_api, "settings": {"apiVersion": "model-new"}}},
                           api={"type": "aisdk", "package": "@ai-sdk/azure", "settings": {}}),
                   self.workspace / "opencode.json")
        url, key, alias = self.route()
        self.assertEqual(url, "https://environment-resource.openai.azure.com/openai/v1/responses?api-version=model-new")
        self.assertEqual((key, alias), ("private-env-key", "alias"))
        # An id-only model overlay preserves the previous model API settings.
        self.write(self.v2(model={"api": {"id": "later-alias"}}), self.workspace / ".opencode/opencode.json")
        self.assertEqual(self.route()[2], "later-alias")
        self.assertIn("api-version=model-new", self.route()[0])

    def test_current_nested_settings_example_and_metadata_override(self):
        del os.environ["AZURE_RESOURCE_NAME"]
        self.write({"providers": {"azure": {
            "api": {"type": "aisdk", "package": "@ai-sdk/azure",
                    "settings": {"resourceName": "settings-resource", "apiVersion": "settings-version",
                                 "apiKey": "private-settings"}},
            "request": {"headers": {}, "body": {}},
            "models": {"gpt-6-astra": {"api": {"id": "configured-astra-id"},
                                         "request": {"headers": {}, "body": {}}}}}}})
        self.assertEqual(self.route(), (
            "https://settings-resource.openai.azure.com/openai/v1/responses?api-version=settings-version",
            "private-env-key", "configured-astra-id"))
        # AzurePlugin injects env resourceName before config, in request.body,
        # which has precedence over api.settings (not a fallback to settings).
        os.environ["AZURE_RESOURCE_NAME"] = "environment-resource"
        self.assertIn("environment-resource.openai", self.route()[0])
        self.credential({"type": "key", "key": "private-db",
                         "metadata": {"resourceName": "metadata-resource", "apiVersion": "metadata-version"}})
        self.assertEqual(self.route(), (
            "https://metadata-resource.openai.azure.com/openai/v1/responses?api-version=metadata-version",
            "private-db", "configured-astra-id"))

    def assert_invalid_configuration(self, config):
        # Test the schema gate itself, not a later routing/key validation error.
        with self.assertRaises(chat.Unavailable):
            chat.validate_document(config)
        self.write(config)
        with mock.patch.object(chat, "active_credential") as credentials, \
                mock.patch.object(urllib.request, "build_opener") as http:
            self.assert_unavailable(self.run_main())
            self.assert_unavailable(self.run_main("answer", json.dumps(request()).encode()))
            credentials.assert_not_called()
            http.assert_not_called()

    def test_whole_v2_document_rejects_invalid_provider_metadata_before_routing(self):
        invalid = [
            {"name": 123}, {"name": None}, {"env": "AZURE_API_KEY"}, {"env": [123]},
            {"api": {"type": "aisdk", "package": 123}},
            {"api": {"type": "aisdk"}}, {"api": {"type": "native"}},
            {"api": {"type": "native", "settings": []}},
            {"api": {"type": "aisdk", "package": "@ai-sdk/azure", "settings": None}},
            {"api": {"type": "aisdk", "package": "@ai-sdk/azure", "url": 123}},
            {"request": None}, {"request": {"headers": {"header": 123}}},
            {"request": {"body": []}}, {"models": []}, {"models": {"unused": None}},
        ]
        for invalid_provider in invalid:
            for provider_id in ("azure", "unrelated"):
                with self.subTest(provider=provider_id, invalid=invalid_provider):
                    config = self.v2({"baseURL": "https://must-not-use.openai.azure.com/openai"})
                    config["providers"].setdefault(provider_id, {}).update(invalid_provider)
                    self.assert_invalid_configuration(config)

    def test_whole_v2_document_validates_every_model_not_just_astra(self):
        invalid = [
            {"name": 123}, {"family": False}, {"disabled": 0},
            {"api": {"id": 123}}, {"api": {"type": "aisdk", "package": False}},
            {"api": {"type": "native", "settings": None, "id": "alias"}},
            {"request": {"variant": 123}}, {"request": {"headers": []}},
            {"capabilities": {"tools": False, "input": []}},
            {"capabilities": {"tools": 0, "input": [], "output": []}},
            {"capabilities": {"tools": False, "input": [123], "output": []}},
            {"capabilities": {"tools": False, "input": [], "output": "text"}},
            {"limit": {"context": 1.5}}, {"limit": {"output": True}}, {"limit": None},
            {"cost": {"input": 1}}, {"cost": {"input": True, "output": 0}},
            {"cost": [{"input": 1, "output": float("inf")}]},
            {"cost": {"input": 1, "output": 2, "cache": {"read": "bad"}}},
            {"cost": {"input": 1, "output": 2, "tier": {"type": "context"}}},
            {"cost": {"input": 1, "output": 2, "tier": {"type": "other", "size": 100}}},
            {"cost": {"input": 1, "output": 2, "tier": {"type": "context", "size": False}}},
            {"variants": {}}, {"variants": [{"body": {}}]},
            {"variants": [{"id": "unused", "headers": {"header": False}}]},
        ]
        for invalid_model in invalid:
            for provider_id, model_id in (("azure", chat.LEGACY_MODEL), ("azure", "unused"), ("other", "unused")):
                with self.subTest(provider=provider_id, model=model_id, invalid=invalid_model):
                    config = self.v2({"baseURL": "https://must-not-use.openai.azure.com/openai"})
                    config["providers"].setdefault(provider_id, {}).setdefault("models", {})[model_id] = invalid_model
                    self.assert_invalid_configuration(config)

    def test_recognized_root_metadata_and_unsupported_sections_fail_closed(self):
        invalid = [
            {"$schema": 123}, {"shell": []}, {"model": None}, {"default_agent": 123},
            {"username": False}, {"autoupdate": 1}, {"share": True}, {"enterprise": {"url": 123}},
            {"enterprise": []}, {"snapshots": 0}, {"watcher": {"ignore": [123]}},
            {"skills": [False]}, {"instructions": "instructions.md"},
            {"agents": {"build": {"model": 123}}}, {"agents": {"unused": None}},
            {"plugins": {}}, {"experimental": None}, {"experimental": {"policies": {}}},
            {"agents": {"build": {"system": "unsupported complex agent"}}},
        ]
        invalid.extend({name: {}} for name in
                       ("formatter", "lsp", "attachments", "tool_output", "mcp", "compaction", "commands", "references"))
        invalid.append({"permissions": []})
        for metadata in invalid:
            with self.subTest(metadata=metadata):
                config = self.v2({"baseURL": "https://must-not-use.openai.azure.com/openai"})
                config.update(metadata)
                self.assert_invalid_configuration(config)

    def test_valid_v2_metadata_unrelated_providers_and_unknown_root_fields(self):
        config = self.v2({"resourceName": "validated"}, {
            "name": "Astra", "family": "gpt", "disabled": False,
            "capabilities": {"tools": False, "input": ["text"], "output": ["text"]},
            "limit": {"context": 100000, "input": 80000, "output": 4096},
            "cost": [{"input": 1.5, "output": 2, "cache": {"read": 0},
                      "tier": {"type": "context", "size": 1000}}],
        }, name="Azure")
        config.update({"$schema": "https://schema.example", "shell": "/bin/bash", "model": "other/default",
                       "default_agent": "build", "username": "user", "autoupdate": "notify", "share": "disabled",
                       "enterprise": {"url": "https://enterprise.example"}, "snapshots": False,
                       "watcher": {"ignore": ["build/"]}, "skills": ["skills/"], "instructions": ["AGENTS.md"],
                       "agents": {"build": {"model": "other/not-used"}}, "plugins": [], "experimental": {},
                       "unknown_extension": {"arbitrary": [None, 123]}, "test": 123})
        config["providers"]["other"] = {
            "name": "Other", "env": ["OTHER_KEY"], "api": {"type": "native", "settings": {}},
            "request": {"headers": {"custom": "value"}, "body": {"arbitrary": True}},
            "models": {"unused": {"api": {"type": "aisdk", "package": "@ai-sdk/other", "id": "alias"},
                                  "cost": {"input": 0, "output": 0},
                                  "variants": [{"id": "high", "body": {"reasoning": "high"}}]}},
        }
        self.write(config)
        chat.validate_document(config)
        self.assertIn("validated.openai.azure.com", self.route()[0])
        self.assertEqual(self.run_main()[0], 0)

    def test_whole_v1_document_validates_unrelated_provider_and_model_metadata(self):
        provider_errors = [{"name": 123}, {"id": False}, {"npm": 123}, {"api": []},
                           {"env": [123]}, {"whitelist": [False]}, {"blacklist": "model"},
                           {"options": {"apiKey": 123}}, {"options": {"setCacheKey": 1}},
                           {"options": {"timeout": True}}, {"options": {"headerTimeout": 0}},
                           {"options": {"chunkTimeout": 1.5}}, {"models": {"unused": False}}]
        model_errors = [{"name": 123}, {"family": 123}, {"release_date": 123}, {"reasoning": 0},
                        {"attachment": 1}, {"experimental": []}, {"status": "unknown"},
                        {"interleaved": False}, {"interleaved": {"field": "unknown"}},
                        {"cost": {"input": 0}}, {"cost": {"input": 0, "output": 0, "context_over_200k": {}}},
                        {"limit": {"context": 100}}, {"limit": {"context": 100, "output": False}},
                        {"modalities": {"input": ["unknown"]}}, {"headers": {"custom": 123}},
                        {"provider": {"npm": 123}}, {"options": []}, {"variants": []},
                        {"variants": {"unused": {"disabled": 1}}}]
        for level, errors in (("provider", provider_errors), ("model", model_errors)):
            for invalid in errors:
                for provider_id in ("azure", "other"):
                    with self.subTest(level=level, provider=provider_id, invalid=invalid):
                        config = {"provider": {"azure": {"options": {
                            "baseURL": "https://must-not-use.openai.azure.com/openai"}}}}
                        target = config["provider"].setdefault(provider_id, {})
                        if level == "model":
                            target = target.setdefault("models", {}).setdefault("unused", {})
                        target.update(invalid)
                        self.assert_invalid_configuration(config)

    def test_v1_root_types_and_unsupported_sections_are_not_ignored(self):
        invalid = [{"logLevel": "verbose"}, {"snapshot": 1}, {"autoshare": 1}, {"small_model": 123},
                   {"subagent_depth": True}, {"enabled_providers": [123]}, {"disabled_providers": "azure"},
                   {"tools": {"shell": "yes"}}, {"experimental": {"mcp_timeout": 0}},
                   {"experimental": {"batch_tool": 1}}, {"experimental": {"primary_tools": [False]}}]
        invalid.extend({name: {}} for name in
                       ("server", "command", "skills", "reference", "mode", "layout", "permission", "attachment"))
        invalid.extend({"agent": value} for value in ([], {"build": None}, {"build": {"model": 123}},
                                                       {"build": {"permission": {}}}))
        for metadata in invalid:
            with self.subTest(metadata=metadata):
                config = {"provider": {"azure": {"options": {
                    "baseURL": "https://must-not-use.openai.azure.com/openai"}}}, **metadata}
                self.assert_invalid_configuration(config)

    def test_valid_v1_metadata_preserves_existing_migration(self):
        config = {"provider": {"azure": {"options": {"resourceName": "validated-legacy"}},
                               "other": {"name": "Other", "id": "other", "npm": "@ai-sdk/other",
                                         "options": {"timeout": False, "chunkTimeout": 10},
                                         "models": {"unused": {
                                             "name": "Other", "family": "family", "release_date": "2026-01-01",
                                             "reasoning": True, "interleaved": {"field": "reasoning"},
                                             "cost": {"input": 1, "output": 2, "context_over_200k": {"input": 3, "output": 4}},
                                             "limit": {"context": 100.5, "output": 4096},
                                             "modalities": {"input": ["text", "image"]},
                                             "variants": {"unused": {"disabled": True, "arbitrary": 1}},
                                         }}}},
                  "logLevel": "WARN", "snapshot": False, "autoshare": False, "subagent_depth": 0,
                  "enabled_providers": ["azure"], "disabled_providers": [], "tools": {"shell": False},
                  "plugin": [], "experimental": {"policies": [], "batch_tool": False}, "unknown_extension": 123}
        self.write(config)
        chat.validate_document(config)
        self.assertIn("validated-legacy.openai.azure.com", self.route()[0])
        self.assertEqual(self.run_main()[0], 0)

    def test_request_base_url_normalizes_at_each_update_metadata_does_not(self):
        self.write(self.v2({"baseURL": "https://discarded.openai.azure.com/openai"}))
        self.write(self.v2(api={"type": "aisdk", "package": "@ai-sdk/azure"}), self.workspace / "opencode.json")
        self.assertIn("environment-resource.openai", self.route()[0])
        self.write(self.v2({"baseURL": "https://normalized.openai.azure.com/openai"},
                           api={"type": "aisdk", "package": "@ai-sdk/azure",
                                "url": "https://overridden.openai.azure.com/openai"}), self.workspace / "opencode.json")
        self.credential({"type": "key", "key": "private-db",
                         "metadata": {"baseURL": "https://metadata.openai.azure.com/openai"}})
        self.assertIn("normalized.openai", self.route()[0])

    def test_v1_raw_options_and_azure_lowerer_match_current_migration(self):
        self.write({"provider": {"azure": {"options": {"resourceName": "raw", "apiKey": "private-raw"},
                    "api": "https://ignored-without-npm.openai.azure.com/openai",
                    "models": {chat.LEGACY_MODEL: {"id": "api-alias"}}}}})
        self.assertIn("raw.openai", self.route()[0])
        self.assertEqual(self.route()[1:], ("private-env-key", "api-alias"))
        del os.environ["AZURE_API_KEY"]
        self.assertEqual(self.route()[1], "private-raw")
        self.write({"provider": {"azure": {"npm": "@ai-sdk/azure",
                    "options": {"apiKey": "private-generated-header", "resourceName": "settings-resource",
                                "body": {"resourceName": "body-resource"},
                                "baseURL": "https://options.openai.azure.com/openai"},
                    "api": "https://explicit.openai.azure.com/openai",
                    "models": {chat.LEGACY_MODEL: {"id": "api-alias"}}}}})
        # A header-only key does not make the Azure catalog provider available.
        self.assert_unavailable(self.run_main())
        os.environ["AZURE_API_KEY"] = "private-env-key"
        self.assertIn("explicit.openai", self.route()[0])
        self.assertEqual(self.route()[1:], ("private-env-key", "api-alias"))
        self.write({"provider": {"azure": {"npm": "@ai-sdk/azure", "models": {
            chat.LEGACY_MODEL: {"options": {"apiKey": "snake-cased-unsupported"}}}}}})
        self.assert_unavailable(self.run_main())

    def test_db_then_environment_then_request_key_precedence_no_legacy_auth(self):
        self.write(self.v2({"apiKey": "private-body", "resourceName": "config-resource"},
                           {"api": {"id": "alias"}, "request": {"body": {"apiKey": "private-model"}}}))
        self.write("invalid-private-auth", self.data / "opencode/auth.json")
        os.environ["OPENCODE_AUTH_CONTENT"] = "invalid-private-inline-auth"
        self.assertEqual(self.route()[1], "private-env-key")
        del os.environ["AZURE_API_KEY"]
        self.assertEqual(self.route()[1], "private-model")
        self.credential({"type": "key", "key": "private-old"}, created=1, active=1)
        path = self.credential({"type": "key", "key": "private-new",
                                "metadata": {"resourceName": "db-resource", "apiVersion": "db-version",
                                             "apiKey": "private-metadata-not-active-key"}}, created=2, active=0)
        self.credential({"type": "oauth", "access": "unrelated-private"}, integration="other", created=3)
        before = path.read_bytes()
        self.assertEqual(self.route(), (
            "https://db-resource.openai.azure.com/openai/v1/responses?api-version=db-version", "private-new", "alias"))
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(sorted(p.name for p in path.parent.iterdir()), ["auth.json", "opencode.db"])

    def test_environment_method_order_and_catalog_availability(self):
        os.environ.update(FIRST_KEY="private-first", SECOND_KEY="private-second")
        self.write(self.v2(env=["MISSING", "SECOND_KEY", "FIRST_KEY"]))
        self.assertEqual(self.route()[1], "private-second")
        self.write(self.v2(env=[], api={"type": "aisdk", "package": "@ai-sdk/azure",
                                      "settings": {"apiKey": "private-settings"}}))
        self.assert_unavailable(self.run_main())
        self.write(self.v2({"apiKey": "private-provider"},
                           {"api": {"type": "aisdk", "package": "@ai-sdk/azure", "settings": {"apiKey": "private-settings"}},
                            "request": {"body": {"apiKey": None}}}, env=[]))
        self.assertEqual(self.route()[1], "private-settings")

    def test_db_missing_memory_override_and_unsupported_existing_schema(self):
        os.environ["OPENCODE_DB"] = "relative.db"
        expected = self.data / "opencode/relative.db"
        self.assertEqual(chat.database_path(), expected)
        self.assertEqual(self.route()[1], "private-env-key")
        self.assertFalse(expected.exists())
        with sqlite3.connect(expected) as db:
            db.execute("CREATE TABLE session (secret TEXT)")
            db.execute("INSERT INTO session VALUES ('private-history-not-read')")
        before = expected.read_bytes()
        self.assert_unavailable(self.run_main())
        self.assertEqual(before, expected.read_bytes())
        os.environ["OPENCODE_DB"] = ":memory:"
        self.assertIsNone(chat.database_path())
        self.assertEqual(self.route()[1], "private-env-key")

    def test_db_rejects_active_oauth_ties_oversize_and_bad_metadata(self):
        for index, value in enumerate(({"type": "oauth", "access": "private-oauth"},
                                      {"type": "api", "key": "legacy-not-native"},
                                      {"type": "key", "key": "x" * (chat.LIMIT + 1)},
                                      {"type": "key", "key": "private", "metadata": {"tools": []}})):
            path = self.credential(value, path=self.root / (str(index) + ".db"))
            os.environ["OPENCODE_DB"] = str(path)
            self.assert_unavailable(self.run_main())
        path = self.credential({"type": "key", "key": "private-one"}, path=self.root / "ties.db")
        with sqlite3.connect(path) as db:
            db.execute("INSERT INTO credential SELECT 'second-id', integration_id, label, value, "
                       "connector_id, method_id, active, time_created, time_updated FROM credential")
        os.environ["OPENCODE_DB"] = str(path)
        self.assert_unavailable(self.run_main())

    def test_readonly_database_includes_wal_and_never_reads_history(self):
        path = self.credential({"type": "key", "key": "private-old"})
        writer = sqlite3.connect(path)
        self.addCleanup(writer.close)
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("CREATE TABLE session (secret TEXT)")
        writer.execute("INSERT INTO session VALUES ('private-history')")
        writer.execute("UPDATE credential SET value = ?", (json.dumps({"type": "key", "key": "private-wal"}),))
        writer.commit()
        self.assertTrue(Path(str(path) + "-wal").exists())
        self.assertEqual(self.route()[1], "private-wal")
        writer.execute("DROP TABLE credential")
        writer.execute("CREATE VIEW credential AS SELECT secret AS value, 1 AS time_created, 'azure' AS integration_id FROM session")
        writer.commit()
        self.assert_unavailable(self.run_main())

    def test_channel_database_discovery_is_automatic_bounded_and_private(self):
        del os.environ["OPENCODE_DISABLE_CHANNEL_DB"]
        expected = self.root / "channel.db"
        self.binary.write_text("#!/bin/sh\n[ \"$1 $2\" = 'db path' ] || exit 99\nprintf '%s\\n' " + repr(str(expected)) + "\nprintf 'private-diagnostic' >&2\n")
        self.assertEqual(chat.database_path(), expected)
        self.assertEqual(self.run_main(), (0, json.dumps(LEGACY_IDENTITY, separators=(",", ":")), ""))
        self.assertFalse(expected.exists())
        for script in ("exit 1", "printf 'relative/path\\n'", "printf '/absolute\\n/extra\\n'", ":\n"):
            self.binary.write_text("#!/bin/sh\n" + script + "\n")
            self.assert_unavailable(self.run_main())
        self.binary.write_text("#!/usr/bin/python3\nprint('x' * 4097)\n")
        self.assert_unavailable(self.run_main())
        for value in ("true", "1"):
            os.environ["OPENCODE_DISABLE_CHANNEL_DB"] = value
            self.assertEqual(chat.database_path(), self.data / "opencode/opencode.db")
        os.environ["OPENCODE_DB"] = str(self.root / "explicit-channel.db")
        self.assertEqual(chat.database_path(), self.root / "explicit-channel.db")
        self.assertEqual(self.route()[1], "private-env-key")

    def test_global_project_and_dot_directory_precedence(self):
        del os.environ["AZURE_API_KEY"]
        child = self.workspace / "child"
        child.mkdir()
        self.cwd.return_value = child
        self.write(self.v2({"apiVersion": "global-json"}))
        self.write(self.v2({"apiVersion": "global-jsonc"}), self.global_dir / "opencode.jsonc")
        self.write(self.v2({"resourceName": "workspace", "apiVersion": "workspace"}),
                   self.workspace / "opencode.json")
        self.write(self.v2({"apiVersion": "child"}, {"request": {"body": {"apiKey": "private-model-key"}}}),
                   child / "opencode.json")
        self.write(self.v2({"apiVersion": "root-dot", "apiKey": "private-provider-key"}),
                   self.workspace / ".opencode/opencode.json")
        self.write(self.v2({"apiVersion": "child-dot-json"}), child / ".opencode/opencode.json")
        self.write(self.v2({"apiVersion": "child-dot-jsonc"}), child / ".opencode/opencode.jsonc")
        self.write("invalid-outside-repository", self.root / "opencode.json")
        url, key, _ = self.route()
        self.assertEqual(url, "https://workspace.openai.azure.com/openai/v1/responses?api-version=child-dot-jsonc")
        self.assertEqual(key, "private-model-key")

    def test_config_directory_and_xdg_paths_ignore_staged_cleared_overrides(self):
        alternate = self.root / "alternate"
        self.write(self.v2({"resourceName": "alternate"}), alternate / "opencode.json")
        self.write("invalid-global")
        os.environ.update(OPENCODE_CONFIG_DIR=str(alternate), OPENCODE_CONFIG_CONTENT="invalid-private",
                          OPENCODE_PERMISSION="invalid-private", OPENCODE_CONFIG="/not-read")
        self.assertIn("alternate.openai", self.route()[0])
        del os.environ["OPENCODE_CONFIG_DIR"]
        os.environ["XDG_CONFIG_HOME"] = str(self.root / "xdg")
        self.write(self.v2({"resourceName": "xdg"}), self.root / "xdg/opencode/opencode.json")
        os.environ["XDG_DATA_HOME"] = str(self.root / "data")
        self.credential({"type": "key", "key": "private-xdg"}, path=self.root / "data/opencode/opencode.db")
        self.assertIn("xdg.openai", self.route()[0])
        self.assertEqual(self.route()[1], "private-xdg")

    def test_raw_jsonc_never_substitutes_or_reads_referenced_files(self):
        self.write('''// {file:missing-ignored}
        {"providers":{"azure": {"request": {"body": {
          "resourceName": "literal", /* a block comment */
          "baseURL": "https://literal.openai.azure.com/openai",},},
          "models": {"gpt-6-astra": {"api": {"id": "literal-alias",},},},},},}
        ''')
        self.assertEqual(self.route(), (
            "https://literal.openai.azure.com/openai/v1/responses?api-version=v1", "private-env-key", "literal-alias"))
        self.write('{"test":"quotes \\\" // /* ,} stay", "missing":"{env:MISSING}"}')
        value = chat.Files().config(self.global_dir / "opencode.json")
        self.assertEqual(value["test"], 'quotes " // /* ,} stay')
        self.assertEqual(value["missing"], "{env:MISSING}")
        self.write(self.v2({"apiKey": "{file:/must-not-read}", "resourceName": "{env:RESOURCE}"}))
        with mock.patch.object(chat.Files, "text", wraps=chat.Files().text) as read:
            self.assert_unavailable(self.run_main())
            self.assertTrue(all(str(call.args[0]).endswith(("opencode.json", "opencode.jsonc")) for call in read.call_args_list))
        self.write({"provider": {"azure": {"options": {"resourceName": "{env:RESOURCE}"}}}})
        self.assert_unavailable(self.run_main())

    def test_config_bounds_and_nonregular_files(self):
        self.write(" " * (chat.LIMIT + 1))
        self.assert_unavailable(self.run_main())
        self.write(" " * (chat.LIMIT // 2) + "{}")
        self.write(" " * (chat.LIMIT // 2) + "{}", self.global_dir / "opencode.jsonc")
        self.assert_unavailable(self.run_main())
        (self.global_dir / "opencode.jsonc").unlink()
        (self.global_dir / "opencode.json").unlink()
        os.mkfifo(self.global_dir / "opencode.json")
        self.assert_unavailable(self.run_main())

    def test_fail_closed_for_plugins_oauth_native_or_unsupported_shapes(self):
        cases = [
            {"plugins": ["private-plugin"]}, {"plugin": ["private-plugin"]},
            self.v2(package="@opencode-ai/llm/providers/azure"),
            self.v2(api={"type": "native", "settings": {}}), self.v2(api={"type": "aisdk", "package": "other"}),
            self.v2(headers={"secret": "private-header"}), self.v2(body={"store": True}),
            self.v2({"headers": {"secret": "private-header"}}), self.v2({"fetch": "private-fetch"}),
            self.v2({"useDeploymentBasedUrls": True}), self.v2({"useCompletionUrls": True}),
            self.v2({"useCompletionUrls": "false"}), self.v2(settings={"apiKey": "flattened"}),
            self.v2(model={"disabled": True}), self.v2(model={"api": {"id": None}}),
            self.v2(model={"api": {"id": "../escape"}}), self.v2(model={"variants": [{"id": "custom"}]}),
            self.v2(model={"request": {"headers": {"custom": "private"}}}),
            self.v2(model={"request": {"variant": "high"}}),
            {**self.v2(), "permission": {}}, {"provider": {"azure": {"npm": "private-custom"}}},
            {"experimental": {"policies": [{"action": "provider.use", "resource": "azure", "effect": "deny"}]}},
            {"provider": {}, "experimental": {"policies": [{"action": "provider.use", "effect": "deny"}]}},
        ]
        for configuration in cases:
            with self.subTest(configuration=configuration):
                self.write(configuration)
                self.assert_unavailable(self.run_main())
        self.write(self.v2())
        self.write("private-plugin", self.global_dir / "plugins/custom.ts")
        self.assert_unavailable(self.run_main())

    def test_resource_and_base_urls_are_strict_https_sdk_bases(self):
        for base in ("https://custom.openai.azure.com/openai", "https://custom.openai.azure.com/openai/"):
            self.write(self.v2({"baseURL": base, "apiVersion": "2026-01-01"}))
            self.assertEqual(self.route()[0],
                             "https://custom.openai.azure.com/openai/v1/responses?api-version=2026-01-01")
        for base in ("http://custom.openai.azure.com/openai", "https://gateway.example/openai",
                     "https://custom.openai.azure.com.evil/openai", "https://u:p@custom.openai.azure.com/openai",
                     "https://custom.openai.azure.com/openai?secret", "https://custom.openai.azure.com/openai#secret",
                     "https://custom.openai.azure.com/openai?", "https://custom.openai.azure.com/openai#",
                     "https://custom.openai.azure.com/openai\n", "https://custom.openai.azure.com\\/openai",
                     "https://custom.openai.azure.com", "https://custom.openai.azure.com/openai/v1",
                     "https://custom.openai.azure.com/openai/../openai", "https://custom.openai.azure.com:444/openai"):
            with self.subTest(base=base):
                self.write(self.v2({"baseURL": base}))
                self.assert_unavailable(self.run_main())
        for resource in ("name/path", "name.evil", "", None):
            self.write(self.v2({"resourceName": resource}))
            self.assert_unavailable(self.run_main())

    def test_request_validation_and_preserved_two_mib_bound(self):
        valid = request()
        self.assertEqual(chat.REQUEST_LIMIT, 2 * 1024 * 1024)
        padded = json.dumps(valid).encode()
        self.assertEqual(chat.request_input(io.BytesIO(padded + b" " * (chat.REQUEST_LIMIT - len(padded)))), valid)
        self.assert_unavailable(self.run_main("answer", padded + b" " * (chat.REQUEST_LIMIT + 1 - len(padded))))
        self.assertEqual(chat.request_input(io.BytesIO(json.dumps(valid).encode())), valid)
        cases = [{**valid, "extra": "private"}, {**valid, "version": True}, {**valid, "max_tokens": 4095},
                 {**valid, "instructions": None}, {**valid, "messages": []},
                 {**valid, "messages": [{"role": "system", "content": "private"}]},
                 {**valid, "messages": [{"role": "user", "content": "private", "tools": []}]},
                 {**valid, "messages": [{"role": "user", "content": "\ud800"}]}]
        for value in cases:
            with self.subTest(value=value):
                self.assert_unavailable(self.run_main("answer", json.dumps(value).encode()))
        for raw in (b"x" * (chat.REQUEST_LIMIT + 1), b"\xff", b'{"version":1,"version":1}', b"NaN"):
            self.assert_unavailable(self.run_main("answer", raw))

    def test_framing_and_remote_disconnect_stop_inflight_request(self):
        for raw in (b"", b"wrong\n", b"SPEC_CHAT_V1 0\n", b"SPEC_CHAT_V1 99999999\n", b"SPEC_CHAT_V1 20\n{}"):
            with self.assertRaises(chat.Unavailable):
                chat.framed_input(io.BytesIO(raw))
        started = self.root / "request-started"
        code = (
            "import importlib.util,pathlib,sys,time\n"
            f"s=importlib.util.spec_from_file_location('helper', {str(HELPER)!r})\n"
            "m=importlib.util.module_from_spec(s); s.loader.exec_module(m)\n"
            "m.configuration=lambda: ('gpt-6-astra', ('https://fixture.openai.azure.com/openai/v1/responses','key','model'))\n"
            "def answer(*args):\n"
            f" pathlib.Path({str(started)!r}).touch()\n"
            " time.sleep(60)\n"
            " return 'must not finish'\n"
            "m.answer=answer\nsys.exit(m.main())\n"
        )
        child = subprocess.Popen([sys.executable, "-I", "-B", "-c", code, "answer"],
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            raw = json.dumps(request()).encode()
            child.stdin.write(b"SPEC_CHAT_V1 " + str(len(raw)).encode() + b"\n" + raw)
            child.stdin.flush()
            deadline = time.monotonic() + 3
            while not started.exists() and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(started.exists())
            # Closing the SSH channel's stdin must stop work even if its parent
            # process is still alive, without waiting for the provider deadline.
            child.stdin.close()
            child.stdin = None
            out, err = child.communicate(timeout=3)
            self.assertNotEqual(child.returncode, 0)
            self.assertEqual(out, b"")
            self.assertEqual(err, (chat.ERROR + "\n").encode())
        finally:
            if child.poll() is None:
                child.kill()
            child.communicate()
        self.assert_unavailable(self.run_main("probe", b"unexpected"))
        self.assert_unavailable(self.run_main("other"))

    def test_answer_wire_contract_no_tools_alias_and_trimmed_text(self):
        self.write(self.v2({"resourceName": "request-resource"}, {"api": {"id": "deployed-astra"}}))
        config = self.route()
        reply = Reply(response(" \nFirst\nSecond \n"), config[0])
        opener = mock.Mock()
        opener.open.return_value = reply
        with mock.patch.object(urllib.request, "build_opener", return_value=opener) as build:
            code, stdout, stderr = self.run_main("answer", json.dumps(request()).encode())
        self.assertEqual((code, stderr), (0, ""))
        self.assertEqual(json.loads(stdout), {**LEGACY_IDENTITY, "answer": "First\nSecond"})
        http = opener.open.call_args.args[0]
        self.assertEqual(opener.open.call_args.kwargs, {"timeout": 45})
        self.assertEqual(http.full_url, config[0])
        self.assertEqual(http.get_header("Api-key"), "private-env-key")
        self.assertIsNone(http.get_header("Authorization"))
        self.assertEqual(json.loads(http.data), {"model": "deployed-astra", "instructions": request()["instructions"],
            "input": request()["messages"], "max_output_tokens": 4096, "tools": [], "tool_choice": "none",
            "store": False, "stream": False})
        self.assertEqual(reply.read_sizes, [chat.RESPONSE_LIMIT + 1])
        self.assertIsInstance(build.call_args.args[0], urllib.request.ProxyHandler)
        self.assertEqual(build.call_args.args[0].proxies, {})
        self.assertIsInstance(build.call_args.args[1], chat.NoRedirect)

    def assert_answer_route(self, model, deployment):
        opener = mock.Mock()
        opener.open.return_value = Reply(response(),
            "https://environment-resource.openai.azure.com/openai/v1/responses?api-version=v1")
        with mock.patch.object(urllib.request, "build_opener", return_value=opener) as transport:
            probe_code, probe_stdout, probe_stderr = self.run_main()
            transport.assert_not_called()
            code, stdout, stderr = self.run_main("answer", json.dumps(request()).encode())
        self.assertEqual((code, stderr), (0, ""))
        opener.open.assert_called_once()
        self.assertEqual(json.loads(opener.open.call_args.args[0].data)["model"], deployment)
        identity = {"version": 1, "provider": "azure", "model": model, "available": True}
        self.assertEqual(json.loads(stdout), {**identity, "answer": "Answer"})
        self.assertEqual((probe_code, probe_stderr), (0, ""))
        self.assertEqual(json.loads(probe_stdout), identity)

    def test_answer_routes_to_gpt_6_3_astra_deployment(self):
        for model_config, deployment in (({}, "gpt-6.3-astra"),
                                         ({"api": {"id": "fixture-deployment"}}, "fixture-deployment")):
            with self.subTest(deployment=deployment):
                self.write({"providers": {"azure": {"models": {"gpt-6.3-astra": model_config}}}})
                self.assert_answer_route("gpt-6.3-astra", deployment)

    def test_answer_routes_to_gpt_6_2_astra_deployment(self):
        self.write({"providers": {"azure": {"models": {
            "gpt-6.2-astra": {"api": {"id": "current-deployment"}}}}}})
        self.assert_answer_route("gpt-6.2-astra", "current-deployment")

    def test_answer_routes_to_legacy_astra_deployment(self):
        self.write({"provider": {"azure": {"models": {
            "gpt-6-astra": {"id": "legacy-deployment"}}}}})
        self.assert_answer_route("gpt-6-astra", "legacy-deployment")

    def test_answer_prefers_workspace_model_then_newest_model_within_a_layer(self):
        self.write({"providers": {"azure": {"models": {
            "gpt-6.2-astra": {"api": {"id": "global-current"}},
            "gpt-6-astra": {"api": {"id": "global-legacy"}}}}}})
        self.assert_answer_route("gpt-6.2-astra", "global-current")
        self.write({"providers": {"azure": {"models": {
            "gpt-6-astra": {"api": {"id": "global-legacy"}},
            "gpt-6.2-astra": {"api": {"id": "global-current"}},
            "gpt-6.3-astra": {"api": {"id": "global-newest"}}}}}})
        self.assert_answer_route("gpt-6.3-astra", "global-newest")
        workspace_config = self.workspace / ".opencode/opencode.json"
        self.write({"providers": {"azure": {"models": {
            "gpt-6-astra": {"api": {"id": "workspace-legacy"}}}}}}, workspace_config)
        self.assert_answer_route("gpt-6-astra", "workspace-legacy")
        self.write({"providers": {"azure": {"models": {
            "gpt-6.2-astra": {"api": {"id": "workspace-current"}}}}}}, workspace_config)
        self.assert_answer_route("gpt-6.2-astra", "workspace-current")

    def test_disabled_current_model_does_not_fall_back_to_legacy(self):
        self.write({"providers": {"azure": {"models": {
            "gpt-6.2-astra": {"disabled": True},
            "gpt-6-astra": {"api": {"id": "legacy-deployment"}}}}}})
        with mock.patch.object(urllib.request, "build_opener") as transport:
            self.assert_unavailable(self.run_main())
            self.assert_unavailable(self.run_main("answer", json.dumps(request()).encode()))
            transport.assert_not_called()

    def test_invalid_or_disabled_gpt_6_3_route_does_not_fall_back(self):
        for model_config in ({"disabled": True}, {"api": {"id": "bad/alias"}}):
            with self.subTest(model_config=model_config):
                self.write({"providers": {"azure": {"models": {
                    "gpt-6-astra": {}, "gpt-6.2-astra": {}, "gpt-6.3-astra": model_config}}}})
                with mock.patch.object(urllib.request, "build_opener") as transport:
                    self.assert_unavailable(self.run_main())
                    self.assert_unavailable(self.run_main("answer", json.dumps(request()).encode()))
                    transport.assert_not_called()

    def test_no_redirect_for_all_standard_redirect_statuses(self):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), chat.NoRedirect())
        redirect = next(handler for handler in opener.handlers if isinstance(handler, chat.NoRedirect))
        req = urllib.request.Request("https://fixture.openai.azure.com/openai", data=b"{}")
        for code in (301, 302, 303, 307, 308):
            with self.subTest(code=code), self.assertRaises((chat.Unavailable, urllib.error.HTTPError)):
                getattr(redirect, "http_error_" + str(code))(
                    req, io.BytesIO(), code, "private-error", {"location": "https://attacker.example/"})

    def test_provider_errors_refusal_incomplete_tool_outputs_are_sanitized(self):
        invalid = [
            {"status": "incomplete", "output": []}, {"status": "completed", "output": []},
            {"status": "completed", "output": [{"type": "function_call", "arguments": "private"}]},
            {"status": "completed", "output": [{"type": "web_search_call"}]},
            {**response(), "error": {"message": "private-provider-body"}},
            response(" \n"), response("private-env-key"), response("\ud800"),
            b"private-not-json", b"x" * (chat.RESPONSE_LIMIT + 1),
        ]
        for change in ({"role": "user"}, {"status": "incomplete"}, {"tool_calls": [{"name": "tool"}]},
                       {"content": [{"type": "refusal", "refusal": "private-refusal"}]},
                       {"content": [{"type": "output_text", "text": 123}]}):
            body = response()
            body["output"][1].update(change)
            invalid.append(body)
        config = self.route()
        for body in invalid:
            with self.subTest(body=repr(body)[:100]):
                opener = mock.Mock()
                opener.open.return_value = Reply(body, config[0])
                with mock.patch.object(urllib.request, "build_opener", return_value=opener):
                    self.assert_unavailable(self.run_main("answer", json.dumps(request()).encode()))
        with mock.patch.object(urllib.request, "build_opener", side_effect=RuntimeError("private-key config body")):
            self.assert_unavailable(self.run_main("answer", json.dumps(request()).encode()))

    def test_response_headers_status_and_utf8_answer_bounds(self):
        config = self.route()
        for text, valid in (("x" * chat.ANSWER_LIMIT, True), ("x" * (chat.ANSWER_LIMIT + 1), False),
                            ("\u00e9" * (chat.ANSWER_LIMIT // 2), True),
                            ("\u00e9" * (chat.ANSWER_LIMIT // 2 + 1), False)):
            opener = mock.Mock()
            opener.open.return_value = Reply(response(text), config[0])
            with mock.patch.object(urllib.request, "build_opener", return_value=opener):
                if valid:
                    self.assertEqual(chat.answer(request(), config), text)
                else:
                    with self.assertRaises(chat.Unavailable):
                        chat.answer(request(), config)
        for kwargs in ({"status": 302}, {"status": 500}, {"headers": {"Content-Length": "65537"}},
                       {"headers": {"Content-Encoding": "gzip"}}, {"headers": {"Content-Length": "-1"}}):
            opener = mock.Mock()
            opener.open.return_value = Reply(response(), config[0], **kwargs)
            with mock.patch.object(urllib.request, "build_opener", return_value=opener):
                self.assert_unavailable(self.run_main("answer", json.dumps(request()).encode()))

    def test_total_alarm_sanitizes_failure_and_restores_handlers(self):
        previous = signal.getsignal(signal.SIGALRM)
        with mock.patch.object(chat, "configuration", side_effect=lambda: os.kill(os.getpid(), signal.SIGALRM)), \
                mock.patch.object(signal, "alarm", wraps=signal.alarm) as alarm:
            self.assert_unavailable(self.run_main())
        self.assertEqual(alarm.call_args_list, [mock.call(55), mock.call(0)])
        self.assertEqual(signal.getsignal(signal.SIGALRM), previous)

    def test_http_deadline_never_extends_total_budget(self):
        for elapsed, deadline in ((0, 45), (20, 35)):
            with self.subTest(elapsed=elapsed), \
                    mock.patch.object(chat.time, "monotonic", side_effect=[100, 100 + elapsed]), \
                    mock.patch.object(signal, "setitimer") as timer, \
                    mock.patch.object(chat, "answer", return_value="Answer"):
                self.assertEqual(self.run_main("answer", json.dumps(request()).encode())[0], 0)
                timer.assert_called_once_with(signal.ITIMER_REAL, deadline)


if __name__ == "__main__":
    unittest.main()
