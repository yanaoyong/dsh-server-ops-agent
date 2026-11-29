#!/usr/bin/python3 -I
"""Root-side privileged backup job runner (F5).

Triggered by server-ops-jobs.path -> server-ops-jobs.service (oneshot).
Treats every file in jobs/ as untrusted input:
- O_NOFOLLOW open via verified dirfd (rejects symlinks everywhere)
- Validates regular file, uid == expected_uid (server-ops), mode == 0600, size <= 64 KiB
- Validates jobId regex, action allowlist, strict relative paths (no .., NUL, control chars)
- Never accepts shell strings, flags, credentials, or destination overrides from job JSON
- Never calls chmod/chown on any directory at runtime (all root dirs provisioned at install time)
- All root-written dirs live under root-owned parent (/var/lib/server-ops-agent-root)
- Lock file lives under root-owned RuntimeDirectory (/run/server-ops-agent-jobs/job-runner.lock)
- Enforces >= 8 GiB free disk reserve before and during restore
- Always restores into a fresh runner-owned isolated directory under RESTORE_ROOT
"""

import fcntl
import grp
import json
import os
import pwd
import re
import secrets
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

JOB_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$')
VAULT_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$')
POINT_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,95}$')
CONTROL_CHAR_RE = re.compile(r'[\x00-\x1f\x7f]')

ACTION_TO_KIND = {
    'restore': 'restore',
    'snapshot.now': 'snapshot',
    'vault.retry': 'vault-retry',
    'restic.init': 'verify',
    'catalog.materialize': 'browse',
}
ALLOWED_ACTIONS = frozenset(ACTION_TO_KIND.keys())
MAX_JOB_BYTES = 65536
SCHEMA_VERSION = 1
DEFAULT_MIN_FREE_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB
DEFAULT_RESTORE_TTL_HOURS = 24
DEFAULT_RESTORE_MAX_TOTAL_MB = 4096


def env_path(key, default):
    return Path(os.environ.get(key, default))


def resolve_expected_uid():
    override = os.environ.get('SERVER_OPS_EXPECTED_UID')
    if override is not None and override.strip() != '':
        return int(override)
    try:
        return pwd.getpwnam('server-ops').pw_uid
    except KeyError:
        return os.geteuid()


def resolve_root_dir_uid():
    override = os.environ.get('SERVER_OPS_ROOT_UID')
    if override is not None and override.strip() != '':
        return int(override)
    return 0 if os.geteuid() == 0 else os.geteuid()


def resolve_read_gid():
    override = os.environ.get('SERVER_OPS_READ_GROUP', 'server-ops-read')
    try:
        return grp.getgrnam(override).gr_gid
    except KeyError:
        return os.getegid()


def infer_kind_from_job_id(job_id):
    if isinstance(job_id, str):
        if job_id.startswith('job-snap-'):
            return 'snapshot'
        if job_id.startswith('job-retry-'):
            return 'vault-retry'
        if job_id.startswith('job-restore-'):
            return 'restore'
    return 'verify'


def open_verified_dir(dir_path: Path, expected_uid: int) -> int:
    """Open an existing directory and its parent with O_DIRECTORY | O_NOFOLLOW and verify owner UID."""
    if not dir_path.is_absolute():
        raise ValueError(f'Directory path must be absolute: {dir_path}')
    parent = dir_path.parent
    name = dir_path.name
    if not name or name in ('.', '..'):
        raise ValueError(f'Invalid directory path: {dir_path}')

    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        parent_fd = os.open(str(parent), flags)
    except OSError as err:
        raise ValueError(f'Refusing to open parent directory {parent}: {err.strerror or err}') from err

    try:
        pst = os.fstat(parent_fd)
        if not stat.S_ISDIR(pst.st_mode):
            raise ValueError(f'Parent path is not a directory: {parent}')
        if pst.st_uid != expected_uid:
            raise ValueError(f'Parent directory {parent} uid {pst.st_uid} != expected {expected_uid}')
        if expected_uid == 0 and (pst.st_mode & 0o022) != 0:
            raise ValueError(f'Parent directory {parent} is group/world writable')

        try:
            dir_fd = os.open(name, flags, dir_fd=parent_fd)
        except OSError as err:
            raise ValueError(f'Refusing to open directory {dir_path} (symlink or missing): {err.strerror or err}') from err
    finally:
        os.close(parent_fd)

    try:
        st = os.fstat(dir_fd)
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError(f'Path is not a directory: {dir_path}')
        if st.st_uid != expected_uid:
            raise ValueError(f'Directory {dir_path} uid {st.st_uid} != expected {expected_uid}')
        if expected_uid == 0 and (st.st_mode & 0o022) != 0:
            raise ValueError(f'Directory {dir_path} is group/world writable')
        return dir_fd
    except Exception:
        os.close(dir_fd)
        raise


