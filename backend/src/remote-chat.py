"""Remote-only, stateless Azure Responses helper; execute with python3 -I -B -c.

Supports current core's nested V2 api/request schema and a narrow, exact V1
migration. JSONC is literal, as in core/config.ts. Authentication comes only
from the active Azure credential in the native database, configured environment
methods, or request/API settings. Legacy auth.json and AUTH_CONTENT are ignored.
The selected engine reports its channel-specific DB path when no override exists.
That CLI can initialize its own database; our credential query is read-only.
No build runner, agent, sessions or history are read.
"""

import io
import json
import os
from pathlib import Path
import platform
import re
import selectors
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request


LIMIT = 1024 * 1024
REQUEST_LIMIT = 2 * 1024 * 1024
RESPONSE_LIMIT = 64 * 1024
ANSWER_LIMIT = 16 * 1024
LEGACY_MODEL = "gpt-6-astra"
SUPPORTED_MODELS = ("gpt-6.3-astra", "gpt-6.2-astra", LEGACY_MODEL)
ERROR = "Remote chat provider unavailable"
V1_KEYS = set("logLevel server command reference snapshot plugin autoshare "
              "disabled_providers enabled_providers small_model mode agent provider "
              "permission tools attachment layout".split())
SETTING_KEYS = {"apiKey", "resourceName", "baseURL", "apiVersion",
                "useDeploymentBasedUrls", "useCompletionUrls"}


class Unavailable(Exception):
    pass


def require(condition):
    if not condition:
        raise Unavailable()


def object_value(value):
    require(type(value) is dict)
    return value


def parse_json(text):
    def pairs(items):
        result = {}
        for key, value in items:
            require(key not in result)
            result[key] = value
        return result

    def invalid(_):
        raise Unavailable()

    return json.loads(text, object_pairs_hook=pairs, parse_constant=invalid)


class Files:
    """One aggregate budget for literal configuration documents."""

    def __init__(self):
        self.remaining = LIMIT

    def text(self, path, optional=False):
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
        except FileNotFoundError:
            if optional:
                return None
            raise
        with os.fdopen(fd, "rb") as stream:
            require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode))
            data = stream.read(self.remaining + 1)
        self.remaining -= len(data)
        require(self.remaining >= 0)
        return data.decode("utf-8")

    def config(self, path):
        text = self.text(path, optional=True)
        if text is None:
            return {}
        # Tokenize strings before comments, so URLs and escaped quotes survive.
        token = r'"(?:[^"\\\x00-\x1f]|\\.)*"|//[^\n\r]*|/\*[\s\S]*?\*/'
        text = re.sub(token, lambda m: m[0] if m[0].startswith('"') else " ", text)
        text = re.sub(r'"(?:[^"\\]|\\.)*"|,\s*(?=[}\]])',
                      lambda m: "" if m[0].startswith(",") else m[0], text)
        return object_value(parse_json(text))


