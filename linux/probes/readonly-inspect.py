#!/usr/bin/python3 -I
"""Sanitized, allowlisted read-only Linux inspection probe (V3 Phase 1).

Supports four read-only RPC actions via stdin/stdout JSON:
  - logs.tail       : Bounded allowlisted journald / file logs (<= 300 lines, <= 32 KiB)
  - runtime.inspect : Top CPU/MEM processes (no /proc/*/environ), listening ports, unit states
  - config.read     : Allowlisted config file reader (<= 64 KiB)
  - restore.diff    : Sanitized unified diff between isolated restored file and live target (<= 64 KiB)

Security & Honesty Invariants (INV-redact / INV-honesty):
  - Rejects high-risk paths (/etc/shadow, ~/.ssh, vaults.d, llm.d, notifiers.d, /proc/*/environ, *.pem, *.key, etc.)
  - Uses O_NOFOLLOW on final component and realpath boundary check against allowlisted roots
  - Redacts Bearer/Basic auth, API keys, passwords, secrets, AWS keys, URL credentials, private key blocks, and Webhook URLs
  - NEVER silently truncates: always emits `truncated`, `omittedLines`, `totalBytes`, `returnedBytes`, `redactedCount`
  - NEVER fabricates empty data when unavailable: emits `unavailable: true, reason: "..."`
"""

import difflib
from typing import Optional
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
from pathlib import Path

MAX_LOG_LINES = 300
MAX_LOG_BYTES = 32 * 1024
MAX_CONFIG_BYTES = 64 * 1024
MAX_READ_SCAN_BYTES = 2 * 1024 * 1024  # Bound disk read to 2 MiB

UNIT_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$')
CONTAINER_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$')
JOB_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{3,63}$')
CONTROL_CHAR_RE = re.compile(r'[\x00-\x1f\x7f]')

DEFAULT_CONFIG_ALLOW_ROOTS = (
    '/etc/nginx',
    '/etc/caddy',
    '/etc/systemd/system',
    '/etc/supervisor',
    '/etc/haproxy',
    '/etc/apache2',
    '/etc/redis',
    '/etc/postgresql',
    '/etc/mysql',
    '/etc/server-ops-agent/profile.yaml',
    '/etc/server-ops-agent/rules.yaml',
)

DEFAULT_LOG_ALLOW_ROOTS = (
    '/var/log/nginx',
    '/var/log/caddy',
    '/var/log/supervisor',
    '/var/log/apache2',
    '/var/log/haproxy',
    '/var/log/redis',
    '/var/log/postgresql',
    '/var/log/mysql',
    '/var/log/syslog',
    '/var/log/messages',
)

FORBIDDEN_EXACT_PATHS = frozenset((
    '/etc/shadow',
    '/etc/gshadow',
    '/etc/sudoers',
    '/etc/master.passwd',
))

FORBIDDEN_PATH_PREFIXES = (
    '/etc/sudoers.d',
    '/etc/server-ops-agent/vaults.d',
    '/etc/server-ops-agent/llm.d',
    '/etc/server-ops-agent/notifiers.d',
    '/etc/ssh',
    '/proc',
    '/sys',
    '/dev',
    '/root/.ssh',
)

FORBIDDEN_PATH_SEGMENTS = frozenset((
    '.ssh',
    'vaults.d',
    'llm.d',
    'notifiers.d',
    '.gnupg',
    '.aws',
))

FORBIDDEN_FILENAMES = frozenset((
    'shadow',
    'gshadow',
    'sudoers',
    'id_rsa',
    'id_ed25519',
    'id_ecdsa',
    'id_dsa',
    'authorized_keys',
    'known_hosts',
    'rclone.conf',
    '.env',
    '.env.local',
    '.env.production',
    '.env.development',
    '.netrc',
    '.pgpass',
    'htpasswd',
    '.htpasswd',
    'credentials',
    'credentials.json',
    'environ',
))

FORBIDDEN_SUFFIXES = (
    '.pem',
    '.key',
    '.p12',
    '.pfx',
    '.jks',
    '.kdbx',
    '.ppk',
    '.gpg',
    '.asc',
)

