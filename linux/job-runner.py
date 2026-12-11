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
import hashlib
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
import urllib.error
import urllib.request
from pathlib import Path

JOB_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$')
VAULT_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$')
POINT_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,95}$')
SHA256_RE = re.compile(r'^[a-f0-9]{64}$')
UNIT_NAME_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$')
CONTAINER_NAME_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$')
CONTROL_CHAR_RE = re.compile(r'[\x00-\x1f\x7f]')

ACTION_TO_KIND = {
    'restore': 'restore',
    'restore.verify': 'verify',
    'restore.apply': 'restore-apply',
    'snapshot.now': 'snapshot',
    'vault.retry': 'vault-retry',
    'vault.unlock': 'vault-unlock',
    'service.control': 'service-control',
    'restore.purge_expired': 'purge-restores',
    'cache.prune': 'cache-prune',
    'restic.init': 'verify',
    'catalog.materialize': 'browse',
}
ALLOWED_ACTIONS = frozenset(ACTION_TO_KIND.keys())
MAX_JOB_BYTES = 65536
SCHEMA_VERSION = 1
DEFAULT_MIN_FREE_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB
DEFAULT_RESTORE_TTL_HOURS = 24
DEFAULT_RESTORE_MAX_TOTAL_MB = 4096

# Hard L3 forbidden targets (never writable by restore.apply, never controllable by service.control)
L3_FORBIDDEN_PATH_PREFIXES = (
    '/etc/shadow',
    '/etc/gshadow',
    '/etc/sudoers',
    '/etc/sudoers.d',
    '/etc/ssh',
    '/etc/pam.d',
    '/etc/server-ops-agent/vaults.d',
    '/etc/server-ops-agent/llm.d',
    '/etc/server-ops-agent/notifiers.d',
    '/etc/server-ops-agent/rules.yaml',
    '/etc/server-ops-agent/profile.yaml',
    '/proc',
    '/sys',
    '/dev',
    '/boot',
    '/root/.ssh',
)

DEFAULT_APPLY_ALLOW_ROOTS = (
    '/etc/nginx',
    '/etc/caddy',
    '/etc/supervisor',
    '/etc/haproxy',
    '/etc/apache2',
    '/etc/redis',
    '/etc/postgresql',
    '/etc/mysql',
    '/etc/systemd/system',
    '/var/www',
    '/srv',
    '/opt',
    '/data',
)

L3_FORBIDDEN_UNITS = frozenset((
    'ssh',
    'ssh.service',
    'sshd',
    'sshd.service',
    'systemd-journald',
    'systemd-journald.service',
    'dbus',
    'dbus.service',
    'networking',
    'networking.service',
    'systemd-networkd',
    'systemd-networkd.service',
    'ufw',
    'ufw.service',
    'firewalld',
    'firewalld.service',
    'iptables',
    'iptables.service',
    'nftables',
    'nftables.service',
    'server-ops-agent',
    'server-ops-agent.service',
    'server-ops-oncall',
    'server-ops-oncall.service',
    'server-ops-jobs',
    'server-ops-jobs.service',
    'server-ops-jobs.path',
))


class JobFailureWithResult(ValueError):
    """Structured job failure carrying partial/rollback result metadata for the receipt."""

    def __init__(self, message: str, result: dict):
        super().__init__(message)
        self.result = result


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
        if job_id.startswith('job-unlock-'):
            return 'vault-unlock'
        if job_id.startswith('job-apply-'):
            return 'restore-apply'
        if job_id.startswith('job-svc-'):
            return 'service-control'
        if job_id.startswith('job-cache-'):
            return 'cache-prune'
        if job_id.startswith('job-purge-'):
            return 'purge-restores'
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

    flags = os.O_RDONLY | os.O_NONBLOCK | getattr(os, 'O_NOFOLLOW', 0)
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


def restore_size_dirfd(parent_fd, name):
    """Count regular files, including restored data that retains its original owner."""
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    total = 0
    try:
        for entry in os.listdir(fd):
            try:
                st = os.stat(entry, dir_fd=fd, follow_symlinks=False)
                if stat.S_ISDIR(st.st_mode):
                    total += restore_size_dirfd(fd, entry)
                elif stat.S_ISREG(st.st_mode):
                    total += st.st_size
            except FileNotFoundError:
                continue
    finally:
        os.close(fd)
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


def pending_restore_references(jobs_dir_fd, expected_uid):
    references = set()
    for name in os.listdir(jobs_dir_fd):
        if name.startswith('.') or not name.endswith('.json'):
            continue
        try:
            job = read_untrusted_job(jobs_dir_fd, name, expected_uid)
        except ValueError:
            continue  # Invalid queue entries cannot execute.
        if job['action'] in ('restore.verify', 'restore.apply') and isinstance(job.get('restoreJobId'), str):
            references.add(job['restoreJobId'])
    return references


