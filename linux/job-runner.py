#!/usr/bin/python3 -I
"""Root-side privileged backup job runner (F5).

Triggered by server-ops-jobs.path -> server-ops-jobs.service (oneshot).
Treats every file in jobs/ as untrusted input:
- O_NOFOLLOW open (rejects symlinks)
- Validates regular file, uid == expected_uid (server-ops), mode == 0600, size <= 64 KiB
- Validates jobId regex, action allowlist, strict relative paths (no .., NUL, control chars)
- Never accepts shell strings, flags, credentials, or destination overrides from job JSON
- Enforces >= 8 GiB free disk reserve before and during restore
- Always restores into a fresh runner-owned isolated directory under RESTORE_ROOT
- Serializes execution via flock and writes receipts to root-owned 0750 results/ (readable by server-ops-read)
"""

import fcntl
import grp
import json
import os
import pwd
import re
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

ALLOWED_ACTIONS = frozenset(('restore', 'snapshot.now', 'vault.retry', 'restic.init'))
MAX_JOB_BYTES = 65536
DEFAULT_MIN_FREE_BYTES = 8 * 1024 * 1024 * 1024  # 8 GiB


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


def resolve_read_gid():
    override = os.environ.get('SERVER_OPS_READ_GROUP', 'server-ops-read')
    try:
        return grp.getgrnam(override).gr_gid
    except KeyError:
        return os.getegid()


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


def check_space(directory, min_free_bytes):
    usage = shutil.disk_usage(directory)
    if usage.free < min_free_bytes:
        raise ValueError(
            f'Available disk space ({usage.free} bytes) is below safety reserve ({min_free_bytes} bytes)'
        )


def load_vault_secret_config(vaults_dir, vault_id):
    if not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    cfg_path = vaults_dir / f'{vault_id}.json'
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(cfg_path, flags)
    except OSError as err:
        raise ValueError(f'Vault configuration not found for {vault_id}') from err
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError('Vault config is not a regular file')
        if st.st_size > MAX_JOB_BYTES:
            raise ValueError('Vault config exceeds size limit')
        with os.fdopen(fd, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
    except Exception:
        raise
    if not isinstance(data, dict):
        raise ValueError('Vault config must be a JSON object')
    return data


def read_untrusted_job(job_path, expected_uid):
    stem = job_path.stem
    if not JOB_ID_RE.fullmatch(stem):
        raise ValueError(f'Invalid job filename: {job_path.name}')

    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(job_path, flags)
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


def write_receipt(results_dir, job_id, receipt, read_gid):
    results_dir.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(results_dir, 0o750)
        if os.geteuid() == 0:
            os.chown(results_dir, 0, read_gid)
    except OSError:
        pass

    final_path = results_dir / f'{job_id}.json'
    fd, tmp_name = tempfile.mkstemp(prefix='.tmp-receipt-', dir=results_dir)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            json.dump(receipt, fh, ensure_ascii=False, indent=2)
            fh.write('\n')
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, 0o640)
        if os.geteuid() == 0:
            try:
                os.chown(tmp_name, 0, read_gid)
            except OSError:
                pass
        os.replace(tmp_name, final_path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def run_monitored_command(cmd, env, restore_root=None, min_free_bytes=None, timeout_sec=3600):
    if restore_root is not None and min_free_bytes is not None:
        check_space(restore_root, min_free_bytes)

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
                if restore_root is not None and min_free_bytes is not None:
                    check_space(restore_root, min_free_bytes)
                if time.monotonic() >= deadline:
                    raise ValueError('Backup job timed out')
    finally:
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()


def build_restic_env(vault_cfg):
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'}
    if vault_cfg.get('passwordFile'):
        env['RESTIC_PASSWORD_FILE'] = str(vault_cfg['passwordFile'])
    if vault_cfg.get('rcloneConfig'):
        env['RCLONE_CONFIG'] = str(vault_cfg['rcloneConfig'])
    if vault_cfg.get('cacheDir'):
        env['RESTIC_CACHE_DIR'] = str(vault_cfg['cacheDir'])
    return env


def execute_restore(payload, vaults_dir, restore_root, min_free_bytes, dry_run):
    vault_id = payload.get('vaultId')
    point = payload.get('point')
    paths = validate_restore_paths(payload.get('paths'))
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if not isinstance(point, str) or not POINT_ID_RE.fullmatch(point) or '..' in point:
        raise ValueError('Invalid snapshot point')

    restore_root.mkdir(parents=True, exist_ok=True)
    check_space(restore_root, min_free_bytes)

    # Always create a fresh runner-owned isolated directory; never overwrite original files
    job_id = payload['jobId']
    isolated_dir = restore_root / job_id / 'files'
    isolated_dir.mkdir(parents=True, exist_ok=False)

    if dry_run:
        return {
            'vaultId': vault_id,
            'point': point,
            'directory': str(isolated_dir),
            'paths': paths,
            'count': len(paths),
            'overwriteOriginal': False,
            'dryRun': True,
        }

    vault_cfg = load_vault_secret_config(vaults_dir, vault_id)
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
            restore_root=restore_root,
            min_free_bytes=min_free_bytes,
        )
        if rc != 0:
            raise ValueError(f'restic restore failed (rc={rc}): {stderr.strip()[:200]}')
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
                dest = isolated_dir / rel
                dest.parent.mkdir(parents=True, exist_ok=True)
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
                    restore_root=restore_root,
                    min_free_bytes=min_free_bytes,
                )
                if rc != 0 or dest.is_symlink() or not dest.exists():
                    raise ValueError(f'duplicity restore failed for {rel}: {stderr.strip()[:200]}')
    else:
        raise ValueError(f'Unsupported backup engine: {engine}')

    return {
        'vaultId': vault_id,
        'point': point,
        'directory': str(isolated_dir),
        'paths': paths,
        'count': len(paths),
        'overwriteOriginal': False,
    }