def create_verified_subdir(parent_fd: int, name: str, expected_uid: int, exist_ok: bool = False) -> int:
    """Create and open a single child directory relative to verified parent_fd without following symlinks."""
    if not isinstance(name, str) or not name or '/' in name or name in ('.', '..'):
        raise ValueError(f'Invalid subdirectory name: {name!r}')
    try:
        os.mkdir(name, 0o750, dir_fd=parent_fd)
    except FileExistsError:
        if not exist_ok:
            raise ValueError(f'Subdirectory already exists: {name}')

    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        dfd = os.open(name, flags, dir_fd=parent_fd)
    except OSError as err:
        raise ValueError(f'Refusing to open subdirectory {name} (symlink or invalid): {err.strerror or err}') from err

    try:
        st = os.fstat(dfd)
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError(f'Subdirectory {name} is not a directory')
        if st.st_uid != expected_uid:
            raise ValueError(f'Subdirectory {name} uid {st.st_uid} != expected {expected_uid}')
        if expected_uid == 0 and (st.st_mode & 0o022) != 0:
            raise ValueError(f'Subdirectory {name} is group/world writable')
        return dfd
    except Exception:
        os.close(dfd)
        raise


def open_verified_lock(lock_file: Path, expected_uid: int):
    """Open lock file via verified parent dirfd with O_NOFOLLOW; rejects symlink locks."""
    if not lock_file.is_absolute():
        raise ValueError(f'Lock file path must be absolute: {lock_file}')
    name = lock_file.name
    if not name or '/' in name or name in ('.', '..'):
        raise ValueError(f'Invalid lock file name: {lock_file}')

    lock_dir_fd = open_verified_dir(lock_file.parent, expected_uid)
    try:
        open_flags = os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0)
        try:
            lock_fd = os.open(name, open_flags, 0o600, dir_fd=lock_dir_fd)
        except OSError as err:
            raise ValueError(f'Refusing to open lock file {lock_file} (symlink or unreadable): {err.strerror or err}') from err
        try:
            st = os.fstat(lock_fd)
            if not stat.S_ISREG(st.st_mode):
                raise ValueError('Lock file must be a regular file')
            if st.st_uid != expected_uid:
                raise ValueError(f'Lock file uid {st.st_uid} != expected {expected_uid}')
        except Exception:
            os.close(lock_fd)
            raise
        return lock_dir_fd, lock_fd
    except Exception:
        os.close(lock_dir_fd)
        raise


def open_jobs_dir(jobs_dir: Path, expected_job_uid: int, expected_root_uid: int) -> int:
    if not jobs_dir.is_absolute():
        raise ValueError(f'Jobs directory must be absolute: {jobs_dir}')
    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        dfd = os.open(str(jobs_dir), flags)
    except OSError as err:
        raise ValueError(f'Refusing to open jobs directory {jobs_dir}: {err.strerror or err}') from err
    try:
        st = os.fstat(dfd)
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError(f'Jobs path is not a directory: {jobs_dir}')
        if st.st_uid not in (expected_job_uid, expected_root_uid):
            raise ValueError(f'Jobs directory uid {st.st_uid} is unexpected')
        return dfd
    except Exception:
        os.close(dfd)
        raise


def validate_relative_path(value):
    if not isinstance(value, str) or value == '':
        raise ValueError('Path must be a non-empty string')
    if CONTROL_CHAR_RE.search(value):
        raise ValueError('Path must not contain NUL or control characters')
    if '\\' in value:
        raise ValueError('Path must not contain backslashes')
    if value.startswith('/') or value.endswith('/'):
        raise ValueError('Path must be relative without leading or trailing slash')
    if len(value.encode('utf-8')) > 4096:
        raise ValueError('Path exceeds 4096 bytes')
    for seg in value.split('/'):
        if seg in ('', '.', '..'):
            raise ValueError('Path must not contain empty, ".", or ".." segments')
    return value


