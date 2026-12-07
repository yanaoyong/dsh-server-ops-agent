#!/usr/bin/python3 -I
"""Root-side sanitized container and supervisor probe exporter (B1 / F5).

Runs periodically as root via server-ops-container-probe.timer -> .service.
Reads /etc/server-ops-agent/profile.yaml, executes ONLY read-only allowlisted
`docker inspect`, `docker stats --no-stream`, and `supervisorctl status` calls,
and atomically writes a sanitized JSON snapshot to
`/var/lib/server-ops-agent-root/probes/containers.json` (0640 root:server-ops-read).

Security properties:
- Unprivileged `server-ops` daemon no longer belongs to the `docker` group.
- Never calls chmod/chown on any directory at runtime.
- Opens and verifies the output directory and its parent with O_DIRECTORY | O_NOFOLLOW
  and owner UID validation; writes temp file via dir_fd + O_NOFOLLOW + O_EXCL.
"""

import argparse
import datetime
import grp
import json
import os
import re
import secrets
import stat
import subprocess
import sys
import time
from pathlib import Path

SAFE_CONTAINER_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$')
SAFE_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$')
SAFE_ABS_PATH_RE = re.compile(r'^/[A-Za-z0-9._/@+-]*(?:/[A-Za-z0-9._/@+-]+)*$')
CONTROL_CHAR_RE = re.compile(r'[\x00-\x1f\x7f]')


def resolve_expected_dir_uid():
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


def open_verified_dir(dir_path: Path, expected_uid: int) -> int:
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
            raise ValueError(f'Parent directory {parent} is group/world writable: {oct(stat.S_IMODE(pst.st_mode))}')

        try:
            dir_fd = os.open(name, flags, dir_fd=parent_fd)
        except OSError as err:
            raise ValueError(f'Refusing to open directory {dir_path} (symlink or missing): {err.strerror or err}') from err
    finally:
        os.close(parent_fd)

    try:
        st = os.fstat(dir_fd)
        if not stat.S_ISDIR(st.st_mode):
            raise ValueError(f'Target path is not a directory: {dir_path}')
        if st.st_uid != expected_uid:
            raise ValueError(f'Directory {dir_path} uid {st.st_uid} != expected {expected_uid}')
        if expected_uid == 0 and (st.st_mode & 0o022) != 0:
            raise ValueError(f'Directory {dir_path} is group/world writable: {oct(stat.S_IMODE(st.st_mode))}')
        return dir_fd
    except Exception:
        os.close(dir_fd)
        raise


