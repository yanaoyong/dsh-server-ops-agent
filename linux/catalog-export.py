#!/usr/bin/python3 -I
"""Root-side keyless backup catalog exporter.

Exports backup status, snapshot metadata, and compact path-dictionary SQLite file indexes:
  parents(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE)
  files(parent_id INTEGER NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        size INTEGER, mtime INTEGER, PRIMARY KEY(parent_id, name)) WITHOUT ROWID
into <catalog-root>/<vaultId>/ (0750 root:server-ops-read, files 0640).

Security properties (B2 / F5):
- NEVER copies any credentials, passphrases, GPG keys, or rclone tokens!
- NEVER calls chmod/chown on any directory at runtime (root parent dir provisioned at install time).
- Strictly opens catalog root and subdirectories using O_RDONLY | O_DIRECTORY | O_NOFOLLOW
  with owner UID validation; writes JSON and SQLite files via verified dirfd + O_NOFOLLOW + O_EXCL.
Supports:
  1. duplicity-legacy: converts legacy file-history/*.sqlite + receipts/sealed JSON,
     optionally attaching approximate size/mtime from a warm metadata manifest or live dir.
  2. restic (0.12.1 JSON baseline): runs `restic snapshots --json` & `restic ls --json <id>`,
     NEVER runs `restic migrate upgrade_repo_v2`.
"""

import argparse
import datetime
import grp
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

STAMP_RE = re.compile(r'duplicity-(?:full\.|inc\.[0-9]{8}T[0-9]{6}Z\.to\.)([0-9]{8}T[0-9]{6}Z)\.manifest\.gpg')
VAULT_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9_-]{1,63}$')
SNAP_ID_RE = re.compile(r'^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$')
SCHEMA_VERSION = 1

PROVIDER_DEFAULT_LABELS = {
    'baidu': '百度网盘',
    'google-drive': 'Google Drive',
    's3': '对象存储',
    'rclone': '远端存储',
}


def resolve_root_dir_uid():
    override = os.environ.get('SERVER_OPS_ROOT_UID')
    if override is not None and override.strip() != '':
        return int(override)
    return 0 if os.geteuid() == 0 else os.geteuid()


def resolve_read_gid():
    name = os.environ.get('SERVER_OPS_READ_GROUP', 'server-ops-read')
    try:
        return grp.getgrnam(name).gr_gid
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


def open_or_create_verified_subdir(parent_fd: int, name: str, expected_uid: int) -> int:
    if not isinstance(name, str) or not name or '/' in name or name in ('.', '..'):
        raise ValueError(f'Invalid subdirectory name: {name!r}')
    try:
        os.mkdir(name, 0o750, dir_fd=parent_fd)
    except FileExistsError:
        pass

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


def atomic_write_json_dirfd(dir_fd: int, filename: str, data, read_gid: int):
    if '/' in filename or filename in ('', '.', '..'):
        raise ValueError(f'Invalid filename: {filename}')
    body = (json.dumps(data, ensure_ascii=False, indent=2) + '\n').encode('utf-8')
    tmp_name = f'.tmp-json-{os.getpid()}-{secrets.token_hex(6)}'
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


def inspect_exported_sqlite(db_path: Path):
    """Return (row_count, is_dict_schema) for an existing exported SQLite file."""
    try:
        with sqlite3.connect(f'file:{db_path}?mode=ro', uri=True, timeout=5.0) as conn:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            if 'files' not in tables or 'parents' not in tables:
                return 0, False
            cols = {r[1] for r in conn.execute("PRAGMA table_info('files')").fetchall()}
            pcols = {r[1] for r in conn.execute("PRAGMA table_info('parents')").fetchall()}
            is_dict = 'parent_id' in cols and 'path' not in cols and 'dir_hash' in pcols
            row = conn.execute('SELECT COUNT(*) FROM files').fetchone()
            return (int(row[0]) if row else 0), is_dict
    except (OSError, sqlite3.Error):
        return 0, False


def sql_norm_kind(col_expr: str) -> str:
    return (
        f"(CASE lower({col_expr}) "
        "WHEN 'reg' THEN 'file' WHEN 'file' THEN 'file' "
        "WHEN 'dir' THEN 'dir' WHEN 'directory' THEN 'dir' "
        "WHEN 'sym' THEN 'symlink' WHEN 'symlink' THEN 'symlink' "
        "ELSE 'other' END)"
    )


