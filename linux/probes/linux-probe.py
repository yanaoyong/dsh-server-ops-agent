#!/usr/bin/python3 -I
"""Profile-driven read-only Linux telemetry probe.

Reads validated profile JSON from stdin and emits structured JSON aggregates on stdout.
Zero raw log bodies leave the host. Zero hardcoded personal hosts, paths, or credentials.
"""

import collections
import queue
import threading
import grp
import hashlib
import json
import os
import re
import socket
import sqlite3
import ssl
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request

SQL_IDENT_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]{0,63}$')
SAFE_UNIT_RE = re.compile(r'^[a-zA-Z0-9_.@-]+$')
SAFE_HOST_RE = re.compile(r'^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$')

IGNORED_FS_TYPES = frozenset((
    'proc', 'sysfs', 'tmpfs', 'devtmpfs', 'devpts', 'securityfs',
    'cgroup', 'cgroup2', 'pstore', 'efivarfs', 'bpf', 'autofs',
    'mqueue', 'hugetlbfs', 'debugfs', 'tracefs', 'fusectl', 'configfs',
    'ramfs', 'overlay', 'squashfs', 'nsfs', 'rpc_pipefs', 'binfmt_misc',
    'fuse.lxcfs', 'fuse.portal',
))


def run_cmd(args, timeout=5):
    try:
        proc = subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            stdin=subprocess.DEVNULL,
        )
        return proc.stdout if proc.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def read_machine_identity():
    try:
        raw = open('/etc/machine-id', 'rb').read().strip()
        if re.fullmatch(rb'[0-9a-fA-F]{32}', raw) and raw != b'0' * 32:
            return hashlib.sha256(raw).hexdigest()
    except OSError:
        pass
    return None


def collect_uptime():
    try:
        text = open('/proc/uptime', 'r', encoding='utf-8').read().split()[0]
        return int(float(text))
    except (OSError, ValueError, IndexError):
        return 0


def collect_cpu():
    cores = os.cpu_count() or 1
    try:
        load1, load5, load15 = os.getloadavg()
    except OSError:
        load1 = load5 = load15 = 0.0
    return {
        'load1': round(load1, 2),
        'load5': round(load5, 2),
        'load15': round(load15, 2),
        'cores': cores,
    }


def collect_memory():
    total = avail = swap_total = swap_free = 0
    try:
        with open('/proc/meminfo', 'r', encoding='utf-8') as fh:
            for line in fh:
                key, _, rest = line.partition(':')
                parts = rest.strip().split()
                if not parts:
                    continue
                val_kb = int(parts[0])
                if key == 'MemTotal':
                    total = val_kb * 1024
                elif key == 'MemAvailable':
                    avail = val_kb * 1024
                elif key == 'SwapTotal':
                    swap_total = val_kb * 1024
                elif key == 'SwapFree':
                    swap_free = val_kb * 1024
    except (OSError, ValueError):
        pass

    used_pct = round(100.0 * max(0, total - avail) / max(1, total), 1) if total else 0.0
    avail_pct = round(100.0 * avail / max(1, total), 1) if total else 0.0
    out = {
        'totalBytes': total,
        'availableBytes': avail,
        'usedPct': used_pct,
        'availPct': avail_pct,
    }
    if swap_total > 0:
        out['swapUsedPct'] = round(100.0 * max(0, swap_total - swap_free) / swap_total, 1)
    return out