def atomic_write_json_dirfd(dir_fd: int, filename: str, data: dict, read_gid: int):
    if '/' in filename or filename in ('', '.', '..'):
        raise ValueError(f'Invalid filename: {filename}')
    body = (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    tmp_name = f'.tmp-probe-{os.getpid()}-{secrets.token_hex(6)}'
    open_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
    fd = os.open(tmp_name, open_flags, 0o640, dir_fd=dir_fd)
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
        os.replace(tmp_name, filename, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    except Exception:
        try:
            os.unlink(tmp_name, dir_fd=dir_fd)
        except OSError:
            pass
        raise


def strip_yaml_comment(line: str) -> str:
    quote = None
    i = 0
    while i < len(line):
        ch = line[i]
        if quote == "'":
            if ch == "'" and i + 1 < len(line) and line[i + 1] == "'":
                i += 2
                continue
            if ch == "'":
                quote = None
        elif quote == '"':
            if ch == '\\':
                i += 2
                continue
            if ch == '"':
                quote = None
        else:
            if ch in ("'", '"'):
                quote = ch
            elif ch == '#' and (i == 0 or line[i - 1] == ' '):
                return line[:i]
        i += 1
    return line


def parse_yaml_scalar(raw: str):
    raw = raw.strip()
    if raw == '':
        return None
    if raw.startswith('[') and raw.endswith(']'):
        inner = raw[1:-1].strip()
        if not inner:
            return []
        return [parse_yaml_scalar(part) for part in inner.split(',') if part.strip()]
    if (raw.startswith('"') and raw.endswith('"')) or (raw.startswith("'") and raw.endswith("'")):
        if raw.startswith("'"):
            return raw[1:-1].replace("''", "'")
        try:
            return json.loads(raw)
        except ValueError:
            return raw[1:-1]
    if raw == 'true':
        return True
    if raw == 'false':
        return False
    if raw in ('null', '~'):
        return None
    if re.fullmatch(r'-?(?:0|[1-9]\d*)(?:\.\d+)?', raw):
        return float(raw) if '.' in raw else int(raw)
    return raw


def parse_profile_sections(text: str) -> dict:
    """Zero-dependency parser for containers, supervisorChecks, and watchDirs sections of profile.yaml (or JSON)."""
    stripped = text.strip()
    if not stripped:
        return {'containers': [], 'supervisorChecks': [], 'watchDirs': []}
    if stripped.startswith('{'):
        data = json.loads(stripped)
        if not isinstance(data, dict):
            return {'containers': [], 'supervisorChecks': [], 'watchDirs': []}
        return {
            'containers': data.get('containers') if isinstance(data.get('containers'), list) else [],
            'supervisorChecks': data.get('supervisorChecks') if isinstance(data.get('supervisorChecks'), list) else [],
            'watchDirs': data.get('watchDirs') if isinstance(data.get('watchDirs'), list) else [],
        }

    result = {'containers': [], 'supervisorChecks': [], 'watchDirs': []}
    current_section = None
    current_item = None
    current_list_key = None

    for raw_line in text.splitlines():
        clean = strip_yaml_comment(raw_line)
        if not clean.strip():
            continue
        indent = len(clean) - len(clean.lstrip(' '))
        body = clean.strip()

        if indent == 0:
            current_item = None
            current_list_key = None
            key, sep, val = body.partition(':')
            if not sep:
                current_section = None
                continue
            key = key.strip()
            val = val.strip()
            if key in ('containers', 'supervisorChecks', 'watchDirs'):
                if val == '[]':
                    result[key] = []
                    current_section = None
                elif val == '':
                    current_section = key
                else:
                    parsed = parse_yaml_scalar(val)
                    result[key] = parsed if isinstance(parsed, list) else []
                    current_section = None
            else:
                current_section = None
            continue

        if current_section is None:
            continue

        if current_section == 'watchDirs':
            if body.startswith('- '):
                val = parse_yaml_scalar(body[2:].strip())
                if isinstance(val, str) and val:
                    result['watchDirs'].append(val)
            continue

        if body.startswith('- '):
            rest = body[2:].strip()
            if current_list_key and current_item is not None and indent >= 6:
                current_item[current_list_key].append(parse_yaml_scalar(rest))
                continue
            current_list_key = None
            item = {}
            result[current_section].append(item)
            current_item = item
            k, sep, v = rest.partition(':')
            if sep:
                k = k.strip()
                v = v.strip()
                if v == '':
                    item[k] = []
                    current_list_key = k
                else:
                    item[k] = parse_yaml_scalar(v)
            continue

        if current_item is not None:
            k, sep, v = body.partition(':')
            if sep:
                k = k.strip()
                v = v.strip()
                if v == '':
                    current_item[k] = []
                    current_list_key = k
                else:
                    current_list_key = None
                    current_item[k] = parse_yaml_scalar(v)

    return result


def load_profile_config(profile_path: Path) -> dict:
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(str(profile_path), flags)
    except OSError:
        return {'containers': [], 'supervisorChecks': [], 'watchDirs': []}
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 256 * 1024:
            return {'containers': [], 'supervisorChecks': [], 'watchDirs': []}
        with os.fdopen(fd, 'r', encoding='utf-8') as fh:
            return parse_profile_sections(fh.read())
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        return {'containers': [], 'supervisorChecks': [], 'watchDirs': []}


def run_cmd(args, timeout=8):
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
            env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'},
        )
        return proc.stdout if proc.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def parse_pct(raw: str):
    if not isinstance(raw, str):
        return None
    m = re.match(r'^\s*(\d+(?:\.\d+)?)\s*%?\s*$', raw)
    return round(float(m.group(1)), 2) if m else None


def collect_containers(configs, now_ts: int):
    valid_configs = []
    names = []
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        name = cfg.get('name')
        if isinstance(name, str) and SAFE_CONTAINER_RE.fullmatch(name):
            valid_configs.append(cfg)
            names.append(name)

    if not names:
        return []

    inspected = {}
    out = run_cmd(['docker', 'inspect', *names], timeout=8)
    if out:
        try:
            for item in json.loads(out):
                cname = str(item.get('Name', '')).lstrip('/')
                inspected[cname] = item
        except ValueError:
            pass

    stats_map = {}
    stats_out = run_cmd(
        ['docker', 'stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemPerc}}', *names],
        timeout=8,
    )
    if stats_out:
        for line in stats_out.splitlines():
            parts = line.split('\t')
            if len(parts) >= 3:
                cname = parts[0].strip().lstrip('/')
                stats_map[cname] = {
                    'cpuPct': parse_pct(parts[1]),
                    'memPct': parse_pct(parts[2]),
                }

    results = []
    for cfg in valid_configs:
        name = cfg['name']
        item = inspected.get(name)
        if not item:
            entry = {
                'name': name,
                'state': 'missing',
                'health': 'none',
                'restartCount': 0,
            }
            if isinstance(cfg.get('label'), str) and cfg['label']:
                entry['label'] = cfg['label'][:80]
            results.append(entry)
            continue

        st = item.get('State') or {}
        status = str(st.get('Status', 'unknown')).lower()
        if status not in ('running', 'restarting', 'exited', 'paused', 'dead'):
            status = 'unknown'
        health_raw = ((st.get('Health') or {}).get('Status') or 'none').lower()
        if health_raw not in ('healthy', 'unhealthy', 'starting', 'none'):
            health_raw = 'none'
        uptime_sec = None
        started_at = st.get('StartedAt')
        if status == 'running' and isinstance(started_at, str) and not started_at.startswith('0001-'):
            try:
                clean = started_at.rstrip('Z').split('.')[0]
                dt = datetime.datetime.strptime(clean, '%Y-%m-%dT%H:%M:%S').replace(tzinfo=datetime.timezone.utc)
                uptime_sec = max(0, int(now_ts - dt.timestamp()))
            except ValueError:
                pass

        entry = {
            'name': name,
            'image': str((item.get('Config') or {}).get('Image', ''))[:160],
            'state': status,
            'health': health_raw,
            'restartCount': int(item.get('RestartCount') or 0),
        }
        if isinstance(cfg.get('label'), str) and cfg['label']:
            entry['label'] = cfg['label'][:80]
        if uptime_sec is not None:
            entry['uptimeSec'] = uptime_sec
        st_metrics = stats_map.get(name)
        if st_metrics:
            if st_metrics.get('cpuPct') is not None:
                entry['cpuPct'] = st_metrics['cpuPct']
            if st_metrics.get('memPct') is not None:
                entry['memPct'] = st_metrics['memPct']
        results.append(entry)
    return results


def collect_supervisor_checks(configs, now_ts: int):
    results = []
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        sid = cfg.get('id')
        if not isinstance(sid, str) or not SAFE_ID_RE.fullmatch(sid):
            continue
        label = str(cfg.get('label') or sid)[:80]
        container = cfg.get('container')
        socket_path = cfg.get('socketPath')
        expected = [
            p for p in (cfg.get('expectedPrograms') or [])
            if isinstance(p, str) and SAFE_ID_RE.fullmatch(p)
        ]
        task_dir = cfg.get('taskDir')

        cmd = None
        if isinstance(container, str) and container:
            if not SAFE_CONTAINER_RE.fullmatch(container):
                continue
            cmd = ['docker', 'exec', container, 'supervisorctl', 'status']
        elif isinstance(socket_path, str) and socket_path:
            if not SAFE_ABS_PATH_RE.fullmatch(socket_path) or '..' in socket_path:
                continue
            cmd = ['supervisorctl', '-s', 'unix://' + socket_path, 'status']
        else:
            cmd = ['supervisorctl', 'status']

        out = run_cmd(cmd, timeout=8)
        running = []
        stopped = []
        detail = None
        if out is None:
            stopped = list(expected)
            detail = 'supervisorctl unavailable'
        else:
            status_map = {}
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 2:
                    status_map[parts[0]] = parts[1].upper()
            targets = expected if expected else sorted(status_map.keys())
            for prog in targets:
                if status_map.get(prog) == 'RUNNING':
                    running.append(prog)
                else:
                    stopped.append(prog)

        last_task_age = None
        if isinstance(task_dir, str) and SAFE_ABS_PATH_RE.fullmatch(task_dir) and '..' not in task_dir:
            if os.path.isdir(task_dir):
                newest = None
                try:
                    with os.scandir(task_dir) as it:
                        for idx, entry in enumerate(it):
                            if idx >= 500:
                                break
                            try:
                                mt = entry.stat(follow_symlinks=False).st_mtime
                                if newest is None or mt > newest:
                                    newest = mt
                            except OSError:
                                continue
                    if newest is not None:
                        last_task_age = max(0, int(now_ts - newest))
                except OSError:
                    pass

        item = {
            'id': sid,
            'label': label,
            'runningPrograms': running,
            'stoppedPrograms': stopped,
            'checkedAt': now_ts,
        }
        if last_task_age is not None:
            item['lastTaskAgeSec'] = last_task_age
        if detail:
            item['detail'] = detail
        results.append(item)
    return results


DIR_SIZES_REFRESH_SEC = 600
VIRTUAL_DIR_PREFIXES = frozenset((
    '/proc', '/sys', '/dev', '/run', '/snap', '/lost+found', '/tmp',
    '/Volumes', '/System', '/cores', '/net', '/home',
))
IGNORED_MOUNT_FS = frozenset((
    'proc', 'sysfs', 'tmpfs', 'devtmpfs', 'devpts', 'securityfs',
    'cgroup', 'cgroup2', 'pstore', 'efivarfs', 'bpf', 'autofs',
    'mqueue', 'hugetlbfs', 'debugfs', 'tracefs', 'fusectl', 'configfs',
    'ramfs', 'overlay', 'squashfs', 'nsfs', 'rpc_pipefs', 'binfmt_misc',
    'fuse.lxcfs', 'fuse.portal',
))


def should_refresh_dir_sizes(probes_fd: int, now_ts: int) -> bool:
    if os.environ.get('SERVER_OPS_FORCE_DIR_SIZES') == '1':
        return True
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open('dir-sizes.json', flags, dir_fd=probes_fd)
    except OSError:
        return True
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 1024 * 1024:
            os.close(fd)
            return True
        with os.fdopen(fd, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
        collected_at = data.get('collectedAt') if isinstance(data, dict) else None
        if isinstance(collected_at, (int, float)) and 0 <= now_ts - int(collected_at) < DIR_SIZES_REFRESH_SEC:
            return False
    except (OSError, ValueError):
        return True
    return True


def collect_root_directory_sizes(watch_dirs, now_ts: int):
    """Collect read-only byte totals for watchDirs and system directories as root (no filenames leaked)."""
    mount_devs = {}
    try:
        mount_devs['/'] = os.stat('/').st_dev
    except OSError:
        return None
    try:
        with open('/proc/mounts', 'r', encoding='utf-8') as fh:
            for line in fh:
                parts = line.split()
                if len(parts) < 3:
                    continue
                dev, mnt, fstype = parts[0], parts[1].replace('\\040', ' '), parts[2]
                if fstype in IGNORED_MOUNT_FS or not dev.startswith('/dev/'):
                    continue
                if mnt.startswith('/snap/') or mnt.startswith('/boot/efi'):
                    continue
                try:
                    mount_devs[mnt] = os.stat(mnt).st_dev
                except OSError:
                    continue
    except OSError:
        pass

    candidates = []
    seen = set()

    def add_candidate(dir_path: str, expected_dev=None):
        if not isinstance(dir_path, str):
            return
        norm = dir_path.rstrip('/') or '/'
        if (
            norm == '/'
            or norm in seen
            or norm in VIRTUAL_DIR_PREFIXES
            or '..' in norm
            or not SAFE_ABS_PATH_RE.fullmatch(norm)
        ):
            return
        try:
            st = os.lstat(norm)
        except OSError:
            return
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return
        if expected_dev is not None and st.st_dev != expected_dev:
            return
        seen.add(norm)
        candidates.append((norm, st.st_dev))

    root_dev = mount_devs.get('/')
    # 1. Explicit profile watchDirs (respecting actual st_dev)
    for wd in watch_dirs or []:
        if isinstance(wd, str) and wd.startswith('/'):
            add_candidate(wd)

    # 2. Root-partition directories (strictly same st_dev as '/')
    if root_dev is not None:
        for base in ('/var/lib', '/var/cache', '/var/log', '/root', '/opt', '/usr/local', '/etc'):
            add_candidate(base, root_dev)
        for parent in ('/var/lib', '/var/cache'):
            try:
                for name in sorted(os.listdir(parent))[:24]:
                    if name.startswith('.'):
                        continue
                    add_candidate(os.path.join(parent, name), root_dev)
            except OSError:
                pass

    # 3. Direct subdirectories of non-root mounts (strictly same st_dev as that mount)
    for mp, mdev in sorted(mount_devs.items()):
        if mp == '/':
            continue
        try:
            for name in sorted(os.listdir(mp))[:12]:
                if name.startswith('.') or name == 'lost+found':
                    continue
                add_candidate(os.path.join(mp, name), mdev)
        except OSError:
            continue

    results = []
    deadline = time.monotonic() + 16.0
    for dir_path, dev_id in candidates[:36]:
        if time.monotonic() >= deadline:
            break
        remaining = max(0.5, min(5.0, deadline - time.monotonic()))
        try:
            proc = subprocess.run(
                ['du', '-skx', dir_path],
                capture_output=True,
                text=True,
                timeout=remaining,
                stdin=subprocess.DEVNULL,
                env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'},
            )
            lines = (proc.stdout or '').strip().splitlines()
            if not lines:
                continue
            kb_val = int(lines[-1].split()[0])
            if kb_val < 0:
                continue
            results.append({
                'path': dir_path,
                'bytes': kb_val * 1024,
                'stDev': dev_id,
            })
        except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
            continue

    return {
        'schemaVersion': 1,
        'collectedAt': now_ts,
        'directories': results,
    }


def main():
    os.umask(0o027)
    parser = argparse.ArgumentParser(description='Export sanitized container & supervisor probes as root')
    parser.add_argument('--profile', default=os.environ.get('SERVER_OPS_PROFILE', '/etc/server-ops-agent/profile.yaml'))
    parser.add_argument('--probes-dir', default=os.environ.get('SERVER_OPS_PROBES_DIR', '/var/lib/server-ops-agent-root/probes'))
    args = parser.parse_args()

    profile_path = Path(args.profile)
    probes_dir = Path(args.probes_dir)
    expected_uid = resolve_expected_dir_uid()
    read_gid = resolve_read_gid()

    probes_fd = open_verified_dir(probes_dir, expected_uid)
    dir_count = None
    try:
        now_ts = int(time.time())
        profile = load_profile_config(profile_path)
        containers = collect_containers(profile.get('containers') or [], now_ts)
        supervisors = collect_supervisor_checks(profile.get('supervisorChecks') or [], now_ts)
        snapshot = {
            'schemaVersion': 1,
            'collectedAt': now_ts,
            'containers': containers,
            'supervisors': supervisors,
        }
        atomic_write_json_dirfd(probes_fd, 'containers.json', snapshot, read_gid)
        if should_refresh_dir_sizes(probes_fd, now_ts):
            dir_snap = collect_root_directory_sizes(profile.get('watchDirs') or [], now_ts)
            if dir_snap is not None:
                atomic_write_json_dirfd(probes_fd, 'dir-sizes.json', dir_snap, read_gid)
                dir_count = len(dir_snap['directories'])
    finally:
        os.close(probes_fd)

    out = {
        'collectedAt': now_ts,
        'containers': len(containers),
        'supervisors': len(supervisors),
    }
    if dir_count is not None:
        out['directories'] = dir_count
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
