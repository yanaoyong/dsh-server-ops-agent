#!/usr/bin/python3 -I
"""Profile-driven read-only Linux telemetry probe.

Reads validated profile JSON from stdin and emits structured JSON aggregates on stdout.
Zero raw log bodies leave the host. Zero hardcoded personal hosts, paths, or credentials.
"""

import collections
import datetime
import grp
import hashlib
import json
import os
import re
import socket
import sqlite3
import ssl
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

    configured_mounts = (profile.get('thresholds') or {}).get('mounts') or {}
    for mnt in configured_mounts.keys():
        if isinstance(mnt, str) and mnt.startswith('/'):
            discovered.setdefault(mnt, '')
    discovered.setdefault('/', '')

    mounts = []
    for mnt in sorted(discovered.keys()):
        try:
            st = os.statvfs(mnt)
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


def collect_containers(profile, now_ts):
    configs = profile.get('containers') or []
    if not configs:
        return []
    names = [c['name'] for c in configs if isinstance(c, dict) and isinstance(c.get('name'), str)]
    if not names:
        return []
    out = run_cmd(['docker', 'inspect', *names], timeout=8)
    inspected = {}
    if out:
        try:
            for item in json.loads(out):
                cname = str(item.get('Name', '')).lstrip('/')
                inspected[cname] = item
        except ValueError:
            pass

    results = []
    for cfg in configs:
        name = cfg.get('name')
        if not isinstance(name, str):
            continue
        item = inspected.get(name)
        if not item:
            results.append({
                'name': name,
                **({'label': cfg['label']} if cfg.get('label') else {}),
                'state': 'missing',
                'health': 'none',
                'restartCount': 0,
            })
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
            'image': (item.get('Config') or {}).get('Image', ''),
            'state': status,
            'health': health_raw,
            'restartCount': int(item.get('RestartCount') or 0),
        }
        if cfg.get('label'):
            entry['label'] = cfg['label']
        if uptime_sec is not None:
            entry['uptimeSec'] = uptime_sec
        results.append(entry)
    return results


def collect_http_probes(profile, now_ts):
    configs = profile.get('httpProbes') or []
    results = []
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        pid = cfg.get('id')
        url = cfg.get('url')
        if not isinstance(pid, str) or not isinstance(url, str):
            continue
        timeout_sec = max(0.2, min(30.0, float(cfg.get('timeoutMs', 5000)) / 1000.0))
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


def collect_tls_certs(profile, now_ts):
    caddy_path = profile.get('caddyfilePath')
    if not isinstance(caddy_path, str) or not caddy_path:
        return []
    hosts = parse_caddyfile_hosts(caddy_path)
    certs = []
    ctx = ssl.create_default_context()
    for host in hosts:
        try:
            with socket.create_connection((host, 443), timeout=3.0) as sock:
                with ctx.wrap_socket(sock, server_hostname=host) as tls_sock:
                    cert = tls_sock.getpeercert()
            not_after = cert.get('notAfter')
            if not not_after:
                continue
            exp_ts = int(ssl.cert_time_to_seconds(not_after))
            days_left = max(0, (exp_ts - now_ts) // 86400)
            issuer_parts = dict(x[0] for x in cert.get('issuer', ()) if x)
            issuer = issuer_parts.get('organizationName') or issuer_parts.get('commonName') or ''
            certs.append({
                'host': host,
                'port': 443,
                'expiresAt': exp_ts,
                'daysLeft': int(days_left),
                **({'issuer': issuer} if issuer else {}),
            })
        except Exception:
            continue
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


def collect_supervisor_checks(profile, now_ts):
    configs = profile.get('supervisorChecks') or []
    results = []
    for cfg in configs:
        if not isinstance(cfg, dict):
            continue
        sid = cfg.get('id')
        label = cfg.get('label', sid)
        container = cfg.get('container')
        socket_path = cfg.get('socketPath')
        expected = [p for p in (cfg.get('expectedPrograms') or []) if isinstance(p, str)]
        task_dir = cfg.get('taskDir')

        if container:
            cmd = ['docker', 'exec', container, 'supervisorctl', 'status']
        elif socket_path:
            cmd = ['supervisorctl', '-s', 'unix://' + socket_path, 'status']
        else:
            cmd = ['supervisorctl', 'status']

        out = run_cmd(cmd, timeout=5)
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
        if isinstance(task_dir, str) and os.path.isdir(task_dir):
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

    payload = {
        'identity': read_machine_identity(),
        'hostname': socket.gethostname(),
        'uptimeSec': collect_uptime(),
        'collectedAt': now_ts,
        'cpu': collect_cpu(),
        'memory': collect_memory(),
        'oom': collect_oom(visible),
        'mounts': collect_mounts(profile),
        'failedUnits': collect_failed_units(),
        'ssh': collect_ssh(now_ts, visible),
        'certs': collect_tls_certs(profile, now_ts),
        'containers': collect_containers(profile, now_ts),
        'httpProbes': collect_http_probes(profile, now_ts),
        'supervisors': collect_supervisor_checks(profile, now_ts),
        'externalProbes': collect_external_sample_dbs(profile, now_ts),
    }
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