REDACTION_PATTERNS = (
    # PEM private key blocks
    (
        re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----'),
        '[REDACTED_PRIVATE_KEY]',
    ),
    # Webhook URLs (Feishu / DingTalk / WeCom / Telegram / Slack / Discord)
    (
        re.compile(r'https://open\.feishu\.cn/open-apis/bot/v2/hook/[A-Za-z0-9_-]+'),
        '[REDACTED_WEBHOOK_URL]',
    ),
    (
        re.compile(r'https://oapi\.dingtalk\.com/robot/send\?access_token=[A-Za-z0-9_-]+'),
        '[REDACTED_WEBHOOK_URL]',
    ),
    (
        re.compile(r'https://qyapi\.weixin\.qq\.com/cgi-bin/webhook/send\?key=[A-Za-z0-9_-]+'),
        '[REDACTED_WEBHOOK_URL]',
    ),
    (
        re.compile(r'https://api\.telegram\.org/bot[0-9]+:[A-Za-z0-9_-]+'),
        '[REDACTED_WEBHOOK_URL]',
    ),
    (
        re.compile(r'https://hooks\.slack\.com/services/[A-Za-z0-9/_-]+'),
        '[REDACTED_WEBHOOK_URL]',
    ),
    (
        re.compile(r'https://discord(?:app)?\.com/api/webhooks/[0-9]+/[A-Za-z0-9_-]+'),
        '[REDACTED_WEBHOOK_URL]',
    ),
    # Authorization Bearer / Basic headers
    (
        re.compile(r'\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}', re.IGNORECASE),
        r'\1 [REDACTED]',
    ),
    (
        re.compile(r'\b(Basic)\s+[A-Za-z0-9+/=]{8,}', re.IGNORECASE),
        r'\1 [REDACTED]',
    ),
    # URL with embedded basic auth credentials (scheme://user:pass@host)
    (
        re.compile(r'([a-zA-Z][a-zA-Z0-9+.-]*://[^/\s:@\'"]+:)(?!\[REDACTED\])([^@\s\'"]+)(@)'),
        r'\1[REDACTED]\3',
    ),
    # Well-known API key prefixes
    (
        re.compile(r'\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|glpat|xoxb|xoxp|xoxa|xoxr|AIza)[-_A-Za-z0-9]{12,}\b'),
        '[REDACTED_SECRET]',
    ),
    (
        re.compile(r'\bAKIA[0-9A-Z]{16}\b'),
        '[REDACTED_AWS_KEY]',
    ),
    # Key=value or key: value credentials
    (
        re.compile(
            r'(\b(?:aws_secret_access_key|aws_session_token|api[_-]?key|apikey|secret[_-]?key|'
            r'access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|'
            r'db_password|database_password|mysql_pwd|pgpassword|redis_password|restic_password|'
            r'password|passwd|passphrase|pwd|secret|token)\s*[:=]\s*[\'"]?)'
            r'(?!\[REDACTED)'
            r'([^\s\'",;#\r\n]{4,})'
            r'([\'"]?)',
            re.IGNORECASE,
        ),
        r'\1[REDACTED]\3',
    ),
    # Cookie headers
    (
        re.compile(r'(\b(?:Cookie|Set-Cookie)\s*:\s*)([^\r\n]+)', re.IGNORECASE),
        r'\1[REDACTED]',
    ),
)


def redact_text(text: str):
    total_count = 0
    out = text
    for pattern, repl in REDACTION_PATTERNS:
        out, n = pattern.subn(repl, out)
        total_count += n
    return out, total_count


def is_forbidden_path(raw_path: str) -> Optional[str]:
    if not isinstance(raw_path, str) or not raw_path.startswith('/'):
        return 'Path must be an absolute path'
    if CONTROL_CHAR_RE.search(raw_path) or '\\' in raw_path:
        return 'Path contains forbidden control characters'
    norm = os.path.normpath(raw_path)
    if norm in FORBIDDEN_EXACT_PATHS:
        return f'Access to forbidden sensitive path is blocked: {norm}'
    for pref in FORBIDDEN_PATH_PREFIXES:
        if norm == pref or norm.startswith(pref + '/'):
            return f'Access to forbidden sensitive prefix is blocked: {pref}'
    parts = [p for p in norm.split('/') if p]
    for seg in parts:
        if seg in FORBIDDEN_PATH_SEGMENTS:
            return f'Access to forbidden sensitive directory segment is blocked: {seg}'
    base = parts[-1].lower() if parts else ''
    if base in FORBIDDEN_FILENAMES:
        return f'Access to forbidden sensitive filename is blocked: {base}'
    for suf in FORBIDDEN_SUFFIXES:
        if base.endswith(suf):
            return f'Access to private key/certificate material is blocked: *{suf}'
    return None


