#!/usr/bin/python3 -I
"""Root-side keyless backup catalog exporter.

Exports backup status, snapshot metadata, and normalized SQLite file indexes:
  files(parent TEXT, name TEXT, path TEXT, kind TEXT, size INTEGER, mtime INTEGER)
into /var/lib/server-ops-agent/catalog/<vaultId>/ (0750 root:server-ops-read, files 0640).

NEVER copies any credentials, passphrases, GPG keys, or rclone tokens!
Supports:
  1. duplicity-legacy: converts legacy file-history/*.sqlite + receipts/sealed JSON,
     optionally attaching approximate size/mtime from a warm metadata manifest or live dir.
  2. restic (0.12.1 JSON baseline): runs `restic snapshots --json` & `restic ls --json <id>`,
     NEVER runs `restic migrate upgrade_repo_v2`.
"""

import argparse
import datetime
import grp
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from pathlib import Path

STAMP_RE = re.compile(r'duplicity-(?:full\.|inc\.[0-9]{8}T[0-9]{6}Z\.to\.)([0-9]{8}T[0-9]{6}Z)\.manifest\.gpg')
VAULT_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$')


def resolve_read_gid():
    name = os.environ.get('SERVER_OPS_READ_GROUP', 'server-ops-read')
    try:
        return grp.getgrnam(name).gr_gid
    except KeyError:
        return os.getegid()


def ensure_readable_dir(path: Path, read_gid: int):
    path.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(path, 0o750)
        if os.geteuid() == 0:
            os.chown(path, 0, read_gid)
    except OSError:
        pass


def atomic_write_json(dest: Path, data, read_gid: int):
    ensure_readable_dir(dest.parent, read_gid)
    fd, tmp_name = tempfile.mkstemp(prefix='.tmp-json-', dir=dest.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write('\n')
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_name, 0o640)
        if os.geteuid() == 0:
            try:
                os.chown(tmp_name, 0, read_gid)
            except OSError:
                pass
        os.replace(tmp_name, dest)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def create_normalized_sqlite(dest: Path, rows_iter, read_gid: int) -> int:
    ensure_readable_dir(dest.parent, read_gid)
    fd, tmp_name = tempfile.mkstemp(prefix='.tmp-cat-', dir=dest.parent)
    os.close(fd)
    count = 0
    try:
        with sqlite3.connect(tmp_name) as conn:
            conn.execute('PRAGMA journal_mode=OFF')
            conn.execute('PRAGMA synchronous=OFF')
            conn.execute(
                'CREATE TABLE files('
                'parent TEXT NOT NULL, '
                'name TEXT NOT NULL, '
                'path TEXT NOT NULL, '
                'kind TEXT NOT NULL, '
                'size INTEGER, '
                'mtime INTEGER, '
                'PRIMARY KEY(parent, name)) WITHOUT ROWID'
            )
            batch = []
            for row in rows_iter:
                batch.append(row)
                count += 1
                if len(batch) >= 10000:
                    conn.executemany(
                        'INSERT OR REPLACE INTO files(parent, name, path, kind, size, mtime) VALUES(?,?,?,?,?,?)',
                        batch,
                    )
                    batch.clear()
            if batch:
                conn.executemany(
                    'INSERT OR REPLACE INTO files(parent, name, path, kind, size, mtime) VALUES(?,?,?,?,?,?)',
                    batch,
                )
            conn.commit()
        os.chmod(tmp_name, 0o640)
        if os.geteuid() == 0:
            try:
                os.chown(tmp_name, 0, read_gid)
            except OSError:
                pass
        os.replace(tmp_name, dest)
        return count
    finally:
        if os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


def normalize_kind(raw_kind: str) -> str:
    k = (raw_kind or '').lower()
    if k in ('reg', 'file'):
        return 'file'
    if k in ('dir', 'directory'):
        return 'dir'
    if k in ('sym', 'symlink'):
        return 'symlink'
    return 'other'


def decode_blob(val) -> str:
    if isinstance(val, bytes):
        return val.decode('utf-8', errors='replace')
    return str(val or '')