def purge_expired_restores(restore_root_fd, expected_root_uid, ttl_hours, max_total_mb, references, dry_run):
    now = time.time()
    cutoff = now - max(1, ttl_hours) * 3600
    rollback_cutoff = now - max(24, ttl_hours) * 3600
    removed = candidates = total_bytes = 0
    for entry in sorted(os.listdir(restore_root_fd)):
        if not JOB_ID_RE.fullmatch(entry):
            continue
        st = os.stat(entry, dir_fd=restore_root_fd, follow_symlinks=False)
        if not stat.S_ISDIR(st.st_mode) or st.st_uid != expected_root_uid:
            continue
        expired = st.st_mtime < cutoff and entry not in references
        if expired:
            fd = os.open(entry, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=restore_root_fd)
            try:
                try:
                    rb = os.stat('rollback-orig', dir_fd=fd, follow_symlinks=False)
                    expired = stat.S_ISDIR(rb.st_mode) and rb.st_mtime < rollback_cutoff
                except FileNotFoundError:
                    pass
            finally:
                os.close(fd)
        if expired:
            candidates += 1
            if not dry_run and safe_rmtree_dirfd(restore_root_fd, entry, expected_root_uid):
                removed += 1
                continue
        total_bytes += restore_size_dirfd(restore_root_fd, entry)
    return {'removedCount': removed, 'candidateCount': candidates, 'dryRun': dry_run,
            'totalBytes': total_bytes, 'quotaExceeded': total_bytes > max_total_mb * 1024 * 1024}


def recheck_l1_policy(job, expected_root_uid):
    # Use the installed release's own v1 parser and allowlists, including unknown-key rejection.
    try:
        rules = env_path('SERVER_OPS_RULES', '/etc/server-ops-agent/rules.yaml')
        fd = os.open(rules, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as fh:
            st = os.fstat(fh.fileno())
            if not stat.S_ISREG(st.st_mode) or st.st_uid != expected_root_uid or st.st_mode & 0o022:
                raise ValueError('Untrusted rules file')
            rules_text = fh.read().decode('utf-8')
        node = os.environ.get('SERVER_OPS_NODE', '/opt/server-ops-agent/node/bin/node')
        verifier = Path(__file__).resolve().with_name('server.js')
        check = subprocess.run([node, str(verifier), '--check-l1-job'],
                               input=json.dumps({'rulesText': rules_text, 'job': job}).encode(),
                               env={'PATH': '/usr/bin:/bin'}, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, timeout=5, check=False)
        if check.returncode == 0 and check.stdout.strip() == b'permitted':
            return
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    raise ValueError('L1 policy revoked or disallowed before execution')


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


def open_isolated_restored_file(restore_root_fd: int, restore_job_id: str, rel_path: str, expected_root_uid: int):
    """Traverse restore_root/<restoreJobId>/files/<relPath> strictly via O_NOFOLLOW dirfds."""
    if not isinstance(restore_job_id, str) or not JOB_ID_RE.fullmatch(restore_job_id):
        raise ValueError('Invalid restoreJobId')
    rel_path = validate_relative_path(rel_path)

    dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    file_flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)

    parts = [restore_job_id, 'files'] + rel_path.split('/')
    cur_fd = os.dup(restore_root_fd)
    try:
        for seg in parts[:-1]:
            try:
                nxt = os.open(seg, dir_flags, dir_fd=cur_fd)
            except OSError as err:
                raise ValueError(f'Restored directory segment invalid or symlink ({seg}): {err.strerror or err}') from err
            os.close(cur_fd)
            cur_fd = nxt
            st = os.fstat(cur_fd)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != expected_root_uid:
                raise ValueError(f'Restored directory segment ownership/type check failed: {seg}')

        try:
            ffd = os.open(parts[-1], file_flags, dir_fd=cur_fd)
        except OSError as err:
            raise ValueError(f'Restored file missing or symlink ({rel_path}): {err.strerror or err}') from err
    finally:
        os.close(cur_fd)

    try:
        fst = os.fstat(ffd)
        if not stat.S_ISREG(fst.st_mode):
            raise ValueError('Restored source is not a regular file')
        if fst.st_size > 32 * 1024 * 1024:
            raise ValueError('Restored file exceeds 32 MiB apply/verify limit')
        with os.fdopen(ffd, 'rb') as fh:
            data = fh.read()
        return data, fst
    except Exception:
        try:
            os.close(ffd)
        except OSError:
            pass
        raise


