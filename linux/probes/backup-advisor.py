#!/usr/bin/python3 -I
"""Read-only backup coverage & bloat advisor probe (V3 Phase 3).

Inspects non-sensitive configuration roots (/etc/nginx, /etc/caddy, /etc/systemd/system,
/etc/supervisor, /var/www, /srv, /opt, /data, or test-configured scanRoots) and compares them
against configured backup source paths to identify:
  1. missingCoverage: important directories/units/mounts not covered by any configured backup source
  2. bloatCandidates: large cache/build/temp directories inside covered paths suitable for exclusion

Security invariants:
  - Strictly read-only, never reads secret files or enters vaults.d/llm.d/notifiers.d/.ssh
  - Bounded traversal depth and file budget to guarantee < 1s runtime and low RAM
"""

import json
import os
import stat
import sys
import time

FORBIDDEN_SEGMENTS = frozenset((
    '.ssh',
    'vaults.d',
    'llm.d',
    'notifiers.d',
    '.gnupg',
    '.aws',
    'proc',
    'sys',
    'dev',
))

DEFAULT_CONFIG_CANDIDATES = (
    '/etc/nginx',
    '/etc/caddy',
    '/etc/supervisor',
    '/etc/haproxy',
    '/etc/apache2',
)

DEFAULT_APP_PARENTS = (
    '/var/www',
    '/srv',
)

BLOAT_DIR_NAMES = frozenset((
    'node_modules',
    '.cache',
    '__pycache__',
    '.venv',
    'venv',
    'tmp',
    '.npm',
    '.pnpm-store',
    'target',
    'dist-cache',
))


def norm_path(p: str) -> str:
    return os.path.normpath(p)


def is_covered(candidate: str, sources) -> bool:
    nc = norm_path(candidate)
    for src in sources:
        ns = norm_path(src)
        if nc == ns or nc.startswith(ns.rstrip('/') + '/'):
            return True
    return False


def bounded_dir_bytes(root: str, max_entries: int = 4000):
    """Estimate directory byte size without following symlinks and with bounded entry budget."""
    total = 0
    seen = 0
    truncated = False
    stack = [root]
    while stack:
        cur = stack.pop()
        try:
            with os.scandir(cur) as it:
                for entry in it:
                    seen += 1
                    if seen > max_entries:
                        truncated = True
                        return total, truncated
                    if entry.name in FORBIDDEN_SEGMENTS:
                        continue
                    try:
                        st = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if stat.S_ISLNK(st.st_mode):
                        continue
                    if stat.S_ISDIR(st.st_mode):
                        stack.append(entry.path)
                    elif stat.S_ISREG(st.st_mode):
                        total += st.st_size
        except OSError:
            continue
    return total, truncated


def scan_bloat(sources, min_bloat_bytes: int):
    bloat = []
    seen_paths = set()
    for src in sources:
        ns = norm_path(src)
        if not os.path.isdir(ns) or os.path.islink(ns):
            continue
        # Walk up to depth 4 looking for well-known cache/build directories
        queue = [(ns, 0)]
        while queue and len(bloat) < 30:
            cur, depth = queue.pop(0)
            if depth > 4:
                continue
            try:
                with os.scandir(cur) as it:
                    for entry in it:
                        if entry.name in FORBIDDEN_SEGMENTS:
                            continue
                        try:
                            st = entry.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                            continue
                        if entry.name in BLOAT_DIR_NAMES:
                            if entry.path not in seen_paths:
                                seen_paths.add(entry.path)
                                sz, trunc = bounded_dir_bytes(entry.path, max_entries=3000)
                                if sz >= min_bloat_bytes:
                                    bloat.append({
                                        'path': entry.path,
                                        'category': entry.name,
                                        'estimatedBytes': sz,
                                        'approximate': trunc,
                                        'suggestedExclude': f'**/{entry.name}',
                                    })
                        else:
                            queue.append((entry.path, depth + 1))
            except OSError:
                continue
    bloat.sort(key=lambda item: -item['estimatedBytes'])
    return bloat[:20]


