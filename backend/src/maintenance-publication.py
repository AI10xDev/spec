"""Exact, one-shot maintenance publication helper. Publish is invoked ONLY by a
reviewed supervised Integrator command, never by the backend's read-only RPC.
Same-user filesystem coordination is not a sandbox against hostile local users.
"""
import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import stat
import subprocess
import sys
import tempfile
import uuid

LIMIT = 96 * 1024


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode()).hexdigest()


def private_read(path, limit=LIMIT):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_nlink != 1 or stat.S_IMODE(st.st_mode) != 0o600 or st.st_size > limit:
            raise ValueError('unsafe private record')
        return f.read(limit + 1)


def directory(path):
    st = os.lstat(path)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
        raise ValueError('unsafe directory')


def atomic(path, value, create=False):
    directory(path.parent)
    if create:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'w') as f:
            json.dump(value, f)
            f.flush()
            os.fsync(f.fileno())
    else:
        private_read(path)
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
            f.write(json.dumps(value).encode())
            f.flush()
            os.fsync(f.fileno())
            temp = f.name
        os.replace(temp, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


class Commands:
    def __init__(self, root):
        self.root = str(root)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        self.env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0', GH_HOST='github.com', GH_PROMPT_DISABLED='1')

    def run(self, args, data=None, extra=None):
        def limits():
            resource.setrlimit(resource.RLIMIT_FSIZE, (LIMIT, LIMIT))
        env = dict(self.env, **(extra or {}))
        with tempfile.TemporaryFile() as out:
            subprocess.run(args, input=data, stdout=out, stderr=subprocess.DEVNULL, cwd=self.root,
                           env=env, check=True, timeout=45, preexec_fn=limits)
            out.seek(0)
            result = out.read(LIMIT + 1)
            if len(result) > LIMIT:
                raise ValueError('response too large')
            return result

    def git(self, *args, data=None, extra=None):
        return self.run(['git', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null',
                         '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', '-c', 'credential.helper=',
                         '-c', 'credential.helper=!gh auth git-credential', *args], data, extra)

    def api(self, path, data=None):
        args = ['gh', 'api', '--hostname', 'github.com', path]
        if data is not None:
            args += ['--method', 'POST', '--input', '-']
        return json.loads(self.run(args, None if data is None else json.dumps(data).encode()))


def validate_target(target):
    if set(target) != {'repository', 'branch', 'login'}:
        raise ValueError('invalid target')
    if not re.fullmatch(r'(?:AI10x|AI10xDev)/[A-Za-z0-9_.-]+', target['repository'], re.I):
        raise ValueError('explicit AI10x GitHub repository required')
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_./-]{0,199}', target['branch']) or any(x in target['branch'] for x in ('..', '//', '/.', '.lock')) or target['branch'].endswith(('/', '.')):
        raise ValueError('invalid explicit branch')
    if target['login'].lower() not in ('ai10x', 'ai10xdev'):
        raise ValueError('explicit authorized GitHub login required')


def bound(root):
    root = Path(root)
    directory(root.parent)
    directory(root)
    if root.parent.name != '.spec-isolated' or str(uuid.UUID(root.name)) != root.name or root.resolve() != root:
        raise ValueError('not an isolated checkout')
    fields = private_read(root / '.spec-isolated-source', 16384).split(b'\0')
    if len(fields) != 4 or fields[-1]:
        raise ValueError('invalid source binding')
    source, git_dir, base = [os.fsdecode(x) for x in fields[:3]]
    if Path(source).resolve() != root.parent.parent or not re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', base):
        raise ValueError('source mismatch')
    if not stat.S_ISDIR(os.lstat(root / '.git').st_mode) or not stat.S_ISREG(os.lstat(root / '.git/config').st_mode):
        raise ValueError('unsafe git directory')
    cmd = Commands(root)
    allowed = {b'core.repositoryformatversion', b'core.filemode', b'core.bare', b'core.logallrefupdates', b'core.symlinks', b'extensions.objectformat'}
    for item in cmd.git('config', '--local', '--no-includes', '--null', '--list').split(b'\0'):
        if item and item.split(b'\n', 1)[0].lower() not in allowed:
            raise ValueError('checkout config changed')
    if cmd.git('rev-parse', '--show-toplevel').strip() != os.fsencode(root):
        raise ValueError('checkout identity changed')
    if Commands(source).git('rev-parse', '--absolute-git-dir').strip() != os.fsencode(git_dir):
        raise ValueError('source identity changed')
    return root, source, base


def safe_path(name):
    if not re.fullmatch(r'[A-Za-z0-9_@+./-]{1,240}', name) or any(x in ('', '.', '..') for x in name.split('/')):
        raise ValueError('unsafe patch path')
    if any(x.startswith(('.git', '.spec', '.env', '.ssh')) for x in name.split('/')) or re.search(r'(secret|credential|token|private.?key|\.pem$|\.key$|\.p12$|\.bin$|\.safetensors$|\.parquet$|\.sqlite)', name, re.I):
        raise ValueError('sensitive or reserved patch path')