def validate_restore_paths(paths):
    if not isinstance(paths, list) or not (1 <= len(paths) <= 200):
        raise ValueError('paths must be a non-empty list of at most 200 relative paths')
    normalized = [validate_relative_path(p) for p in paths]
    if len(set(normalized)) != len(normalized):
        raise ValueError('paths must not contain duplicates')
    ordered = sorted(normalized)
    for idx, p in enumerate(ordered):
        for other in ordered[idx + 1:]:
            if other.startswith(p + '/'):
                raise ValueError('paths must not contain overlapping parent/child directories')
    return ordered


def check_space_fd(dir_fd: int, min_free_bytes: int):
    st = os.fstatvfs(dir_fd)
    free_bytes = st.f_bavail * (st.f_frsize or st.f_bsize or 4096)
    if free_bytes < min_free_bytes:
        raise ValueError(
            f'Available disk space ({free_bytes} bytes) is below safety reserve ({min_free_bytes} bytes)'
        )


def load_vault_secret_config(vaults_dir: Path, vault_id: str, expected_root_uid: int):
    if not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    vfd = open_verified_dir(vaults_dir, expected_root_uid)
    try:
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
        try:
            fd = os.open(f'{vault_id}.json', flags, dir_fd=vfd)
        except OSError as err:
            raise ValueError(f'Vault configuration not found for {vault_id}') from err
    finally:
        os.close(vfd)

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('Vault config is not a regular file')
        if st.st_uid != expected_root_uid:
            raise ValueError('Vault config owner is not root')
        if st.st_size > MAX_JOB_BYTES:
            raise ValueError('Vault config exceeds size limit')
        with os.fdopen(fd, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise
    if not isinstance(data, dict):
        raise ValueError('Vault config must be a JSON object')
    return data


def read_untrusted_job(jobs_dir_fd: int, job_name: str, expected_uid: int):
    stem = Path(job_name).stem
    if not JOB_ID_RE.fullmatch(stem):
        raise ValueError(f'Invalid job filename: {job_name}')

    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(job_name, flags, dir_fd=jobs_dir_fd)
    except OSError as err:
        raise ValueError(f'Refusing to open job file (symlink or unreadable): {err.strerror or err}') from err

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('Job file must be a regular file')
        if st.st_uid != expected_uid:
            raise ValueError(f'Job file uid {st.st_uid} does not match expected uid {expected_uid}')
        mode = stat.S_IMODE(st.st_mode)
        if mode != 0o600:
            raise ValueError(f'Job file mode {oct(mode)} is not 0o600')
        if st.st_size > MAX_JOB_BYTES:
            raise ValueError(f'Job file exceeds {MAX_JOB_BYTES} byte limit')
        with os.fdopen(fd, 'rb') as fh:
            raw = fh.read(MAX_JOB_BYTES + 1)
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise

    if len(raw) > MAX_JOB_BYTES:
        raise ValueError('Job file exceeded size limit during read')

    try:
        payload = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as err:
        raise ValueError('Job file is not valid UTF-8 JSON') from err

    if not isinstance(payload, dict):
        raise ValueError('Job payload must be a JSON object')
    job_id = payload.get('jobId')
    if job_id != stem:
        raise ValueError('Job payload jobId must match filename')
    action = payload.get('action')
    if action not in ALLOWED_ACTIONS:
        raise ValueError(f'Disallowed job action: {action}')
    return payload


def write_receipt(results_dir_fd: int, job_id: str, receipt: dict, read_gid: int):
    if not JOB_ID_RE.fullmatch(job_id):
        raise ValueError(f'Invalid jobId for receipt: {job_id}')
    enriched = {'schemaVersion': SCHEMA_VERSION, **receipt}
    body = (json.dumps(enriched, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    tmp_name = f'.tmp-receipt-{os.getpid()}-{secrets.token_hex(6)}'
    final_name = f'{job_id}.json'
    open_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(tmp_name, open_flags, 0o640, dir_fd=results_dir_fd)
    try:
        with os.fdopen(fd, 'wb') as fh:
            fh.write(body)
            fh.flush()
            os.fsync(fh.fileno())
            os.fchmod(fh.fileno(), 0o640)
            if os.geteuid() == 0:
                try:
                    os.fchown(fh.fileno(), 0, read_gid)
                except OSError:
                    pass
        os.replace(tmp_name, final_name, src_dir_fd=results_dir_fd, dst_dir_fd=results_dir_fd)
    except Exception:
        try:
            os.unlink(tmp_name, dir_fd=results_dir_fd)
        except OSError:
            pass
        raise


def run_monitored_command(cmd, env, restore_root_fd=None, min_free_bytes=None, timeout_sec=3600):
    if restore_root_fd is not None and min_free_bytes is not None:
        check_space_fd(restore_root_fd, min_free_bytes)

    proc = subprocess.Popen(
        cmd,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    deadline = time.monotonic() + timeout_sec
    try:
        while True:
            try:
                stdout, stderr = proc.communicate(timeout=1.0)
                return proc.returncode, stdout.decode('utf-8', errors='replace'), stderr.decode('utf-8', errors='replace')
            except subprocess.TimeoutExpired:
                if restore_root_fd is not None and min_free_bytes is not None:
                    check_space_fd(restore_root_fd, min_free_bytes)
                if time.monotonic() >= deadline:
                    raise ValueError('Backup job timed out')
    finally:
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()


def build_restic_env(vault_cfg):
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC', 'HOME': '/root'}
    if vault_cfg.get('passwordFile'):
        pw_path = Path(str(vault_cfg['passwordFile']))
        if not pw_path.is_file():
            raise ValueError('Missing restic password file (check vault passwordFile configuration)')
        env['RESTIC_PASSWORD_FILE'] = str(pw_path)
    if vault_cfg.get('rcloneConfig'):
        env['RCLONE_CONFIG'] = str(vault_cfg['rcloneConfig'])
    if vault_cfg.get('cacheDir'):
        env['RESTIC_CACHE_DIR'] = str(vault_cfg['cacheDir'])
    return env


def format_restic_job_error(action_label: str, rc: int, stderr: str) -> str:
    detail = ' '.join((stderr or '').split())[:180]
    lower = detail.lower()
    if 'already locked' in lower or 'create lock' in lower or 'stale lock' in lower:
        return (
            f'{action_label} failed (rc={rc}, stale lock: confirm no active backup is running, '
            f'then run "restic unlock" as root): {detail}'
        )
    return f'{action_label} failed (rc={rc}): {detail}'


def ensure_nested_subdirs_dirfd(root_fd: int, rel_parent_parts, expected_uid: int):
    cur_fd = os.dup(root_fd)
    try:
        for seg in rel_parent_parts:
            next_fd = create_verified_subdir(cur_fd, seg, expected_uid, exist_ok=True)
            os.close(cur_fd)
            cur_fd = next_fd
    finally:
        os.close(cur_fd)


def execute_restore(payload, vaults_dir, restore_root, restore_root_fd, expected_root_uid, min_free_bytes, dry_run):
    vault_id = payload.get('vaultId')
    point = payload.get('point')
    paths = validate_restore_paths(payload.get('paths'))
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if not isinstance(point, str) or not POINT_ID_RE.fullmatch(point) or '..' in point:
        raise ValueError('Invalid snapshot point')

    check_space_fd(restore_root_fd, min_free_bytes)

    # Always create a fresh runner-owned isolated directory via verified dirfd; never overwrite original files
    job_id = payload['jobId']
    job_dir_fd = create_verified_subdir(restore_root_fd, job_id, expected_root_uid, exist_ok=False)
    try:
        files_dir_fd = create_verified_subdir(job_dir_fd, 'files', expected_root_uid, exist_ok=False)
    finally:
        os.close(job_dir_fd)

    isolated_dir = restore_root / job_id / 'files'
    succeeded = False
    try:
        if dry_run:
            succeeded = True
            return {
                'vaultId': vault_id,
                'point': point,
                'directory': str(isolated_dir),
                'paths': paths,
                'count': len(paths),
                'overwriteOriginal': False,
                'dryRun': True,
            }

        vault_cfg = load_vault_secret_config(vaults_dir, vault_id, expected_root_uid)
        engine = vault_cfg.get('engine')
        if engine == 'restic':
            repo = vault_cfg.get('repository')
            if not isinstance(repo, str) or not repo:
                raise ValueError('Missing repository in restic vault config')
            # Compatible with restic 0.12.1+; never invokes migrate upgrade_repo_v2
            cmd = ['restic', '-r', repo, 'restore', point, '--target', str(isolated_dir)]
            for rel in paths:
                cmd.extend(['--include', '/' + rel])
            rc, _, stderr = run_monitored_command(
                cmd,
                build_restic_env(vault_cfg),
                restore_root_fd=restore_root_fd,
                min_free_bytes=min_free_bytes,
            )
            if rc != 0:
                raise ValueError(format_restic_job_error('restic restore', rc, stderr))
        elif engine == 'duplicity-legacy':
            repo_url = vault_cfg.get('repository')
            passphrase_file = vault_cfg.get('passphraseFile')
            if not isinstance(repo_url, str) or not isinstance(passphrase_file, str):
                raise ValueError('Incomplete duplicity-legacy vault config')
            env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'}
            env['PASSPHRASE'] = Path(passphrase_file).read_text(encoding='utf-8').strip()
            if vault_cfg.get('rcloneConfig'):
                env['RCLONE_CONFIG'] = str(vault_cfg['rcloneConfig'])
            with tempfile.TemporaryDirectory(prefix='dup-restore-cache-') as cache_dir:
                archive_cache_src = vault_cfg.get('archiveCacheDir')
                if isinstance(archive_cache_src, str) and os.path.isdir(archive_cache_src):
                    src_root = Path(archive_cache_src)
                    for sub in src_root.iterdir():
                        if not sub.is_dir() or not re.fullmatch(r'[a-f0-9]{32}', sub.name):
                            continue
                        dest_sub = Path(cache_dir) / sub.name
                        dest_sub.mkdir(parents=True, exist_ok=True)
                        for item in sub.iterdir():
                            if item.is_file() and item.name.startswith('duplicity-') and item.name.endswith(('.sigtar.gz', '.manifest')):
                                try:
                                    os.link(item, dest_sub / item.name)
                                except OSError:
                                    shutil.copy2(item, dest_sub / item.name)
                for rel in paths:
                    parts = rel.split('/')
                    if len(parts) > 1:
                        ensure_nested_subdirs_dirfd(files_dir_fd, parts[:-1], expected_root_uid)
                    dest = isolated_dir / rel
                    cmd = [
                        'duplicity', 'restore',
                        '--archive-dir', cache_dir,
                        '--time', point,
                        '--file-to-restore', rel,
                        repo_url,
                        str(dest),
                    ]
                    rc, _, stderr = run_monitored_command(
                        cmd,
                        env,
                        restore_root_fd=restore_root_fd,
                        min_free_bytes=min_free_bytes,
                    )
                    if rc != 0 or dest.is_symlink() or not dest.exists():
                        raise ValueError(f'duplicity restore failed for {rel}: {stderr.strip()[:200]}')
        else:
            raise ValueError(f'Unsupported backup engine: {engine}')

        succeeded = True
        return {
            'vaultId': vault_id,
            'point': point,
            'directory': str(isolated_dir),
            'paths': paths,
            'count': len(paths),
            'overwriteOriginal': False,
        }
    finally:
        os.close(files_dir_fd)
        if not succeeded:
            safe_rmtree_dirfd(restore_root_fd, job_id, expected_root_uid)


def execute_snapshot_now(payload, vaults_dir, expected_root_uid, dry_run):
    vault_id = payload.get('vaultId')
    if vault_id is not None and (not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id)):
        raise ValueError('Invalid vaultId')
    if dry_run:
        return {'vaultId': vault_id, 'triggered': True, 'dryRun': True}

    if not vault_id:
        raise ValueError('snapshot.now requires vaultId in production runner')
    vault_cfg = load_vault_secret_config(vaults_dir, vault_id, expected_root_uid)
    systemd_unit = vault_cfg.get('captureUnit')
    if isinstance(systemd_unit, str) and re.fullmatch(r'[a-zA-Z0-9_.@-]+\.service', systemd_unit):
        rc, _, stderr = run_monitored_command(
            ['systemctl', 'start', '--no-block', systemd_unit],
            {'PATH': '/usr/local/bin:/usr/bin:/bin'},
        )
        if rc != 0:
            raise ValueError(f'Failed to trigger {systemd_unit}: {stderr.strip()[:200]}')
        return {'vaultId': vault_id, 'unit': systemd_unit, 'triggered': True}

    if vault_cfg.get('engine') == 'restic':
        repo = vault_cfg.get('repository')
        sources = vault_cfg.get('sources') or []
        if not isinstance(repo, str) or not isinstance(sources, list) or not sources:
            raise ValueError('Incomplete restic backup config')
        cmd = ['restic', '-r', repo, 'backup', '--json']
        label = payload.get('label')
        if isinstance(label, str) and re.fullmatch(r'[a-zA-Z0-9._-]{1,48}', label):
            cmd.extend(['--tag', label])
        for src in sources:
            if not isinstance(src, str) or not src.startswith('/') or '..' in src:
                raise ValueError('Invalid source path in vault config')
            cmd.append(src)
        rc, _, stderr = run_monitored_command(cmd, build_restic_env(vault_cfg))
        if rc != 0:
            raise ValueError(format_restic_job_error('restic backup', rc, stderr))
        return {'vaultId': vault_id, 'triggered': True}

    raise ValueError(f'No capture mechanism configured for vault {vault_id}')


def execute_vault_retry(payload, vaults_dir, expected_root_uid, dry_run):
    vault_id = payload.get('vaultId')
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if dry_run:
        return {'vaultId': vault_id, 'retried': True, 'dryRun': True}

    vault_cfg = load_vault_secret_config(vaults_dir, vault_id, expected_root_uid)
    retry_unit = vault_cfg.get('retryUnit')
    if isinstance(retry_unit, str) and re.fullmatch(r'[a-zA-Z0-9_.@-]+\.service', retry_unit):
        rc, _, stderr = run_monitored_command(
            ['systemctl', 'start', '--no-block', retry_unit],
            {'PATH': '/usr/local/bin:/usr/bin:/bin'},
        )
        if rc != 0:
            raise ValueError(f'Failed to start {retry_unit}: {stderr.strip()[:200]}')
        return {'vaultId': vault_id, 'unit': retry_unit, 'retried': True}
    raise ValueError(f'No retry unit configured for vault {vault_id}')


def execute_restic_init(payload, vaults_dir, expected_root_uid, dry_run):
    vault_id = payload.get('vaultId')
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if dry_run:
        return {'vaultId': vault_id, 'initialized': True, 'dryRun': True}

    vault_cfg = load_vault_secret_config(vaults_dir, vault_id, expected_root_uid)
    if vault_cfg.get('engine') != 'restic' or not isinstance(vault_cfg.get('repository'), str):
        raise ValueError('Invalid restic vault config')
    # Never auto-run migrate upgrade_repo_v2
    cmd = ['restic', '-r', vault_cfg['repository'], 'init']
    rc, _, stderr = run_monitored_command(cmd, build_restic_env(vault_cfg))
    if rc != 0:
        raise ValueError(f'restic init failed: {stderr.strip()[:200]}')
    return {'vaultId': vault_id, 'initialized': True}


def safe_dir_size_dirfd(parent_fd: int, name: str, expected_uid: int) -> int:
    """Compute total regular-file bytes inside a verified child directory without following symlinks."""
    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        dfd = os.open(name, flags, dir_fd=parent_fd)
    except OSError:
        return 0
    total = 0
    try:
        st = os.fstat(dfd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != expected_uid:
            return 0
        for entry in os.listdir(dfd):
            try:
                est = os.stat(entry, dir_fd=dfd, follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISLNK(est.st_mode):
                continue
            if stat.S_ISDIR(est.st_mode):
                total += safe_dir_size_dirfd(dfd, entry, expected_uid)
            elif stat.S_ISREG(est.st_mode):
                total += est.st_size
    finally:
        os.close(dfd)
    return total


def safe_rmtree_dirfd(parent_fd: int, name: str, expected_uid: int) -> bool:
    """Recursively remove a child directory strictly via O_NOFOLLOW dir_fd (never follows symlinks)."""
    if not name or '/' in name or name in ('.', '..'):
        return False
    flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        dfd = os.open(name, flags, dir_fd=parent_fd)
    except OSError:
        return False
    try:
        st = os.fstat(dfd)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != expected_uid:
            return False
        for entry in os.listdir(dfd):
            try:
                est = os.stat(entry, dir_fd=dfd, follow_symlinks=False)
            except OSError:
                continue
            if stat.S_ISDIR(est.st_mode) and not stat.S_ISLNK(est.st_mode):
                safe_rmtree_dirfd(dfd, entry, expected_uid)
            else:
                try:
                    os.unlink(entry, dir_fd=dfd)
                except OSError:
                    pass
    finally:
        os.close(dfd)
    try:
        os.rmdir(name, dir_fd=parent_fd)
        return True
    except OSError:
        return False


def purge_expired_restores(
    restore_root_fd: int,
    expected_root_uid: int,
    ttl_hours: int = DEFAULT_RESTORE_TTL_HOURS,
    max_total_mb: int = DEFAULT_RESTORE_MAX_TOTAL_MB,
    now_ts: int = None,
) -> int:
    """Purge isolated restore directories older than TTL or exceeding total size budget via dir_fd."""
    if now_ts is None:
        now_ts = int(time.time())
    ttl_sec = max(3600, int(ttl_hours) * 3600)
    max_bytes = max(64, int(max_total_mb)) * 1024 * 1024
    cutoff = now_ts - ttl_sec

    removed = 0
    retained = []
    for entry in sorted(os.listdir(restore_root_fd)):
        if not entry or entry.startswith('.') or not JOB_ID_RE.fullmatch(entry):
            continue
        try:
            st = os.stat(entry, dir_fd=restore_root_fd, follow_symlinks=False)
        except OSError:
            continue
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            continue
        if st.st_uid != expected_root_uid:
            continue
        mtime = int(st.st_mtime)
        if mtime < cutoff:
            if safe_rmtree_dirfd(restore_root_fd, entry, expected_root_uid):
                removed += 1
        else:
            sz = safe_dir_size_dirfd(restore_root_fd, entry, expected_root_uid)
            retained.append((mtime, sz, entry))

    total_bytes = sum(item[1] for item in retained)
    if total_bytes > max_bytes:
        retained.sort(key=lambda item: item[0])
        for _mtime, sz, entry in retained:
            if total_bytes <= max_bytes:
                break
            if safe_rmtree_dirfd(restore_root_fd, entry, expected_root_uid):
                removed += 1
                total_bytes -= sz

    return removed


def execute_catalog_materialize(payload, vaults_dir, catalog_root, expected_root_uid, dry_run):
    vault_id = payload.get('vaultId')
    point = payload.get('point')
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if not isinstance(point, str) or not POINT_ID_RE.fullmatch(point) or '..' in point:
        raise ValueError('Invalid snapshot point')
    if dry_run:
        return {'vaultId': vault_id, 'point': point, 'materialized': True, 'dryRun': True}

    exporter = Path(__file__).resolve().parent / 'catalog-export.py'
    if not exporter.is_file():
        raise ValueError('catalog-export.py not found next to job-runner.py')
    env = {
        'PATH': '/usr/local/bin:/usr/bin:/bin',
        'LC_ALL': 'C',
        'TZ': 'UTC',
        'SERVER_OPS_ROOT_UID': str(expected_root_uid),
    }
    cmd = [
        '/usr/bin/python3', '-I', str(exporter),
        '--vaults-dir', str(vaults_dir),
        '--catalog-root', str(catalog_root),
        '--vault-id', vault_id,
        '--point', point,
    ]
    rc, _, stderr = run_monitored_command(cmd, env, timeout_sec=600)
    if rc != 0:
        raise ValueError(f'catalog.materialize failed (rc={rc}): {stderr.strip()[:200]}')
    return {'vaultId': vault_id, 'point': point, 'materialized': True}


def process_all_jobs():
    os.umask(0o027)
    jobs_dir = env_path('SERVER_OPS_JOBS_DIR', '/var/lib/server-ops-agent/jobs')
    results_dir = env_path('SERVER_OPS_RESULTS_DIR', '/var/lib/server-ops-agent-root/results')
    restore_root = env_path('SERVER_OPS_RESTORE_ROOT', '/var/lib/server-ops-agent-root/restores')
    catalog_root = env_path('SERVER_OPS_CATALOG_ROOT', '/var/lib/server-ops-agent-root/catalog')
    vaults_dir = env_path('SERVER_OPS_VAULTS_DIR', '/etc/server-ops-agent/vaults.d')
    lock_file = env_path('SERVER_OPS_LOCK_FILE', '/run/server-ops-agent-jobs/job-runner.lock')
    min_free_bytes = int(os.environ.get('SERVER_OPS_MIN_FREE_BYTES', str(DEFAULT_MIN_FREE_BYTES)))
    restore_ttl_hours = int(os.environ.get('SERVER_OPS_RESTORE_TTL_HOURS', str(DEFAULT_RESTORE_TTL_HOURS)))
    restore_max_total_mb = int(os.environ.get('SERVER_OPS_RESTORE_MAX_TOTAL_MB', str(DEFAULT_RESTORE_MAX_TOTAL_MB)))
    dry_run = os.environ.get('SERVER_OPS_DRY_RUN', '0') == '1'
    expected_uid = resolve_expected_uid()
    expected_root_uid = resolve_root_dir_uid()
    read_gid = resolve_read_gid()

    # Strictly open and verify all privileged root directories & lock before touching any job
    lock_dir_fd, lock_fd = open_verified_lock(lock_file, expected_root_uid)
    results_dir_fd = None
    restore_root_fd = None
    jobs_dir_fd = None

    processed = []
    try:
        results_dir_fd = open_verified_dir(results_dir, expected_root_uid)
        restore_root_fd = open_verified_dir(restore_root, expected_root_uid)
        jobs_dir_fd = open_jobs_dir(jobs_dir, expected_uid, expected_root_uid)

        fcntl.flock(lock_fd, fcntl.LOCK_EX)
        # Always purge expired/oversized isolated restore directories (> 24h TTL by default)
        purge_expired_restores(restore_root_fd, expected_root_uid, restore_ttl_hours, restore_max_total_mb)

        for job_name in sorted(os.listdir(jobs_dir_fd)):
            if not job_name.endswith('.json') or job_name.startswith('.'):
                continue

            stem = Path(job_name).stem
            job_id = stem if JOB_ID_RE.fullmatch(stem) else None
            now_ts = int(time.time())
            kind = infer_kind_from_job_id(job_id)
            created_at = now_ts
            try:
                payload = read_untrusted_job(jobs_dir_fd, job_name, expected_uid)
                job_id = payload['jobId']
                action = payload['action']
                kind = ACTION_TO_KIND[action]
                created_at = int(payload.get('createdAt') or now_ts)

                write_receipt(
                    results_dir_fd,
                    job_id,
                    {
                        'jobId': job_id,
                        'kind': kind,
                        'state': 'running',
                        'createdAt': created_at,
                        'startedAt': now_ts,
                        'finishedAt': None,
                        'progress': {'phase': 'running', 'percent': 10, 'message': f'Executing {action}'},
                    },
                    read_gid,
                )

                if action == 'restore':
                    result = execute_restore(
                        payload,
                        vaults_dir,
                        restore_root,
                        restore_root_fd,
                        expected_root_uid,
                        min_free_bytes,
                        dry_run,
                    )
                elif action == 'snapshot.now':
                    result = execute_snapshot_now(payload, vaults_dir, expected_root_uid, dry_run)
                elif action == 'vault.retry':
                    result = execute_vault_retry(payload, vaults_dir, expected_root_uid, dry_run)
                elif action == 'restic.init':
                    result = execute_restic_init(payload, vaults_dir, expected_root_uid, dry_run)
                elif action == 'catalog.materialize':
                    result = execute_catalog_materialize(
                        payload, vaults_dir, catalog_root, expected_root_uid, dry_run
                    )
                else:
                    raise ValueError(f'Disallowed action: {action}')

                finished_ts = int(time.time())
                write_receipt(
                    results_dir_fd,
                    job_id,
                    {
                        'jobId': job_id,
                        'kind': kind,
                        'state': 'done',
                        'createdAt': created_at,
                        'startedAt': now_ts,
                        'finishedAt': finished_ts,
                        'progress': {'phase': 'done', 'percent': 100, 'message': 'Completed'},
                        'result': result,
                    },
                    read_gid,
                )
                processed.append({'jobId': job_id, 'state': 'done'})
            except Exception as err:
                err_msg = str(err)[:400]
                if job_id:
                    write_receipt(
                        results_dir_fd,
                        job_id,
                        {
                            'jobId': job_id,
                            'kind': kind,
                            'state': 'failed',
                            'createdAt': created_at,
                            'startedAt': now_ts,
                            'finishedAt': int(time.time()),
                            'error': err_msg,
                        },
                        read_gid,
                    )
                processed.append({'jobId': job_id or job_name, 'state': 'failed', 'error': err_msg})
            finally:
                # Always remove processed/rejected job entry via verified jobs_dir_fd (never follow symlinks)
                try:
                    os.unlink(job_name, dir_fd=jobs_dir_fd)
                except OSError:
                    pass
    finally:
        for fd in (jobs_dir_fd, restore_root_fd, results_dir_fd, lock_fd, lock_dir_fd):
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass

    return processed


if __name__ == '__main__':
    summary = process_all_jobs()
    sys.stdout.write(json.dumps({'processed': summary}, ensure_ascii=False) + '\n')