def collect_mounts(profile):
    by_device = {}
    discovered = {}
    configured_mounts = (profile.get('thresholds') or {}).get('mounts') or {}
    configured_set = {m for m in configured_mounts.keys() if isinstance(m, str) and m.startswith('/')}
    try:
        with open('/proc/mounts', 'r', encoding='utf-8') as fh:
            for line in fh:
                parts = line.split()
                if len(parts) < 3:
                    continue
                dev, mnt, fstype = parts[0], parts[1].replace('\\040', ' '), parts[2]
                if fstype in IGNORED_FS_TYPES:
                    continue
                if not dev.startswith('/dev/') and mnt != '/':
                    continue
                if mnt.startswith('/snap/') or mnt.startswith('/boot/efi'):
                    continue
                # Skip systemd namespace bind mounts (PrivateTmp / ReadWritePaths) unless explicitly configured
                if mnt not in configured_set and (
                    mnt in ('/tmp', '/var/tmp', '/var/lib/server-ops-agent', '/var/lib/server-ops-agent-root')
                    or 'systemd-private-' in mnt
                    or mnt.startswith('/run/systemd/')
                ):
                    continue
                if dev.startswith('/dev/'):
                    # Deduplicate systemd namespace bind mounts (PrivateTmp / ReadWritePaths)
                    # sharing the same block device by keeping the shortest primary mountpoint.
                    prev = by_device.get(dev)
                    if prev is None or len(mnt) < len(prev):
                        by_device[dev] = mnt
                else:
                    discovered.setdefault(mnt, dev)
    except OSError:
        discovered['/'] = ''

    for dev, mnt in by_device.items():
        discovered.setdefault(mnt, dev)

    for mnt in configured_set:
        discovered.setdefault(mnt, '')
    discovered.setdefault('/', '')

    mounts = []
    for mnt in sorted(discovered.keys()):
        try:
            st = os.statvfs(mnt)
            lst = os.stat(mnt)
        except OSError:
            continue
        frsize = st.f_frsize or st.f_bsize or 4096
        total_bytes = st.f_blocks * frsize
        avail_bytes = st.f_bavail * frsize
        used_bytes = max(0, (st.f_blocks - st.f_bfree) * frsize)
        non_root_total = max(1, used_bytes + avail_bytes)
        used_pct = round(100.0 * used_bytes / non_root_total, 1)
        inode_pct = round(100.0 * max(0, st.f_files - st.f_ffree) / max(1, st.f_files), 1) if st.f_files > 0 else 0.0
        entry = {
            'mount': mnt,
            'stDev': lst.st_dev,
            'totalBytes': total_bytes,
            'usedBytes': used_bytes,
            'availBytes': avail_bytes,
            'usedPct': used_pct,
            'inodePct': inode_pct,
        }
        if discovered[mnt]:
            entry['device'] = discovered[mnt]
        mounts.append(entry)
    return mounts


VIRTUAL_TOP_DIRS = frozenset((
    '/proc', '/sys', '/dev', '/run', '/snap', '/lost+found',
    '/Volumes', '/System', '/cores', '/net', '/home',
))