def text(data):
    value = data.decode('utf-8')
    if len(data) > 32768 or '\0' in value or re.search(r'-----BEGIN .*PRIVATE KEY|(?:gh[pousr]_[A-Za-z0-9]{20,})|(?:AKIA[0-9A-Z]{16})', value):
        raise ValueError('binary, large or secret-like artifact')
    return value


def inspect(root):
    root, source, base = bound(root)
    cmd = Commands(root)
    if cmd.git('rev-parse', 'HEAD').decode().strip() != base or Commands(source).git('rev-parse', 'HEAD').decode().strip() != base:
        raise ValueError('source or checkout advanced')
    # Includes tracked deletions and nonignored untracked files; no shell pathspecs.
    paths = set(cmd.git('diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD').split(b'\0'))
    paths.update(cmd.git('ls-files', '--others', '--exclude-standard', '-z').split(b'\0'))
    files: list[dict[str, str | None]] = []
    preview = ''
    for raw in sorted(paths - {b''}):
        name = raw.decode('utf-8')
        if name == '.spec-isolated-source' or name.startswith('.spec-runs/'):
            continue
        safe_path(name)
        if len(files) >= 32:
            raise ValueError('patch has too many files')
        tree = cmd.git('ls-tree', 'HEAD', '--', name).decode().strip()
        before = None
        old_mode = None
        if tree:
            old_mode, kind, oid_path = tree.split(' ', 2)
            if kind != 'blob' or old_mode not in ('100644', '100755'):
                raise ValueError('unsupported original file mode')
            before = text(cmd.git('cat-file', 'blob', oid_path.split('\t')[0]))
        after = None
        mode = old_mode or '100644'
        path = root
        for part in name.split('/')[:-1]:
            path /= part
            if path.exists() and not stat.S_ISDIR(os.lstat(path).st_mode):
                raise ValueError('unsafe parent')
        path = root / name
        if os.path.lexists(path):
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as stream:
                st = os.fstat(stream.fileno())
                if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > 32768:
                    raise ValueError('unsafe patch file')
                after = text(stream.read(32769))
                mode = '100755' if st.st_mode & 0o111 else '100644'
        files.append({'path': name, 'before': before, 'after': after, 'mode': mode})
        preview += ''.join(difflib.unified_diff((before or '').splitlines(True), (after or '').splitlines(True), fromfile='a/' + name, tofile='b/' + name))
        if old_mode != mode:
            preview += f'\nmode {old_mode} -> {mode}: {name}\n'
    artifact = {'base': base, 'files': files}
    if len(json.dumps(artifact).encode()) > 48 * 1024 or len(preview.encode()) > 48 * 1024:
        raise ValueError('patch exceeds review limit')
    return {'base': base, 'files': files, 'artifact_sha256': digest(artifact), 'diff': preview}


def verify_identity(cmd, target):
    validate_target(target)
    user = cmd.api('user')
    repo = cmd.api('repos/' + target['repository'])
    if user.get('login', '').lower() != target['login'].lower() or user.get('type') != 'User':
        raise ValueError('GitHub identity mismatch')
    if repo.get('full_name', '').lower() != target['repository'].lower() or not repo.get('permissions', {}).get('push') or repo.get('archived'):
        raise ValueError('GitHub target mismatch or not writable')


def remote_head(cmd, target):
    result = cmd.git('ls-remote', '--refs', 'https://github.com/' + target['repository'] + '.git', 'refs/heads/' + target['branch']).decode().splitlines()
    if len(result) != 1:
        raise ValueError('explicit remote branch missing or ambiguous')
    sha, ref = result[0].split('\t')
    if ref != 'refs/heads/' + target['branch'] or not re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', sha):
        raise ValueError('invalid remote branch')
    return sha


def validate_plan(plan):
    required = {'id', 'session_id', 'generation', 'source_identity', 'spec_revision', 'evidence_sha256', 'target', 'action', 'artifact', 'title', 'body'}
    if set(plan) != required or str(uuid.UUID(plan['id'])) != plan['id'] or str(uuid.UUID(plan['session_id'])) != plan['session_id']:
        raise ValueError('invalid publication manifest')
    validate_target(plan['target'])
    if plan['action'] not in ('commit_push', 'issue') or not isinstance(plan['generation'], int):
        raise ValueError('invalid publication action')
    for field in ('source_identity', 'spec_revision', 'evidence_sha256'):
        if not re.fullmatch(r'[a-f0-9]{64}', plan[field]):
            raise ValueError('invalid manifest binding')
    if not plan['title'].strip() or len(plan['title'].encode()) > 200 or '\n' in plan['title'] or len(plan['body'].encode()) > 8192:
        raise ValueError('invalid publication text')
    text((plan['title'] + '\n' + plan['body']).encode())


def journal(root, plan):
    directory(root / '.spec-runs')
    return root / '.spec-runs' / ('publication-' + plan['id'] + '.json')


