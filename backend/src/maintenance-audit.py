"""Read-only no-change check. No model result or process exit proves a clean cycle."""
import json
import os
import resource
import stat
import subprocess
import sys
import tempfile


def audit(root):
    root = os.path.realpath(root)
    if not os.path.basename(os.path.dirname(root)) == '.spec-isolated':
        raise ValueError('not an isolated checkout')
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')

    def git(path, *args):
        # Cap output while it is produced, not after buffering an unbounded tree.
        # This single-threaded Linux helper runs each Git query with no optional
        # index writes, hooks, fsmonitor or inherited Git environment overrides.
        def limit_output():
            resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * 1024, 1024 * 1024))

        with tempfile.TemporaryFile() as output:
            subprocess.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false',
                            '-c', 'core.hooksPath=/dev/null', '-C', path, *args],
                           env=env, stdin=subprocess.DEVNULL, stdout=output,
                           stderr=subprocess.DEVNULL, timeout=10, check=True,
                           preexec_fn=limit_output)
            output.seek(0)
            return output.read(1024 * 1024 + 1)

    fd = os.open(os.path.join(root, '.spec-isolated-source'), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        meta = os.fstat(stream.fileno())
        if (not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.geteuid()
                or stat.S_IMODE(meta.st_mode) != 0o600 or meta.st_nlink != 1 or meta.st_size > 16384):
            raise ValueError('unsafe binding')
        parts = stream.read(16385).split(b'\0')
    if len(parts) != 4 or parts[-1] != b'':
        raise ValueError('invalid binding')
    source, directory, base = [os.fsdecode(x) for x in parts[:3]]
    if os.path.realpath(source) != os.path.dirname(os.path.dirname(root)):
        raise ValueError('source mismatch')
    if git(source, 'rev-parse', '--absolute-git-dir').strip() != os.fsencode(directory):
        raise ValueError('source identity mismatch')
    if (git(root, 'rev-parse', '--show-toplevel').strip() != os.fsencode(root)
            or git(source, 'rev-parse', '--verify', 'HEAD^{commit}').strip() != base.encode()
            or git(root, 'rev-parse', '--verify', 'HEAD^{commit}').strip() != base.encode()):
        return False
    # Isolated init creates only these local settings. Reject later config changes
    # rather than allowing status to invoke filters/includes configured by a task.
    allowed = {b'core.repositoryformatversion', b'core.filemode', b'core.bare',
               b'core.logallrefupdates', b'core.symlinks', b'extensions.objectformat'}
    git_dir = os.lstat(os.path.join(root, '.git'))
    local_config = os.lstat(os.path.join(root, '.git', 'config'))
    if not stat.S_ISDIR(git_dir.st_mode) or not stat.S_ISREG(local_config.st_mode):
        raise ValueError('unsafe git configuration')
    for setting in git(root, 'config', '--local', '--no-includes', '--null', '--list').split(b'\0'):
        if setting and setting.split(b'\n', 1)[0].lower() not in allowed:
            raise ValueError('checkout configuration changed')
    # Explicitly include untracked, nonignored source files; never count private
    # harness records as patch content. Do not execute diff drivers or hooks.
    changes = git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.',
                  ':(exclude).spec-runs', ':(exclude).spec-isolated-source')
    return not changes


if __name__ == '__main__':
    try:
        print(json.dumps({'clean': audit(sys.argv[1])}))
    except (OSError, ValueError, subprocess.SubprocessError):
        print('Maintenance audit unavailable', file=sys.stderr)
        sys.exit(1)