def export_duplicity_legacy(vault_cfg: dict, out_dir: Path, read_gid: int):
    """Export keyless snapshots + normalized SQLite catalogs from a legacy duplicity backup dir."""
    vault_id = vault_cfg['id']
    base_dir = Path(vault_cfg['baseDir'])
    file_history_dir = Path(vault_cfg.get('fileHistoryDir') or (base_dir / 'file-history'))
    repo_dir = Path(vault_cfg.get('volumesDir') or (base_dir / 'volumes-v2'))
    approx_manifest_path = Path(vault_cfg['approxMetadataManifest']) if vault_cfg.get('approxMetadataManifest') else None

    approx_meta = {}
    if approx_manifest_path and approx_manifest_path.is_file():
        try:
            approx_meta = json.loads(approx_manifest_path.read_text(encoding='utf-8'))
        except ValueError:
            approx_meta = {}

    manifests = []
    if repo_dir.is_dir():
        for p in repo_dir.glob('*.manifest.gpg'):
            m = STAMP_RE.fullmatch(p.name)
            if m:
                ver = m.group(1)
                ts = int(datetime.datetime.strptime(ver, '%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.timezone.utc).timestamp())
                manifests.append((ts, ver))
    manifests.sort()

    records = {}
    for folder in ('receipts', 'sealed'):
        folder_path = base_dir / folder
        if not folder_path.is_dir():
            continue
        for p in folder_path.glob('*.json'):
            try:
                row = json.loads(p.read_text(encoding='utf-8'))
                if isinstance(row, dict) and 'started' in row:
                    records[int(row['started'])] = row
            except (OSError, ValueError, TypeError):
                continue

    pending_file = base_dir / 'pending.json'
    if pending_file.is_file():
        try:
            row = json.loads(pending_file.read_text(encoding='utf-8'))
            if isinstance(row, dict) and row.get('packed_at') and 'started' in row:
                records[int(row['started'])] = row
        except (OSError, ValueError, TypeError):
            pass

    snaps_out = out_dir / 'snapshots'
    ensure_readable_dir(snaps_out, read_gid)
    snapshots = []

    baidu_vault_id = vault_cfg.get('baiduVaultId', 'baidu-cloud')
    google_vault_id = vault_cfg.get('googleVaultId', 'google-drive')
    google_receipts = Path(vault_cfg['googleReceiptsDir']) if vault_cfg.get('googleReceiptsDir') else None

    # Also support direct file-history sqlite files when receipts/manifests are minimal (e.g. test fixtures)
    matched_versions = set()
    for started, row in sorted(records.items(), reverse=True):
        packed_at = int(row.get('packed_at') or started + 3600)
        versions = [v for ts, v in manifests if started <= ts <= packed_at]
        version = versions[0] if len(versions) == 1 else row.get('version')
        if not version:
            continue
        matched_versions.add(version)
        baidu_ok = (base_dir / 'receipts' / f'{started}.json').is_file()
        google_ok = False
        if google_receipts and (google_receipts / f'{started}.json').is_file():
            try:
                gdata = json.loads((google_receipts / f'{started}.json').read_text(encoding='utf-8'))
                google_ok = gdata.get('version') == version
            except (OSError, ValueError):
                google_ok = False

        src_db = file_history_dir / f'{version}.sqlite'
        has_db = src_db.is_file()
        total_files = 0
        if has_db:
            total_files = convert_legacy_sqlite(src_db, snaps_out / f'{version}.sqlite', approx_meta, read_gid)

        copies = [
            {'vaultId': vault_id, 'code': 'L', 'provider': 'local', 'state': 'ok', 'verifiedAt': packed_at},
            {'vaultId': baidu_vault_id, 'code': 'B', 'provider': 'baidu', 'state': 'ok' if baidu_ok else 'pending', 'verifiedAt': packed_at if baidu_ok else None},
            {'vaultId': google_vault_id, 'code': 'G', 'provider': 'google-drive', 'state': 'ok' if google_ok else 'pending', 'verifiedAt': packed_at if google_ok else None},
        ]
        snapshots.append({
            'point': version,
            'version': version,
            'ts': started,
            'labels': ['duplicity-legacy'],
            'copies': copies,
            'changeSummary': {'added': 0, 'modified': 0, 'deleted': 0, 'totalFiles': total_files},
            'metadataComplete': bool(has_db and approx_meta),
        })

    # Fallback: export standalone *.sqlite catalogs if present without manifests
    if not snapshots and file_history_dir.is_dir():
        for src_db in sorted(file_history_dir.glob('*.sqlite'), reverse=True):
            version = src_db.stem
            if version in matched_versions:
                continue
            total_files = convert_legacy_sqlite(src_db, snaps_out / f'{version}.sqlite', approx_meta, read_gid)
            ts = int(src_db.stat().st_mtime)
            snapshots.append({
                'point': version,
                'version': version,
                'ts': ts,
                'labels': ['duplicity-legacy'],
                'copies': [{'vaultId': vault_id, 'code': 'L', 'provider': 'local', 'state': 'ok', 'verifiedAt': ts}],
                'changeSummary': {'added': 0, 'modified': 0, 'deleted': 0, 'totalFiles': total_files},
                'metadataComplete': bool(approx_meta),
            })

    # Prune stale exported snapshot SQLites beyond maxIndexedSnapshots to cap disk usage
    max_indexed = max(1, int(vault_cfg.get('maxIndexedSnapshots', 3)))
    exported_dbs = sorted(snaps_out.glob('*.sqlite'), key=lambda p: p.name, reverse=True)
    for stale_db in exported_dbs[max_indexed:]:
        try:
            stale_db.unlink()
        except OSError:
            pass

    now_ts = int(time.time())
    last_success = snapshots[0]['ts'] if snapshots else None
    atomic_write_json(
        out_dir / 'snapshots.json',
        {
            'vaultId': vault_id,
            'engine': 'duplicity-legacy',
            'exportedAt': now_ts,
            'approximate': True,
            'snapshots': snapshots,
        },
        read_gid,
    )
    atomic_write_json(
        out_dir / 'status.json',
        {
            'vaultId': vault_id,
            'engine': 'duplicity-legacy',
            'status': 'ok' if last_success else 'unknown',
            'lastSuccessAt': last_success,
            'lastAttemptAt': last_success,
            'snapshotCount': len(snapshots),
            'locatorHint': vault_cfg.get('locatorHint', '/data/workspace-backup/volumes'),
            'encrypted': True,
            'exportedAt': now_ts,
        },
        read_gid,
    )
    return {'vaultId': vault_id, 'engine': 'duplicity-legacy', 'snapshots': len(snapshots)}


def convert_legacy_sqlite(src_db: Path, dest_db: Path, approx_meta: dict, read_gid: int) -> int:
    if dest_db.is_file() and not approx_meta:
        try:
            if dest_db.stat().st_mtime >= src_db.stat().st_mtime:
                with sqlite3.connect(f'file:{dest_db}?mode=ro', uri=True) as existing:
                    cnt = existing.execute('SELECT COUNT(*) FROM files').fetchone()[0]
                    if cnt > 0:
                        return int(cnt)
        except (OSError, sqlite3.Error):
            pass

    def row_stream():
        with sqlite3.connect(f'file:{src_db}?mode=ro', uri=True) as conn:
            cols = {r[1] for r in conn.execute("PRAGMA table_info('files')").fetchall()}
            if {'parent', 'name', 'path', 'kind', 'size', 'mtime'}.issubset(cols):
                for parent, name, rel_path, kind, size, mtime in conn.execute(
                    'SELECT parent, name, path, kind, size, mtime FROM files'
                ):
                    yield (
                        decode_blob(parent),
                        decode_blob(name),
                        decode_blob(rel_path),
                        normalize_kind(decode_blob(kind)),
                        size,
                        mtime,
                    )
            else:
                for parent_b, name_b, kind_raw in conn.execute('SELECT parent, name, kind FROM files'):
                    parent = decode_blob(parent_b)
                    name = decode_blob(name_b)
                    rel_path = f'{parent}/{name}' if parent else name
                    meta = approx_meta.get(rel_path) if isinstance(approx_meta, dict) else None
                    size = meta.get('size') if isinstance(meta, dict) else None
                    mtime = meta.get('mtime') if isinstance(meta, dict) else None
                    yield (parent, name, rel_path, normalize_kind(decode_blob(kind_raw)), size, mtime)

    return create_normalized_sqlite(dest_db, row_stream(), read_gid)


def parse_restic_iso_ts(text: str) -> int:
    if not isinstance(text, str) or not text:
        return 0
    clean = re.sub(r'\.\d+', '', text)
    if clean.endswith('Z'):
        clean = clean[:-1] + '+00:00'
    try:
        return int(datetime.datetime.fromisoformat(clean).timestamp())
    except ValueError:
        return 0


def parse_restic_ls_json_lines(lines):
    """Parse restic 0.12.1+ `restic ls --json <snapshot>` NDJSON output into normalized rows."""
    rows = []
    for raw_line in lines:
        line = raw_line.strip()
        if not line:
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue
        if not isinstance(obj, dict) or obj.get('struct_type') != 'node':
            continue
        raw_path = str(obj.get('path') or '').lstrip('/')
        if not raw_path or raw_path == '.':
            continue
        parent, _, name = raw_path.rpartition('/')
        if not name:
            continue
        kind = normalize_kind(str(obj.get('type') or 'other'))
        size = obj.get('size')
        size_val = int(size) if isinstance(size, (int, float)) else None
        mtime_val = parse_restic_iso_ts(str(obj.get('mtime') or '')) or None
        rows.append((parent, name, raw_path, kind, size_val, mtime_val))
    return rows


def export_restic(vault_cfg: dict, out_dir: Path, read_gid: int):
    """Export keyless snapshots + normalized SQLite catalogs from restic (0.12.1 compatible).

    Never executes `restic migrate upgrade_repo_v2`.
    """
    vault_id = vault_cfg['id']
    repo = vault_cfg.get('repository', '')
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC'}
    if vault_cfg.get('passwordFile'):
        env['RESTIC_PASSWORD_FILE'] = str(vault_cfg['passwordFile'])
    if vault_cfg.get('rcloneConfig'):
        env['RCLONE_CONFIG'] = str(vault_cfg['rcloneConfig'])
    if vault_cfg.get('cacheDir'):
        env['RESTIC_CACHE_DIR'] = str(vault_cfg['cacheDir'])

    # Support offline JSON fixtures for unit tests without needing restic binary
    if vault_cfg.get('snapshotsJsonFile'):
        snaps_raw = json.loads(Path(vault_cfg['snapshotsJsonFile']).read_text(encoding='utf-8'))
    else:
        proc = subprocess.run(
            ['restic', '-r', repo, 'snapshots', '--json'],
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
            stdin=subprocess.DEVNULL,
        )
        if proc.returncode != 0:
            raise RuntimeError(f'restic snapshots failed: {proc.stderr.strip()[:200]}')
        snaps_raw = json.loads(proc.stdout or '[]')

    snaps_out = out_dir / 'snapshots'
    ensure_readable_dir(snaps_out, read_gid)
    max_index_snapshots = int(vault_cfg.get('maxIndexedSnapshots', 12))
    provider = vault_cfg.get('provider', 'local')
    role = vault_cfg.get('role', 'local')
    code = 'L' if role == 'local' or provider == 'local' else 'R'

    sorted_raw = sorted(snaps_raw, key=lambda s: parse_restic_iso_ts(s.get('time', '')), reverse=True)
    snapshots = []

    for idx, snap in enumerate(sorted_raw):
        short_id = str(snap.get('short_id') or str(snap.get('id', ''))[:8])
        full_id = str(snap.get('id') or short_id)
        ts = parse_restic_iso_ts(snap.get('time', ''))
        tags = [str(t) for t in (snap.get('tags') or []) if isinstance(t, str)]
        dest_db = snaps_out / f'{short_id}.sqlite'
        total_files = 0
        metadata_complete = dest_db.is_file()

        if idx < max_index_snapshots and not dest_db.is_file():
            ls_lines = None
            if vault_cfg.get('lsJsonDir'):
                ls_file = Path(vault_cfg['lsJsonDir']) / f'{short_id}.jsonl'
                if ls_file.is_file():
                    ls_lines = ls_file.read_text(encoding='utf-8').splitlines()
            else:
                ls_proc = subprocess.run(
                    ['restic', '-r', repo, 'ls', '--json', full_id],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=300,
                    stdin=subprocess.DEVNULL,
                )
                if ls_proc.returncode == 0:
                    ls_lines = ls_proc.stdout.splitlines()

            if ls_lines is not None:
                rows = parse_restic_ls_json_lines(ls_lines)
                create_normalized_sqlite(dest_db, rows, read_gid)
                total_files = len(rows)
                metadata_complete = True

        snapshots.append({
            'point': short_id,
            'version': full_id,
            'ts': ts,
            'labels': tags or ['restic'],
            'copies': [{'vaultId': vault_id, 'code': code, 'provider': provider, 'state': 'ok', 'verifiedAt': ts}],
            'changeSummary': {'added': 0, 'modified': 0, 'deleted': 0, 'totalFiles': total_files},
            'metadataComplete': metadata_complete,
        })

    # Prune stale exported restic snapshot SQLites beyond max_index_snapshots
    keep_names = {f"{s['point']}.sqlite" for s in snapshots[:max_index_snapshots]}
    for stale_db in snaps_out.glob('*.sqlite'):
        if stale_db.name not in keep_names:
            try:
                stale_db.unlink()
            except OSError:
                pass

    now_ts = int(time.time())
    last_success = snapshots[0]['ts'] if snapshots else None
    atomic_write_json(
        out_dir / 'snapshots.json',
        {
            'vaultId': vault_id,
            'engine': 'restic',
            'exportedAt': now_ts,
            'approximate': False,
            'snapshots': snapshots,
        },
        read_gid,
    )
    atomic_write_json(
        out_dir / 'status.json',
        {
            'vaultId': vault_id,
            'engine': 'restic',
            'status': 'ok' if last_success else 'unknown',
            'lastSuccessAt': last_success,
            'lastAttemptAt': last_success,
            'snapshotCount': len(snapshots),
            'locatorHint': vault_cfg.get('locatorHint', '/var/backups/restic-local'),
            'encrypted': True,
            'resticVersion': vault_cfg.get('resticVersion', '0.12.1'),
            'exportedAt': now_ts,
        },
        read_gid,
    )
    return {'vaultId': vault_id, 'engine': 'restic', 'snapshots': len(snapshots)}


def main():
    parser = argparse.ArgumentParser(description='Export keyless backup catalogs for server-ops-agent')
    parser.add_argument('--vaults-dir', default=os.environ.get('SERVER_OPS_VAULTS_DIR', '/etc/server-ops-agent/vaults.d'))
    parser.add_argument('--catalog-root', default=os.environ.get('SERVER_OPS_CATALOG_ROOT', '/var/lib/server-ops-agent/catalog'))
    args = parser.parse_args()

    vaults_dir = Path(args.vaults_dir)
    catalog_root = Path(args.catalog_root)
    read_gid = resolve_read_gid()
    ensure_readable_dir(catalog_root, read_gid)

    results = []
    if vaults_dir.is_dir():
        for cfg_file in sorted(vaults_dir.glob('*.json')):
            try:
                cfg = json.loads(cfg_file.read_text(encoding='utf-8'))
                if not isinstance(cfg, dict):
                    continue
                vault_id = cfg.get('id') or cfg_file.stem
                if not VAULT_ID_RE.fullmatch(vault_id):
                    continue
                cfg['id'] = vault_id
                out_dir = catalog_root / vault_id
                ensure_readable_dir(out_dir, read_gid)
                engine = cfg.get('engine')
                if engine == 'duplicity-legacy':
                    results.append(export_duplicity_legacy(cfg, out_dir, read_gid))
                elif engine == 'restic':
                    results.append(export_restic(cfg, out_dir, read_gid))
            except Exception as err:
                results.append({'vault': cfg_file.stem, 'error': str(err)[:200]})

    sys.stdout.write(json.dumps({'exported': results}, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