def publish(root, plan, commands=None):
    validate_plan(plan)
    root, source, base = bound(root)
    cmd = commands or Commands(root)
    actual = inspect(root)
    if actual != plan['artifact'] or actual['base'] != base:
        raise ValueError('reviewed artifact changed')
    if plan['action'] == 'commit_push' and not actual['files']:
        raise ValueError('no empty commits')
    verify_identity(cmd, plan['target'])
    if remote_head(cmd, plan['target']) != base:
        raise ValueError('remote branch advanced; review a new cycle')
    # No external or Git mutation precedes this exclusive, fsynced one-shot intent.
    path = journal(root, plan)
    result = {'fingerprint': digest(plan), 'phase': 'intent', 'commit': None, 'issue': None}
    atomic(path, result, create=True)
    if plan['action'] == 'issue':
        marker = '<!-- spec-maintenance:' + plan['id'] + ':' + digest(plan) + ' -->'
        issue = cmd.api('repos/' + plan['target']['repository'] + '/issues', {'title': plan['title'], 'body': plan['body'] + '\n\n' + marker})
        number = issue.get('number')
        if not isinstance(number, int) or number <= 0:
            raise ValueError('uncertain issue response')
        result.update(phase='published', issue=number)
    else:
        # Build an index from the reviewed contents, never broad-stage worktree files.
        # This also prevents an edit between the check and staging from changing the commit.
        with tempfile.TemporaryDirectory(dir=root / '.spec-runs') as tmp:
            extra = {'GIT_INDEX_FILE': str(Path(tmp) / 'index')}
            cmd.git('read-tree', base, extra=extra)
            for item in actual['files']:
                if item['after'] is None:
                    cmd.git('update-index', '--force-remove', '--', item['path'], extra=extra)
                else:
                    blob = cmd.git('hash-object', '-w', '--stdin', data=item['after'].encode()).decode().strip()
                    cmd.git('update-index', '--add', '--cacheinfo', item['mode'] + ',' + blob + ',' + item['path'], extra=extra)
            tree = cmd.git('write-tree', extra=extra).decode().strip()
            identity = {'GIT_AUTHOR_NAME': plan['target']['login'], 'GIT_COMMITTER_NAME': plan['target']['login'],
                        'GIT_AUTHOR_EMAIL': plan['target']['login'] + '@users.noreply.github.com',
                        'GIT_COMMITTER_EMAIL': plan['target']['login'] + '@users.noreply.github.com'}
            commit = cmd.git('commit-tree', tree, '-p', base, data=(plan['title'] + '\n\n' + plan['body'] + '\n').encode(), extra=identity).decode().strip()
        result.update(phase='committed', commit=commit)
        atomic(path, result)
        # No force, rebase, source reset, deployment or branch guessing.
        cmd.git('push', '--porcelain', 'https://github.com/' + plan['target']['repository'] + '.git', commit + ':refs/heads/' + plan['target']['branch'])
        if remote_head(cmd, plan['target']) != commit:
            raise ValueError('push unconfirmed')
        result['phase'] = 'published'
    atomic(path, result)
    return result


def reconcile(root, plan, commands=None):
    validate_plan(plan)
    root, source, _ = bound(root)
    cmd = commands or Commands(root)
    value = json.loads(private_read(journal(root, plan)))
    if set(value) != {'fingerprint', 'phase', 'commit', 'issue'} or value['fingerprint'] != digest(plan):
        raise ValueError('publication journal mismatch')
    verify_identity(cmd, plan['target'])
    if plan['action'] == 'commit_push':
        commit = value.get('commit')
        if not isinstance(commit, str) or not re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', commit):
            return {'published': False, 'source_current': False, 'result': value}
        found = remote_head(cmd, plan['target']) == commit
        # Source refresh is operator-owned; never overwrite dirty/deployed source.
        current = Commands(source).git('rev-parse', 'HEAD').decode().strip() == commit
    else:
        marker = '<!-- spec-maintenance:' + plan['id'] + ':' + digest(plan) + ' -->'
        if value['issue'] is not None:
            issues = [cmd.api('repos/' + plan['target']['repository'] + '/issues/' + str(value['issue']))]
        else:
            issues = cmd.api('repos/' + plan['target']['repository'] + '/issues?state=all&sort=created&direction=desc&per_page=100')
        found = any(isinstance(i, dict) and marker in (i.get('body') or '') and i.get('title') == plan['title'] for i in issues)
        current = True
    return {'published': found, 'source_current': current, 'result': value}


if __name__ == '__main__':
    try:
        request = json.loads(sys.stdin.buffer.read(256 * 1024 + 1))
        if request['operation'] == 'inspect':
            response = inspect(sys.argv[1])
        elif request['operation'] == 'reconcile':
            response = reconcile(sys.argv[1], request['plan'])
        elif request['operation'] == 'publish' and sys.argv[2:] == ['--reviewed-publication']:
            response = publish(sys.argv[1], request['plan'])
        else:
            raise ValueError('unsupported operation')
        print(json.dumps(response))
    except Exception:
        # Never echo credentials, private source or provider error payloads.
        print('Publication operation failed or is uncertain; preserve intent and reconcile, never blindly retry.', file=sys.stderr)
        sys.exit(1)