def advise(req: dict):
    configured_sources = [
        norm_path(s)
        for s in (req.get('configuredSources') or [])
        if isinstance(s, str) and s.startswith('/')
    ]
    scan_config_dirs = req.get('scanConfigDirs') or list(DEFAULT_CONFIG_CANDIDATES)
    scan_app_parents = req.get('scanAppParents') or list(DEFAULT_APP_PARENTS)
    systemd_dir = req.get('systemdDir') or '/etc/systemd/system'
    docker_mounts = req.get('dockerMounts') or []
    recent_days = max(1, int(req.get('recentDays', 14) or 14))
    min_bloat_bytes = max(1024, int(req.get('minBloatBytes', 10 * 1024 * 1024) or 10 * 1024 * 1024))
    now_ts = int(time.time())
    recent_cutoff = now_ts - recent_days * 86400

    missing = []
    seen_missing = set()

    def add_missing(p: str, kind: str, reason: str, est_bytes=None):
        np = norm_path(p)
        if np in seen_missing or is_covered(np, configured_sources):
            return
        seen_missing.add(np)
        missing.append({
            'path': np,
            'kind': kind,
            'reason': reason,
            'estimatedBytes': est_bytes,
        })

    # 1. Standard service configuration directories
    for cfg_dir in scan_config_dirs:
        if not isinstance(cfg_dir, str) or not cfg_dir.startswith('/'):
            continue
        if os.path.isdir(cfg_dir) and not os.path.islink(cfg_dir):
            sz, _ = bounded_dir_bytes(cfg_dir, max_entries=1000)
            try:
                mtime = int(os.stat(cfg_dir).st_mtime)
            except OSError:
                mtime = 0
            reason = (
                f'近期变更（{recent_days} 天内）的服务配置目录未纳入备份源'
                if mtime >= recent_cutoff
                else '关键服务配置目录未纳入备份源'
            )
            add_missing(cfg_dir, 'config', reason, sz)

    # 2. Custom systemd service units
    if isinstance(systemd_dir, str) and os.path.isdir(systemd_dir) and not os.path.islink(systemd_dir):
        custom_units = []
        try:
            for name in sorted(os.listdir(systemd_dir)):
                if not name.endswith('.service') or name.startswith('server-ops-'):
                    continue
                fp = os.path.join(systemd_dir, name)
                try:
                    st = os.lstat(fp)
                    if stat.S_ISREG(st.st_mode):
                        custom_units.append(fp)
                except OSError:
                    continue
        except OSError:
            pass
        if custom_units and not is_covered(systemd_dir, configured_sources):
            for u in custom_units[:15]:
                add_missing(u, 'systemd-unit', '自定义 systemd 服务单元未纳入备份源', None)

    # 3. Web / application directories
    for parent in scan_app_parents:
        if not isinstance(parent, str) or not os.path.isdir(parent) or os.path.islink(parent):
            continue
        try:
            for name in sorted(os.listdir(parent)):
                if name.startswith('.') or name in FORBIDDEN_SEGMENTS:
                    continue
                child = os.path.join(parent, name)
                try:
                    st = os.lstat(child)
                    if stat.S_ISDIR(st.st_mode):
                        sz, _ = bounded_dir_bytes(child, max_entries=2000)
                        add_missing(child, 'site-or-app', '站点或应用目录未纳入备份源', sz)
                except OSError:
                    continue
        except OSError:
            continue

    # 4. Docker host bind mounts (if provided via root container-probe snapshot or test input)
    for mnt in docker_mounts:
        if not isinstance(mnt, str) or not mnt.startswith('/'):
            continue
        if any(seg in FORBIDDEN_SEGMENTS for seg in mnt.split('/')):
            continue
        if os.path.exists(mnt) and not os.path.islink(mnt):
            sz = bounded_dir_bytes(mnt, max_entries=2000)[0] if os.path.isdir(mnt) else None
            add_missing(mnt, 'docker-volume', '容器宿主挂载卷未纳入备份源', sz)

    bloat = scan_bloat(configured_sources, min_bloat_bytes)

    return {
        'ok': True,
        'data': {
            'collectedAt': now_ts,
            'configuredSources': configured_sources,
            'missingCoverage': missing[:30],
            'bloatCandidates': bloat,
            'summary': (
                f'发现 {len(missing)} 处可能漏备路径，{len(bloat)} 处可排除膨胀目录'
                if (missing or bloat)
                else '当前关键配置与站点目录备份覆盖完整，未发现明显膨胀目录'
            ),
        },
    }


def main():
    raw = sys.stdin.read().strip()
    try:
        req = json.loads(raw) if raw else {}
        if not isinstance(req, dict):
            raise ValueError('Input must be a JSON object')
        resp = advise(req)
    except Exception as exc:
        resp = {'ok': False, 'error': str(exc)}
    sys.stdout.write(json.dumps(resp, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