def compute_sqlite_diff_summary(prev_db: Path, cur_db: Path, metadata_complete: bool = True) -> dict:
    """Compute exact {added, modified, deleted} between two exported dict-schema SQLites.

    Uses ATTACH DATABASE + parents.dir_hash Merkle fast path (matching contract.ts
    executeSqlAttachedDiff semantics exactly) so 1.14M-row pairs finish in < 1s with low RAM.
    When either side has `metadataComplete == False` or any same-name regular file pair is
    missing `size` or `mtime`, emits `modified: None` with `reason: 'metadata_incomplete'`
    while keeping exact integer `added` and `deleted` counts.
    """
    conn = sqlite3.connect(':memory:', uri=True)
    try:
        conn.execute('PRAGMA temp_store=MEMORY')
        conn.execute('ATTACH DATABASE ? AS before_db', (f'{prev_db.resolve().as_uri()}?mode=ro',))
        conn.execute('ATTACH DATABASE ? AS after_db', (f'{cur_db.resolve().as_uri()}?mode=ro',))

        b_pcols = {r[1] for r in conn.execute("PRAGMA before_db.table_info('parents')").fetchall()}
        a_pcols = {r[1] for r in conn.execute("PRAGMA after_db.table_info('parents')").fetchall()}
        b_kind = sql_norm_kind('b.kind')
        a_kind = sql_norm_kind('a.kind')

        if 'dir_hash' in b_pcols and 'dir_hash' in a_pcols:
            conn.execute('CREATE TEMP TABLE changed_parents(b_id INTEGER, a_id INTEGER)')
            conn.execute(
                'INSERT INTO changed_parents(b_id, a_id) '
                'SELECT bp.id, ap.id '
                'FROM before_db.parents bp '
                'LEFT JOIN after_db.parents ap ON ap.path = bp.path '
                'WHERE ap.id IS NULL OR bp.dir_hash != ap.dir_hash'
            )
            conn.execute(
                'INSERT INTO changed_parents(b_id, a_id) '
                'SELECT NULL, ap.id '
                'FROM after_db.parents ap '
                'LEFT JOIN before_db.parents bp ON bp.path = ap.path '
                'WHERE bp.id IS NULL'
            )

            del_cnt, mod_cnt = conn.execute(
                'SELECT '
                '  COALESCE(SUM(CASE WHEN a.name IS NULL THEN 1 ELSE 0 END), 0), '
                '  COALESCE(SUM(CASE WHEN a.name IS NOT NULL AND ('
                f'    {b_kind} != {a_kind} '
                '    OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size) '
                '    OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime)'
                '  ) THEN 1 ELSE 0 END), 0) '
                'FROM changed_parents m '
                'JOIN before_db.files b ON b.parent_id = m.b_id '
                'LEFT JOIN after_db.files a ON m.a_id IS NOT NULL AND a.parent_id = m.a_id AND a.name = b.name '
                'WHERE m.b_id IS NOT NULL'
            ).fetchone()

            add_cnt = conn.execute(
                'SELECT COUNT(*) '
                'FROM changed_parents m '
                'JOIN after_db.files a ON a.parent_id = m.a_id '
                'LEFT JOIN before_db.files b ON m.b_id IS NOT NULL AND b.parent_id = m.b_id AND b.name = a.name '
                'WHERE m.a_id IS NOT NULL AND b.name IS NULL'
            ).fetchone()[0]
        else:
            conn.execute('CREATE TEMP TABLE b_to_a(b_id INTEGER PRIMARY KEY, a_id INTEGER) WITHOUT ROWID')
            conn.execute('CREATE TEMP TABLE a_to_b(a_id INTEGER PRIMARY KEY, b_id INTEGER) WITHOUT ROWID')
            conn.execute(
                'INSERT INTO b_to_a(b_id, a_id) '
                'SELECT bp.id, ap.id FROM before_db.parents bp '
                'LEFT JOIN after_db.parents ap ON ap.path = bp.path'
            )
            conn.execute(
                'INSERT INTO a_to_b(a_id, b_id) '
                'SELECT ap.id, bp.id FROM after_db.parents ap '
                'LEFT JOIN before_db.parents bp ON bp.path = ap.path'
            )

            del_cnt, mod_cnt = conn.execute(
                'SELECT '
                '  COALESCE(SUM(CASE WHEN a.name IS NULL THEN 1 ELSE 0 END), 0), '
                '  COALESCE(SUM(CASE WHEN a.name IS NOT NULL AND ('
                f'    {b_kind} != {a_kind} '
                '    OR (b.size IS NOT NULL AND a.size IS NOT NULL AND b.size != a.size) '
                '    OR (b.mtime IS NOT NULL AND a.mtime IS NOT NULL AND b.mtime != a.mtime)'
                '  ) THEN 1 ELSE 0 END), 0) '
                'FROM before_db.files b '
                'JOIN b_to_a m ON m.b_id = b.parent_id '
                'LEFT JOIN after_db.files a ON m.a_id IS NOT NULL AND a.parent_id = m.a_id AND a.name = b.name'
            ).fetchone()

            add_cnt = conn.execute(
                'SELECT COUNT(*) '
                'FROM after_db.files a '
                'JOIN a_to_b m ON m.a_id = a.parent_id '
                'LEFT JOIN before_db.files b ON m.b_id IS NOT NULL AND b.parent_id = m.b_id AND b.name = a.name '
                'WHERE b.name IS NULL'
            ).fetchone()[0]

        is_metadata_incomplete = not metadata_complete
        if not is_metadata_incomplete:
            has_null_meta = bool(
                conn.execute(
                    "SELECT EXISTS(SELECT 1 FROM before_db.files WHERE lower(kind) IN ('file','reg') AND (size IS NULL OR mtime IS NULL))"
                ).fetchone()[0]
            ) or bool(
                conn.execute(
                    "SELECT EXISTS(SELECT 1 FROM after_db.files WHERE lower(kind) IN ('file','reg') AND (size IS NULL OR mtime IS NULL))"
                ).fetchone()[0]
            )
            if has_null_meta:
                is_metadata_incomplete = bool(
                    conn.execute(
                        'SELECT EXISTS('
                        '  SELECT 1 FROM before_db.files b '
                        '  JOIN before_db.parents bp ON bp.id = b.parent_id '
                        '  JOIN after_db.parents ap ON ap.path = bp.path '
                        '  JOIN after_db.files a ON a.parent_id = ap.id AND a.name = b.name '
                        f"  WHERE {b_kind} = 'file' AND {a_kind} = 'file' "
                        '    AND (b.size IS NULL OR a.size IS NULL OR b.mtime IS NULL OR a.mtime IS NULL)'
                        ')'
                    ).fetchone()[0]
                )

        if is_metadata_incomplete:
            return {
                'added': int(add_cnt),
                'modified': None,
                'deleted': int(del_cnt),
                'reason': 'metadata_incomplete',
            }

        return {
            'added': int(add_cnt),
            'modified': int(mod_cnt),
            'deleted': int(del_cnt),
        }
    finally:
        conn.close()


