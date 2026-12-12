"""Canonical-source maintenance reservation and task-only clean-checkout retirement.
The durable run-* pointer also blocks older launchers that do not know this lease.
No expiry is treated as proof that a child stopped.
"""
import fcntl
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import uuid


def private(path, directory=False):
    st = os.lstat(path)
    if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != (0o700 if directory else 0o600) or not (stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode) and st.st_nlink == 1):
        raise ValueError('unsafe maintenance storage')


def read(path, limit=16384):
    private(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as f:
        data = f.read(limit + 1)
        if len(data) > limit:
            raise ValueError('oversized record')
        return data


def atomic(path, data):
    if os.path.lexists(path):
        private(path)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
        name = f.name
    os.replace(name, path)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def main(source, request, audit):
    os.umask(0o077)
    source = Path(source).resolve(strict=True)
    for field in ('session', 'checkout'):
        if str(uuid.UUID(request[field])) != request[field]:
            raise ValueError('invalid binding')
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null')
    gitdir = Path(subprocess.check_output(['git', '-C', str(source), 'rev-parse', '--absolute-git-dir'], env=env, timeout=10).decode().strip()).resolve(strict=True)
    registry = gitdir / 'spec-harness'
    registry.mkdir(mode=0o700, exist_ok=True)
    private(registry, True)
    fd = os.open(registry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        owner = registry / 'maintenance-owner.json'
        desired = {'session':request['session'], 'checkout':request['checkout'], 'source':str(source)}
        existing = json.loads(read(owner)) if os.path.lexists(owner) else None
        record = registry / ('run-' + request['session'])
        home = source / '.spec-isolated'
        leasehome = home / '.leases'
        lease = leasehome / request['session']
        expected = os.fsencode(lease) + b'\0isolated\0'
        if existing is not None and existing != desired:
            raise ValueError('source reserved by another maintenance owner')
        # Any unmatched/unsafe/unresolved record blocks management as well as builds.
        for item in registry.iterdir():
            if not item.name.startswith('run-') or (item == record and existing == desired):
                continue
            parts = read(item).split(b'\0')
            if len(parts) != 3 or parts[1] not in (b'build', b'isolated', b'optimize', b'repository-save') or parts[-1]:
                raise ValueError('unknown source child')
            run = Path(os.fsdecode(parts[0]))
            if not run.is_absolute():
                raise ValueError('invalid child path')
            private(run, True)
            status = read(run / 'status', 4).decode()
            if not status.endswith('\n') or not status[:-1].isdigit() or not 0 <= int(status) <= 255 or str(int(status)) + '\n' != status:
                raise ValueError('child not terminal')
        op = request['operation']
        if op == 'reserve':
            if shutil.disk_usage(source).free < 1024 * 1024 * 1024:
                raise ValueError('less than 1 GiB free on execution source')
            home.mkdir(mode=0o700, exist_ok=True)
            private(home, True)
            leasehome.mkdir(mode=0o700, exist_ok=True)
            private(leasehome, True)
            lease.mkdir(mode=0o700, exist_ok=True)
            private(lease, True)
            if existing is None:
                # A partial reservation is intentionally blocking, never auto-repaired.
                if os.path.lexists(record):
                    raise ValueError('ambiguous reservation')
                atomic(record, expected)
                atomic(owner, json.dumps(desired).encode())
            elif read(record) != expected:
                raise ValueError('lease pointer changed')
            return {'reserved': True}
        if existing is None:
            if os.path.lexists(record):
                raise ValueError('partial reservation requires inspection')
            if op == 'release':
                return {'released': True}
            raise ValueError('no owned reservation')
        if read(record) != expected:
            raise ValueError('lease pointer changed')
        checkout = home / request['checkout']
        if op == 'retire_clean':
            if os.path.lexists(registry / ('retained-' + request['checkout'])) or os.path.lexists(checkout / '.spec-runs/task-v1.json'):
                raise ValueError('retained recursive checkout must not be retired')
            private(home, True)
            private(checkout, True)
            if not audit(str(checkout)) or not shutil.rmtree.avoids_symlink_attacks:
                raise ValueError('checkout not demonstrably clean')
            # Only a complete task checkout selected by this live owner is removed.
            # shutil's fd-based implementation does not follow nested symlinks.
            shutil.rmtree(checkout)
        elif op == 'recover_unsubmitted':
            if os.path.lexists(checkout):
                raise ValueError('checkout exists; do not assume no submission')
        elif op != 'release':
            raise ValueError('invalid source operation')
        record.unlink()
        owner.unlink()
        private(lease, True)
        lease.rmdir()
        os.fsync(fd)
        return {'released': True}
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        # The transport supplies the fixed embedded audit implementation, not a path.
        ns = {'__name__': 'maintenance_audit'}
        exec(globals()['AUDIT_SOURCE'], ns)
        req = json.loads(sys.stdin.buffer.read(4097))
        print(json.dumps(main(sys.argv[1], req, ns['audit'])))
    except Exception:
        print('Source ownership/capacity/recovery check failed; no lease stolen or unrelated work removed.', file=sys.stderr)
        sys.exit(1)
