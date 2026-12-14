"""Resolve public GitHub HEAD and stage only the explicitly reviewed commit.

This runs on the execution host. The private source contains Git objects, not a
checked-out worktree or remote credentials; the existing launcher owns checkout.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile


def private_directory(path, create=False):
    if create:
        path.mkdir(mode=0o700, exist_ok=True)
    st = path.lstat()
    if st.st_uid != os.geteuid() or not stat.S_ISDIR(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o700:
        raise ValueError('unsafe repository cache')


def git(directory, *args, timeout=8):
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null',
               GIT_TERMINAL_PROMPT='0', GIT_ASKPASS='/bin/false', GIT_ALLOW_PROTOCOL='https')
    command = ['git', '-C', str(directory), '-c', 'credential.helper=', '-c', 'http.followRedirects=false',
               '-c', 'core.hooksPath=/dev/null', '-c', 'fetch.recurseSubmodules=false', *args]
    with subprocess.Popen(command, env=env, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, start_new_session=True) as child:
        try:
            output, _ = child.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            # Git's HTTPS/pack helpers must not outlive the RPC's deadline.
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.communicate()
            raise
        if child.returncode:
            raise subprocess.CalledProcessError(child.returncode, command)
    return output.decode().strip()


def main(workspace, request):
    url = request['repository_url']
    if not re.fullmatch(r'https://github\.com/[a-z0-9][a-z0-9-]{0,38}/[a-z0-9_.-]{1,100}', url, re.ASCII):
        raise ValueError('invalid GitHub URL')
    if url.split('/')[-1] in ('.', '..') or url.split('/')[-2].endswith('-'):
        raise ValueError('invalid GitHub name')
    if request['operation'] == 'head':
        # Do not consult the configured workspace's local Git configuration.
        with tempfile.TemporaryDirectory() as directory:
            head, ref = git(directory, 'ls-remote', '--exit-code', f'{url}.git', 'HEAD').split('\t')
        if ref != 'HEAD' or not re.fullmatch(r'[a-f0-9]{40}', head):
            raise ValueError('invalid default branch HEAD')
        return {'base': head}

    base = request['base']
    if request['operation'] != 'prepare' or not re.fullmatch(r'[a-f0-9]{40}', base):
        raise ValueError('invalid reviewed commit')
    root = Path(workspace).resolve(strict=True)
    if shutil.disk_usage(root).free < 1024 * 1024 * 1024:
        raise ValueError('less than 1 GiB free on execution source')
    home = root / '.spec-isolated'
    cache = home / 'github'
    private_directory(home, create=True)
    private_directory(cache, create=True)
    target = cache / hashlib.sha256(f'{url}@{base}'.encode()).hexdigest()
    fd = os.open(cache, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not os.path.lexists(target):
            with tempfile.TemporaryDirectory(prefix='.pending-', dir=cache) as directory:
                git(directory, '-c', 'init.templateDir=', 'init', '-q', '--object-format=sha1')
                git(directory, 'fetch', '--quiet', '--no-tags', '--depth=1', '--', f'{url}.git', base, timeout=40)
                git(directory, 'update-ref', '--no-deref', 'HEAD', base)
                os.rename(directory, target)
                os.fsync(fd)
        private_directory(target)
        private_directory(target / '.git')
        if git(target, 'rev-parse', '--verify', 'HEAD^{commit}') != base:
            raise ValueError('cached source changed')
    finally:
        os.close(fd)
    return {'base': base}


if __name__ == '__main__':
    os.umask(0o077)
    try:
        print(json.dumps(main(sys.argv[1], json.loads(sys.stdin.buffer.read(4097)))))
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
        print('Public GitHub repository or reviewed commit unavailable.', file=sys.stderr)
        sys.exit(1)