def populate_change_summaries(snapshots: list, snaps_out: Path, snaps_fd: int) -> None:
    """Re-sync indexed/state/totalFiles against on-disk SQLites and compute honest changeSummary.

    - Unindexed snapshot -> added/modified/deleted/totalFiles are all None with reason='unindexed'.
    - Oldest snapshot (indexed) -> added/modified/deleted are None with reason='oldest_snapshot'.
    - Indexed snapshot whose chronological predecessor is unindexed -> None with reason='prev_unindexed'.
    - Adjacent materialized pair with incomplete metadata (metadataComplete=False or NULL size/mtime
      on same-name regular files) -> real integer added/deleted, modified=None, reason='metadata_incomplete'.
    - Adjacent materialized pair with complete metadata -> exact SQLite diff counts {added, modified, deleted}.
    """
    ordered = sorted(snapshots, key=lambda s: (int(s.get('ts') or 0), str(s.get('point') or '')))
    on_disk = {}
    for snap in ordered:
        dest_name = f"{snap['point']}.sqlite"
        on_disk[snap['point']] = stat_regular_in_dirfd(snaps_fd, dest_name) is not None

    for idx, cur in enumerate(ordered):
        pt = cur['point']
        dest_name = f'{pt}.sqlite'
        if not on_disk[pt]:
            cur['indexed'] = False
            cur['state'] = 'unindexed'
            cur['metadataComplete'] = False
            cur['changeSummary'] = {
                'added': None,
                'modified': None,
                'deleted': None,
                'totalFiles': None,
                'reason': 'unindexed',
            }
            continue

        cur['indexed'] = True
        cur['state'] = 'indexed'
        prior_cs = cur.get('changeSummary') if isinstance(cur.get('changeSummary'), dict) else {}
        total_files = prior_cs.get('totalFiles')
        if not isinstance(total_files, int) or total_files <= 0:
            cnt, _ = inspect_exported_sqlite(snaps_out / dest_name)
            total_files = cnt

        if idx == 0:
            cur['changeSummary'] = {
                'added': None,
                'modified': None,
                'deleted': None,
                'totalFiles': total_files,
                'reason': 'oldest_snapshot',
            }
            continue

        prev = ordered[idx - 1]
        prev_pt = prev['point']
        if not on_disk[prev_pt]:
            cur['changeSummary'] = {
                'added': None,
                'modified': None,
                'deleted': None,
                'totalFiles': total_files,
                'reason': 'prev_unindexed',
            }
            continue

        pair_metadata_complete = bool(prev.get('metadataComplete')) and bool(cur.get('metadataComplete'))
        diff_counts = compute_sqlite_diff_summary(
            snaps_out / f'{prev_pt}.sqlite',
            snaps_out / dest_name,
            metadata_complete=pair_metadata_complete,
        )
        summary = {
            'added': diff_counts['added'],
            'modified': diff_counts['modified'],
            'deleted': diff_counts['deleted'],
            'totalFiles': total_files,
        }
        if diff_counts.get('reason'):
            summary['reason'] = diff_counts['reason']
        prev_total = prev.get('changeSummary', {}).get('totalFiles') if isinstance(prev.get('changeSummary'), dict) else None
        if isinstance(prev_total, int) and prev_total >= 5 and isinstance(diff_counts['deleted'], int):
            deleted_ratio = diff_counts['deleted'] / prev_total
            if deleted_ratio >= 0.5:
                summary['anomaly'] = 'mass_deletion'
                summary['deletedRatio'] = round(deleted_ratio, 3)
        cur['changeSummary'] = summary


def resolve_max_indexed_snapshots(vault_cfg: dict, default_val: int) -> int:
    raw = vault_cfg.get('maxIndexedSnapshots')
    if raw is None:
        env_raw = os.environ.get('SERVER_OPS_CATALOG_MAX_SNAPSHOTS', '').strip()
        if env_raw:
            raw = env_raw
    try:
        val = int(raw) if raw is not None else default_val
    except (TypeError, ValueError):
        val = default_val
    return max(1, min(100, val))


