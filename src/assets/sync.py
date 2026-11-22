"""Apply an explicit devbox sync payload. No credentials or services are touched."""
import base64
import fcntl
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import sys
import tempfile


def main():
    home = Path.home()
    target, mode = sys.argv[1:]
    marker = home / '.devbox-new/name'
    if not marker.is_file() or marker.read_text().strip() != target or target == 'devbox':
        raise ValueError('destination is not the requested feature box')
    payload = json.load(sys.stdin)
    if payload.get('version') != 1:
        raise ValueError('unsupported sync payload')
    skills = payload['skills']
    if len(set(skills)) != len(skills) or any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', n) for n in skills):
        raise ValueError('invalid skill names')
    env_names = {'.env', '.env.local', '.env.dev', '.env.development', '.env.development.local'}
    env_paths = {f'env/{repo}/{name}' for repo in ('product-mono', 'aomi') for name in env_names}
    env_paths |= {'env/aomi/apps/portal/.env.local', 'env/aomi/apps/portal/.env.development.local'}
    manifest = 'terminal/api-keys.env'
    files = {}
    for item in payload['files']:
        path = PurePosixPath(item['path'])
        if path.is_absolute() or '..' in path.parts or str(path) != item['path']:
            raise ValueError('invalid payload path')
        is_skill = len(path.parts) >= 3 and path.parts[0] == 'skills' and path.parts[1] in skills
        if not is_skill and str(path) not in env_paths and str(path) != manifest:
            raise ValueError('unexpected payload path')
        if str(path) in files:
            raise ValueError('duplicate payload path')
        data = base64.b64decode(item['data'], validate=True)
        if str(path) == manifest:
            entry = r'[A-Z_][A-Z0-9_]*=op://[A-Za-z0-9_. -]+(?:/[A-Za-z0-9_. -]+){2,3}'
            if any(line and not re.fullmatch(entry, line) for line in data.decode().replace('\r\n', '\n').split('\n')):
                raise ValueError('api-keys.env must contain only NAME=op:// references')
        files[str(path)] = (data, item['executable'])
    for name in skills:
        if f'skills/{name}/SKILL.md' not in files:
            raise ValueError('skill is missing SKILL.md')
    # A dry run performs validation and prints names only, with no mkdir/lock/write.
    destinations = {path: home / 'code' / path.removeprefix('env/') for path in files if path in env_paths}
    if manifest in files:
        destinations[manifest] = home / '.config/1password-terminal/api-keys.env'
    for name in skills:
        print(f'{"WOULD SYNC" if mode == "dry" else "SYNC"} skill {name}')
    for path, dest in destinations.items():
        if path != manifest and not dest.parent.is_dir():
            raise ValueError(f'destination directory missing: {dest.parent}')
        print(f'{"WOULD SYNC" if mode == "dry" else "SYNC"} {dest}')
    if mode == 'dry':
        return
    if mode != 'apply':
        raise ValueError('invalid sync mode')
    os.umask(0o077)
    state = home / '.local/state/devbox-sync'
    state.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (state / 'lock').open('w') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        batch = Path(tempfile.mkdtemp(prefix='sync-', dir=state))
        print(f'Backup and received files: {batch}', flush=True)
        stage = batch / 'received'
        for path, (data, executable) in files.items():
            dest = stage / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)
            dest.chmod(0o700 if executable else 0o600)

        def backup(dest):
            if dest.exists() or dest.is_symlink():
                saved = batch / 'backup' / dest.relative_to(home)
                saved.parent.mkdir(parents=True, exist_ok=True)
                # Preserve link identity rather than following it.
                if dest.is_symlink():
                    saved.symlink_to(os.readlink(dest))
                elif dest.is_dir():
                    shutil.copytree(dest, saved, symlinks=True)
                else:
                    shutil.copy2(dest, saved)
                    saved.chmod(0o600)

        def link(dest, source):
            dest.parent.mkdir(parents=True, exist_ok=True)
            backup(dest)
            if dest.is_dir() and not dest.is_symlink():
                shutil.rmtree(dest)
            tmp = dest.with_name(f'.{dest.name}.sync-{os.getpid()}')
            tmp.symlink_to(source)
            os.replace(tmp, dest)

        for name in skills:
            if (home / 'code/agent-skills/skills' / name / 'SKILL.md').is_file():
                print(f'{name}: managed by agent-skills; refresh with skills-sync')
                continue
            for agent in ('.agents', '.claude', '.codex'):
                link(home / agent / 'skills' / name, stage / 'skills' / name)
        if 'aomi-workflow' in skills:
            installer = stage / 'skills/aomi-workflow/scripts/install'
            if installer.is_file():
                current = home / '.local/share/aomi-dev/current'
                backup(current)
                if current.is_dir():
                    shutil.copytree(current, batch / 'aomi-dev-previous', symlinks=True)
                backup(home / '.local/bin/aomi-dev')
                subprocess.run(['python3', str(installer)], check=True)
        for path, dest in destinations.items():
            if path == manifest:
                dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            backup(dest)
            fd, temporary = tempfile.mkstemp(prefix='.devbox-sync-', dir=dest.parent)
            try:
                with os.fdopen(fd, 'wb') as out:
                    out.write(files[path][0])
                os.replace(temporary, dest)  # replace a symlink, never write through it
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)
    print('Sync complete. Running services were not restarted; env changes apply on their next start.')


try:
    main()
except Exception as error:
    # Do not echo file contents, payloads, or environment values on failure.
    print(f'devbox sync failed: {error}', file=sys.stderr)
    sys.exit(1)