def infer_verify_type(rel_path: str, requested=None) -> str:
    if isinstance(requested, str) and requested in ('json', 'yaml', 'nginx', 'caddy', 'sha256', 'text'):
        return requested
    lower = rel_path.lower()
    if lower.endswith('.json'):
        return 'json'
    if lower.endswith(('.yaml', '.yml')):
        return 'yaml'
    if 'caddyfile' in lower:
        return 'caddy'
    if 'nginx' in lower and lower.endswith('.conf'):
        return 'nginx'
    return 'sha256'


def validate_yaml_minimal(text: str):
    """Lightweight syntax sanity check for YAML without external dependencies."""
    for lineno, raw in enumerate(text.splitlines(), 1):
        if '\t' in raw:
            raise ValueError(f'YAML syntax error at line {lineno}: tab indentation is not allowed')
        stripped = raw.split('#', 1)[0].strip()
        if not stripped or stripped in ('---', '...'):
            continue
        if stripped.startswith(('-', '[', '{', '"', "'")):
            continue
        if ':' not in stripped:
            raise ValueError(f'YAML syntax error at line {lineno}: missing key/value separator ":"')


def verify_restored_bytes(data: bytes, rel_path: str, restored_abs: Path, verify_type: str):
    digest = hashlib.sha256(data).hexdigest()
    eff_type = infer_verify_type(rel_path, verify_type)
    detail = f'verified ({eff_type})'

    if eff_type == 'json':
        try:
            json.loads(data.decode('utf-8'))
        except Exception as exc:
            raise ValueError(f'JSON validation failed: {exc}') from exc
        detail = 'JSON syntax valid'
    elif eff_type == 'yaml':
        try:
            validate_yaml_minimal(data.decode('utf-8'))
        except Exception as exc:
            raise ValueError(f'YAML validation failed: {exc}') from exc
        detail = 'YAML syntax valid'
    elif eff_type == 'text':
        try:
            data.decode('utf-8')
        except UnicodeDecodeError as exc:
            raise ValueError(f'UTF-8 text validation failed: {exc}') from exc
        detail = 'UTF-8 text valid'
    elif eff_type == 'nginx':
        nginx_bin = shutil.which('nginx')
        if nginx_bin:
            # Test isolated file with minimal wrapper config when verifying a site/include snippet
            with tempfile.NamedTemporaryFile('w', suffix='.conf', delete=False, encoding='utf-8') as tf:
                src_text = data.decode('utf-8', errors='replace')
                if 'events' in src_text and 'http' in src_text:
                    tf.write(src_text)
                else:
                    tf.write(f'events {{}}\nhttp {{\n  include {restored_abs};\n}}\n')
                wrapper = tf.name
            try:
                rc, _, stderr = run_monitored_command(
                    [nginx_bin, '-t', '-c', wrapper],
                    {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'},
                    timeout_sec=15,
                )
                if rc != 0:
                    raise ValueError(f'nginx -t failed: {stderr.strip()[:240]}')
                detail = 'nginx -t passed'
            finally:
                try:
                    os.unlink(wrapper)
                except OSError:
                    pass
        else:
            # Structural brace balance check when nginx binary is absent
            src_text = data.decode('utf-8', errors='replace')
            depth = 0
            for ch in src_text:
                if ch == '{':
                    depth += 1
                elif ch == '}':
                    depth -= 1
                    if depth < 0:
                        raise ValueError('nginx config brace mismatch (unexpected "}")')
            if depth != 0:
                raise ValueError('nginx config brace mismatch (unclosed "{")')
            detail = 'nginx structural syntax check passed (nginx binary absent)'
    elif eff_type == 'caddy':
        caddy_bin = shutil.which('caddy')
        if caddy_bin:
            rc, _, stderr = run_monitored_command(
                [caddy_bin, 'validate', '--config', str(restored_abs), '--adapter', 'caddyfile'],
                {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'},
                timeout_sec=15,
            )
            if rc != 0:
                raise ValueError(f'caddy validate failed: {stderr.strip()[:240]}')
            detail = 'caddy validate passed'
        else:
            src_text = data.decode('utf-8', errors='replace')
            depth = 0
            for ch in src_text:
                if ch == '{':
                    depth += 1
                elif ch == '}':
                    depth -= 1
                    if depth < 0:
                        raise ValueError('Caddyfile brace mismatch')
            if depth != 0:
                raise ValueError('Caddyfile unclosed block')
            detail = 'Caddyfile structural check passed (caddy binary absent)'

    return {
        'verified': True,
        'verifyType': eff_type,
        'sha256': digest,
        'bytes': len(data),
        'detail': detail,
    }


def execute_restore_verify(payload, restore_root, restore_root_fd, expected_root_uid):
    restore_job_id = payload.get('restoreJobId')
    rel_path = payload.get('relPath')
    verify_type = payload.get('verifyType') or 'auto'
    data, _ = open_isolated_restored_file(restore_root_fd, restore_job_id, rel_path, expected_root_uid)
    restored_abs = restore_root / restore_job_id / 'files' / rel_path
    res = verify_restored_bytes(data, rel_path, restored_abs, verify_type)
    res['restoreJobId'] = restore_job_id
    res['relPath'] = rel_path
    res['restoredPath'] = str(restored_abs)
    return res


def validate_apply_target_path(target_path: str) -> Path:
    if not isinstance(target_path, str) or not target_path.startswith('/') or len(target_path) > 4096:
        raise ValueError('targetPath must be an absolute path')
    if CONTROL_CHAR_RE.search(target_path) or '\\' in target_path:
        raise ValueError('targetPath contains invalid characters')
    segments = target_path.split('/')[1:]
    if not segments or any(s in ('', '.', '..') for s in segments):
        raise ValueError('targetPath must not contain empty, ".", or ".." segments')
    norm = os.path.normpath(target_path)
    for pref in L3_FORBIDDEN_PATH_PREFIXES:
        if norm == pref or norm.startswith(pref + '/'):
            raise ValueError(f'L3 security boundary blocks writing to {pref}')
    if norm.lower().endswith(('.pem', '.key', '.p12', '.pfx')):
        raise ValueError('L3 security boundary blocks overwriting private key material')

    allow_roots = list(DEFAULT_APPLY_ALLOW_ROOTS)
    env_roots = os.environ.get('SERVER_OPS_APPLY_ALLOW_ROOTS', '').strip()
    if env_roots:
        for r in env_roots.split(os.pathsep):
            r = r.strip()
            if r.startswith('/'):
                allow_roots.append(os.path.normpath(r))

    if not any(norm == r or norm.startswith(r.rstrip('/') + '/') for r in allow_roots):
        raise ValueError(f'targetPath is outside allowlisted apply directories: {norm}')
    return Path(norm)


def atomic_write_file_dirfd(parent_fd: int, filename: str, content: bytes, mode: int, uid: int, gid: int):
    tmp_name = f'.tmp-apply-{os.getpid()}-{secrets.token_hex(6)}'
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(tmp_name, flags, 0o600, dir_fd=parent_fd)
    try:
        with os.fdopen(fd, 'wb') as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
            os.fchmod(fh.fileno(), stat.S_IMODE(mode))
            if os.geteuid() == 0:
                try:
                    os.fchown(fh.fileno(), uid, gid)
                except OSError:
                    pass
        os.replace(tmp_name, filename, src_dir_fd=parent_fd, dst_dir_fd=parent_fd)
        try:
            os.fsync(parent_fd)
        except OSError:
            pass
    except Exception:
        try:
            os.unlink(tmp_name, dir_fd=parent_fd)
        except OSError:
            pass
        raise


def run_http_probe(probe_url: str, timeout_sec: float = 5.0):
    if not isinstance(probe_url, str) or not (probe_url.startswith('http://') or probe_url.startswith('https://')):
        raise ValueError('Invalid probeUrl')
    req = urllib.request.Request(probe_url, method='GET', headers={'User-Agent': 'dsh-server-ops-probe/3'})
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            status = getattr(resp, 'status', 200)
            if not (200 <= status < 400):
                raise ValueError(f'Probe returned HTTP {status}')
            return {'statusCode': status, 'ok': True}
    except urllib.error.HTTPError as err:
        raise ValueError(f'Probe returned HTTP {err.code}') from err
    except Exception as err:
        raise ValueError(f'Probe failed: {err}') from err


def execute_restore_apply(
    payload,
    restore_root: Path,
    restore_root_fd: int,
    expected_root_uid: int,
    min_free_bytes: int,
    dry_run: bool,
):
    """Four-Lock Atomic Apply (Lock 1 verify -> Lock 2 rollback-orig -> Lock 4 replace + probe + auto-rollback)."""
    restore_job_id = payload.get('restoreJobId')
    rel_path = validate_relative_path(payload.get('relPath'))
    target_path = validate_apply_target_path(payload.get('targetPath'))
    expected_sha = payload.get('expectedSha256')
    verify_type = payload.get('verifyType') or 'auto'
    reload_unit = payload.get('reloadUnit')
    probe_url = payload.get('probeUrl')

    if not isinstance(expected_sha, str) or not SHA256_RE.fullmatch(expected_sha):
        raise ValueError('restore.apply requires valid expectedSha256')
    if reload_unit is not None:
        if not isinstance(reload_unit, str) or not UNIT_NAME_RE.fullmatch(reload_unit) or '..' in reload_unit:
            raise ValueError('Invalid reloadUnit')
        if reload_unit in L3_FORBIDDEN_UNITS:
            raise ValueError(f'L3 security boundary forbids reloading {reload_unit}')

    # Lock 1: Read & verify restored file inside verified isolated directory
    restored_bytes, _ = open_isolated_restored_file(restore_root_fd, restore_job_id, rel_path, expected_root_uid)
    actual_sha = hashlib.sha256(restored_bytes).hexdigest()
    if actual_sha != expected_sha:
        raise ValueError(f'Restored file SHA-256 mismatch ({actual_sha} != {expected_sha})')
    restored_abs = restore_root / restore_job_id / 'files' / rel_path
    verify_info = verify_restored_bytes(restored_bytes, rel_path, restored_abs, verify_type)

    # Space check before touching live filesystem
    check_space_fd(restore_root_fd, min_free_bytes)

    # Open target parent directory without following symlinks on final dir
    dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        target_parent_fd = os.open(str(target_path.parent), dir_flags)
    except OSError as err:
        raise ValueError(f'Refusing to open target parent {target_path.parent}: {err.strerror or err}') from err

    try:
        check_space_fd(target_parent_fd, min_free_bytes)
        target_name = target_path.name
        orig_exists = False
        orig_bytes = b''
        orig_mode = 0o644
        orig_uid = expected_root_uid
        orig_gid = os.getegid()

        # Check existing target via O_NOFOLLOW (strictly rejects symlinks!)
        try:
            lst = os.stat(target_name, dir_fd=target_parent_fd, follow_symlinks=False)
            if stat.S_ISLNK(lst.st_mode):
                raise ValueError(f'Refusing to overwrite symlink target: {target_path}')
            if not stat.S_ISREG(lst.st_mode):
                raise ValueError(f'Refusing to overwrite non-regular target: {target_path}')
            tfd = os.open(target_name, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0), dir_fd=target_parent_fd)
            with os.fdopen(tfd, 'rb') as fh:
                orig_bytes = fh.read()
            orig_exists = True
            orig_mode = stat.S_IMODE(lst.st_mode)
            orig_uid = lst.st_uid
            orig_gid = lst.st_gid
        except FileNotFoundError:
            orig_exists = False

        # Lock 2: Back up original target into restore_root/<restoreJobId>/rollback-orig/<relPath>
        job_dir_fd = os.open(restore_job_id, dir_flags, dir_fd=restore_root_fd)
        try:
            rb_root_fd = create_verified_subdir(job_dir_fd, 'rollback-orig', expected_root_uid, exist_ok=True)
            try:
                rel_parts = rel_path.split('/')
                if len(rel_parts) > 1:
                    ensure_nested_subdirs_dirfd(rb_root_fd, rel_parts[:-1], expected_root_uid)
                rb_parent_fd = os.dup(rb_root_fd)
                try:
                    for seg in rel_parts[:-1]:
                        nxt = os.open(seg, dir_flags, dir_fd=rb_parent_fd)
                        os.close(rb_parent_fd)
                        rb_parent_fd = nxt
                    if orig_exists:
                        atomic_write_file_dirfd(rb_parent_fd, rel_parts[-1], orig_bytes, orig_mode, orig_uid, orig_gid)
                finally:
                    os.close(rb_parent_fd)

                meta_bytes = (
                    json.dumps(
                        {
                            'schemaVersion': SCHEMA_VERSION,
                            'targetPath': str(target_path),
                            'relPath': rel_path,
                            'origExists': orig_exists,
                            'origMode': oct(orig_mode),
                            'origUid': orig_uid,
                            'origGid': orig_gid,
                            'origSha256': hashlib.sha256(orig_bytes).hexdigest() if orig_exists else None,
                            'appliedSha256': actual_sha,
                            'backedUpAt': int(time.time()),
                        },
                        indent=2,
                    )
                    + '\n'
                ).encode('utf-8')
                atomic_write_file_dirfd(rb_root_fd, '.rollback-meta.json', meta_bytes, 0o640, expected_root_uid, resolve_read_gid())
            finally:
                os.close(rb_root_fd)
        finally:
            os.close(job_dir_fd)

        rollback_path = str(restore_root / restore_job_id / 'rollback-orig' / rel_path)

        if dry_run:
            return {
                'applied': True,
                'rolledBack': False,
                'dryRun': True,
                'targetPath': str(target_path),
                'rollbackPath': rollback_path,
                'sha256': actual_sha,
                'verify': verify_info,
            }

        # Lock 4: Atomic replace on live target preserving uid/gid/mode
        atomic_write_file_dirfd(target_parent_fd, target_name, restored_bytes, orig_mode, orig_uid, orig_gid)

        def do_rollback():
            if orig_exists:
                atomic_write_file_dirfd(target_parent_fd, target_name, orig_bytes, orig_mode, orig_uid, orig_gid)
            else:
                try:
                    os.unlink(target_name, dir_fd=target_parent_fd)
                except OSError:
                    pass
            if reload_unit:
                run_monitored_command(
                    ['systemctl', 'reload-or-restart', reload_unit],
                    {'PATH': '/usr/local/bin:/usr/bin:/bin'},
                    timeout_sec=30,
                )

        # Optional reload & health probe verification -> automatic instant rollback on any failure!
        reload_info = None
        if reload_unit:
            rc, _, stderr = run_monitored_command(
                ['systemctl', 'reload-or-restart', reload_unit],
                {'PATH': '/usr/local/bin:/usr/bin:/bin'},
                timeout_sec=30,
            )
            if rc != 0:
                do_rollback()
                err_detail = f'Reload of {reload_unit} failed (rc={rc}): {stderr.strip()[:200]}'
                raise JobFailureWithResult(
                    f'{err_detail}; automatically rolled back from {rollback_path}',
                    {
                        'applied': False,
                        'rolledBack': True,
                        'targetPath': str(target_path),
                        'rollbackPath': rollback_path,
                        'reloadUnit': reload_unit,
                        'probeError': err_detail,
                    },
                )
            reload_info = {'unit': reload_unit, 'reloaded': True}

        probe_info = None
        if probe_url:
            try:
                probe_info = run_http_probe(probe_url, timeout_sec=5.0)
            except Exception as probe_err:
                do_rollback()
                err_detail = str(probe_err)[:240]
                raise JobFailureWithResult(
                    f'Post-apply probe failed ({err_detail}); automatically rolled back from {rollback_path}',
                    {
                        'applied': False,
                        'rolledBack': True,
                        'targetPath': str(target_path),
                        'rollbackPath': rollback_path,
                        'probeUrl': probe_url,
                        'probeError': err_detail,
                    },
                )

        return {
            'applied': True,
            'rolledBack': False,
            'targetPath': str(target_path),
            'rollbackPath': rollback_path,
            'sha256': actual_sha,
            'origMode': oct(orig_mode),
            'verify': verify_info,
            **({'reload': reload_info} if reload_info else {}),
            **({'probe': probe_info} if probe_info else {}),
        }
    finally:
        os.close(target_parent_fd)


def execute_service_control(payload, dry_run: bool):
    target_type = payload.get('targetType')
    target = payload.get('target')
    operation = payload.get('operation')
    if target_type not in ('systemd', 'container'):
        raise ValueError('Invalid targetType')
    if operation not in ('restart', 'reload'):
        raise ValueError('Invalid service operation')

    if target_type == 'systemd':
        if not isinstance(target, str) or not UNIT_NAME_RE.fullmatch(target) or '..' in target:
            raise ValueError('Invalid systemd unit name')
        if target in L3_FORBIDDEN_UNITS or f'{target}.service' in L3_FORBIDDEN_UNITS:
            raise ValueError(f'L3 security boundary forbids controlling unit: {target}')
        if dry_run:
            return {'targetType': target_type, 'target': target, 'operation': operation, 'executed': True, 'dryRun': True}
        cmd = ['systemctl', 'reload-or-restart' if operation == 'reload' else 'restart', target]
        verify_cmd = ['systemctl', 'is-active', target]
        expected = 'active'
    else:
        if not isinstance(target, str) or not CONTAINER_NAME_RE.fullmatch(target) or '..' in target:
            raise ValueError('Invalid container name')
        if dry_run:
            return {'targetType': target_type, 'target': target, 'operation': operation, 'executed': True, 'dryRun': True}
        cmd = ['docker', 'restart', target] if operation == 'restart' else ['docker', 'kill', '-s', 'HUP', target]
        verify_cmd = ['docker', 'inspect', '--format', '{{.State.Running}}', target]
        expected = 'true'

    env = {'PATH': '/usr/local/bin:/usr/bin:/bin'}
    rc, _, stderr = run_monitored_command(cmd, env, timeout_sec=30)
    if rc != 0:
        raise ValueError(f'{cmd[0]} {operation} {target} failed (rc={rc}): {stderr.strip()[:200]}')
    time.sleep(1.5)
    try:
        rc, stdout, _ = run_monitored_command(verify_cmd, env, timeout_sec=5)
        active = rc == 0 and stdout.strip() == expected
        detail = 'active' if active else f'{target_type} target did not verify as running (rc={rc})'
    except (OSError, ValueError):
        active, detail = False, f'{target_type} status check unavailable'
    return {'targetType': target_type, 'target': target, 'operation': operation, 'executed': True,
            'verifiedActive': active, 'verifyDetail': detail}



APT_ARCHIVES = Path('/var/cache/apt/archives')
APT_LOCKS = (Path('/var/lib/dpkg/lock-frontend'), APT_ARCHIVES / 'lock')
CACHE_ENV = {'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'}


def cache_process_busy(preset):
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            with open(f'/proc/{pid}/cmdline', 'rb') as fh:
                argv = fh.read(8192).decode(errors='replace').split(chr(0))
        except (FileNotFoundError, ProcessLookupError):
            continue
        name = os.path.basename(argv[0])
        if preset == 'apt_cache' and name in ('apt', 'apt-get', 'dpkg'):
            return True
        if preset == 'docker_build_cache' and (name in ('buildx', 'docker-buildx') or
                (name == 'docker' and any(arg in ('build', 'buildx', 'builder') for arg in argv[1:]))):
            return True
    return False


def apt_locks_available():
    # APT uses POSIX record locks. Release both probes before apt-get takes its own locks.
    fds = []
    try:
        for path in APT_LOCKS:
            fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
            fds.append(fd)
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                return False
            fcntl.lockf(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return True
    except OSError:
        return False
    finally:
        for fd in fds:
            os.close(fd)


def apt_archive_bytes():
    fd = os.open(APT_ARCHIVES, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        total = 0
        for name in os.listdir(fd):
            if name.endswith('.deb'):
                try:
                    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                except FileNotFoundError:
                    continue
                if stat.S_ISREG(st.st_mode):
                    total += st.st_size
        return total
    finally:
        os.close(fd)


def cache_command(args):
    rc, stdout, stderr = run_monitored_command(args, CACHE_ENV, timeout_sec=120)
    if rc != 0:
        raise ValueError(f'{args[0]} failed (rc={rc}): {stderr.strip()[:200]}')
    return stdout


def docker_bytes(value):
    match = re.fullmatch(r'([0-9]+(?:[.][0-9]+)?)\s*([kmgtp]?)(i?)B(?:\s*\([0-9.]+%\))?', value.strip(), re.I)
    if not match:
        raise ValueError(f'Unrecognized Docker size: {value}')
    power = ' kmgtp'.index(match[2].lower() or ' ')
    base = 1024 if match[3] else 1000
    return int(float(match[1]) * base ** power)


def execute_cache_prune(payload, dry_run):
    keys = {'preset', 'mode', 'origin', 'jobId', 'action', 'kind', 'schemaVersion', 'createdAt', 'requestId'}
    preset, mode = payload.get('preset'), payload.get('mode')
    if set(payload) - keys or preset not in ('docker_build_cache', 'apt_cache') or mode not in ('observe', 'enforce'):
        raise ValueError('Invalid cache.prune parameters')
    observe = dry_run or mode == 'observe'
    result = {'preset': preset, 'mode': 'observe' if observe else 'enforce', 'mount': '/', 'deletedBytes': 0}
    if not observe and cache_process_busy(preset):
        return {**result, 'skipped': True, 'note': '检测到活动构建或包管理进程，已跳过'}
    if preset == 'apt_cache':
        before = apt_archive_bytes()
        result['reclaimableBytes'] = before
        if observe:
            return {**result, 'note': '已统计普通 .deb 文件'}
        if not apt_locks_available():
            return {**result, 'skipped': True, 'note': 'APT 锁忙或无法核实，已跳过'}
        cache_command(['apt-get', 'clean'])
        return {**result, 'deletedBytes': max(0, before - apt_archive_bytes()), 'note': '已清理 APT 缓存'}
    if observe:
        output = cache_command(['docker', 'system', 'df', '--format', '{{json .}}'])
        for line in output.splitlines():
            row = json.loads(line)
            if row.get('Type') == 'Build Cache':
                return {**result, 'reclaimableBytes': docker_bytes(row['Reclaimable']), 'note': 'Docker 构建缓存可回收估算'}
        raise ValueError('Docker did not report Build Cache')
    output = cache_command(['docker', 'builder', 'prune', '-f', '--filter', 'until=168h', '--keep-storage=512MB'])
    match = re.search(r'^Total(?: reclaimed space)?:\s*(.+)$', output, re.M | re.I)
    if not match:
        return {**result, 'deletedBytes': None, 'note': 'Docker 已完成清理，未报告可解析的回收量'}
    return {**result, 'deletedBytes': docker_bytes(match[1]), 'note': '已按 Docker 报告统计回收量'}


def has_active_restic_process() -> bool:
    """Check /proc/<pid>/cmdline (never /proc/*/environ) for any active restic process."""
    if not os.path.isdir('/proc'):
        return False
    for entry in os.listdir('/proc'):
        if not entry.isdigit():
            continue
        try:
            with open(f'/proc/{entry}/cmdline', 'rb') as fh:
                raw = fh.read(4096)
            if not raw:
                continue
            argv = [p.decode('utf-8', errors='ignore') for p in raw.split(b'\x00') if p]
            if argv and os.path.basename(argv[0]) == 'restic':
                return True
        except OSError:
            continue
    return False


def execute_vault_unlock(payload, vaults_dir, expected_root_uid, dry_run: bool):
    vault_id = payload.get('vaultId')
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if dry_run:
        return {
            'vaultId': vault_id,
            'unlocked': True,
            'retried': bool(payload.get('retryAfterUnlock')),
            'dryRun': True,
        }
    if has_active_restic_process():
        raise ValueError('Active restic process detected; refusing to unlock repository')

    vault_cfg = load_vault_secret_config(vaults_dir, vault_id, expected_root_uid)
    if vault_cfg.get('engine') != 'restic' or not isinstance(vault_cfg.get('repository'), str):
        raise ValueError('vault.unlock is only supported for restic vaults')

    cmd = ['restic', '-r', vault_cfg['repository'], 'unlock']
    rc, _, stderr = run_monitored_command(cmd, build_restic_env(vault_cfg), timeout_sec=120)
    if rc != 0:
        raise ValueError(f'restic unlock failed (rc={rc}): {stderr.strip()[:200]}')

    retried = False
    if payload.get('retryAfterUnlock'):
        execute_snapshot_now({'vaultId': vault_id, 'label': 'after-unlock'}, vaults_dir, expected_root_uid, dry_run=False)
        retried = True
    return {'vaultId': vault_id, 'unlocked': True, 'retried': retried}


def prune_old_receipts(results_dir_fd: int, expected_root_uid: int, max_keep: int = 200, max_age_days: int = 30) -> int:
    """Keep the newest `max_keep` receipts and any receipt newer than `max_age_days`; prune older overflow via dir_fd."""
    now = time.time()
    cutoff = now - max(1, max_age_days) * 86400
    entries = []
    for name in os.listdir(results_dir_fd):
        if name.startswith('.') or not name.endswith('.json'):
            continue
        stem = name[:-5]
        if not JOB_ID_RE.fullmatch(stem):
            continue
        try:
            st = os.stat(name, dir_fd=results_dir_fd, follow_symlinks=False)
        except OSError:
            continue
        if not stat.S_ISREG(st.st_mode) or st.st_uid != expected_root_uid:
            continue
        entries.append((st.st_mtime, name))
    if len(entries) <= max_keep:
        return 0
    entries.sort(reverse=True)
    removed = 0
    for mtime, name in entries[max_keep:]:
        if mtime < cutoff:
            try:
                os.unlink(name, dir_fd=results_dir_fd)
                removed += 1
            except OSError:
                pass
    return removed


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

                if payload.get('origin') == 'oncall-l1':
                    recheck_l1_policy(payload, expected_root_uid)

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
                elif action == 'restore.verify':
                    result = execute_restore_verify(
                        payload,
                        restore_root,
                        restore_root_fd,
                        expected_root_uid,
                    )
                elif action == 'restore.apply':
                    result = execute_restore_apply(
                        payload,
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
                elif action == 'vault.unlock':
                    result = execute_vault_unlock(payload, vaults_dir, expected_root_uid, dry_run)
                elif action == 'service.control':
                    result = execute_service_control(payload, dry_run)
                elif action == 'restore.purge_expired':
                    result = purge_expired_restores(
                        restore_root_fd, expected_root_uid, restore_ttl_hours, restore_max_total_mb,
                        pending_restore_references(jobs_dir_fd, expected_uid), dry_run,
                    )
                elif action == 'cache.prune':
                    result = execute_cache_prune(payload, dry_run)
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
                fail_result = err.result if isinstance(err, JobFailureWithResult) else None
                if job_id:
                    receipt_body = {
                        'jobId': job_id,
                        'kind': kind,
                        'state': 'failed',
                        'createdAt': created_at,
                        'startedAt': now_ts,
                        'finishedAt': int(time.time()),
                        'error': err_msg,
                    }
                    if isinstance(fail_result, dict):
                        receipt_body['result'] = fail_result
                    write_receipt(
                        results_dir_fd,
                        job_id,
                        receipt_body,
                        read_gid,
                    )
                processed.append({'jobId': job_id or job_name, 'state': 'failed', 'error': err_msg})
            finally:
                # Always remove processed/rejected job entry via verified jobs_dir_fd (never follow symlinks)
                try:
                    os.unlink(job_name, dir_fd=jobs_dir_fd)
                except OSError:
                    pass

        if not dry_run:
            prune_old_receipts(results_dir_fd, expected_root_uid)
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