def read_dir_sizes_probe_snapshot(now_ts):
    """Read root-exported sanitized directory byte totals if fresh (avoids 0700 blind spots)."""
    snap_path = os.environ.get('SERVER_OPS_DIR_SIZES_PROBE_FILE')
    if not snap_path:
        probes_dir = os.environ.get('SERVER_OPS_PROBES_DIR', '/var/lib/server-ops-agent-root/probes')
        snap_path = os.path.join(probes_dir, 'dir-sizes.json')

    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(snap_path, flags)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 1024 * 1024:
            os.close(fd)
            return None
        mtime = int(st.st_mtime)
        with os.fdopen(fd, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None

    if not isinstance(data, dict):
        return None
    collected_at = data.get('collectedAt')
    dirs = data.get('directories')
    if not isinstance(collected_at, (int, float)) or not isinstance(dirs, list):
        return None
    if now_ts - mtime > 1800 or now_ts - int(collected_at) > 1800 or now_ts - int(collected_at) < -300:
        return None
    return dirs


def collect_directory_sizes(profile, mounts, now_ts=None):
    """Low-frequency, bounded-time, read-only directory size probe respecting mount st_dev boundaries."""
    if profile.get('_skipDirectorySizes') is True:
        return []

    mount_devs = {}
    for m in mounts:
        mp = m.get('mount')
        dev = m.get('stDev')
        if isinstance(mp, str) and isinstance(dev, int):
            mount_devs[mp] = dev

    known_devs = set(mount_devs.values())
    root_probe_dirs = read_dir_sizes_probe_snapshot(now_ts if now_ts is not None else int(time.time()))
    if root_probe_dirs:
        merged = []
        seen_paths = set()
        for item in root_probe_dirs:
            if not isinstance(item, dict):
                continue
            p = item.get('path')
            b = item.get('bytes')
            d = item.get('stDev')
            if (
                isinstance(p, str)
                and p.startswith('/')
                and p != '/'
                and p not in seen_paths
                and isinstance(b, int)
                and b >= 0
                and isinstance(d, int)
                and (not known_devs or d in known_devs)
            ):
                seen_paths.add(p)
                merged.append({'path': p, 'bytes': b, 'stDev': d})
        if merged:
            # Root probe runs with PrivateTmp=true, so supplement /tmp locally when on root mount.
            root_dev = mount_devs.get('/')
            if root_dev is not None and '/tmp' not in seen_paths:
                try:
                    st = os.lstat('/tmp')
                    if not stat.S_ISLNK(st.st_mode) and stat.S_ISDIR(st.st_mode) and st.st_dev == root_dev:
                        proc = subprocess.run(
                            ['du', '-skx', '/tmp'],
                            capture_output=True,
                            text=True,
                            timeout=0.5,
                            stdin=subprocess.DEVNULL,
                        )
                        lines = (proc.stdout or '').strip().splitlines()
                        if lines:
                            kb_val = int(lines[-1].split()[0])
                            if kb_val >= 0:
                                merged.append({'path': '/tmp', 'bytes': kb_val * 1024, 'stDev': root_dev})
                except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
                    pass
            return merged

    candidates = []
    seen = set()

    def add_candidate(dir_path, expected_dev=None):
        norm = dir_path.rstrip('/') or '/'
        if norm == '/' or norm in seen or norm in VIRTUAL_TOP_DIRS:
            return
        try:
            st = os.lstat(norm)
        except OSError:
            return
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            return
        if not os.access(norm, os.R_OK | os.X_OK):
            return
        if expected_dev is not None and st.st_dev != expected_dev:
            return
        seen.add(norm)
        candidates.append((norm, st.st_dev))

    # 1. Explicit profile watchDirs (if configured)
    for wd in profile.get('watchDirs') or []:
        if isinstance(wd, str) and wd.startswith('/'):
            add_candidate(wd)

    # 2. Well-known root-partition directories (strictly same st_dev as '/')
    root_dev = mount_devs.get('/')
    if root_dev is not None:
        for base in ('/var/log', '/var/lib', '/var/cache', '/opt', '/tmp', '/etc', '/usr/local'):
            add_candidate(base, root_dev)
            if base == '/var/lib':
                try:
                    for name in sorted(os.listdir(base))[:12]:
                        if name.startswith('.'):
                            continue
                        add_candidate(os.path.join(base, name), root_dev)
                except OSError:
                    pass

    # 3. Direct readable subdirectories of non-root mounts (strictly same st_dev as that mount)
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
    deadline = time.monotonic() + 2.5
    for dir_path, dev_id in candidates[:24]:
        if time.monotonic() >= deadline:
            break
        remaining = max(0.2, min(0.8, deadline - time.monotonic()))
        try:
            proc = subprocess.run(
                ['du', '-skx', dir_path],
                capture_output=True,
                text=True,
                timeout=remaining,
                stdin=subprocess.DEVNULL,
            )
            # du may return exit code 1 when some nested subdirs are unreadable by server-ops,
            # while still printing the readable byte total on stdout.
            line = (proc.stdout or '').strip().splitlines()
            if not line:
                continue
            kb_token = line[-1].split()[0]
            kb_val = int(kb_token)
            if kb_val < 0:
                continue
            results.append({
                'path': dir_path,
                'bytes': kb_val * 1024,
                'stDev': dev_id,
            })
        except (OSError, ValueError, IndexError, subprocess.TimeoutExpired):
            continue

    return results


def has_journal_visibility():
    if os.geteuid() == 0:
        return True
    try:
        names = {grp.getgrgid(g).gr_name for g in os.getgroups()}
        return bool(names.intersection({'adm', 'systemd-journal'}))
    except (OSError, KeyError):
        return False


def collect_oom(visible):
    out = run_cmd(['journalctl', '--quiet', '--no-pager', '-k', '--since=-5min', '-n', '1500', '-o', 'cat'])
    if out is None:
        return {'observations': 0, 'windowSeconds': 300, 'visible': False}
    count = len(re.findall(r'Out of memory: Killed process|oom-kill:', out, re.I))
    return {'observations': count, 'windowSeconds': 300, 'visible': visible}


def collect_failed_units():
    out = run_cmd(['systemctl', 'list-units', '--failed', '--no-legend', '--no-pager', '--plain'])
    if not out:
        return []
    units = []
    for line in out.splitlines()[:24]:
        parts = line.split(None, 4)
        if len(parts) < 4:
            continue
        unit_name = parts[0]
        if not SAFE_UNIT_RE.fullmatch(unit_name):
            continue
        units.append({
            'unit': unit_name,
            'loadState': parts[1],
            'activeState': parts[2],
            'subState': parts[3],
            'description': parts[4].strip() if len(parts) > 4 else '',
        })
    return units


def collect_ssh(now_ts, visible):
    end = (now_ts // 60) * 60
    start = end - 300
    out = run_cmd([
        'journalctl', '-q', '--no-pager', '-u', 'ssh.service', '-u', 'sshd.service',
        '--since', '@' + str(start), '--until', '@' + str(end),
        '-n', '2001', '-o', 'json', '--output-fields=MESSAGE',
    ])
    minutes = collections.Counter()
    total = 0
    complete = False
    if out is not None:
        lines = out.splitlines()
        complete = visible and len(lines) <= 2000
        pattern = re.compile(
            r'^Failed (?:password|publickey|keyboard-interactive(?:/pam)?|none) for .+ from ([0-9a-fA-F:.]+) port [0-9]+\b'
        )
        for line in lines[:2000]:
            try:
                row = json.loads(line)
                ts = int(row['__REALTIME_TIMESTAMP']) // 1000000
                msg = row.get('MESSAGE', '')
            except (ValueError, KeyError, TypeError):
                continue
            if start <= ts < end and isinstance(msg, str) and pattern.match(msg):
                bucket = (ts // 60) * 60
                minutes[bucket] += 1
                total += 1

    fail2ban_banned = None
    f2b = run_cmd(['fail2ban-client', 'status', 'sshd'])
    if f2b:
        m = re.search(r'Currently banned:\s*(\d+)', f2b)
        if m:
            fail2ban_banned = int(m.group(1))

    minute_list = [[m, minutes[m]] for m in range(start, end, 60)]
    return {
        'failures5m': total,
        'windowComplete': complete,
        'minuteFailures': minute_list,
        'fail2banBanned': fail2ban_banned,
    }


def read_container_probe_snapshot(profile, now_ts):
    """Read root-exported sanitized container/supervisor snapshot (never invokes container runtime directly)."""
    snap_path = os.environ.get('SERVER_OPS_CONTAINER_PROBE_FILE')
    if not snap_path:
        probes_dir = os.environ.get('SERVER_OPS_PROBES_DIR', '/var/lib/server-ops-agent-root/probes')
        snap_path = os.path.join(probes_dir, 'containers.json')

    max_age_sec = max(180, int(profile.get('sampleIntervalSec') or 60) * 3)
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(snap_path, flags)
    except OSError:
        return None, True

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > 1024 * 1024:
            os.close(fd)
            return None, True
        mtime = int(st.st_mtime)
        with os.fdopen(fd, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None, True

    if not isinstance(data, dict):
        return None, True
    collected_at = data.get('collectedAt')
    if not isinstance(collected_at, (int, float)):
        return None, True

    mtime_age = now_ts - mtime
    payload_age = now_ts - int(collected_at)
    stale = mtime_age > max_age_sec or payload_age > max_age_sec or payload_age < -300
    return data, stale


def collect_containers(profile, probe_snap, snap_stale):
    configs = profile.get('containers') or []
    if not configs:
        return []

    by_name = {}
    if isinstance(probe_snap, dict) and not snap_stale:
        for item in probe_snap.get('containers') or []:
            if isinstance(item, dict) and isinstance(item.get('name'), str):
                by_name[item['name']] = item

    results = []
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        name = cfg.get('name')
        if not isinstance(name, str):
            continue
        if snap_stale or probe_snap is None:
            entry = {
                'name': name,
                'state': 'unknown',
                'health': 'none',
                'restartCount': 0,
                'stale': True,
            }
            if cfg.get('label'):
                entry['label'] = cfg['label']
            results.append(entry)
            continue

        item = by_name.get(name)
        if not item:
            entry = {
                'name': name,
                'state': 'missing',
                'health': 'none',
                'restartCount': 0,
            }
            if cfg.get('label'):
                entry['label'] = cfg['label']
            results.append(entry)
            continue

        status = str(item.get('state', 'unknown')).lower()
        if status not in ('running', 'restarting', 'exited', 'paused', 'dead', 'missing', 'unknown'):
            status = 'unknown'
        health_raw = str(item.get('health', 'none')).lower()
        if health_raw not in ('healthy', 'unhealthy', 'starting', 'none'):
            health_raw = 'none'
        entry = {
            'name': name,
            'image': str(item.get('image') or ''),
            'state': status,
            'health': health_raw,
            'restartCount': int(item.get('restartCount') or 0),
        }
        if cfg.get('label') or item.get('label'):
            entry['label'] = cfg.get('label') or item.get('label')
        if isinstance(item.get('uptimeSec'), (int, float)):
            entry['uptimeSec'] = max(0, int(item['uptimeSec']))
        results.append(entry)
    return results


def _probe_single_http(cfg, now_ts):
    pid = cfg.get('id')
    url = cfg.get('url')
    timeout_sec = max(0.2, min(15.0, float(cfg.get('timeoutMs', 5000)) / 1000.0))
    started = time.monotonic()
    status_code = None
    error_text = None
    try:
        req = urllib.request.Request(url, method='GET', headers={'User-Agent': 'server-ops-agent/0.4'})
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            status_code = int(resp.status)
    except urllib.error.HTTPError as err:
        status_code = int(err.code)
    except Exception as err:
        error_text = str(err)[:160]
    latency_ms = int((time.monotonic() - started) * 1000)
    item = {
        'id': pid,
        'url': url,
        'statusCode': status_code,
        'latencyMs': latency_ms,
        'checkedAt': now_ts,
    }
    if cfg.get('label'):
        item['label'] = cfg['label']
    if error_text:
        item['error'] = error_text
    return item


def _bounded_probe_results(items, probe, max_workers, budget):
    """Return completed (value, error) pairs by index within one shared deadline."""
    jobs = queue.Queue()
    completed = queue.Queue()
    for index, item in enumerate(items):
        jobs.put((index, item))
    deadline = time.monotonic() + budget

    def worker():
        while time.monotonic() < deadline:
            try:
                index, item = jobs.get_nowait()
            except queue.Empty:
                return
            try:
                completed.put((index, probe(item), None))
            except Exception as err:
                completed.put((index, None, str(err)[:160]))

    for _ in range(min(max_workers, len(items))):
        threading.Thread(target=worker, daemon=True).start()

    results = {}
    while len(results) < len(items):
        try:
            index, value, error = completed.get(timeout=max(0, deadline - time.monotonic()))
        except queue.Empty:
            break
        results[index] = (value, error)
    return results


def collect_http_probes(profile, now_ts):
    raw_configs = profile.get('httpProbes') or []
    configs = [
        cfg for cfg in raw_configs
        if isinstance(cfg, dict) and isinstance(cfg.get('id'), str) and isinstance(cfg.get('url'), str)
    ]
    if not configs:
        return []
    completed = _bounded_probe_results(configs, lambda cfg: _probe_single_http(cfg, now_ts), 6, 15.0)
    results = []
    for index, cfg in enumerate(configs):
        result, error = completed.get(index, (None, 'http probe budget exceeded'))
        if error is None:
            results.append(result)
        else:
            item = {'id': cfg['id'], 'url': cfg['url'], 'statusCode': None, 'latencyMs': None,
                    'checkedAt': now_ts, 'error': error}
            if cfg.get('label'):
                item['label'] = cfg['label']
            results.append(item)
    return results


def parse_caddyfile_hosts(caddyfile_path):
    hosts = []
    seen = set()
    try:
        with open(caddyfile_path, 'r', encoding='utf-8') as fh:
            for raw_line in fh:
                line = raw_line.split('#', 1)[0].strip()
                if not line or line.startswith(('{', '}', '@', 'import', 'tls', 'reverse_proxy', 'handle', 'root', 'file_server', 'log', 'encode', 'header')):
                    continue
                if raw_line[:1].isspace():
                    continue
                head = line.rstrip('{').strip()
                for token in head.split(','):
                    host = token.strip()
                    if host.startswith('https://'):
                        host = host[len('https://'):]
                    elif host.startswith('http://') or host.startswith(':'):
                        continue
                    host = host.split('/', 1)[0].split(':', 1)[0].lower()
                    if host in ('localhost', '') or not SAFE_HOST_RE.fullmatch(host):
                        continue
                    if host not in seen:
                        seen.add(host)
                        hosts.append(host)
    except OSError:
        return []
    return hosts[:20]


TLS_CACHE_TTL_SEC = 21600  # 6 hours
TLS_CACHE_NEAR_EXPIRY_TTL_SEC = 3600  # 1 hour when any cert <= 14 days left


def _tls_cache_path():
    cache_dir = os.environ.get('SERVER_OPS_CACHE_DIR', '/tmp')
    return os.path.join(cache_dir, f'server-ops-tls-cache-{os.geteuid()}.json')


def _read_tls_cache(expected_hosts, now_ts):
    cache_path = _tls_cache_path()
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(cache_path, flags)
    except OSError:
        return None, {}
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_size > 262144:
            os.close(fd)
            return None, {}
        with os.fdopen(fd, 'r', encoding='utf-8') as fh:
            data = json.load(fh)
    except (OSError, ValueError):
        return None, {}

    if not isinstance(data, dict):
        return None, {}
    cached_certs = data.get('certs')
    if not isinstance(cached_certs, list):
        return None, {}

    by_host = {}
    for c in cached_certs:
        if isinstance(c, dict) and isinstance(c.get('host'), str) and isinstance(c.get('expiresAt'), (int, float)):
            exp_ts = int(c['expiresAt'])
            by_host[c['host']] = {
                'host': c['host'],
                'port': int(c.get('port', 443)),
                'expiresAt': exp_ts,
                'daysLeft': max(0, (exp_ts - now_ts) // 86400),
                **({'issuer': str(c['issuer'])} if c.get('issuer') else {}),
            }

    cached_at = data.get('cachedAt')
    cached_hosts = data.get('hosts')
    if (
        isinstance(cached_at, (int, float))
        and isinstance(cached_hosts, list)
        and cached_hosts == expected_hosts
        and len(by_host) == len(expected_hosts)
    ):
        age = now_ts - int(cached_at)
        min_days = min((c['daysLeft'] for c in by_host.values()), default=999)
        ttl = TLS_CACHE_NEAR_EXPIRY_TTL_SEC if min_days <= 14 else TLS_CACHE_TTL_SEC
        if 0 <= age < ttl:
            return [by_host[h] for h in expected_hosts if h in by_host], by_host
    return None, by_host


def _write_tls_cache(hosts, certs, now_ts):
    cache_path = _tls_cache_path()
    tmp_path = f'{cache_path}.tmp.{os.getpid()}'
    payload = json.dumps({'cachedAt': now_ts, 'hosts': hosts, 'certs': certs}, ensure_ascii=False)
    flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, 'O_NOFOLLOW', 0)
    try:
        fd = os.open(tmp_path, flags, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            fh.write(payload)
        os.replace(tmp_path, cache_path)
    except OSError:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def _probe_single_tls_cert(host, ctx, now_ts):
    try:
        with socket.create_connection((host, 443), timeout=3.0) as sock:
            with ctx.wrap_socket(sock, server_hostname=host) as tls_sock:
                cert = tls_sock.getpeercert()
        not_after = cert.get('notAfter')
        if not not_after:
            return None
        exp_ts = int(ssl.cert_time_to_seconds(not_after))
        days_left = max(0, (exp_ts - now_ts) // 86400)
        issuer_parts = dict(x[0] for x in cert.get('issuer', ()) if x)
        issuer = issuer_parts.get('organizationName') or issuer_parts.get('commonName') or ''
        return {
            'host': host,
            'port': 443,
            'expiresAt': exp_ts,
            'daysLeft': int(days_left),
            **({'issuer': issuer} if issuer else {}),
        }
    except Exception:
        return None


def collect_tls_certs(profile, now_ts):
    caddy_path = profile.get('caddyfilePath')
    if not isinstance(caddy_path, str) or not caddy_path:
        return []
    hosts = parse_caddyfile_hosts(caddy_path)
    if not hosts:
        return []

    cached_hit, prev_by_host = _read_tls_cache(hosts, now_ts)
    if cached_hit is not None:
        return cached_hit

    ctx = ssl.create_default_context()
    completed = _bounded_probe_results(hosts, lambda host: _probe_single_tls_cert(host, ctx, now_ts), 8, 6.0)
    fresh_by_host = {hosts[i]: cert for i, (cert, _) in completed.items() if cert is not None}

    certs = []
    for host in hosts:
        if host in fresh_by_host:
            certs.append(fresh_by_host[host])
        elif host in prev_by_host:
            certs.append(prev_by_host[host])

    if certs:
        _write_tls_cache(hosts, certs, now_ts)
    return certs


def collect_external_sample_dbs(profile, now_ts):
    configs = profile.get('externalSampleDbs') or []
    results = []
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        eid = cfg.get('id')
        label = cfg.get('label', eid)
        db_path = cfg.get('dbPath')
        table = cfg.get('table')
        ts_col = cfg.get('tsColumn')
        sig_col = cfg.get('signalColumn')
        st_col = cfg.get('stateColumn')
        val_col = cfg.get('valueColumn')
        stale_after = int(cfg.get('staleAfterSec', 600))

        idents = [table, ts_col] + [x for x in (sig_col, st_col, val_col) if x]
        if not isinstance(db_path, str) or not all(isinstance(x, str) and SQL_IDENT_RE.fullmatch(x) for x in idents):
            continue
        if (not sig_col or not st_col) and not val_col:
            continue
        if not os.path.isfile(db_path):
            results.append({
                'id': eid,
                'label': label,
                'signal': eid,
                'observedAt': None,
                'stale': True,
                'state': 'unknown',
                'summary': 'External sample DB not found',
            })
            continue
        try:
            uri = 'file:' + db_path + '?mode=ro'
            with sqlite3.connect(uri, uri=True, timeout=2.0) as conn:
                if sig_col and st_col:
                    select_cols = f'"{ts_col}", "{sig_col}", "{st_col}"' + (f', "{val_col}"' if val_col else '')
                    sql = f'SELECT {select_cols} FROM "{table}" ORDER BY "{ts_col}" DESC LIMIT 1'
                    row = conn.execute(sql).fetchone()
                else:
                    sql = f'SELECT "{ts_col}", "{val_col}" FROM "{table}" ORDER BY "{ts_col}" DESC LIMIT 1'
                    row = conn.execute(sql).fetchone()
            if not row:
                results.append({
                    'id': eid,
                    'label': label,
                    'signal': eid,
                    'observedAt': None,
                    'stale': True,
                    'state': 'unknown',
                    'summary': 'No samples in external DB',
                })
                continue
            obs_ts = int(row[0]) if row[0] is not None else None
            stale = obs_ts is None or (now_ts - obs_ts) > stale_after
            facts = {}
            if sig_col and st_col:
                signal = str(row[1])
                raw_state = str(row[2]).lower()
                state = raw_state if raw_state in ('ok', 'warn', 'bad', 'unknown') else 'unknown'
                if val_col and len(row) > 3 and row[3] is not None:
                    try:
                        parsed = json.loads(row[3]) if isinstance(row[3], str) else row[3]
                        facts = parsed if isinstance(parsed, dict) else {'value': parsed}
                    except ValueError:
                        facts = {'value': str(row[3])[:200]}
                summary = f'{signal}: {state}'
            else:
                signal = str(eid)
                raw_val = row[1]
                if raw_val is not None:
                    try:
                        parsed = json.loads(raw_val) if isinstance(raw_val, str) else raw_val
                        facts = parsed if isinstance(parsed, dict) else {'value': parsed}
                    except ValueError:
                        facts = {'value': str(raw_val)[:200]}
                raw_state = str(facts.get('state', 'ok')).lower() if isinstance(facts, dict) else 'ok'
                state = raw_state if raw_state in ('ok', 'warn', 'bad', 'unknown') else 'ok'
                pairs = [f'{k}={v}' for k, v in list(facts.items())[:6]]
                summary = ', '.join(pairs) if pairs else f'{signal}: {state}'
                if isinstance(facts.get('summary'), str):
                    summary = facts['summary'][:200]
            results.append({
                'id': eid,
                'label': label,
                'signal': signal,
                'observedAt': obs_ts,
                'stale': stale,
                'state': state,
                'summary': summary,
                'facts': facts,
            })
        except sqlite3.Error as err:
            results.append({
                'id': eid,
                'label': label,
                'signal': eid,
                'observedAt': None,
                'stale': True,
                'state': 'unknown',
                'summary': f'External DB error: {str(err)[:120]}',
            })
    return results


def collect_supervisor_checks(profile, now_ts, probe_snap, snap_stale):
    configs = profile.get('supervisorChecks') or []
    if not configs:
        return []

    by_id = {}
    if isinstance(probe_snap, dict) and not snap_stale:
        for item in probe_snap.get('supervisors') or []:
            if isinstance(item, dict) and isinstance(item.get('id'), str):
                by_id[item['id']] = item

    results = []
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        sid = cfg.get('id')
        if not isinstance(sid, str):
            continue
        label = cfg.get('label', sid)
        if snap_stale or probe_snap is None:
            results.append({
                'id': sid,
                'label': label,
                'runningPrograms': [],
                'stoppedPrograms': [],
                'checkedAt': now_ts,
                'stale': True,
                'detail': 'container probe snapshot stale or unavailable',
            })
            continue

        item = by_id.get(sid)
        if not item:
            results.append({
                'id': sid,
                'label': label,
                'runningPrograms': [],
                'stoppedPrograms': [],
                'checkedAt': now_ts,
                'stale': True,
                'detail': 'supervisor check missing from probe snapshot',
            })
            continue

        entry = {
            'id': sid,
            'label': label,
            'runningPrograms': [str(p) for p in (item.get('runningPrograms') or [])],
            'stoppedPrograms': [str(p) for p in (item.get('stoppedPrograms') or [])],
            'checkedAt': int(item.get('checkedAt') or now_ts),
        }
        if item.get('lastTaskAgeSec') is not None:
            entry['lastTaskAgeSec'] = int(item['lastTaskAgeSec'])
        if item.get('detail'):
            entry['detail'] = str(item['detail'])
        results.append(entry)
    return results


def main():
    raw_in = sys.stdin.read().strip()
    try:
        profile = json.loads(raw_in) if raw_in else {}
        if not isinstance(profile, dict):
            profile = {}
    except ValueError:
        profile = {}

    now_ts = int(time.time())
    visible = has_journal_visibility()
    durations = {}

    def timed(name, fn):
        t0 = time.monotonic()
        res = fn()
        durations[name] = int((time.monotonic() - t0) * 1000)
        return res

    probe_snap, snap_stale = timed('containerSnapshot', lambda: read_container_probe_snapshot(profile, now_ts))
    mounts = timed('mounts', lambda: collect_mounts(profile))

    payload = {
        'identity': read_machine_identity(),
        'hostname': socket.gethostname(),
        'uptimeSec': collect_uptime(),
        'collectedAt': now_ts,
        'cpu': collect_cpu(),
        'memory': collect_memory(),
        'oom': timed('oom', lambda: collect_oom(visible)),
        'mounts': mounts,
        'failedUnits': timed('failedUnits', collect_failed_units),
        'ssh': timed('ssh', lambda: collect_ssh(now_ts, visible)),
        'certs': timed('tlsCerts', lambda: collect_tls_certs(profile, now_ts)),
        'containers': collect_containers(profile, probe_snap, snap_stale),
        'httpProbes': timed('httpProbes', lambda: collect_http_probes(profile, now_ts)),
        'supervisors': collect_supervisor_checks(profile, now_ts, probe_snap, snap_stale),
        'externalProbes': timed('externalProbes', lambda: collect_external_sample_dbs(profile, now_ts)),
        'directorySizes': timed('directorySizes', lambda: collect_directory_sizes(profile, mounts, now_ts)),
        'sectionDurationsMs': durations,
    }
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