def get_allow_roots(env_key: str, defaults, extra_roots=None):
    roots = list(defaults)
    env_val = os.environ.get(env_key, '').strip()
    if env_val:
        for item in env_val.split(os.pathsep):
            item = item.strip()
            if item.startswith('/'):
                roots.append(os.path.normpath(item))
    if extra_roots:
        for item in extra_roots:
            if isinstance(item, str) and item.startswith('/'):
                roots.append(os.path.normpath(item))
    return roots


def path_within_roots(candidate: str, roots) -> bool:
    norm = os.path.normpath(candidate)
    for root in roots:
        r = os.path.normpath(root)
        if norm == r or norm.startswith(r.rstrip('/') + '/'):
            return True
    return False


def open_regular_nofollow_in_allowlist(target_path: str, allow_roots):
    err = is_forbidden_path(target_path)
    if err:
        raise PermissionError(err)

    norm = os.path.normpath(target_path)
    if not path_within_roots(norm, allow_roots):
        raise PermissionError(f'Path is outside allowlisted inspection directories: {norm}')

    parent = os.path.dirname(norm)
    name = os.path.basename(norm)
    if not name or name in ('.', '..'):
        raise ValueError(f'Invalid filename: {norm}')

    # Verify realpath of parent stays within allow_roots (prevents intermediate symlink escapes)
    real_parent = os.path.realpath(parent)
    real_allow = [os.path.realpath(r) for r in allow_roots if os.path.exists(r)] + list(allow_roots)
    if not path_within_roots(os.path.join(real_parent, name), real_allow):
        raise PermissionError(f'Resolved path escapes allowlisted directories: {norm}')

    err_real = is_forbidden_path(os.path.join(real_parent, name))
    if err_real:
        raise PermissionError(err_real)

    dir_flags = os.O_RDONLY | os.O_DIRECTORY | getattr(os, 'O_NOFOLLOW', 0)
    try:
        pfd = os.open(real_parent, dir_flags)
    except OSError as exc:
        raise FileNotFoundError(f'Cannot open parent directory: {exc.strerror or exc}') from exc

    try:
        file_flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
        try:
            fd = os.open(name, file_flags, dir_fd=pfd)
        except OSError as exc:
            raise PermissionError(f'Refusing to open file (symlink or unreadable): {exc.strerror or exc}') from exc
    finally:
        os.close(pfd)

    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise PermissionError('Target path is not a regular file')
        return fd, st
    except Exception:
        os.close(fd)
        raise


def read_bounded_bytes(fd: int, total_size: int) -> bytes:
    with os.fdopen(fd, 'rb') as fh:
        return fh.read(MAX_READ_SCAN_BYTES)


def truncate_lines_tail(raw_lines, max_lines: int, max_bytes: int):
    """Keep the most recent lines within max_lines and max_bytes; report honest truncation metadata."""
    full_text = '\n'.join(raw_lines)
    total_bytes = len(full_text.encode('utf-8'))
    total_lines = len(raw_lines)

    # First apply line count limit (tail)
    if len(raw_lines) > max_lines:
        candidate = raw_lines[-max_lines:]
    else:
        candidate = list(raw_lines)

    # Redact candidate lines before byte clamping so redaction tokens fit cleanly
    redacted_lines = []
    redacted_count = 0
    for ln in candidate:
        rln, cnt = redact_text(ln)
        redacted_lines.append(rln)
        redacted_count += cnt

    # Now enforce byte budget from the tail (newest lines kept)
    kept = []
    used_bytes = 0
    for ln in reversed(redacted_lines):
        ln_bytes = len(ln.encode('utf-8')) + (1 if kept else 0)
        if used_bytes + ln_bytes > max_bytes:
            # If even a single line exceeds max_bytes, take a UTF-8 safe suffix of that line
            if not kept:
                encoded = ln.encode('utf-8')[-max_bytes:]
                kept.append(encoded.decode('utf-8', errors='ignore'))
                used_bytes = len(kept[0].encode('utf-8'))
            break
        kept.append(ln)
        used_bytes += ln_bytes

    kept.reverse()
    omitted_lines = max(0, total_lines - len(kept))
    returned_text = '\n'.join(kept)
    returned_bytes = len(returned_text.encode('utf-8'))
    truncated = omitted_lines > 0 or returned_bytes < total_bytes and (
        len(kept) < total_lines or len(full_text.encode('utf-8')) > max_bytes
    )

    # Ensure totalBytes reflects true un-truncated size (> returnedBytes when truncated)
    effective_total_bytes = max(total_bytes, returned_bytes + (1 if truncated else 0))

    return {
        'lines': kept,
        'lineCount': len(kept),
        'totalLines': total_lines,
        'omittedLines': omitted_lines,
        'totalBytes': effective_total_bytes,
        'returnedBytes': returned_bytes,
        'truncated': bool(truncated),
        'redactedCount': redacted_count,
    }