def execute_snapshot_now(payload, vaults_dir, dry_run):
    vault_id = payload.get('vaultId')
    if vault_id is not None and (not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id)):
        raise ValueError('Invalid vaultId')
    if dry_run:
        return {'vaultId': vault_id, 'triggered': True, 'dryRun': True}

    if not vault_id:
        raise ValueError('snapshot.now requires vaultId in production runner')
    vault_cfg = load_vault_secret_config(vaults_dir, vault_id)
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
            raise ValueError(f'restic backup failed: {stderr.strip()[:200]}')
        return {'vaultId': vault_id, 'triggered': True}

    raise ValueError(f'No capture mechanism configured for vault {vault_id}')


def execute_vault_retry(payload, vaults_dir, dry_run):
    vault_id = payload.get('vaultId')
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if dry_run:
        return {'vaultId': vault_id, 'retried': True, 'dryRun': True}

    vault_cfg = load_vault_secret_config(vaults_dir, vault_id)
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


def execute_restic_init(payload, vaults_dir, dry_run):
    vault_id = payload.get('vaultId')
    if not isinstance(vault_id, str) or not VAULT_ID_RE.fullmatch(vault_id):
        raise ValueError('Invalid vaultId')
    if dry_run:
        return {'vaultId': vault_id, 'initialized': True, 'dryRun': True}

    vault_cfg = load_vault_secret_config(vaults_dir, vault_id)
    if vault_cfg.get('engine') != 'restic' or not isinstance(vault_cfg.get('repository'), str):
        raise ValueError('Invalid restic vault config')
    # Never auto-run migrate upgrade_repo_v2
    cmd = ['restic', '-r', vault_cfg['repository'], 'init']
    rc, _, stderr = run_monitored_command(cmd, build_restic_env(vault_cfg))
    if rc != 0:
        raise ValueError(f'restic init failed: {stderr.strip()[:200]}')
    return {'vaultId': vault_id, 'initialized': True}


def process_all_jobs():
    os.umask(0o077)
    jobs_dir = env_path('SERVER_OPS_JOBS_DIR', '/var/lib/server-ops-agent/jobs')
    results_dir = env_path('SERVER_OPS_RESULTS_DIR', '/var/lib/server-ops-agent/results')
    restore_root = env_path('SERVER_OPS_RESTORE_ROOT', '/var/lib/server-ops-agent/restores')
    vaults_dir = env_path('SERVER_OPS_VAULTS_DIR', '/etc/server-ops-agent/vaults.d')
    lock_file = env_path('SERVER_OPS_LOCK_FILE', '/run/server-ops-agent/job-runner.lock')
    min_free_bytes = int(os.environ.get('SERVER_OPS_MIN_FREE_BYTES', str(DEFAULT_MIN_FREE_BYTES)))
    dry_run = os.environ.get('SERVER_OPS_DRY_RUN', '0') == '1'
    expected_uid = resolve_expected_uid()
    read_gid = resolve_read_gid()

    jobs_dir.mkdir(parents=True, exist_ok=True)
    results_dir.mkdir(parents=True, exist_ok=True)
    lock_file.parent.mkdir(parents=True, exist_ok=True)

    processed = []
    with open(lock_file, 'a', encoding='utf-8') as lock_fh:
        fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        for job_path in sorted(jobs_dir.iterdir()):
            if not job_path.name.endswith('.json') or job_path.name.startswith('.'):
                continue

            stem = job_path.stem
            job_id = stem if JOB_ID_RE.fullmatch(stem) else None
            now_ts = int(time.time())
            try:
                payload = read_untrusted_job(job_path, expected_uid)
                job_id = payload['jobId']
                action = payload['action']
                kind = {
                    'restore': 'restore',
                    'snapshot.now': 'snapshot',
                    'vault.retry': 'vault-retry',
                    'restic.init': 'verify',
                }[action]
                created_at = int(payload.get('createdAt') or now_ts)

                write_receipt(
                    results_dir,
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
                    result = execute_restore(payload, vaults_dir, restore_root, min_free_bytes, dry_run)
                elif action == 'snapshot.now':
                    result = execute_snapshot_now(payload, vaults_dir, dry_run)
                elif action == 'vault.retry':
                    result = execute_vault_retry(payload, vaults_dir, dry_run)
                elif action == 'restic.init':
                    result = execute_restic_init(payload, vaults_dir, dry_run)
                else:
                    raise ValueError(f'Disallowed action: {action}')

                finished_ts = int(time.time())
                write_receipt(
                    results_dir,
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
                        results_dir,
                        job_id,
                        {
                            'jobId': job_id,
                            'kind': 'restore',
                            'state': 'failed',
                            'createdAt': now_ts,
                            'startedAt': now_ts,
                            'finishedAt': int(time.time()),
                            'error': err_msg,
                        },
                        read_gid,
                    )
                processed.append({'jobId': job_id or job_path.name, 'state': 'failed', 'error': err_msg})
            finally:
                # Always remove processed/rejected job entry from jobs/ queue (never follow symlinks)
                try:
                    os.unlink(job_path)
                except OSError:
                    pass

    return processed


if __name__ == '__main__':
    summary = process_all_jobs()
    sys.stdout.write(json.dumps({'processed': summary}, ensure_ascii=False) + '\n')