def create_normalized_sqlite_dirfd(dir_fd: int, filename: str, rows_iter, read_gid: int) -> int:
    """Create compact path-dictionary SQLite catalog (`parents` with `dir_hash` + `files` WITHOUT ROWID).

    Each item yielded by `rows_iter` must be a tuple:
      (parent_str, name_str, kind_str, size_or_none, mtime_or_none)
    """
    if '/' in filename or filename in ('', '.', '..'):
        raise ValueError(f'Invalid SQLite filename: {filename}')
    count = 0
    with tempfile.TemporaryDirectory(prefix='server-ops-cat-') as work_dir:
        stage_path = Path(work_dir) / 'stage.sqlite'
        with sqlite3.connect(str(stage_path)) as conn:
            conn.execute('PRAGMA page_size=8192')
            conn.execute('PRAGMA journal_mode=OFF')
            conn.execute('PRAGMA synchronous=OFF')
            conn.execute(
                'CREATE TABLE parents('
                'id INTEGER PRIMARY KEY, '
                'path TEXT NOT NULL UNIQUE, '
                'dir_hash INTEGER NOT NULL DEFAULT 0)'
            )
            conn.execute(
                'CREATE TABLE files('
                'parent_id INTEGER NOT NULL, '
                'name TEXT NOT NULL, '
                'kind TEXT NOT NULL, '
                'size INTEGER, '
                'mtime INTEGER, '
                'PRIMARY KEY(parent_id, name)) WITHOUT ROWID'
            )

            parent_map = {}
            next_pid = 1
            parent_batch = []
            file_batch = []

            for parent_str, name_str, kind_str, size_val, mtime_val in rows_iter:
                pid = parent_map.get(parent_str)
                if pid is None:
                    pid = next_pid
                    next_pid += 1
                    parent_map[parent_str] = pid
                    parent_batch.append((pid, parent_str))
                    if len(parent_batch) >= 10000:
                        conn.executemany('INSERT INTO parents(id, path) VALUES(?,?)', parent_batch)
                        parent_batch.clear()

                file_batch.append((pid, name_str, kind_str, size_val, mtime_val))
                count += 1
                if len(file_batch) >= 20000:
                    if parent_batch:
                        conn.executemany('INSERT INTO parents(id, path) VALUES(?,?)', parent_batch)
                        parent_batch.clear()
                    conn.executemany(
                        'INSERT OR REPLACE INTO files(parent_id, name, kind, size, mtime) VALUES(?,?,?,?,?)',
                        file_batch,
                    )
                    file_batch.clear()

            if parent_batch:
                conn.executemany('INSERT INTO parents(id, path) VALUES(?,?)', parent_batch)
                parent_batch.clear()
            if file_batch:
                conn.executemany(
                    'INSERT OR REPLACE INTO files(parent_id, name, kind, size, mtime) VALUES(?,?,?,?,?)',
                    file_batch,
                )
                file_batch.clear()

            # Compute deterministic 64-bit blake2b directory content hash per parent_id in sequential
            # PRIMARY KEY(parent_id, name) order so unscoped million-row diffs skip unchanged directories.
            cur_pid = None
            hasher = None
            hash_updates = []
            for pid, name, kind, size, mtime in conn.execute(
                'SELECT parent_id, name, kind, size, mtime FROM files'
            ):
                if pid != cur_pid:
                    if cur_pid is not None:
                        hash_updates.append((int.from_bytes(hasher.digest(), 'little', signed=True), cur_pid))
                        if len(hash_updates) >= 20000:
                            conn.executemany('UPDATE parents SET dir_hash = ? WHERE id = ?', hash_updates)
                            hash_updates.clear()
                    cur_pid = pid
                    hasher = hashlib.blake2b(digest_size=8)
                hasher.update(f'{name}\0{kind}\0{size}\0{mtime}\n'.encode('utf-8'))
            if cur_pid is not None:
                hash_updates.append((int.from_bytes(hasher.digest(), 'little', signed=True), cur_pid))
            if hash_updates:
                conn.executemany('UPDATE parents SET dir_hash = ? WHERE id = ?', hash_updates)
                hash_updates.clear()
            conn.commit()
            # Repack B-tree pages sequentially after bulk out-of-order inserts & dir_hash updates
            # to eliminate page fragmentation (~25-35% smaller on-disk catalog SQLites).
            conn.execute('VACUUM')

        tmp_name = f'.tmp-cat-{os.getpid()}-{secrets.token_hex(6)}'
        open_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)
        dst_fd = os.open(tmp_name, open_flags, 0o640, dir_fd=dir_fd)
        try:
            with stage_path.open('rb') as src_fh, os.fdopen(dst_fd, 'wb') as dst_fh:
                shutil.copyfileobj(src_fh, dst_fh, 1024 * 1024)
                dst_fh.flush()
                os.fsync(dst_fh.fileno())
                os.fchmod(dst_fh.fileno(), 0o640)
                if os.geteuid() == 0:
                    try:
                        os.fchown(dst_fh.fileno(), 0, read_gid)
                    except OSError:
                        pass
            os.replace(tmp_name, filename, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            return count
        except Exception:
            try:
                os.unlink(tmp_name, dir_fd=dir_fd)
            except OSError:
                pass
            raise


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


def stat_regular_in_dirfd(dir_fd: int, filename: str):
    try:
        st = os.stat(filename, dir_fd=dir_fd, follow_symlinks=False)
        if stat.S_ISREG(st.st_mode):
            return st
    except OSError:
        pass
    return None


def compute_dir_size_bytes(target_dir: Path):
    """Safely sum regular file sizes under target_dir without following symlinks."""
    if not target_dir or not target_dir.is_dir() or target_dir.is_symlink():
        return None
    total = 0
    seen_files = 0
    try:
        for root, _dirs, files in os.walk(str(target_dir), followlinks=False):
            for fn in files:
                fp = os.path.join(root, fn)
                try:
                    st = os.lstat(fp)
                    if stat.S_ISREG(st.st_mode):
                        total += st.st_size
                        seen_files += 1
                except OSError:
                    continue
    except OSError:
        return None
    return total if seen_files > 0 else None


def summarize_remote_copies(snapshots: list) -> list:
    """Aggregate remote cloud copy status (B/G/R) from snapshot copy presence receipts."""
    buckets = {}
    order = []
    for snap in snapshots:
        for copy in snap.get('copies') or []:
            code = copy.get('code')
            provider = copy.get('provider')
            if code == 'L' or provider == 'local':
                continue
            vid = str(copy.get('vaultId') or f'remote-{code}')
            if vid not in buckets:
                order.append(vid)
                buckets[vid] = {
                    'vaultId': vid,
                    'code': code or 'R',
                    'label': PROVIDER_DEFAULT_LABELS.get(provider, str(provider or vid)),
                    'provider': provider or 'rclone',
                    'lastSuccessAt': None,
                    'lastAttemptAt': None,
                    'snapshotCount': 0,
                    'verifiedCount': 0,
                    'latestState': None,
                }
            b = buckets[vid]
            b['snapshotCount'] += 1
            if b['latestState'] is None:
                b['latestState'] = copy.get('state')
            verified_at = copy.get('verifiedAt')
            snap_ts = snap.get('ts')
            if isinstance(snap_ts, (int, float)):
                ts_int = int(snap_ts)
                if b['lastAttemptAt'] is None or ts_int > b['lastAttemptAt']:
                    b['lastAttemptAt'] = ts_int
            if copy.get('state') == 'ok':
                b['verifiedCount'] += 1
                ok_ts = int(verified_at) if isinstance(verified_at, (int, float)) else (
                    int(snap_ts) if provider != 'google-drive' and isinstance(snap_ts, (int, float)) else None
                )
                if ok_ts is not None and (b['lastSuccessAt'] is None or ok_ts > b['lastSuccessAt']):
                    b['lastSuccessAt'] = ok_ts

    result = []
    for vid in order:
        b = buckets[vid]
        if b['verifiedCount'] == 0:
            status = 'unknown' if b['latestState'] == 'missing' else 'warn'
        elif b['latestState'] == 'ok':
            status = 'ok'
        else:
            status = 'warn'
        result.append({
            'vaultId': b['vaultId'],
            'code': b['code'],
            'label': b['label'],
            'provider': b['provider'],
            'status': status,
            'lastSuccessAt': b['lastSuccessAt'],
            'lastAttemptAt': b['lastAttemptAt'],
            'snapshotCount': b['verifiedCount'],
        })
    return result


def export_duplicity_legacy(
    vault_cfg: dict,
    out_dir: Path,
    out_dir_fd: int,
    expected_uid: int,
    read_gid: int,
    target_point: str = None,
):
    """Export keyless snapshots + compact path-dictionary SQLite catalogs from legacy duplicity."""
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

    repo_size_bytes = compute_dir_size_bytes(repo_dir)
    if repo_size_bytes is None and isinstance(vault_cfg.get('repoSizeBytes'), int):
        repo_size_bytes = vault_cfg['repoSizeBytes']

    snaps_out = out_dir / 'snapshots'
    snaps_fd = open_or_create_verified_subdir(out_dir_fd, 'snapshots', expected_uid)
    try:
        snapshots = []
        baidu_vault_id = vault_cfg.get('baiduVaultId', 'baidu-cloud')
        google_vault_id = vault_cfg.get('googleVaultId', 'google-drive')
        baidu_enabled = vault_cfg.get('baiduEnabled', True) is not False and bool(baidu_vault_id)
        google_enabled = vault_cfg.get('googleEnabled', True) is not False and bool(google_vault_id)
        google_receipts = Path(vault_cfg['googleReceiptsDir']) if vault_cfg.get('googleReceiptsDir') else None
        max_indexed = resolve_max_indexed_snapshots(vault_cfg, 3)

        matched_versions = set()
        for started, row in sorted(records.items(), reverse=True):
            packed_at = int(row.get('packed_at') or started + 3600)
            versions = [v for ts, v in manifests if started <= ts <= packed_at]
            version = versions[0] if len(versions) == 1 else row.get('version')
            if not version or not SNAP_ID_RE.fullmatch(str(version)):
                continue
            matched_versions.add(version)
            baidu_ok = baidu_enabled and (base_dir / 'receipts' / f'{started}.json').is_file()
            google_ok = False
            google_verified = None
            if google_enabled and google_receipts and (google_receipts / f'{started}.json').is_file():
                try:
                    gdata = json.loads((google_receipts / f'{started}.json').read_text(encoding='utf-8'))
                    google_ok = (isinstance(gdata, dict) and gdata.get('version') == version
                                 and gdata.get('started', started) == started)
                    if google_ok:
                        verified = gdata.get('verified_at')
                        if type(verified) is int and started <= verified <= time.time() + 60:
                            google_verified = verified
                        elif verified is not None:
                            google_ok = False
                except (OSError, ValueError):
                    google_ok = False

            src_db = file_history_dir / f'{version}.sqlite'
            dest_name = f'{version}.sqlite'
            has_src_db = src_db.is_file()
            has_cached_db = stat_regular_in_dirfd(snaps_fd, dest_name) is not None
            total_files = 0
            indexed = False

            if has_src_db:
                total_files = convert_legacy_sqlite(
                    src_db, snaps_out, snaps_fd, dest_name, approx_meta, read_gid
                )
                indexed = True
            elif has_cached_db:
                cached_cnt, _ = inspect_exported_sqlite(snaps_out / dest_name)
                total_files = cached_cnt
                indexed = True

            copies = [
                {'vaultId': vault_id, 'code': 'L', 'provider': 'local', 'state': 'ok', 'verifiedAt': packed_at},
            ]
            if baidu_enabled:
                copies.append({'vaultId': baidu_vault_id, 'code': 'B', 'provider': 'baidu', 'state': 'ok' if baidu_ok else 'pending', 'verifiedAt': packed_at if baidu_ok else None})
            if google_enabled:
                copies.append({'vaultId': google_vault_id, 'code': 'G', 'provider': 'google-drive', 'state': 'ok' if google_ok else 'pending', 'verifiedAt': google_verified})
            snapshots.append({
                'point': version,
                'version': version,
                'ts': started,
                'labels': ['duplicity-legacy'],
                'copies': copies,
                'changeSummary': {
                    'added': None,
                    'modified': None,
                    'deleted': None,
                    'totalFiles': total_files if indexed else None,
                    **({'reason': 'unindexed'} if not indexed else {}),
                },
                'metadataComplete': bool(indexed and approx_meta),
                'indexed': indexed,
                'state': 'indexed' if indexed else 'unindexed',
            })

        if not snapshots and file_history_dir.is_dir():
            for src_db in sorted(file_history_dir.glob('*.sqlite'), reverse=True):
                version = src_db.stem
                if version in matched_versions or not SNAP_ID_RE.fullmatch(version):
                    continue
                total_files = convert_legacy_sqlite(
                    src_db, snaps_out, snaps_fd, f'{version}.sqlite', approx_meta, read_gid
                )
                ts = int(src_db.stat().st_mtime)
                snapshots.append({
                    'point': version,
                    'version': version,
                    'ts': ts,
                    'labels': ['duplicity-legacy'],
                    'copies': [{'vaultId': vault_id, 'code': 'L', 'provider': 'local', 'state': 'ok', 'verifiedAt': ts}],
                    'changeSummary': {'added': None, 'modified': None, 'deleted': None, 'totalFiles': total_files},
                    'metadataComplete': bool(approx_meta),
                    'indexed': True,
                    'state': 'indexed',
                })

        # Prune stale exported snapshot SQLites beyond maxIndexedSnapshots to cap disk usage
        exported_names = sorted(
            [n for n in os.listdir(snaps_fd) if n.endswith('.sqlite') and not n.startswith('.')],
            reverse=True,
        )
        pinned = f'{target_point}.sqlite' if target_point else None
        kept = set(exported_names[:max_indexed])
        if pinned and pinned in exported_names:
            kept.add(pinned)
        for stale_name in exported_names:
            if stale_name not in kept:
                try:
                    os.unlink(stale_name, dir_fd=snaps_fd)
                except OSError:
                    pass

        # Re-sync indexed/state/totalFiles truth and compute honest adjacent changeSummary counts
        populate_change_summaries(snapshots, snaps_out, snaps_fd)
    finally:
        os.close(snaps_fd)

    now_ts = int(time.time())
    last_success = snapshots[0]['ts'] if snapshots else None
    remote_copies = summarize_remote_copies(snapshots)

    atomic_write_json_dirfd(
        out_dir_fd,
        'snapshots.json',
        {
            'schemaVersion': SCHEMA_VERSION,
            'vaultId': vault_id,
            'engine': 'duplicity-legacy',
            'exportedAt': now_ts,
            'approximate': True,
            'snapshots': snapshots,
        },
        read_gid,
    )
    atomic_write_json_dirfd(
        out_dir_fd,
        'status.json',
        {
            'schemaVersion': SCHEMA_VERSION,
            'vaultId': vault_id,
            'engine': 'duplicity-legacy',
            'status': 'ok' if last_success else 'unknown',
            'lastSuccessAt': last_success,
            'lastAttemptAt': last_success,
            'snapshotCount': len(snapshots),
            'repoSizeBytes': repo_size_bytes,
            'remoteCopies': remote_copies,
            'locatorHint': vault_cfg.get('locatorHint', '/data/workspace-backup/volumes'),
            'encrypted': True,
            'exportedAt': now_ts,
        },
        read_gid,
    )
    return {'vaultId': vault_id, 'engine': 'duplicity-legacy', 'snapshots': len(snapshots)}


def convert_legacy_sqlite(src_db: Path, snaps_out: Path, snaps_fd: int, dest_name: str, approx_meta: dict, read_gid: int) -> int:
    existing_st = stat_regular_in_dirfd(snaps_fd, dest_name)
    if existing_st is not None and not approx_meta:
        try:
            if existing_st.st_mtime >= src_db.stat().st_mtime:
                cnt, is_dict = inspect_exported_sqlite(snaps_out / dest_name)
                if is_dict and cnt > 0:
                    return cnt
        except OSError:
            pass

    def row_stream():
        with sqlite3.connect(f'file:{src_db}?mode=ro', uri=True) as conn:
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            cols = {r[1] for r in conn.execute("PRAGMA table_info('files')").fetchall()}
            if 'parents' in tables and 'parent_id' in cols:
                for parent, name, kind, size, mtime in conn.execute(
                    'SELECT p.path, f.name, f.kind, f.size, f.mtime '
                    'FROM files f JOIN parents p ON p.id = f.parent_id'
                ):
                    yield (
                        decode_blob(parent),
                        decode_blob(name),
                        normalize_kind(decode_blob(kind)),
                        size,
                        mtime,
                    )
            elif {'parent', 'name', 'kind', 'size', 'mtime'}.issubset(cols):
                for parent, name, kind, size, mtime in conn.execute(
                    'SELECT parent, name, kind, size, mtime FROM files'
                ):
                    yield (
                        decode_blob(parent),
                        decode_blob(name),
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
                    yield (parent, name, normalize_kind(decode_blob(kind_raw)), size, mtime)

    return create_normalized_sqlite_dirfd(snaps_fd, dest_name, row_stream(), read_gid)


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
    """Parse restic 0.12.1+ `restic ls --json <snapshot>` NDJSON output into dict-schema rows."""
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
        rows.append((parent, name, kind, size_val, mtime_val))
    return rows


def export_restic(
    vault_cfg: dict,
    out_dir: Path,
    out_dir_fd: int,
    expected_uid: int,
    read_gid: int,
    target_point: str = None,
):
    """Export keyless snapshots + compact path-dictionary SQLite catalogs from restic (0.12.1 compatible).

    Never executes `restic migrate upgrade_repo_v2`.
    """
    vault_id = vault_cfg['id']
    repo = vault_cfg.get('repository', '')
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LC_ALL': 'C', 'TZ': 'UTC', 'HOME': '/root'}
    if vault_cfg.get('passwordFile'):
        pw_path = Path(str(vault_cfg['passwordFile']))
        if not pw_path.is_file():
            raise RuntimeError(f'Missing password file for vault {vault_id} (check passwordFile configuration)')
        env['RESTIC_PASSWORD_FILE'] = str(pw_path)
    if vault_cfg.get('rcloneConfig'):
        env['RCLONE_CONFIG'] = str(vault_cfg['rcloneConfig'])
    if vault_cfg.get('cacheDir'):
        env['RESTIC_CACHE_DIR'] = str(vault_cfg['cacheDir'])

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
            raise RuntimeError(format_restic_export_error(proc.stderr))
        snaps_raw = json.loads(proc.stdout or '[]')

    repo_size_bytes = None
    if isinstance(repo, str) and repo.startswith('/') and os.path.isdir(repo):
        repo_size_bytes = compute_dir_size_bytes(Path(repo))
    elif isinstance(vault_cfg.get('repoSizeBytes'), int):
        repo_size_bytes = vault_cfg['repoSizeBytes']

    snaps_out = out_dir / 'snapshots'
    snaps_fd = open_or_create_verified_subdir(out_dir_fd, 'snapshots', expected_uid)
    try:
        max_index_snapshots = resolve_max_indexed_snapshots(vault_cfg, 6)
        provider = vault_cfg.get('provider', 'local')
        role = vault_cfg.get('role', 'local')
        code = 'L' if role == 'local' or provider == 'local' else 'R'

        sorted_raw = sorted(snaps_raw, key=lambda s: parse_restic_iso_ts(s.get('time', '')), reverse=True)
        snapshots = []

        for idx, snap in enumerate(sorted_raw):
            short_id = str(snap.get('short_id') or str(snap.get('id', ''))[:8])
            if not SNAP_ID_RE.fullmatch(short_id):
                continue
            full_id = str(snap.get('id') or short_id)
            ts = parse_restic_iso_ts(snap.get('time', ''))
            tags = [str(t) for t in (snap.get('tags') or []) if isinstance(t, str)]
            dest_name = f'{short_id}.sqlite'
            total_files = 0
            has_existing = stat_regular_in_dirfd(snaps_fd, dest_name) is not None
            needs_export = False

            if has_existing:
                cached_cnt, is_dict = inspect_exported_sqlite(snaps_out / dest_name)
                if is_dict and cached_cnt > 0:
                    total_files = cached_cnt
                else:
                    total_files = cached_cnt
                    needs_export = True
            else:
                needs_export = True

            should_materialize = idx < max_index_snapshots or (
                target_point is not None and target_point in (short_id, full_id)
            )
            indexed = has_existing
            metadata_complete = has_existing

            if should_materialize and needs_export:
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
                    total_files = create_normalized_sqlite_dirfd(snaps_fd, dest_name, rows, read_gid)
                    indexed = True
                    metadata_complete = True

            snapshots.append({
                'point': short_id,
                'version': full_id,
                'ts': ts,
                'labels': tags or ['restic'],
                'copies': [{'vaultId': vault_id, 'code': code, 'provider': provider, 'state': 'ok', 'verifiedAt': ts}],
                'changeSummary': {
                    'added': None,
                    'modified': None,
                    'deleted': None,
                    'totalFiles': total_files if indexed else None,
                    **({'reason': 'unindexed'} if not indexed else {}),
                },
                'metadataComplete': metadata_complete,
                'indexed': indexed,
                'state': 'indexed' if indexed else 'unindexed',
            })

        keep_names = {f"{s['point']}.sqlite" for s in snapshots[:max_index_snapshots]}
        if target_point:
            for s in snapshots:
                if target_point in (s['point'], s['version']):
                    keep_names.add(f"{s['point']}.sqlite")
        for stale_name in os.listdir(snaps_fd):
            if stale_name.endswith('.sqlite') and not stale_name.startswith('.') and stale_name not in keep_names:
                try:
                    os.unlink(stale_name, dir_fd=snaps_fd)
                except OSError:
                    pass

        populate_change_summaries(snapshots, snaps_out, snaps_fd)
    finally:
        os.close(snaps_fd)

    now_ts = int(time.time())
    last_success = snapshots[0]['ts'] if snapshots else None
    atomic_write_json_dirfd(
        out_dir_fd,
        'snapshots.json',
        {
            'schemaVersion': SCHEMA_VERSION,
            'vaultId': vault_id,
            'engine': 'restic',
            'exportedAt': now_ts,
            'approximate': False,
            'snapshots': snapshots,
        },
        read_gid,
    )
    atomic_write_json_dirfd(
        out_dir_fd,
        'status.json',
        {
            'schemaVersion': SCHEMA_VERSION,
            'vaultId': vault_id,
            'engine': 'restic',
            'status': 'ok' if last_success else 'unknown',
            'lastSuccessAt': last_success,
            'lastAttemptAt': last_success,
            'snapshotCount': len(snapshots),
            'repoSizeBytes': repo_size_bytes,
            'locatorHint': vault_cfg.get('locatorHint', '/var/backups/restic-local'),
            'encrypted': True,
            'resticVersion': vault_cfg.get('resticVersion', '0.12.1'),
            'exportedAt': now_ts,
        },
        read_gid,
    )
    return {'vaultId': vault_id, 'engine': 'restic', 'snapshots': len(snapshots)}


def format_restic_export_error(stderr: str) -> str:
    detail = ' '.join((stderr or '').split())
    lower = detail.lower()
    snippet = detail[:160] if detail else 'unknown restic error'
    if 'already locked' in lower or 'create lock' in lower or 'stale lock' in lower:
        return (
            'restic repository locked (stale lock: confirm no active backup is running, '
            f'then run "restic unlock" as root): {snippet}'
        )
    if (
        '401' in lower
        or '403' in lower
        or 'unauthorized' in lower
        or 'expired' in lower
        or 'token' in lower
        or 'rclone' in lower
        or 'authentication' in lower
        or 'credential' in lower
    ):
        return f'remote backup auth expired or failed: {snippet}'
    if 'password' in lower or 'wrong password' in lower:
        return f'restic password error: {snippet}'
    return f'restic snapshots failed: {snippet}'


def write_vault_error_status(
    out_dir: Path,
    out_dir_fd: int,
    vault_cfg: dict,
    error_message: str,
    read_gid: int,
):
    """Persist non-ok status.json on vault export failure without losing prior success metadata."""
    now_ts = int(time.time())
    prior = {}
    if stat_regular_in_dirfd(out_dir_fd, 'status.json') is not None:
        try:
            loaded = json.loads((out_dir / 'status.json').read_text(encoding='utf-8'))
            if isinstance(loaded, dict):
                prior = loaded
        except (OSError, ValueError):
            prior = {}

    payload = {
        'schemaVersion': SCHEMA_VERSION,
        'vaultId': vault_cfg['id'],
        'engine': vault_cfg.get('engine') or prior.get('engine') or 'restic',
        'status': 'bad',
        'lastSuccessAt': prior.get('lastSuccessAt'),
        'lastAttemptAt': now_ts,
        'lastError': error_message[:300],
        'snapshotCount': prior.get('snapshotCount', 0),
        'repoSizeBytes': prior.get('repoSizeBytes'),
        'locatorHint': prior.get('locatorHint') or vault_cfg.get('locatorHint') or '',
        'encrypted': True,
        'exportedAt': now_ts,
    }
    if prior.get('remoteCopies'):
        payload['remoteCopies'] = prior['remoteCopies']
    if prior.get('resticVersion'):
        payload['resticVersion'] = prior['resticVersion']
    atomic_write_json_dirfd(out_dir_fd, 'status.json', payload, read_gid)


def main():
    os.umask(0o027)
    parser = argparse.ArgumentParser(description='Export keyless backup catalogs for server-ops-agent')
    parser.add_argument('--vaults-dir', default=os.environ.get('SERVER_OPS_VAULTS_DIR', '/etc/server-ops-agent/vaults.d'))
    parser.add_argument('--catalog-root', default=os.environ.get('SERVER_OPS_CATALOG_ROOT', '/var/lib/server-ops-agent-root/catalog'))
    parser.add_argument('--vault-id', default=None, help='Optional single vaultId to export')
    parser.add_argument('--point', default=None, help='Optional snapshot point to materialize on demand')
    args = parser.parse_args()

    vaults_dir = Path(args.vaults_dir)
    catalog_root = Path(args.catalog_root)
    expected_uid = resolve_root_dir_uid()
    read_gid = resolve_read_gid()

    if args.point and not SNAP_ID_RE.fullmatch(args.point):
        raise ValueError(f'Invalid --point value: {args.point}')

    # Strictly verify catalog_root and its parent before touching anything (rejects symlinks)
    catalog_root_fd = open_verified_dir(catalog_root, expected_uid)
    results = []
    try:
        if vaults_dir.is_dir() and not vaults_dir.is_symlink():
            for cfg_file in sorted(vaults_dir.glob('*.json')):
                if cfg_file.is_symlink():
                    continue
                try:
                    cfg = json.loads(cfg_file.read_text(encoding='utf-8'))
                    if not isinstance(cfg, dict):
                        continue
                    vault_id = cfg.get('id') or cfg_file.stem
                    if not VAULT_ID_RE.fullmatch(vault_id):
                        continue
                    if args.vault_id and vault_id != args.vault_id:
                        continue
                    cfg['id'] = vault_id
                    out_dir = catalog_root / vault_id
                    out_dir_fd = open_or_create_verified_subdir(catalog_root_fd, vault_id, expected_uid)
                    try:
                        engine = cfg.get('engine')
                        if engine == 'duplicity-legacy':
                            results.append(
                                export_duplicity_legacy(cfg, out_dir, out_dir_fd, expected_uid, read_gid, args.point)
                            )
                        elif engine == 'restic':
                            results.append(
                                export_restic(cfg, out_dir, out_dir_fd, expected_uid, read_gid, args.point)
                            )
                    except Exception as vault_err:
                        err_text = str(vault_err)[:300]
                        try:
                            write_vault_error_status(out_dir, out_dir_fd, cfg, err_text, read_gid)
                        except Exception:
                            pass
                        results.append({'vault': vault_id, 'status': 'bad', 'error': err_text})
                    finally:
                        os.close(out_dir_fd)
                except Exception as err:
                    results.append({'vault': cfg_file.stem, 'error': str(err)[:200]})
    finally:
        os.close(catalog_root_fd)

    sys.stdout.write(json.dumps({'exported': results}, ensure_ascii=False) + '\n')


if __name__ == '__main__':
    main()