def truncate_text_head(raw_text: str, max_bytes: int, orig_total_bytes=None):
    """Redact and cap text from head up to max_bytes with honest truncation metadata."""
    raw_lines = raw_text.splitlines()
    raw_bytes = len(raw_text.encode('utf-8'))
    total_bytes = max(raw_bytes, orig_total_bytes or 0)

    redacted, redacted_count = redact_text(raw_text)
    redacted_lines = redacted.splitlines()

    kept = []
    used = 0
    for ln in redacted_lines:
        ln_bytes = len(ln.encode('utf-8')) + (1 if kept else 0)
        if used + ln_bytes > max_bytes:
            break
        kept.append(ln)
        used += ln_bytes

    content = '\n'.join(kept)
    returned_bytes = len(content.encode('utf-8'))
    omitted_lines = max(0, len(redacted_lines) - len(kept))
    truncated = omitted_lines > 0 or total_bytes > max_bytes or (orig_total_bytes is not None and orig_total_bytes > raw_bytes)
    effective_total = max(total_bytes, returned_bytes + (1 if truncated else 0))

    return {
        'content': content,
        'totalBytes': effective_total,
        'returnedBytes': returned_bytes,
        'omittedLines': omitted_lines,
        'truncated': bool(truncated),
        'redactedCount': redacted_count,
    }