def engine():
    """Select exactly the supervisor's executable, never shell-split overrides."""
    explicit = os.environ.get("SPEC_OPENCODE")
    if explicit:
        executable = shutil.which(explicit)
        require(executable is not None)
        return Path(executable).resolve(strict=True)
    runner = os.environ.get("SPEC_WORKFLOW_RUNNER")
    if runner:
        target = shutil.which(runner)
        require(target is not None)
        target = Path(target).resolve(strict=True)
        require(target.name == "run-spec.sh" and target.parent.name == "script")
        arch = {"x86_64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
        require(sys.platform == "linux" and arch is not None)
        bundled = target.parent.parent / "packages/opencode/dist" / ("opencode-linux-" + arch) / "bin/opencode"
        if bundled.exists():
            require(bundled.is_file() and os.access(bundled, os.X_OK))
            return bundled.resolve(strict=True)
    executable = shutil.which("opencode-source")
    require(executable is not None)
    return Path(executable).resolve(strict=True)


def config_paths():
    home = Path.home()
    global_dir = Path(os.environ.get("OPENCODE_CONFIG_DIR") or
                      Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config") / "opencode")
    global_dir = global_dir.absolute()
    cwd = Path.cwd()
    # Git environment overrides can change OpenCode's project boundary.
    require(not any(os.environ.get(key) for key in
                    ("GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "OPENCODE_FAKE_VCS")))
    ancestors = []
    if cwd != global_dir:
        for directory in (cwd, *cwd.parents):
            ancestors.append(directory)
            if (directory / ".git").exists():
                break
    ancestors.reverse()
    directories = [global_dir] + [p / ".opencode" for p in ancestors if (p / ".opencode").exists()]
    for directory in directories:
        # Local auto-loaded plugins can change credentials or routing too.
        for name in ("plugin", "plugins"):
            folder = directory / name
            if folder.exists():
                require(folder.is_dir() and next(folder.iterdir(), None) is None)
    names = ("opencode.json", "opencode.jsonc")
    return ([global_dir / name for name in names] +
            [directory / name for directory in ancestors for name in names] +
            [directory / name for directory in directories[1:] for name in names])


def database_path(executable=None):
    # core/database/database.ts: overrides are independent of build channel.
    data = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share") / "opencode"
    override = os.environ.get("OPENCODE_DB")
    if override:
        return None if override == ":memory:" else (data / override).absolute()
    if os.environ.get("OPENCODE_DISABLE_CHANNEL_DB") in ("1", "true"):
        return (data / "opencode.db").absolute()
    # Ask the same installed engine rather than guessing its compiled channel.
    # This may initialize/migrate its DB, but never starts a model or a session.
    env = dict(os.environ)
    for name in ("OPENCODE_CONFIG_CONTENT", "OPENCODE_PERMISSION"):
        env.pop(name, None)
    child = subprocess.Popen([str(executable or engine()), "db", "path"],
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, start_new_session=True, env=env)
    deadline = time.monotonic() + 8
    output = bytearray()
    try:
        with selectors.DefaultSelector() as poll:
            poll.register(child.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                require(remaining > 0 and bool(poll.select(remaining)))
                chunk = os.read(child.stdout.fileno(), 4096)
                if not chunk:
                    break
                output.extend(chunk)
                require(len(output) <= 4096)
        require(child.wait(timeout=max(0.01, deadline - time.monotonic())) == 0)
        text = output.decode("utf-8").strip()
        require(text and not any(c in text for c in "\r\n\0"))
        if text == ":memory:":
            return None
        path = Path(text)
        require(path.is_absolute())
        return path
    finally:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
        child.stdout.close()


def active_credential(path):
    if path is None:
        return None
    try:
        require(stat.S_ISREG(path.stat().st_mode))
    except FileNotFoundError:
        # Missing DB is an empty native credential store, not legacy auth.
        return None
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        db.execute("PRAGMA query_only=ON")
        deadline = time.monotonic() + 2
        db.set_progress_handler(lambda: int(time.monotonic() >= deadline), 1000)
        # Permit only credential columns. No schema migrations or history reads.
        def authorize(action, table, column, *_):
            if action == sqlite3.SQLITE_READ:
                return (sqlite3.SQLITE_OK if table == "credential" and column in
                        ("value", "integration_id", "time_created") else sqlite3.SQLITE_DENY)
            return sqlite3.SQLITE_OK if action in (sqlite3.SQLITE_SELECT, sqlite3.SQLITE_FUNCTION) else sqlite3.SQLITE_DENY

        db.set_authorizer(authorize)
        rows = db.execute(
            "SELECT CASE WHEN length(CAST(value AS BLOB)) <= ? THEN value END, time_created "
            "FROM credential WHERE integration_id = 'azure' ORDER BY time_created DESC LIMIT 2", (LIMIT,)
        ).fetchall()
        if not rows:
            return None
        # Core orders only by time_created then reverses. A tie is ambiguous.
        require(len(rows) == 1 or rows[0][1] != rows[1][1])
        require(type(rows[0][0]) is str and type(rows[0][1]) is int)
        credential = object_value(parse_json(rows[0][0]))
        require(credential.get("type") == "key" and set(credential) <= {"type", "key", "metadata"})
        require(type(credential.get("key")) is str)
        metadata = object_value(credential.get("metadata", {}))
        require(set(metadata) <= SETTING_KEYS)
        return credential
    finally:
        db.close()


def validate_document(config):
    """Validate the whole supported document before extracting any routing.

    Core rejects a whole document on schema failure, including failures in
    unrelated providers/models. Support simple root metadata, watcher/instruction
    lists and model-only V1/V2 agents. Reject complex root sections rather than
    partially validating them. Unknown root fields remain ignored, as in core.
    This is intentionally stricter than core's union/excess-property decoding.
    """
    string = lambda v: type(v) is str
    boolean = lambda v: type(v) is bool
    number = lambda v: type(v) in (int, float) and -1.7976931348623157e308 <= v <= 1.7976931348623157e308
    integer = lambda v: type(v) is int and abs(v) <= 9007199254740991
    positive = lambda v: integer(v) and v > 0
    strings = lambda v: type(v) is list and all(string(item) for item in v)
    empty_list = lambda v: type(v) is list and not v
    unsupported = lambda v: False

    def fields(value, checks, required=()):
        return (type(value) is dict and all(name in value for name in required) and
                all(check(value[name]) for name, check in checks.items() if name in value))

    def record(value, check):
        return type(value) is dict and all(string(k) and check(v) for k, v in value.items())

    def api(value, model=False):
        if type(value) is not dict:
            return False
        if "type" not in value:
            return model and set(value) == {"id"} and string(value["id"])
        checks = {"type": lambda v: v in ("aisdk", "native"), "package": string,
                  "url": string, "settings": lambda v: type(v) is dict}
        if model:
            checks["id"] = string
        required = ("type", "package") if value["type"] == "aisdk" else ("type", "settings")
        return set(value) <= set(checks) and fields(value, checks, required)

    def request(value, model=False):
        checks = {"headers": lambda v: record(v, string), "body": lambda v: type(v) is dict}
        if model:
            checks["variant"] = string
        return fields(value, checks)

    def cost(value):
        return fields(value, {
            "input": number, "output": number,
            "cache": lambda v: fields(v, {"read": number, "write": number}),
            "tier": lambda v: fields(v, {"type": lambda t: t == "context", "size": integer}, ("type", "size")),
        }, ("input", "output"))

    def model(value):
        return fields(value, {
            "name": string, "family": string, "disabled": boolean,
            "api": lambda v: api(v, model=True), "request": lambda v: request(v, model=True),
            "capabilities": lambda v: fields(v, {"tools": boolean, "input": strings, "output": strings},
                                               ("tools", "input", "output")),
            "limit": lambda v: fields(v, {"context": integer, "input": integer, "output": integer}),
            "cost": lambda v: all(cost(item) for item in v) if type(v) is list else cost(v),
            "variants": lambda v: type(v) is list and all(
                fields(item, {"id": string}, ("id",)) and request(item) for item in v),
        })

    def provider(value):
        return fields(value, {"name": string, "env": strings, "api": api, "request": request,
                              "models": lambda v: record(v, model)})

    def legacy_cost(value):
        return fields(value, {"input": number, "output": number, "cache_read": number, "cache_write": number},
                      ("input", "output"))

    def legacy_model(value):
        modalities = lambda v: strings(v) and all(x in ("text", "audio", "image", "video", "pdf") for x in v)
        return fields(value, {
            "id": string, "name": string, "family": string, "release_date": string,
            "attachment": boolean, "reasoning": boolean, "temperature": boolean,
            "tool_call": boolean, "experimental": boolean,
            "status": lambda v: v in ("alpha", "beta", "deprecated", "active"),
            "interleaved": lambda v: v is True or fields(v, {
                "field": lambda f: f in ("reasoning", "reasoning_content", "reasoning_details")}, ("field",)),
            "cost": lambda v: legacy_cost(v) and fields(v, {"context_over_200k": legacy_cost}),
            "limit": lambda v: fields(v, {"context": number, "input": number, "output": number},
                                      ("context", "output")),
            "modalities": lambda v: fields(v, {"input": modalities, "output": modalities}),
            "provider": lambda v: fields(v, {"npm": string, "api": string}),
            "options": lambda v: type(v) is dict, "headers": lambda v: record(v, string),
            "variants": lambda v: record(v, lambda entry: fields(entry, {"disabled": boolean})),
        })

    def legacy_provider(value):
        timeout = lambda v: v is False or positive(v)
        return fields(value, {
            "name": string, "id": string, "npm": string, "api": string,
            "env": strings, "whitelist": strings, "blacklist": strings,
            "options": lambda v: fields(v, {
                "apiKey": string, "baseURL": string, "enterpriseUrl": string, "setCacheKey": boolean,
                "timeout": timeout, "headerTimeout": timeout, "chunkTimeout": positive,
            }),
            "models": lambda v: record(v, legacy_model),
        })

    def model_only_agents(value):
        return record(value, lambda entry: type(entry) is dict and set(entry) <= {"model"}
                      and fields(entry, {"model": string}))

    root = {
        "$schema": string, "shell": string, "model": string, "default_agent": string, "username": string,
        "autoupdate": lambda v: boolean(v) or v == "notify",
        "share": lambda v: v in ("manual", "auto", "disabled"),
        "enterprise": lambda v: fields(v, {"url": string}), "instructions": strings,
        "watcher": lambda v: fields(v, {"ignore": strings}),
    }
    # These recognized fields cannot be treated as unknown/ignored metadata.
    for name in ("formatter", "lsp", "tool_output", "mcp", "compaction", "references"):
        root[name] = unsupported
    if V1_KEYS.intersection(object_value(config)):
        root.update({
            "logLevel": lambda v: v in ("DEBUG", "INFO", "WARN", "ERROR"),
            "snapshot": boolean, "autoshare": boolean, "small_model": string,
            "disabled_providers": strings, "enabled_providers": strings,
            "subagent_depth": lambda v: integer(v) and v >= 0,
            "agent": model_only_agents, "plugin": empty_list, "tools": lambda v: record(v, boolean),
            "provider": lambda v: record(v, legacy_provider),
            "experimental": lambda v: fields(v, {
                "policies": empty_list, "disable_paste_summary": boolean, "batch_tool": boolean,
                "openTelemetry": boolean, "primary_tools": strings, "continue_loop_on_deny": boolean,
                "mcp_timeout": positive,
            }),
        })
        for name in ("server", "command", "skills", "reference", "mode", "layout", "permission", "attachment"):
            root[name] = unsupported
    else:
        root.update({
            "snapshots": boolean, "skills": strings, "plugins": empty_list,
            "providers": lambda v: record(v, provider),
            "experimental": lambda v: fields(v, {"policies": empty_list}),
            "agents": model_only_agents,
        })
        for name in ("permissions", "attachments", "commands"):
            root[name] = unsupported
    require(fields(config, root))


def azure_document(config):
    validate_document(config)
    for name in ("plugins", "plugin"):
        require(name not in config or config[name] == [])
    experimental = object_value(config.get("experimental", {}))
    require("policies" not in experimental or experimental["policies"] == [])
    require("model" not in config or type(config["model"]) is str)
    legacy = bool(V1_KEYS.intersection(config))
    require(not (legacy and "providers" in config))
    provider = object_value(object_value(config.get("provider" if legacy else "providers", {})).get("azure", {}))
    return provider, legacy


def azure_route(provider, legacy, model_id):
    model = object_value(object_value(provider.get("models", {})).get(model_id, {}))
    if not legacy:
        require(set(provider) <= {"name", "env", "api", "request", "models"})
        require(set(model) <= {"name", "family", "api", "request", "capabilities", "variants",
                               "cost", "disabled", "limit"})
        require("variants" not in model or type(model["variants"]) is list)
        return provider, model
    # Current core/v1/config/migrate.ts and provider-options.ts, not the legacy
    # debug-config resolver. Reject lowerings outside the supported route subset.
    require(set(provider) <= {"name", "env", "npm", "api", "options", "models", "whitelist", "blacklist"})
    require(not provider.get("whitelist") and not provider.get("blacklist"))
    require(set(model) <= {"id", "name", "family", "provider", "options", "headers", "variants",
                           "status", "cost", "limit", "modalities", "tool_call", "reasoning",
                           "attachment", "temperature", "release_date", "interleaved"})
    npm = provider.get("npm")
    require("npm" not in provider or npm == "@ai-sdk/azure")
    require("api" not in provider or type(provider["api"]) is str)
    options = dict(object_value(provider.get("options", {})))
    for name in ("apiKey", "baseURL"):
        require(name not in options or type(options[name]) is str)
    migrated = {"request": {"body": options}}
    if "env" in provider:
        migrated["env"] = provider["env"]
    if npm:
        headers = dict(object_value(options.get("headers", {})))
        if isinstance(options.get("apiKey"), str) and options["apiKey"]:
            headers = {"api-key": options["apiKey"], **headers}
        migrated["request"] = {"headers": headers, "body": object_value(options.get("body", {}))}
        api = {"type": "aisdk", "package": npm,
               "settings": {k: v for k, v in options.items() if k not in ("apiKey", "baseURL", "headers", "body")}}
        url = provider.get("api", options.get("baseURL"))
        if url is not None:
            api["url"] = url
        migrated["api"] = api
    model_provider = object_value(model.get("provider", {}))
    require(set(model_provider) <= {"npm", "api"})
    require(model_provider.get("npm", npm) in (None, "@ai-sdk/azure"))
    require("npm" not in model_provider or model_provider["npm"] == "@ai-sdk/azure")
    require("api" not in model_provider or type(model_provider["api"]) is str)
    require("status" not in model or model["status"] in ("alpha", "beta", "deprecated", "active"))
    require("variants" not in model or type(model["variants"]) is dict)
    body = object_value(model.get("options", {}))
    # The Azure lowerer snake-cases model options. None of our routing option
    # names survive that conversion, so only empty options are supported here.
    require(not (model_provider.get("npm", npm) and body))
    migrated_model = {"request": {"headers": object_value(model.get("headers", {})), "body": body},
                      "disabled": model.get("status") == "deprecated", "variants": model.get("variants", {})}
    api = {}
    if "id" in model:
        api["id"] = model["id"]
    if model_provider.get("npm"):
        api.update(type="aisdk", package=model_provider["npm"], settings={})
        if "api" in model_provider:
            api["url"] = model_provider["api"]
    if api:
        migrated_model["api"] = api
    return migrated, migrated_model


def configuration():
    executable = engine()
    require(not os.environ.get("OPENCODE_MODELS_PATH") and not os.environ.get("OPENCODE_MODELS_URL"))
    files = Files()
    documents = [azure_document(files.config(path)) for path in config_paths()]
    # Use the highest-precedence explicit Azure Astra entry (newest supported
    # model wins within one document). Preserve the legacy catalog default otherwise.
    # Do not fall back if the selected model later fails routing validation.
    model_id = LEGACY_MODEL
    for provider, _ in reversed(documents):
        models = provider.get("models", {})
        selected = next((model for model in SUPPORTED_MODELS if model in models), None)
        if selected is not None:
            model_id = selected
            break
    # Standard Azure catalog defaults. AzurePlugin runs BEFORE config-provider.
    provider_api = {"type": "aisdk", "package": "@ai-sdk/azure"}
    model_api = {"type": "native", "settings": {}, "id": model_id}
    provider_body = {}
    if os.environ.get("AZURE_RESOURCE_NAME"):
        provider_body["resourceName"] = os.environ["AZURE_RESOURCE_NAME"]
    model_body, env_names = {}, ["AZURE_API_KEY"]
    for provider, legacy in documents:
        provider, model = azure_route(provider, legacy, model_id)
        if "env" in provider:
            env_names = provider["env"]
            require(type(env_names) is list and all(type(n) is str and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", n) for n in env_names))
        require(model.get("disabled", False) is False and not model.get("variants"))
        for entry, api, body in ((provider, provider_api, provider_body), (model, model_api, model_body)):
            if "api" in entry:
                override = object_value(entry["api"])
                require(set(override) <= {"type", "package", "url", "settings", "id"})
                require(entry is model or "id" not in override)
                if entry is provider or set(override) != {"id"}:
                    require(override.get("type") == "aisdk" and override.get("package") == "@ai-sdk/azure")
                if "settings" in override:
                    require(set(object_value(override["settings"])) <= SETTING_KEYS)
                if "url" in override:
                    require(type(override["url"]) is str)
                if entry is provider:
                    api.clear()
                api.update(override)
            request = object_value(entry.get("request", {}))
            require(set(request) <= {"headers", "body", "variant"})
            require("variant" not in request)
            headers = object_value(request.get("headers", {}))
            require(all(k.lower() == "api-key" and type(v) is str for k, v in headers.items()))
            overlay = object_value(request.get("body", {}))
            require(set(overlay) <= SETTING_KEYS)
            body.update(overlay)
            # Catalog.normalizeApi runs after EACH provider/model update.
            if type(body.get("baseURL")) is str:
                api["url"] = body.pop("baseURL")
    if model_api["type"] == "native" and not model_api.get("url") and not model_api["settings"]:
        api = {**provider_api, "id": model_api["id"]}
    else:
        require(model_api["type"] == "aisdk" and provider_api["type"] == "aisdk")
        api = {**model_api, "settings": {**provider_api.get("settings", {}), **model_api.get("settings", {})}}
        if not api.get("url") and "url" in provider_api:
            api["url"] = provider_api["url"]
    require(api.get("package") == "@ai-sdk/azure")
    alias = api["id"]
    require(type(alias) is str and re.fullmatch(r"[A-Za-z0-9_.-]{1,256}", alias) and alias not in (".", ".."))
    credential = active_credential(database_path(executable))
    if credential is None:
        credential = next(({"type": "key", "key": os.environ[n]} for n in env_names if os.environ.get(n)), None)
    # Catalog.available does not enable Azure for a model-only/API-settings key.
    require(credential is not None or type(provider_body.get("apiKey")) is str)
    body = {**provider_body, **model_body, **(credential or {}).get("metadata", {})}
    settings = {**api.get("settings", {}), **body}
    key = credential["key"] if credential is not None else body.get("apiKey")
    if key is None:
        key = api.get("settings", {}).get("apiKey")
    require(type(key) is str and 0 < len(key) <= 4096 and key.isascii() and
            all(33 <= ord(c) <= 126 for c in key) and "{env:" not in key and "{file:" not in key)
    for name in ("useDeploymentBasedUrls", "useCompletionUrls"):
        require(settings.get(name, False) is False)
    resource = settings.get("resourceName")
    base = api.get("url", settings.get("baseURL"))
    if base is not None:
        require(type(base) is str and len(base) <= 2048)
        require(not any(c.isspace() or ord(c) < 32 or c == "\\" for c in base))
        url = urllib.parse.urlsplit(base)
        require(url.scheme == "https" and url.hostname and not url.username and not url.password
                and not url.query and not url.fragment and "?" not in base and "#" not in base
                and "@" not in url.netloc and url.port in (None, 443))
        # Azure SDK appends /v1 to this API base. Gateways own their own
        # versioning and require unsupported custom routing, so fail closed.
        require(re.fullmatch(r"[A-Za-z0-9-]+\.openai\.azure\.com", url.hostname) is not None)
        require(url.path.rstrip("/") == "/openai")
        base = base.rstrip("/")
    else:
        resource = resource.strip() if type(resource) is str else resource
        require(type(resource) is str and re.fullmatch(r"[A-Za-z0-9-]{1,128}", resource) is not None)
        base = "https://" + resource + ".openai.azure.com/openai"
    version = settings.get("apiVersion", "v1")
    require(type(version) is str and re.fullmatch(r"[A-Za-z0-9.-]{1,128}", version) is not None)
    return model_id, (base + "/v1/responses?" + urllib.parse.urlencode({"api-version": version}), key, alias)


def request_input(stream):
    raw = stream.read(REQUEST_LIMIT + 1)
    require(len(raw) <= REQUEST_LIMIT)
    request = object_value(parse_json(raw.decode("utf-8")))
    require(set(request) == {"version", "instructions", "messages", "max_tokens"})
    require(type(request["version"]) is int and request["version"] == 1)
    require(type(request["max_tokens"]) is int and request["max_tokens"] == 4096)
    require(type(request["instructions"]) is str and type(request["messages"]) is list)
    require(bool(request["messages"]))
    request["instructions"].encode("utf-8")
    for message in request["messages"]:
        require(type(message) is dict and set(message) == {"role", "content"})
        require(message["role"] in ("user", "assistant") and type(message["content"]) is str)
        message["content"].encode("utf-8")
    return request


def framed_input(stream):
    header = stream.readline(64)
    require(re.fullmatch(rb"SPEC_CHAT_V1 [0-9]{1,8}\n", header) is not None)
    size = int(header.split()[1])
    require(0 < size <= REQUEST_LIMIT)
    raw = bytearray()
    while len(raw) < size:
        chunk = stream.read(size - len(raw))
        require(bool(chunk))
        raw.extend(chunk)
    return request_input(io.BytesIO(raw))


def watch_disconnect(stream):
    # SSH stdin stays open after the framed request. EOF means the caller left;
    # unlike non-PTY SSH process teardown, this also interrupts a blocked HTTP read.
    try:
        fd = stream.fileno()
    except (AttributeError, io.UnsupportedOperation):
        return

    def disconnected():
        try:
            os.read(fd, 1)
        finally:
            os.kill(os.getpid(), signal.SIGTERM)

    threading.Thread(target=disconnected, daemon=True).start()


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Unavailable()


def answer(request, config):
    url, key, alias = config
    payload = {"model": alias, "instructions": request["instructions"], "input": request["messages"],
               "max_output_tokens": 4096, "tools": [], "tool_choice": "none", "store": False, "stream": False}
    http = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                                  headers={"Content-Type": "application/json", "Accept": "application/json",
                                           "api-key": key}, method="POST")
    # Disable ambient proxies, auth handlers and redirects. TLS verification is
    # provided by urllib's default HTTPSHandler; there is no HTTP fallback.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(http, timeout=45) as response:
        require(response.status == 200 and response.geturl() == url)
        require(response.headers.get("Content-Encoding", "identity").lower() == "identity")
        size = response.headers.get("Content-Length")
        require(size is None or (size.isdigit() and int(size) <= RESPONSE_LIMIT))
        raw = response.read(RESPONSE_LIMIT + 1)
        require(len(raw) <= RESPONSE_LIMIT)
    body = object_value(parse_json(raw.decode("utf-8")))
    require(body.get("status") == "completed" and body.get("error") is None
            and body.get("incomplete_details") is None and not body.get("refusal")
            and not body.get("tool_calls") and not body.get("function_call"))
    require(type(body.get("output")) is list)
    parts = []
    for item in body["output"]:
        object_value(item)
        require(item.get("status", "completed") == "completed" and not item.get("refusal")
                and not item.get("tool_calls") and not item.get("function_call"))
        if item.get("type") == "reasoning":
            continue
        require(item.get("type") == "message" and item.get("role") == "assistant"
                and type(item.get("content")) is list)
        for part in item["content"]:
            object_value(part)
            require(part.get("type") == "output_text" and type(part.get("text")) is str
                    and not part.get("refusal"))
            parts.append(part["text"])
    text = "".join(parts).strip()
    require(bool(text) and len(text.encode("utf-8")) <= ANSWER_LIMIT and key not in text)
    return text


def main(argv=None, stdin=None, stdout=None, stderr=None):
    argv = sys.argv[1:] if argv is None else argv
    # No buffered prefetch: the lifetime watcher must see any post-frame bytes.
    stdin = sys.stdin.buffer.raw if stdin is None else stdin
    stdout = sys.stdout if stdout is None else stdout
    stderr = sys.stderr if stderr is None else stderr

    def interrupted(*_):
        raise Unavailable()

    previous = {}
    try:
        for sig in (signal.SIGALRM, signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            previous[sig] = signal.signal(sig, interrupted)
        signal.alarm(55)
        started = time.monotonic()
        require(len(argv) == 1 and argv[0] in ("probe", "answer"))
        request = framed_input(stdin) if argv[0] == "answer" else None
        if request is None:
            require(stdin.read(1) == b"")
        else:
            watch_disconnect(stdin)
        model_id, route = configuration()
        result = {"version": 1, "provider": "azure", "model": model_id, "available": True}
        if request is not None:
            # Socket timeouts alone do not bound a slow-drip response body.
            remaining = 55 - (time.monotonic() - started)
            require(remaining > 0)
            signal.setitimer(signal.ITIMER_REAL, min(45, remaining))
            result["answer"] = answer(request, route)
        stdout.write(json.dumps(result, ensure_ascii=True, separators=(",", ":")))
        stdout.flush()
        return 0
    except (Exception, KeyboardInterrupt):
        # Never interpolate exceptions: parsers, HTTP and paths can contain secrets.
        stderr.write(ERROR + "\n")
        return 1
    finally:
        signal.alarm(0)
        for sig, handler in previous.items():
            signal.signal(sig, handler)


if __name__ == "__main__":
    sys.exit(main())
