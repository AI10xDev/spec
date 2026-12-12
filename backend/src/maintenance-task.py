"""Retained recursive checkout protocol. No network, hooks, filters or credentials.
Commit is ONLY invoked as an exact supervised commit-only Integrator command.
Backend RPC exposes read-only base/inspect/reconcile. Same-user coordination is not
an adversarial sandbox. Uncertain pre-ref intents block rather than retry effects.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import resource
import stat
import subprocess
import sys
import tempfile
import time
import uuid

LIMIT = 65536

def uid(value):
    if str(uuid.UUID(value)) != value:
        raise ValueError('invalid ID')
    return value

def private(path, directory=False):
    s = os.lstat(path)
    if s.st_uid != os.geteuid() or stat.S_IMODE(s.st_mode) != (0o700 if directory else 0o600) or not (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode) and s.st_nlink == 1):
        raise ValueError('unsafe private record')

def read(path):
    private(path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        data = f.read(LIMIT + 1)
    if len(data) > LIMIT:
        raise ValueError('record limit')
    return data

def atomic(path, value):
    private(path.parent, True)
    if os.path.lexists(path):
        private(path)
    data = json.dumps(value, sort_keys=True).encode()
    if len(data) > LIMIT:
        raise ValueError('retention capacity reached')
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
        tmp = f.name
    os.replace(tmp, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)

class Git:
    def __init__(self, root):
        self.root = str(root)
        self.env = {k:v for k,v in os.environ.items() if not k.startswith('GIT_')}
        self.env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')
    def run(self, *args, data=None, extra=None):
        def limit():
            resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT * 2, LIMIT * 2))
        with tempfile.TemporaryFile() as out:
            subprocess.run(['git', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'credential.helper=', '-c', 'commit.gpgsign=false', *args], cwd=self.root,
                           env=dict(self.env, **(extra or {})), input=data, stdout=out, stderr=subprocess.DEVNULL, timeout=15, check=True, preexec_fn=limit)
            out.seek(0)
            return out.read(LIMIT * 2 + 1)
    def text(self, *args):
        return self.run(*args).decode().strip()

def binding(root):
    root = Path(root)
    private(root, True)
    private(root.parent, True)
    if root.resolve() != root or root.parent.name != '.spec-isolated':
        raise ValueError('not isolated')
    uid(root.name)
    parts = read(root / '.spec-isolated-source').split(b'\0')
    if len(parts) != 4 or parts[-1]:
        raise ValueError('source binding')
    source, gitdir, base = [os.fsdecode(p) for p in parts[:3]]
    if Path(source).resolve() != root.parent.parent or Git(source).text('rev-parse', '--absolute-git-dir') != gitdir or Git(source).text('rev-parse', 'HEAD') != base:
        raise ValueError('source changed')
    if not stat.S_ISDIR(os.lstat(root / '.git').st_mode) or not stat.S_ISREG(os.lstat(root / '.git/config').st_mode):
        raise ValueError('unsafe config')
    cmd = Git(root)
    allowed = {b'core.repositoryformatversion', b'core.filemode', b'core.bare', b'core.logallrefupdates', b'core.symlinks', b'extensions.objectformat'}
    for setting in cmd.run('config', '--local', '--no-includes', '--null', '--list').split(b'\0'):
        if setting and setting.split(b'\n')[0].lower() not in allowed:
            raise ValueError('config changed')
    if cmd.text('rev-parse', '--show-toplevel') != str(root):
        raise ValueError('worktree changed')
    return root, Path(gitdir), base, cmd

def state(root):
    root, gitdir, base, cmd = binding(root)
    s = json.loads(read(root / '.spec-runs/task-v1.json'))
    if s['schema'] != 1 or s['base'] != base or s['checkout'] != root.name or s['ref'] != 'refs/heads/spec-maintenance/' + uid(s['session']) or len(s['runs']) > 128:
        raise ValueError('task identity')
    for run in s['runs']:
        uid(run)
    if json.loads(read(gitdir / 'spec-harness' / ('retained-' + root.name))) != {'schema':1, 'session':s['session'], 'checkout':root.name, 'base':base}:
        raise ValueError('retention binding')
    if cmd.text('symbolic-ref', 'HEAD') != s['ref']:
        raise ValueError('task branch changed')
    head = cmd.text('rev-parse', 'HEAD')
    if s['pending']:
        intent = json.loads(read(root / '.spec-runs' / ('commit-' + uid(s['pending']) + '.json')))
        if head == intent['oid'] and intent['parent'] == s['head']:
            if cmd.text('show', '-s', '--format=%T', head) != intent['tree']:
                raise ValueError('commit tree changed')
            s['head'] = head
        else:
            raise ValueError('commit intent unresolved; never retry')
    if head != s['head']:
        raise ValueError('task HEAD changed')
    return s, cmd

def setup(root, task, run):
    # Caller holds the source's exclusive launcher lock. No network here.
    root, gitdir, base, cmd = binding(root)
    uid(task['session'])
    uid(run)
    if task['base'] != base:
        raise ValueError('approved base changed')
    marker = gitdir / 'spec-harness' / ('retained-' + root.name)
    record = root / '.spec-runs/task-v1.json'
    expected = {'schema':1, 'session':task['session'], 'checkout':root.name, 'base':base}
    if not os.path.lexists(marker):
        if os.path.lexists(record) or cmd.text('rev-parse', 'HEAD') != base:
            raise ValueError('partial task setup')
        atomic(marker, expected)  # protects even partially initialized checkouts
        ref = 'refs/heads/spec-maintenance/' + task['session']
        cmd.run('update-ref', ref, base, '0' * len(base))
        cmd.run('symbolic-ref', 'HEAD', ref)
        atomic(record, dict(expected, ref=ref, head=base, runs=[], pending=None))
    s, settled_cmd = state(root)
    if s['session'] != task['session']:
        raise ValueError('task owner changed')
    if run not in s['runs']:
        if len(s['runs']) >= 128:
            raise ValueError('retention run limit')
        s['runs'].append(run)
    if s['pending']:
        settled_cmd.run('read-tree', s['head'])
    s['pending'] = None  # only state() can prove a completed pending ref effect
    atomic(record, s)

def safe(name):
    if not re.fullmatch(r'[A-Za-z0-9_@+./-]{1,240}', name) or any(p in ('', '.', '..') or p.startswith(('.git', '.spec', '.env', '.ssh')) for p in name.split('/')) or re.search(r'secret|credential|token|private.?key|\.(pem|key|bin|safetensors|parquet|sqlite)$', name, re.I):
        raise ValueError('unsafe artifact path')

def text(data):
    value = data.decode()
    if len(data) > 32768 or '\0' in value or re.search(r'-----BEGIN .*PRIVATE KEY|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}', value):
        raise ValueError('unsafe artifact content')
    return value

def inspect(root):
    root = Path(root)
    s, cmd = state(root)
    paths = set(cmd.run('diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD').split(b'\0'))
    paths.update(cmd.run('ls-files', '--others', '--exclude-standard', '-z').split(b'\0'))
    files: list[dict[str, str | None]] = []
    for raw in sorted(paths - {b''}):
        name = raw.decode()
        if name == '.spec-isolated-source' or name.startswith('.spec-runs/'):
            continue
        safe(name)
        if len(files) >= 32:
            raise ValueError('artifact file limit')
        entry = cmd.text('ls-tree', 'HEAD', '--', name)
        if entry and (entry.split()[0] not in ('100644', '100755') or entry.split()[1] != 'blob'):
            raise ValueError('unsupported original mode')
        path = root
        for part in name.split('/')[:-1]:
            path /= part
            if os.path.lexists(path) and not stat.S_ISDIR(os.lstat(path).st_mode):
                raise ValueError('unsafe parent')
        path = root / name
        after = None
        mode = '100644'
        if os.path.lexists(path):
            with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                st = os.fstat(f.fileno())
                if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                    raise ValueError('unsafe file')
                after = text(f.read(32769))
                mode = '100755' if st.st_mode & 0o111 else '100644'
        files.append({'path':name, 'after':after, 'mode':mode})
    result = {'base':s['base'], 'head':s['head'], 'files':files}
    if len(json.dumps(result).encode()) > 48000:
        raise ValueError('artifact size limit')
    return result

def commit(root, plan):
    root = Path(root)
    private(root / '.spec-runs', True)
    fd = os.open(root / '.spec-runs', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return commit_locked(root, plan)
    finally:
        os.close(fd)

def commit_locked(root, plan):
    root = Path(root)
    uid(plan['id'])
    uid(plan['run'])
    uid(plan['session'])
    uid(plan['batch'])
    if type(plan['generation']) is not int or plan['generation'] < 0 or any(not re.fullmatch('[a-f0-9]{64}', plan[k]) for k in ('source_identity', 'spec_revision', 'evidence_sha256')):
        raise ValueError('invalid batch provenance')
    s, cmd = state(root)
    if s['session'] != plan['session'] or plan['run'] not in s['runs'] or s['pending'] or inspect(root) != plan['artifact'] or not plan['artifact']['files']:
        raise ValueError('stale commit admission')
    def admitted():
        now = int(time.time())
        if not plan['started'] <= now < plan['deadline'] or os.path.lexists(root / '.spec-runs' / ('run-' + plan['run']) / 'cancel'):
            raise ValueError('admission expired or cancelled')
    admitted()
    for value in (plan['author_name'], plan['author_email']):
        if not isinstance(value, str) or not value.strip() or len(value) > 200 or any(c in value for c in '\n\r\0<>'):
            raise ValueError('approved commit identity missing')
    journal = root / '.spec-runs' / ('commit-' + plan['id'] + '.json')
    if os.path.lexists(journal):
        raise ValueError('commit intent exists; reconcile only')
    with tempfile.TemporaryDirectory(dir=root / '.spec-runs') as tmp:
        extra = {'GIT_INDEX_FILE':str(Path(tmp) / 'index')}
        cmd.run('read-tree', s['head'], extra=extra)
        for f in plan['artifact']['files']:
            if f['after'] is None:
                cmd.run('update-index', '--force-remove', '--', f['path'], extra=extra)
            else:
                oid = cmd.run('hash-object', '-w', '--stdin', data=f['after'].encode()).decode().strip()
                cmd.run('update-index', '--add', '--cacheinfo', f['mode'], oid, f['path'], extra=extra)
        tree = cmd.run('write-tree', extra=extra).decode().strip()
    if tree == cmd.text('rev-parse', 'HEAD^{tree}'):
        raise ValueError('empty commit')
    identity = f"{plan['author_name']} <{plan['author_email']}> {plan['started']} +0000"
    raw = f"tree {tree}\nparent {s['head']}\nauthor {identity}\ncommitter {identity}\n\nMaintenance {plan['id']}\n".encode()
    oid = cmd.run('hash-object', '-t', 'commit', '--stdin', data=raw).decode().strip()
    intent = {'oid':oid, 'tree':tree, 'parent':s['head'], 'plan':plan}
    atomic(journal, intent)
    s['pending'] = plan['id']
    atomic(root / '.spec-runs/task-v1.json', s)
    cmd.run('hash-object', '-w', '-t', 'commit', '--stdin', data=raw)
    admitted()
    cmd.run('update-ref', s['ref'], oid, s['head'])
    # Index settlement never touches worktree files; exact manifest tree only.
    cmd.run('read-tree', tree)
    s['head'] = oid
    s['pending'] = None
    atomic(root / '.spec-runs/task-v1.json', s)
    return {'committed':True, 'head':oid}

def main():
    os.umask(0o077)
    root = Path(sys.argv[1])
    req = json.loads(sys.stdin.buffer.read(LIMIT + 1))
    op = req['operation']
    if op == 'base':
        return {'base':Git(root).text('rev-parse', 'HEAD')}
    if op == 'inspect':
        return inspect(root)
    if op == 'reconcile':
        p = req['plan']
        uid(p['id'])
        intent = json.loads(read(root / '.spec-runs' / ('commit-' + p['id'] + '.json')))
        s, _ = state(root)
        return {'committed':intent['plan'] == p and s['head'] == intent['oid'], 'head':s['head']}
    if len(sys.argv) != 3 or sys.argv[2] != '--reviewed-local-commit' or op != 'commit':
        raise ValueError('read-only RPC')
    return commit(root, req['plan'])

if __name__ == '__main__':
    try:
        print(json.dumps(main()))
    except Exception:
        print('Retained task check failed; preserve evidence and reconcile, never retry uncertain effects.', file=sys.stderr)
        sys.exit(1)