def handle_logs_tail(data: dict, extra_allow_roots=None):
    unit = data.get('unit')
    container = data.get('container')
    log_path = data.get('logPath')
    req_lines = data.get('lines', 100)
    since_sec = data.get('sinceSec')
    keyword = data.get('keyword')

    if not isinstance(req_lines, int) or req_lines < 1:
        req_lines = 100
    clamped_lines = min(MAX_LOG_LINES, req_lines)

    if log_path is not None:
        allow_roots = get_allow_roots('SERVER_OPS_INSPECT_ALLOW_ROOTS', DEFAULT_LOG_ALLOW_ROOTS, extra_allow_roots)
        try:
            fd, st = open_regular_nofollow_in_allowlist(str(log_path), allow_roots)
        except FileNotFoundError as exc:
            return {
                'ok': True,
                'data': {
                    'source': str(log_path),
                    'lines': [],
                    'lineCount': 0,
                    'totalLines': None,
                    'omittedLines': 0,
                    'totalBytes': 0,
                    'returnedBytes': 0,
                    'truncated': False,
                    'redactedCount': 0,
                    'unavailable': True,
                    'reason': str(exc),
                },
            }
        except PermissionError as exc:
            return {'ok': False, 'error': str(exc), 'errorCode': 'FORBIDDEN_PATH'}

        raw_bytes = read_bounded_bytes(fd, st.st_size)
        text = raw_bytes.decode('utf-8', errors='replace')
        all_lines = text.splitlines()
        if isinstance(keyword, str) and keyword.strip():
            kw = keyword.strip().lower()
            all_lines = [ln for ln in all_lines if kw in ln.lower()]
        res = truncate_lines_tail(all_lines, clamped_lines, MAX_LOG_BYTES)
        if st.st_size > len(raw_bytes):
            res['truncated'] = True
            res['totalBytes'] = max(res['totalBytes'], st.st_size)
        res['source'] = str(log_path)
        return {'ok': True, 'data': res}

    if unit is not None:
        if not isinstance(unit, str) or not UNIT_RE.fullmatch(unit) or '..' in unit:
            return {'ok': False, 'error': 'Invalid unit name', 'errorCode': 'INVALID_REQUEST'}
        cmd = ['journalctl', '-u', unit, '--no-pager', '-n', str(MAX_LOG_LINES + 50), '-o', 'short-iso']
        if isinstance(since_sec, int) and 1 <= since_sec <= 7 * 86400:
            cmd.extend(['--since', f'-{since_sec}s'])
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=8,
                env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C'},
            )
        except OSError as exc:
            return {
                'ok': True,
                'data': {
                    'source': f'journald:{unit}',
                    'lines': [],
                    'lineCount': 0,
                    'totalLines': None,
                    'omittedLines': 0,
                    'totalBytes': 0,
                    'returnedBytes': 0,
                    'truncated': False,
                    'redactedCount': 0,
                    'unavailable': True,
                    'reason': f'journalctl unavailable: {exc}',
                },
            }
        if proc.returncode != 0:
            return {
                'ok': True,
                'data': {
                    'source': f'journald:{unit}',
                    'lines': [],
                    'lineCount': 0,
                    'totalLines': None,
                    'omittedLines': 0,
                    'totalBytes': 0,
                    'returnedBytes': 0,
                    'truncated': False,
                    'redactedCount': 0,
                    'unavailable': True,
                    'reason': (proc.stderr or f'journalctl exited with {proc.returncode}').strip()[:200],
                },
            }
        all_lines = [ln for ln in proc.stdout.splitlines() if ln.strip() and not ln.startswith('-- ')]
        if isinstance(keyword, str) and keyword.strip():
            kw = keyword.strip().lower()
            all_lines = [ln for ln in all_lines if kw in ln.lower()]
        res = truncate_lines_tail(all_lines, clamped_lines, MAX_LOG_BYTES)
        res['source'] = f'journald:{unit}'
        return {'ok': True, 'data': res}

    if container is not None:
        if not isinstance(container, str) or not CONTAINER_RE.fullmatch(container) or '..' in container:
            return {'ok': False, 'error': 'Invalid container name', 'errorCode': 'INVALID_REQUEST'}
        cmd = ['journalctl', f'CONTAINER_NAME={container}', '--no-pager', '-n', str(MAX_LOG_LINES + 50), '-o', 'short-iso']
        if isinstance(since_sec, int) and 1 <= since_sec <= 7 * 86400:
            cmd.extend(['--since', f'-{since_sec}s'])
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=8,
                env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C'},
            )
            all_lines = [ln for ln in proc.stdout.splitlines() if ln.strip() and not ln.startswith('-- ')]
            if proc.returncode != 0 or not all_lines:
                return {
                    'ok': True,
                    'data': {
                        'source': f'container:{container}',
                        'lines': [],
                        'lineCount': 0,
                        'totalLines': None,
                        'omittedLines': 0,
                        'totalBytes': 0,
                        'returnedBytes': 0,
                        'truncated': False,
                        'redactedCount': 0,
                        'unavailable': True,
                        'reason': '未在 journald 找到该容器日志（低权限进程不持有 docker 组权限）',
                    },
                }
            if isinstance(keyword, str) and keyword.strip():
                kw = keyword.strip().lower()
                all_lines = [ln for ln in all_lines if kw in ln.lower()]
            res = truncate_lines_tail(all_lines, clamped_lines, MAX_LOG_BYTES)
            res['source'] = f'container:{container}'
            return {'ok': True, 'data': res}
        except OSError as exc:
            return {
                'ok': True,
                'data': {
                    'source': f'container:{container}',
                    'lines': [],
                    'lineCount': 0,
                    'totalLines': None,
                    'omittedLines': 0,
                    'totalBytes': 0,
                    'returnedBytes': 0,
                    'truncated': False,
                    'redactedCount': 0,
                    'unavailable': True,
                    'reason': f'journalctl unavailable: {exc}',
                },
            }

    return {'ok': False, 'error': 'logs.tail requires unit, container, or logPath', 'errorCode': 'INVALID_REQUEST'}


def handle_runtime_inspect(data: dict):
    include_procs = data.get('includeProcesses', True) is not False
    include_ports = data.get('includePorts', True) is not False
    units_req = data.get('units') or []
    limit = min(50, max(1, int(data.get('limit', 15) or 15)))

    processes = []
    ports = []
    units = []
    redacted_total = 0
    truncated = False

    if include_procs:
        # Strictly use `ps` (never reads /proc/<pid>/environ)
        try:
            proc = subprocess.run(
                ['ps', '-eo', 'pid=,user=,pcpu=,pmem=,rss=,comm=,args=', '--sort=-pcpu'],
                capture_output=True,
                text=True,
                timeout=5,
                env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C'},
            )
            if proc.returncode != 0:
                # macOS / BSD fallback without --sort
                proc = subprocess.run(
                    ['ps', '-eo', 'pid=,user=,pcpu=,pmem=,rss=,comm=,args='],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C'},
                )
            raw_lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
            if len(raw_lines) > limit:
                truncated = True
            for ln in raw_lines[:limit]:
                parts = ln.split(None, 6)
                if len(parts) < 6:
                    continue
                try:
                    pid = int(parts[0])
                    user = parts[1]
                    cpu_pct = float(parts[2])
                    mem_pct = float(parts[3])
                    rss_kb = int(parts[4])
                    comm = parts[5]
                    raw_args = parts[6] if len(parts) > 6 else comm
                except ValueError:
                    continue
                safe_args, cnt = redact_text(raw_args[:240])
                redacted_total += cnt
                processes.append({
                    'pid': pid,
                    'user': user,
                    'cpuPct': round(cpu_pct, 1),
                    'memPct': round(mem_pct, 1),
                    'rssKb': rss_kb,
                    'comm': comm,
                    'args': safe_args,
                })
        except OSError:
            pass

    if include_ports:
        try:
            proc = subprocess.run(
                ['ss', '-H', '-lntu'],
                capture_output=True,
                text=True,
                timeout=5,
                env={'PATH': '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'LC_ALL': 'C'},
            )
            if proc.returncode == 0:
                for ln in proc.stdout.splitlines()[:limit * 2]:
                    parts = ln.split()
                    if len(parts) < 5:
                        continue
                    proto = parts[0]
                    local = parts[4]
                    if ':' not in local:
                        continue
                    addr, port_s = local.rsplit(':', 1)
                    try:
                        port_n = int(port_s)
                    except ValueError:
                        continue
                    ports.append({
                        'proto': proto,
                        'localAddr': addr,
                        'port': port_n,
                    })
        except OSError:
            pass

    if isinstance(units_req, list):
        for unit in units_req[:50]:
            if not isinstance(unit, str) or not UNIT_RE.fullmatch(unit) or '..' in unit:
                continue
            try:
                proc = subprocess.run(
                    ['systemctl', 'show', '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID', '-p', 'Result', '-p', 'ExecMainStatus', '-p', 'ExecMainCode', unit],
                    capture_output=True,
                    text=True,
                    timeout=5,
                    env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C'},
                )
                if proc.returncode != 0:
                    units.append({
                        'unit': unit,
                        'loadState': 'unknown',
                        'activeState': 'unknown',
                        'subState': 'unknown',
                        'unavailable': True,
                        'reason': (proc.stderr or 'systemctl show failed').strip()[:160],
                    })
                    continue
                kv = {}
                for ln in proc.stdout.splitlines():
                    if '=' in ln:
                        k, v = ln.split('=', 1)
                        kv[k.strip()] = v.strip()
                load_state = kv.get('LoadState', 'unknown')
                if load_state == 'not-found':
                    units.append({
                        'unit': unit,
                        'loadState': 'not-found',
                        'activeState': 'inactive',
                        'subState': 'dead',
                        'unavailable': True,
                        'reason': f'Unit not found: {unit}',
                    })
                else:
                    main_pid = int(kv['MainPID']) if kv.get('MainPID', '').isdigit() and int(kv['MainPID']) > 0 else None
                    units.append({
                        'unit': unit,
                        'loadState': load_state,
                        'activeState': kv.get('ActiveState', 'unknown'),
                        'subState': kv.get('SubState', 'unknown'),
                        'mainPid': main_pid,
                        'result': kv.get('Result') or None,
                        'execMainStatus': int(kv['ExecMainStatus']) if kv.get('ExecMainStatus', '').isdigit() else None,
                        'execMainCode': kv.get('ExecMainCode') or None,
                    })
            except OSError as exc:
                units.append({
                    'unit': unit,
                    'loadState': 'unknown',
                    'activeState': 'unknown',
                    'subState': 'unknown',
                    'unavailable': True,
                    'reason': str(exc)[:160],
                })

    return {
        'ok': True,
        'data': {
            'collectedAt': int(time.time()),
            'processes': processes,
            'ports': ports,
            'units': units,
            'redactedCount': redacted_total,
            'truncated': truncated,
        },
    }


def handle_config_read(data: dict, extra_allow_roots=None):
    target = data.get('path')
    if not isinstance(target, str) or not target.startswith('/'):
        return {'ok': False, 'error': 'config.read requires absolute path', 'errorCode': 'INVALID_REQUEST'}

    max_bytes = min(MAX_CONFIG_BYTES, max(256, int(data.get('maxBytes', MAX_CONFIG_BYTES) or MAX_CONFIG_BYTES)))
    allow_roots = get_allow_roots('SERVER_OPS_INSPECT_ALLOW_ROOTS', DEFAULT_CONFIG_ALLOW_ROOTS, extra_allow_roots)
    try:
        fd, st = open_regular_nofollow_in_allowlist(target, allow_roots)
    except FileNotFoundError as exc:
        return {
            'ok': True,
            'data': {
                'path': target,
                'content': None,
                'sha256': None,
                'totalBytes': None,
                'returnedBytes': 0,
                'omittedLines': 0,
                'truncated': False,
                'redactedCount': 0,
                'unavailable': True,
                'reason': str(exc),
            },
        }
    except PermissionError as exc:
        return {'ok': False, 'error': str(exc), 'errorCode': 'FORBIDDEN_PATH'}

    raw_bytes = read_bounded_bytes(fd, st.st_size)
    digest = hashlib.sha256(raw_bytes).hexdigest() if st.st_size <= MAX_READ_SCAN_BYTES else None
    text = raw_bytes.decode('utf-8', errors='replace')
    res = truncate_text_head(text, max_bytes, orig_total_bytes=st.st_size)
    return {
        'ok': True,
        'data': {
            'path': target,
            'content': res['content'],
            'sha256': digest,
            'totalBytes': res['totalBytes'],
            'returnedBytes': res['returnedBytes'],
            'omittedLines': res['omittedLines'],
            'truncated': res['truncated'],
            'redactedCount': res['redactedCount'],
        },
    }


def validate_rel_path(rel_path: str) -> str:
    if not isinstance(rel_path, str) or not rel_path or rel_path.startswith('/') or rel_path.endswith('/'):
        raise ValueError('Invalid relative path')
    if CONTROL_CHAR_RE.search(rel_path) or '\\' in rel_path:
        raise ValueError('Invalid characters in relative path')
    for seg in rel_path.split('/'):
        if seg in ('', '.', '..'):
            raise ValueError('Relative path must not contain empty, ".", or ".." segments')
    return rel_path


def handle_restore_diff(data: dict, extra_allow_roots=None):
    job_id = data.get('jobId')
    rel_path = data.get('relPath')
    target_path = data.get('targetPath')
    if not isinstance(job_id, str) or not JOB_ID_RE.fullmatch(job_id):
        return {'ok': False, 'error': 'Invalid jobId', 'errorCode': 'INVALID_REQUEST'}
    try:
        rel_path = validate_rel_path(rel_path)
    except ValueError as exc:
        return {'ok': False, 'error': str(exc), 'errorCode': 'INVALID_REQUEST'}
    if not isinstance(target_path, str) or not target_path.startswith('/'):
        return {'ok': False, 'error': 'Invalid targetPath', 'errorCode': 'INVALID_REQUEST'}

    err_target = is_forbidden_path(target_path)
    if err_target:
        return {'ok': False, 'error': err_target, 'errorCode': 'FORBIDDEN_PATH'}

    restore_root = os.environ.get('SERVER_OPS_RESTORE_ROOT', '/var/lib/server-ops-agent-root/restores')
    restored_file = os.path.normpath(os.path.join(restore_root, job_id, 'files', rel_path))
    if not path_within_roots(restored_file, [os.path.join(restore_root, job_id, 'files')]):
        return {'ok': False, 'error': 'Restored path escapes isolated restore directory', 'errorCode': 'FORBIDDEN_PATH'}

    try:
        rfd, rst = open_regular_nofollow_in_allowlist(restored_file, [restore_root])
    except (FileNotFoundError, PermissionError) as exc:
        return {
            'ok': True,
            'data': {
                'jobId': job_id,
                'relPath': rel_path,
                'targetPath': target_path,
                'restoredPath': restored_file,
                'restoredSha256': None,
                'targetSha256': None,
                'targetExists': False,
                'identical': False,
                'unifiedDiff': None,
                'addedLines': None,
                'removedLines': None,
                'totalBytes': 0,
                'returnedBytes': 0,
                'omittedLines': 0,
                'truncated': False,
                'redactedCount': 0,
                'unavailable': True,
                'reason': f'Restored file unavailable: {exc}',
            },
        }

    restored_bytes = read_bounded_bytes(rfd, rst.st_size)
    restored_sha = hashlib.sha256(restored_bytes).hexdigest()
    restored_text, r_redacted = redact_text(restored_bytes.decode('utf-8', errors='replace'))

    # Read live target file if present (also enforce allowlist/nofollow)
    target_allow = get_allow_roots(
        'SERVER_OPS_INSPECT_ALLOW_ROOTS',
        DEFAULT_CONFIG_ALLOW_ROOTS + ('/var/www', '/srv', '/opt', '/data'),
        extra_allow_roots,
    )
    target_exists = False
    target_sha = None
    target_text = ''
    t_redacted = 0

    if os.path.lexists(target_path):
        try:
            tfd, tst = open_regular_nofollow_in_allowlist(target_path, target_allow)
            target_bytes = read_bounded_bytes(tfd, tst.st_size)
            target_exists = True
            target_sha = hashlib.sha256(target_bytes).hexdigest()
            target_text, t_redacted = redact_text(target_bytes.decode('utf-8', errors='replace'))
        except PermissionError as exc:
            return {'ok': False, 'error': str(exc), 'errorCode': 'FORBIDDEN_PATH'}
        except FileNotFoundError:
            target_exists = False

    identical = target_exists and restored_sha == target_sha
    diff_lines = list(
        difflib.unified_diff(
            target_text.splitlines(),
            restored_text.splitlines(),
            fromfile=f'live:{target_path}',
            tofile=f'restored:{rel_path}',
            lineterm='',
        )
    )
    added_lines = sum(1 for ln in diff_lines if ln.startswith('+') and not ln.startswith('+++'))
    removed_lines = sum(1 for ln in diff_lines if ln.startswith('-') and not ln.startswith('---'))
    raw_diff = '\n'.join(diff_lines)
    capped = truncate_text_head(raw_diff, MAX_CONFIG_BYTES)

    return {
        'ok': True,
        'data': {
            'jobId': job_id,
            'relPath': rel_path,
            'targetPath': target_path,
            'restoredPath': restored_file,
            'restoredSha256': restored_sha,
            'targetSha256': target_sha,
            'targetExists': target_exists,
            'identical': identical,
            'unifiedDiff': capped['content'],
            'addedLines': added_lines,
            'removedLines': removed_lines,
            'totalBytes': capped['totalBytes'],
            'returnedBytes': capped['returnedBytes'],
            'omittedLines': capped['omittedLines'],
            'truncated': capped['truncated'],
            'redactedCount': r_redacted + t_redacted + capped['redactedCount'],
        },
    }


def main():
    raw = sys.stdin.read()
    try:
        req = json.loads(raw)
        if not isinstance(req, dict):
            raise ValueError('Input must be a JSON object')
        action = req.get('action')
        data = req.get('data') or {}
        extra_roots = req.get('allowRoots') or []
        if not isinstance(data, dict):
            raise ValueError('data must be a JSON object')
    except Exception as exc:
        sys.stdout.write(json.dumps({'ok': False, 'error': str(exc), 'errorCode': 'INVALID_REQUEST'}) + '\n')
        return

    if action == 'logs.tail':
        resp = handle_logs_tail(data, extra_roots)
    elif action == 'runtime.inspect':
        resp = handle_runtime_inspect(data)
    elif action == 'config.read':
        resp = handle_config_read(data, extra_roots)
    elif action == 'restore.diff':
        resp = handle_restore_diff(data, extra_roots)
    else:
        resp = {'ok': False, 'error': f'Unsupported inspect action: {action}', 'errorCode': 'INVALID_REQUEST'}

    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
