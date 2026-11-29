#!/usr/bin/env node
/**
 * Gate C · 100% Read-Only Live Host Verification (`verify-live.mjs`)
 *
 * Performs headless, non-interactive, strictly read-only verification against a deployed
 * Linux host running `dsh-server-ops-agent`. Directly reuses `test/invariants/index.ts`.
 *
 * NEVER writes to or modifies any remote file or service. NEVER auto-rolls back.
 *
 * Usage:
 *   node scripts/verify-live.mjs --host <ssh-target> [--out <json-path>] [--local-dist <path>] [--timeout-ms <ms>]
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  assertBackupHonesty,
  assertChangeSummaryHonesty,
  assertNoBlindExtrapolation,
  assertNoNullDeltaLeak,
  assertReportIntegrity,
  assertTopDirsMountIsolation,
  assertUnindexedHonesty
} from '../test/invariants/index.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const args = {
    host: '',
    out: '',
    localDist: path.join(repoRoot, 'dist/workspace-tool.js'),
    timeoutMs: 8_000,
    jsonStdout: false
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token === '--host' && argv[i + 1]) {
      args.host = argv[++i]
    } else if (token === '--out' && argv[i + 1]) {
      args.out = argv[++i]
    } else if (token === '--local-dist' && argv[i + 1]) {
      args.localDist = path.resolve(argv[++i])
    } else if (token === '--timeout-ms' && argv[i + 1]) {
      args.timeoutMs = Math.max(3000, Number.parseInt(argv[++i], 10) || 8_000)
    } else if (token === '--json') {
      args.jsonStdout = true
    } else if (token === '-h' || token === '--help') {
      console.log(
        'Usage: node scripts/verify-live.mjs --host <ssh-target> [--out <json-path>] [--local-dist <path>] [--timeout-ms <ms>] [--json]'
      )
      process.exit(0)
    }
  }
  if (!args.host) {
    console.error('Error: --host <ssh-target> is required.')
    process.exit(2)
  }
  return args
}

function runSshReadOnly(host, remoteCmd, timeoutMs = 25_000) {
  const t0 = performance.now()
  const proc = spawnSync(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=8',
      '-o',
      'StrictHostKeyChecking=accept-new',
      host,
      remoteCmd
    ],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024
    }
  )
  const durationMs = Math.round(performance.now() - t0)
  if (proc.error) {
    const isTimeout = proc.error.code === 'ETIMEDOUT'
    return {
      ok: false,
      timedOut: isTimeout,
      status: proc.status,
      stdout: proc.stdout || '',
      stderr: proc.stderr || String(proc.error.message || proc.error),
      durationMs
    }
  }
  return {
    ok: proc.status === 0,
    timedOut: false,
    status: proc.status,
    stdout: proc.stdout || '',
    stderr: proc.stderr || '',
    durationMs
  }
}

async function checkLocalInject(localDistPath) {
  const t0 = performance.now()
  if (!existsSync(localDistPath)) {
    return {
      id: 'C1-local-inject',
      name: 'Local dist/workspace-tool.js Cordis inject includes userQuestions',
      status: 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: `File not found: ${localDistPath}`
    }
  }
  try {
    const mod = await import(pathToFileURL(localDistPath).href)
    const inj = mod.inject
    const hasUserQuestions =
      (Array.isArray(inj) && inj.includes('userQuestions')) ||
      (typeof inj === 'object' &&
        inj !== null &&
        !Array.isArray(inj) &&
        ((Array.isArray(inj.required) && inj.required.includes('userQuestions')) ||
          (Array.isArray(inj.optional) && inj.optional.includes('userQuestions'))))

    return {
      id: 'C1-local-inject',
      name: 'Local dist/workspace-tool.js Cordis inject includes userQuestions',
      status: hasUserQuestions ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: hasUserQuestions
        ? `inject=${JSON.stringify(inj)} includes "userQuestions"`
        : `inject=${JSON.stringify(inj)} omits "userQuestions" (causes real Cordis 4.1.0 proxy crash on write confirmation)`,
      metrics: { inject: inj }
    }
  } catch (err) {
    return {
      id: 'C1-local-inject',
      name: 'Local dist/workspace-tool.js Cordis inject includes userQuestions',
      status: 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: `Failed to import ${localDistPath}: ${String(err)}`
    }
  }
}

/**
 * Single batched read-only SSH probe collecting all fast RPCs, system facts, ledger metadata,
 * st_dev checks, disk breakdown, security posture, and finally bounded diff checks.
 */
function collectBatchedLiveBundle(host, diffTimeoutMs) {
  const diffTimeoutSec = Math.max(3, Math.ceil(diffTimeoutMs / 1000))
  const pyProbe = `
import json, os, sqlite3, stat, subprocess, time

DIFF_TIMEOUT_SEC = ${diffTimeoutSec}

def call_rpc(action, data=None, timeout_sec=10):
    req = json.dumps({"protocolVersion": 1, "action": action, "data": data or {}}) + "\\n"
    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            ["/usr/local/bin/dsh-server-ops"],
            input=req,
            capture_output=True,
            text=True,
            timeout=timeout_sec,
        )
        ms = int((time.monotonic() - t0) * 1000)
        if proc.returncode != 0:
            return {"ok": False, "timedOut": False, "durationMs": ms, "error": f"exit {proc.returncode}: {proc.stderr.strip()[:200]}"}
        parsed = json.loads(proc.stdout.strip())
        if not parsed.get("ok"):
            return {"ok": False, "timedOut": False, "durationMs": ms, "error": parsed.get("error") or "ok=false", "errorCode": parsed.get("errorCode"), "raw": parsed}
        return {"ok": True, "timedOut": False, "durationMs": ms, "data": parsed.get("data")}
    except subprocess.TimeoutExpired:
        ms = int((time.monotonic() - t0) * 1000)
        return {"ok": False, "timedOut": True, "durationMs": ms, "error": f"RPC {action} timed out after {timeout_sec}s"}
    except Exception as err:
        ms = int((time.monotonic() - t0) * 1000)
        return {"ok": False, "timedOut": False, "durationMs": ms, "error": str(err)[:240]}

out = {"nowTs": int(time.time())}

# 1. Fast read-only RPCs first (before any potentially blocking million-row diff!)
out["rpcs"] = {}
out["rpcs"]["overview"] = call_rpc("overview", {}, 10)
out["rpcs"]["vaultStatus"] = call_rpc("vault.status", {}, 10)
out["rpcs"]["snapshotList"] = call_rpc("snapshot.list", {"limit": 30}, 10)
out["rpcs"]["rootHistory"] = call_rpc("resource-history", {"resource": "mount:/", "range": "24h", "includeTopDirs": True}, 10)
out["rpcs"]["reportList"] = call_rpc("activity-list", {"kind": "report", "limit": 2}, 10)
out["rpcs"]["agentRuns"] = call_rpc("agent.runs", {"limit": 10}, 10)
out["rpcs"]["oncallConfig"] = call_rpc("oncall.config.status", {}, 10)

rep_details = {}
if out["rpcs"]["reportList"]["ok"]:
    for item in (out["rpcs"]["reportList"]["data"].get("items") or [])[:2]:
        rid = item.get("id")
        if rid:
            rep_details[rid] = call_rpc("report-detail", {"id": rid}, 10)
out["rpcs"]["reportDetails"] = rep_details

# 2. Root fs device id & st_dev map for mounts + topDirs
try:
    out["rootStDev"] = os.stat("/").st_dev
except OSError:
    out["rootStDev"] = None

stat_targets = {"/"}
if out["rpcs"]["overview"]["ok"]:
    for m in (out["rpcs"]["overview"]["data"].get("metrics", {}).get("mounts") or []):
        if isinstance(m.get("mount"), str):
            stat_targets.add(m["mount"])
if out["rpcs"]["rootHistory"]["ok"]:
    for d in (out["rpcs"]["rootHistory"]["data"].get("topDirs") or []):
        if isinstance(d.get("path"), str):
            stat_targets.add(d["path"])

st_devs = {}
for p in sorted(stat_targets):
    try:
        st_devs[p] = os.stat(p).st_dev
    except OSError:
        st_devs[p] = None
out["stDevs"] = st_devs

# 3. Exported catalog sqlite filenames + schema inspection (read-only)
exported_sqlites = []
for root in ("/var/lib/server-ops-agent-root/catalog", "/data/server-ops-agent-root/catalog"):
    if os.path.isdir(root):
        for vault in sorted(os.listdir(root)):
            sdir = os.path.join(root, vault, "snapshots")
            if os.path.isdir(sdir):
                for fn in sorted(os.listdir(sdir)):
                    if fn.endswith(".sqlite") and not fn.startswith("."):
                        fp = os.path.join(sdir, fn)
                        try:
                            sz = os.stat(fp).st_size
                        except OSError:
                            sz = 0
                        has_parents = False
                        has_redundant_path = False
                        try:
                            c = sqlite3.connect(f"file:{fp}?mode=ro", uri=True, timeout=2.0)
                            tbls = {r[0] for r in c.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
                            cols = {r[1] for r in c.execute("PRAGMA table_info('files')").fetchall()}
                            has_parents = "parents" in tbls and "parent_id" in cols
                            has_redundant_path = "path" in cols
                            c.close()
                        except Exception:
                            pass
                        exported_sqlites.append({
                            "vault": vault,
                            "point": fn[:-7],
                            "bytes": sz,
                            "mb": round(sz / (1024 * 1024), 1),
                            "hasParentsDict": has_parents,
                            "hasRedundantPath": has_redundant_path,
                        })
out["exportedSqlites"] = exported_sqlites
exported_by_point = {s["point"]: s for s in exported_sqlites}
exported_points = set(exported_by_point.keys())

# 4. Ledger read-only facts
ledger_path = "/var/lib/server-ops-agent/ledger.sqlite"
out["ledger"] = {"exists": os.path.isfile(ledger_path)}
if os.path.isfile(ledger_path):
    try:
        conn = sqlite3.connect(f"file:{ledger_path}?mode=ro", uri=True, timeout=3.0)
        row = conn.execute("SELECT MAX(ts), COUNT(*) FROM directory_sizes").fetchone()
        out["ledger"]["maxDirSizesTs"] = row[0] if row else None
        out["ledger"]["dirSizesCount"] = row[1] if row else 0
        rep_rows = conn.execute("SELECT id, date, window_start, window_end FROM daily_reports ORDER BY generated_at DESC LIMIT 3").fetchall()
        rep_counts = {}
        for rid, rdate, ws, we in rep_rows:
            cnt = conn.execute("SELECT COUNT(*) FROM samples WHERE ts >= ? AND ts < ?", (ws, we)).fetchone()[0]
            rep_counts[rid] = {"date": rdate, "windowStart": ws, "windowEnd": we, "sampleCount": int(cnt)}
        out["ledger"]["reportWindowSamples"] = rep_counts
        conn.close()
    except Exception as err:
        out["ledger"]["error"] = str(err)[:200]

# 5. Disk usage itemized (MB + st_dev)
def du_mb(p):
    if not os.path.exists(p):
        return None
    try:
        st = os.stat(p)
        proc = subprocess.run(["du", "-sm", p], capture_output=True, text=True, timeout=15)
        mb = int(proc.stdout.split()[0]) if proc.returncode == 0 and proc.stdout.strip() else None
        return {"path": p, "mb": mb, "stDev": st.st_dev, "onRootFs": st.st_dev == out["rootStDev"]}
    except Exception:
        return None

out["disk"] = {
    "runtime": du_mb("/opt/server-ops-agent"),
    "ledger": du_mb("/var/lib/server-ops-agent"),
    "rootState": du_mb("/var/lib/server-ops-agent-root"),
    "catalog": du_mb("/var/lib/server-ops-agent-root/catalog"),
    "restores": du_mb("/var/lib/server-ops-agent-root/restores"),
    "results": du_mb("/var/lib/server-ops-agent-root/results"),
    "probes": du_mb("/var/lib/server-ops-agent-root/probes"),
}

# Restores TTL check (> 24h old entries)
expired_restores = []
for rroot in ("/var/lib/server-ops-agent-root/restores", "/data/server-ops-agent-root/restores"):
    if os.path.isdir(rroot):
        for entry in os.listdir(rroot):
            ep = os.path.join(rroot, entry)
            try:
                age = out["nowTs"] - int(os.stat(ep).st_mtime)
                if age > 86400:
                    expired_restores.append({"path": ep, "ageSec": age})
            except OSError:
                pass
out["expiredRestores"] = expired_restores

# 6. Security checks
def run_out(cmd):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=5)
        return p.stdout.strip() if p.returncode == 0 else None
    except Exception:
        return None

groups_str = run_out(["id", "-nG", "server-ops"]) or ""
oncall_groups_str = run_out(["id", "-nG", "server-ops-oncall"]) or ""
oncall_uid_str = run_out(["id", "-u", "server-ops-oncall"]) or ""
failed_units_str = run_out(["systemctl", "list-units", "--failed", "--no-legend", "--no-pager", "--plain"]) or ""
svc_show = run_out(["systemctl", "show", "-p", "ActiveState", "-p", "NRestarts", "server-ops-agent.service"]) or ""
oncall_svc_show = run_out(["systemctl", "show", "-p", "ActiveState", "-p", "NRestarts", "server-ops-oncall.service"]) or ""

perm_targets = [
    "/var/lib/server-ops-agent",
    "/var/lib/server-ops-agent-root",
    "/var/lib/server-ops-agent-root/catalog",
    "/var/lib/server-ops-agent-root/probes",
    "/var/lib/server-ops-agent-root/restores",
    "/var/lib/server-ops-agent-root/results",
    "/run/server-ops-agent/read.sock",
    "/run/server-ops-agent/admin.sock",
    "/etc/server-ops-agent/vaults.d",
    "/etc/server-ops-agent/llm.d",
    "/etc/server-ops-agent/notifiers.d",
    "/etc/server-ops-agent/rules.yaml",
]
perms = {}
for pt in perm_targets:
    try:
        st = os.lstat(pt)
        perms[pt] = {"mode": oct(stat.S_IMODE(st.st_mode)), "uid": st.st_uid, "gid": st.st_gid, "isSymlink": stat.S_ISLNK(st.st_mode)}
    except OSError:
        perms[pt] = None

llm_files = []
if os.path.isdir("/etc/server-ops-agent/llm.d") and not os.path.islink("/etc/server-ops-agent/llm.d"):
    try:
        for fn in sorted(os.listdir("/etc/server-ops-agent/llm.d")):
            fp = os.path.join("/etc/server-ops-agent/llm.d", fn)
            st = os.lstat(fp)
            llm_files.append({"name": fn, "mode": oct(stat.S_IMODE(st.st_mode)), "uid": st.st_uid, "isSymlink": stat.S_ISLNK(st.st_mode)})
    except OSError:
        pass

out["security"] = {
    "serverOpsGroups": groups_str.split(),
    "oncallGroups": oncall_groups_str.split(),
    "oncallUid": int(oncall_uid_str) if oncall_uid_str.isdigit() else None,
    "failedUnits": [ln for ln in failed_units_str.splitlines() if ln.strip()],
    "serviceShow": dict(line.split("=", 1) for line in svc_show.splitlines() if "=" in line),
    "oncallServiceShow": dict(line.split("=", 1) for line in oncall_svc_show.splitlines() if "=" in line),
    "permissions": perms,
    "llmFiles": llm_files,
}

# 7. Catalog browse + diff checks LAST
snaps = (out["rpcs"]["snapshotList"]["data"].get("snapshots") or []) if out["rpcs"]["snapshotList"]["ok"] else []
indexed_snaps = [s for s in snaps if s.get("point") in exported_points]
unindexed_snaps = [s for s in snaps if s.get("point") not in exported_points]

catalog_checks = {}
sample_prefix = ""
if indexed_snaps:
    pt = indexed_snaps[0]["point"]
    ib = call_rpc("browse", {"point": pt, "path": "", "limit": 200}, 10)
    catalog_checks["indexedBrowse"] = {"point": pt, "rpc": ib}
    if ib.get("ok"):
        for ent in (ib.get("data", {}).get("entries") or []):
            if ent.get("kind") == "dir" and isinstance(ent.get("path"), str) and ent["path"]:
                sample_prefix = ent["path"]
                break

if unindexed_snaps:
    pt = unindexed_snaps[0]["point"]
    catalog_checks["unindexedBrowse"] = {"point": pt, "rpc": call_rpc("browse", {"point": pt, "path": "", "limit": 20}, 10)}

# Determine whether catalog uses compact normalized dictionary schema (safe for full unscoped root diff)
latest_meta = exported_by_point.get(indexed_snaps[0]["point"]) if indexed_snaps else None
is_legacy_bloated_schema = bool(latest_meta and (not latest_meta.get("hasParentsDict") or latest_meta.get("mb", 0) > 150))
catalog_checks["catalogSchema"] = latest_meta

if indexed_snaps and unindexed_snaps:
    from_pt, to_pt = unindexed_snaps[0]["point"], indexed_snaps[0]["point"]
    req = {"fromPoint": from_pt, "toPoint": to_pt, "limit": 20}
    if is_legacy_bloated_schema and sample_prefix:
        req["pathPrefix"] = sample_prefix
    catalog_checks["unindexedDiff"] = {
        "pair": [from_pt, to_pt],
        "scopedPrefix": req.get("pathPrefix"),
        "rpc": call_rpc("diff", req, DIFF_TIMEOUT_SEC),
    }

if len(indexed_snaps) >= 2:
    from_pt, to_pt = indexed_snaps[1]["point"], indexed_snaps[0]["point"]
    if is_legacy_bloated_schema:
        # Guard production daemon against 4 GiB OOM spike from legacy full-table JS-Map diff
        catalog_checks["indexedDiff"] = {
            "pair": [from_pt, to_pt],
            "skippedDueToLegacySchema": True,
            "rpc": {
                "ok": False,
                "timedOut": False,
                "durationMs": 0,
                "error": f"Legacy unnormalized catalog SQLite ({latest_meta.get('mb')} MB, no parents dict); unscoped 1.14M-row JS-Map diff exceeds 3s/120MB budget",
            },
        }
    else:
        catalog_checks["indexedDiff"] = {
            "pair": [from_pt, to_pt],
            "skippedDueToLegacySchema": False,
            "rpc": call_rpc("diff", {"fromPoint": from_pt, "toPoint": to_pt, "limit": 50}, DIFF_TIMEOUT_SEC),
        }

# Find newest chronologically adjacent pair of materialized snapshots for C9 changeSummary verification
ordered_snaps = sorted(snaps, key=lambda s: (s.get("ts") or 0, s.get("point") or ""))
adjacent_indexed_pairs = []
for idx in range(1, len(ordered_snaps)):
    prev_s, cur_s = ordered_snaps[idx - 1], ordered_snaps[idx]
    if prev_s.get("point") in exported_points and cur_s.get("point") in exported_points:
        adjacent_indexed_pairs.append((prev_s["point"], cur_s["point"]))

if adjacent_indexed_pairs:
    adj_from, adj_to = adjacent_indexed_pairs[-1]
    existing_idx_diff = catalog_checks.get("indexedDiff")
    if existing_idx_diff and existing_idx_diff.get("pair") == [adj_from, adj_to]:
        catalog_checks["adjacentChangeSummaryDiff"] = existing_idx_diff
    elif is_legacy_bloated_schema:
        catalog_checks["adjacentChangeSummaryDiff"] = {
            "pair": [adj_from, adj_to],
            "skippedDueToLegacySchema": True,
            "rpc": {
                "ok": False,
                "timedOut": False,
                "durationMs": 0,
                "error": "Legacy unnormalized catalog SQLite; cannot verify adjacent diff within budget",
            },
        }
    else:
        catalog_checks["adjacentChangeSummaryDiff"] = {
            "pair": [adj_from, adj_to],
            "skippedDueToLegacySchema": False,
            "rpc": call_rpc("diff", {"fromPoint": adj_from, "toPoint": adj_to, "limit": 1}, DIFF_TIMEOUT_SEC),
        }

out["catalogChecks"] = catalog_checks

print(json.dumps(out, ensure_ascii=False))
`
  const b64 = Buffer.from(pyProbe, 'utf8').toString('base64')
  const totalSshTimeoutMs = Math.max(45_000, diffTimeoutMs * 3 + 20_000)
  const res = runSshReadOnly(
    host,
    `python3 -c "import base64; exec(base64.b64decode('${b64}').decode())"`,
    totalSshTimeoutMs
  )
  if (!res.ok) {
    throw new Error(`Remote read-only probe failed: ${res.stderr.trim() || 'exit ' + res.status}`)
  }
  return JSON.parse(res.stdout.trim())
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const startedAt = new Date().toISOString()
  const checks = []

  // C1: Local dist inject static check
  checks.push(await checkLocalInject(args.localDist))

  // Batched read-only remote probe
  let bundle
  try {
    bundle = collectBatchedLiveBundle(args.host, args.timeoutMs)
  } catch (err) {
    const report = {
      checkedAt: startedAt,
      ok: false,
      error: String(err),
      checks
    }
    if (args.out) {
      mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
      writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n')
    }
    console.error(`[verify-live] Fatal SSH error: ${String(err)}`)
    process.exit(1)
  }

  const overviewRpc = bundle.rpcs.overview
  const vaultStatusRpc = bundle.rpcs.vaultStatus
  const snapListRpc = bundle.rpcs.snapshotList
  const rootHistoryRpc = bundle.rpcs.rootHistory
  const reportListRpc = bundle.rpcs.reportList
  const reportDetails = bundle.rpcs.reportDetails || {}

  const snapshots = snapListRpc.ok ? snapListRpc.data.snapshots || [] : []
  const exportedPoints = new Set((bundle.exportedSqlites || []).map((s) => s.point))

  // C2: Catalog browse/diff latency (< 3s) + unindexed snapshot honesty
  {
    const t0 = performance.now()
    const failures = []
    const cc = bundle.catalogChecks || {}
    const metrics = {
      totalSnapshots: snapshots.length,
      exportedSqliteCount: exportedPoints.size
    }

    if (cc.indexedBrowse) {
      const b = cc.indexedBrowse.rpc
      metrics.indexedBrowsePoint = cc.indexedBrowse.point
      metrics.indexedBrowseMs = b.durationMs
      if (!b.ok) {
        failures.push(`indexed browse failed: ${b.error}`)
      } else if (b.durationMs >= 3000) {
        failures.push(`indexed browse took ${b.durationMs}ms (budget < 3000ms)`)
      }
    }

    if (cc.unindexedBrowse) {
      const bu = cc.unindexedBrowse.rpc
      metrics.unindexedBrowsePoint = cc.unindexedBrowse.point
      metrics.unindexedBrowseMs = bu.durationMs
      if (bu.ok) {
        try {
          assertUnindexedHonesty(bu.data, {
            point: cc.unindexedBrowse.point,
            indexed: false,
            hasCatalogDb: false,
            operation: 'browse'
          })
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err))
        }
      }
    }

    if (cc.unindexedDiff) {
      const du = cc.unindexedDiff.rpc
      const [fromPt, toPt] = cc.unindexedDiff.pair
      metrics.unindexedDiffPair = cc.unindexedDiff.pair
      metrics.unindexedDiffMs = du.durationMs
      if (du.ok) {
        try {
          assertUnindexedHonesty(du.data, {
            point: fromPt,
            fromIndexed: false,
            toIndexed: true,
            operation: 'diff'
          })
        } catch (err) {
          failures.push(err instanceof Error ? err.message : String(err))
        }
      } else if (du.timedOut) {
        failures.push(`unindexed diff (${fromPt} -> ${toPt}) timed out after ${du.durationMs}ms instead of rejecting immediately`)
      }
    }

    if (cc.indexedDiff) {
      const d = cc.indexedDiff.rpc
      const [fromPt, toPt] = cc.indexedDiff.pair
      metrics.indexedDiffPair = cc.indexedDiff.pair
      metrics.indexedDiffMs = d.durationMs
      if (!d.ok) {
        failures.push(`indexed diff (${fromPt} -> ${toPt}) failed: ${d.error}`)
      } else if (d.durationMs >= 3000) {
        failures.push(`indexed diff (${fromPt} -> ${toPt}) took ${d.durationMs}ms (budget < 3000ms)`)
      }
    }

    checks.push({
      id: 'C2-catalog-perf-honesty',
      name: 'Catalog browse/diff latency (< 3s) and unindexed snapshot honesty',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: failures.length === 0 ? 'All catalog latency and unindexed honesty checks passed' : failures.join(' | '),
      metrics
    })
  }

  // C3: topDirs mount isolation (st_dev), NULL delta leak, and 24h freshness
  {
    const t0 = performance.now()
    const failures = []
    const topDirs = rootHistoryRpc.ok ? rootHistoryRpc.data.topDirs || [] : []
    const mounts = overviewRpc.ok ? overviewRpc.data.metrics?.mounts || [] : []
    const mountPaths = mounts.map((m) => m.mount)
    const stDevMap = bundle.stDevs || {}

    const enrichedMounts = mountPaths.map((m) => ({ mount: m, stDev: stDevMap[m] ?? null }))
    const enrichedTopDirs = topDirs.map((d) => ({
      ...d,
      stDev: stDevMap[d.path] ?? null,
      observedAt: bundle.ledger?.maxDirSizesTs ?? null
    }))

    try {
      assertTopDirsMountIsolation('/', enrichedTopDirs, enrichedMounts, {
        nowTs: bundle.nowTs,
        maxAgeSec: 86400,
        requireNonEmpty: true
      })
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err))
    }

    try {
      assertNoNullDeltaLeak(enrichedTopDirs)
    } catch (err) {
      failures.push(err instanceof Error ? err.message : String(err))
    }

    const dirAgeSec =
      typeof bundle.ledger?.maxDirSizesTs === 'number'
        ? bundle.nowTs - bundle.ledger.maxDirSizesTs
        : null
    if (dirAgeSec === null || dirAgeSec > 86400) {
      failures.push(
        `directory_sizes latest sample age is ${dirAgeSec === null ? 'missing' : dirAgeSec + 's'} (budget <= 86400s)`
      )
    }

    checks.push({
      id: 'C3-topdirs-isolation-null-freshness',
      name: 'mount:/ topDirs st_dev isolation, NULL delta guard, and 24h freshness',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: failures.length === 0 ? 'topDirs mount isolation, NULL checks, and freshness passed' : failures.join(' | '),
      metrics: {
        topDirsCount: topDirs.length,
        latestDirSizesAgeSec: dirAgeSec
      }
    })
  }

  // C4: delta24h blind extrapolation guard
  {
    const t0 = performance.now()
    const failures = []
    const rootMount = overviewRpc.ok
      ? (overviewRpc.data.metrics?.mounts || []).find((m) => m.mount === '/')
      : null
    const hist = rootHistoryRpc.ok ? rootHistoryRpc.data : null

    let coverageRatio = 1
    let hasStepJump = false
    if (hist && typeof hist.fromTs === 'number' && typeof hist.toTs === 'number' && hist.toTs > hist.fromTs) {
      const totalSpan = hist.toTs - hist.fromTs
      const gapSpan = (hist.gaps || []).reduce((acc, g) => acc + Math.max(0, g[1] - g[0]), 0)
      coverageRatio = Math.max(0, Math.min(1, (totalSpan - gapSpan) / totalSpan))

      const pts = (hist.points || []).filter((p) => typeof p.availBytes === 'number')
      if (pts.length >= 3) {
        for (let i = 1; i < pts.length; i++) {
          const drop = pts[i - 1].availBytes - pts[i].availBytes
          if (drop >= 512 * 1024 * 1024) {
            hasStepJump = true
            break
          }
        }
      }
    }

    if (rootMount) {
      try {
        assertNoBlindExtrapolation(rootMount, coverageRatio, hasStepJump)
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err))
      }
    } else {
      failures.push('overview missing root "/" mount metric')
    }

    checks.push({
      id: 'C4-delta-extrapolation',
      name: 'Root mount delta24h & estimatedDaysLeft blind extrapolation guard',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: failures.length === 0 ? 'No blind extrapolation detected' : failures.join(' | '),
      metrics: {
        coverageRatio: Number(coverageRatio.toFixed(3)),
        hasStepJump,
        delta24hBytes: rootMount?.delta24hBytes ?? null,
        estimatedDaysLeft: rootMount?.estimatedDaysLeft ?? null
      }
    })
  }

  // C5: Latest 2 daily reports integrity (no fake all-zero, no retired legacy signal pollution)
  {
    const t0 = performance.now()
    const failures = []
    const repItems = reportListRpc.ok ? reportListRpc.data.items || [] : []
    const checkedReports = []

    if (repItems.length === 0) {
      failures.push('No daily reports returned by activity-list')
    }

    for (const item of repItems.slice(0, 2)) {
      const det = reportDetails[item.id]
      if (!det || !det.ok) {
        failures.push(`report-detail(${item.id}) failed: ${det?.error ?? 'missing'}`)
        continue
      }
      const ledgerFacts = bundle.ledger?.reportWindowSamples?.[item.id]
      const windowSampleCount = ledgerFacts ? ledgerFacts.sampleCount : 0
      checkedReports.push({
        id: item.id,
        date: det.data.date,
        windowSampleCount,
        coverageSignalCount: (det.data.coverage || []).length
      })
      try {
        assertReportIntegrity(det.data, { windowSampleCount })
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err))
      }
    }

    checks.push({
      id: 'C5-reports-integrity',
      name: 'Latest 2 daily reports non-zero integrity and active-only coverage',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: failures.length === 0 ? 'All recent daily reports passed INV-report' : failures.join(' | '),
      metrics: { checkedReports }
    })
  }

  // C6: Backup status honesty (repoSizeBytes + B/G cloud copies + exported SQLite totalFiles > 0)
  {
    const t0 = performance.now()
    const failures = []
    if (!vaultStatusRpc.ok) {
      failures.push(`vault.status RPC failed: ${vaultStatusRpc.error}`)
    } else {
      try {
        assertBackupHonesty(vaultStatusRpc.data, snapshots, {
          exportedSqlitePoints: exportedPoints
        })
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err))
      }
    }

    checks.push({
      id: 'C6-backup-honesty',
      name: 'Backup status repoSizeBytes, cloud copy summary (B/G), and exported totalFiles',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail: failures.length === 0 ? 'Backup status and snapshot metadata passed INV-honesty' : failures.join(' | '),
      metrics: {
        vaultCount: vaultStatusRpc.ok ? (vaultStatusRpc.data.vaults || []).length : 0,
        exportedSqliteCount: exportedPoints.size
      }
    })
  }

  // C7: Plugin disk footprint on `/` <= 300 MB + restores 24h TTL
  {
    const t0 = performance.now()
    const failures = []
    const disk = bundle.disk || {}
    const rootComponents = {}
    let totalOnRootMb = 0

    for (const key of ['runtime', 'ledger', 'rootState']) {
      const entry = disk[key]
      if (entry && typeof entry.mb === 'number') {
        rootComponents[key] = { mb: entry.mb, onRootFs: entry.onRootFs }
        if (entry.onRootFs) totalOnRootMb += entry.mb
      }
    }
    const subBreakdown = {}
    for (const key of ['catalog', 'restores', 'results', 'probes']) {
      const entry = disk[key]
      if (entry && typeof entry.mb === 'number') {
        subBreakdown[key] = { mb: entry.mb, onRootFs: entry.onRootFs }
      }
    }

    if (totalOnRootMb > 300) {
      failures.push(
        `Total plugin footprint on "/" is ${totalOnRootMb} MB (budget <= 300 MB; runtime=${disk.runtime?.mb ?? 0}MB, ledger=${disk.ledger?.mb ?? 0}MB, rootState=${disk.rootState?.mb ?? 0}MB [catalog=${disk.catalog?.mb ?? 0}MB, restores=${disk.restores?.mb ?? 0}MB])`
      )
    }
    if ((bundle.expiredRestores || []).length > 0) {
      failures.push(`${bundle.expiredRestores.length} restore directory(ies) exceed 24h TTL`)
    }

    checks.push({
      id: 'C7-root-disk-budget',
      name: 'Root "/" partition footprint <= 300 MB (itemized) & restores 24h TTL',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail:
        failures.length === 0
          ? `Root "/" footprint ${totalOnRootMb} MB <= 300 MB budget`
          : failures.join(' | '),
      metrics: {
        totalOnRootMb,
        components: rootComponents,
        rootStateBreakdown: subBreakdown,
        expiredRestoresCount: (bundle.expiredRestores || []).length
      }
    })
  }

  // C8: Security regression checks (B1/B2 iron laws)
  {
    const t0 = performance.now()
    const failures = []
    const sec = bundle.security || {}
    const groups = sec.serverOpsGroups || []

    if (groups.includes('docker')) {
      failures.push('SECURITY REGRESSION: user "server-ops" is in "docker" group')
    }
    const perms = sec.permissions || {}
    if (perms['/var/lib/server-ops-agent-root']) {
      const p = perms['/var/lib/server-ops-agent-root']
      if (p.uid !== 0 || p.mode !== '0o755' || p.isSymlink) {
        failures.push(`/var/lib/server-ops-agent-root invalid perms: ${JSON.stringify(p)}`)
      }
    } else {
      failures.push('/var/lib/server-ops-agent-root missing')
    }
    for (const sub of ['catalog', 'probes', 'restores', 'results']) {
      const p = perms[`/var/lib/server-ops-agent-root/${sub}`]
      if (!p || p.uid !== 0 || p.mode !== '0o750' || p.isSymlink) {
        failures.push(`/var/lib/server-ops-agent-root/${sub} invalid perms: ${JSON.stringify(p)}`)
      }
    }
    for (const sock of ['/run/server-ops-agent/read.sock', '/run/server-ops-agent/admin.sock']) {
      const p = perms[sock]
      if (!p || p.mode !== '0o660') {
        failures.push(`${sock} mode is ${p?.mode ?? 'missing'} (expected 0o660)`)
      }
    }
    if ((sec.failedUnits || []).length > 0) {
      failures.push(`systemd has failed units: ${sec.failedUnits.join('; ')}`)
    }
    const activeState = sec.serviceShow?.ActiveState
    const nRestarts = Number.parseInt(sec.serviceShow?.NRestarts ?? '0', 10)
    if (activeState !== 'active') {
      failures.push(`server-ops-agent.service ActiveState=${activeState}`)
    }
    if (nRestarts > 3) {
      failures.push(`server-ops-agent.service NRestarts=${nRestarts} > 3`)
    }

    checks.push({
      id: 'C8-security-regression',
      name: 'Security boundaries (no docker group, root dir perms, 0660 sockets, systemd health)',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail:
        failures.length === 0
          ? `All security boundaries verified (groups=[${groups.join(',')}], ActiveState=${activeState}, NRestarts=${nRestarts})`
          : failures.join(' | '),
      metrics: {
        serverOpsGroups: groups,
        activeState,
        nRestarts,
        failedUnitCount: (sec.failedUnits || []).length
      }
    })
  }

  // C9: P1-H1 / INV-change-summary honesty on live snapshot.list + adjacent materialized diff
  {
    const t0 = performance.now()
    const failures = []
    const cc = bundle.catalogChecks || {}
    const adjCheck = cc.adjacentChangeSummaryDiff
    const adjacentDiffs = []
    let checkedPair = null
    let checkedPairChangeSummary = null
    let checkedPairDiffSummary = null

    if (!snapListRpc.ok) {
      failures.push(`snapshot.list RPC failed: ${snapListRpc.error}`)
    } else if (snapshots.length === 0) {
      failures.push('snapshot.list returned zero snapshots')
    } else {
      if (adjCheck) {
        checkedPair = adjCheck.pair
        const rpc = adjCheck.rpc
        if (!rpc?.ok || !rpc.data?.summary) {
          failures.push(`adjacent diff (${adjCheck.pair[0]} -> ${adjCheck.pair[1]}) failed: ${rpc?.error ?? 'missing summary'}`)
        } else {
          checkedPairDiffSummary = rpc.data.summary
          adjacentDiffs.push({
            fromPoint: adjCheck.pair[0],
            toPoint: adjCheck.pair[1],
            summary: rpc.data.summary
          })
          const prevSnap = snapshots.find((s) => s.point === adjCheck.pair[0])
          const curSnap = snapshots.find((s) => s.point === adjCheck.pair[1])
          checkedPairChangeSummary = curSnap?.changeSummary ?? null

          if (prevSnap?.metadataComplete === false || curSnap?.metadataComplete === false) {
            if (checkedPairChangeSummary?.modified !== null || checkedPairChangeSummary?.reason !== 'metadata_incomplete') {
              failures.push(
                `P1-H1b violation: adjacent materialized pair (${adjCheck.pair[0]} -> ${adjCheck.pair[1]}) has metadataComplete=false, but changeSummary is ${JSON.stringify(checkedPairChangeSummary)} (must have modified:null and reason:"metadata_incomplete")`
              )
            }
            if (checkedPairDiffSummary.modified !== null || checkedPairDiffSummary.reason !== 'metadata_incomplete') {
              failures.push(
                `P1-H1b violation: adjacent materialized pair (${adjCheck.pair[0]} -> ${adjCheck.pair[1]}) has metadataComplete=false, but live diff.summary is ${JSON.stringify(checkedPairDiffSummary)} (must have modified:null and reason:"metadata_incomplete")`
              )
            }
          }
        }
      }

      try {
        assertChangeSummaryHonesty(snapshots, {
          exportedSqlitePoints: exportedPoints,
          adjacentDiffs,
          requireCheckedPair: Boolean(adjCheck)
        })
      } catch (err) {
        failures.push(err instanceof Error ? err.message : String(err))
      }
    }

    const indexedCount = snapshots.filter((s) => s.indexed === true || exportedPoints.has(s.point)).length
    const unindexedCount = snapshots.length - indexedCount

    checks.push({
      id: 'C9-change-summary-honesty',
      name: 'Snapshot changeSummary honesty (adjacent materialized diff match & null for unindexed/prev_unindexed)',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail:
        failures.length === 0
          ? `All ${snapshots.length} snapshots (${indexedCount} indexed, ${unindexedCount} unindexed) passed INV-change-summary${checkedPair ? ` (verified ${checkedPair[0]} -> ${checkedPair[1]} = ${JSON.stringify(checkedPairDiffSummary)})` : ''}`
          : failures.join(' | '),
      metrics: {
        totalSnapshots: snapshots.length,
        indexedCount,
        unindexedCount,
        checkedPair,
        checkedPairChangeSummary,
        checkedPairDiffSummary
      }
    })
  }

  // C10: V3 Oncall safety, physical key isolation (llm.d/ vs vaults.d/), rules.yaml 0644, NRestarts=0 & honest budget
  {
    const t0 = performance.now()
    const failures = []
    const sec = bundle.security || {}
    const perms = sec.permissions || {}
    const oncallShow = sec.oncallServiceShow || {}
    const oncallActive = oncallShow.ActiveState
    const oncallRestarts = Number.parseInt(oncallShow.NRestarts ?? '0', 10)
    const oncallGroups = sec.oncallGroups || []
    const oncallUid = sec.oncallUid

    if (oncallActive !== 'active') {
      failures.push(`server-ops-oncall.service ActiveState=${oncallActive ?? 'missing'} (expected active)`)
    }
    if (oncallRestarts > 0) {
      failures.push(`server-ops-oncall.service NRestarts=${oncallRestarts} (expected 0)`)
    }
    if (oncallGroups.includes('docker')) {
      failures.push('SECURITY REGRESSION: user "server-ops-oncall" is in "docker" group')
    }

    const llmDirPerm = perms['/etc/server-ops-agent/llm.d']
    if (!llmDirPerm || llmDirPerm.mode !== '0o700' || llmDirPerm.isSymlink || (oncallUid !== null && llmDirPerm.uid !== oncallUid)) {
      failures.push(`/etc/server-ops-agent/llm.d invalid isolation perms: ${JSON.stringify(llmDirPerm)} (expected 0o700 uid=${oncallUid})`)
    }
    for (const lf of sec.llmFiles || []) {
      if (lf.mode !== '0o600' || lf.isSymlink || (oncallUid !== null && lf.uid !== oncallUid)) {
        failures.push(`/etc/server-ops-agent/llm.d/${lf.name} invalid perms: ${JSON.stringify(lf)} (expected 0o600)`)
      }
    }

    const vaultsDirPerm = perms['/etc/server-ops-agent/vaults.d']
    if (!vaultsDirPerm || vaultsDirPerm.uid !== 0 || vaultsDirPerm.mode !== '0o700' || vaultsDirPerm.isSymlink) {
      failures.push(`/etc/server-ops-agent/vaults.d invalid perms: ${JSON.stringify(vaultsDirPerm)} (expected 0o700 root)`)
    }

    const rulesPerm = perms['/etc/server-ops-agent/rules.yaml']
    if (!rulesPerm || rulesPerm.uid !== 0 || rulesPerm.mode !== '0o644' || rulesPerm.isSymlink) {
      failures.push(`/etc/server-ops-agent/rules.yaml invalid perms: ${JSON.stringify(rulesPerm)} (expected 0o644 root)`)
    }

    const agentRunsRpc = bundle.rpcs.agentRuns
    const oncallCfgRpc = bundle.rpcs.oncallConfig
    if (!agentRunsRpc?.ok) {
      failures.push(`agent.runs RPC failed: ${agentRunsRpc?.error ?? 'missing'}`)
    }
    if (!oncallCfgRpc?.ok) {
      failures.push(`oncall.config.status RPC failed: ${oncallCfgRpc?.error ?? 'missing'}`)
    } else {
      const cfgJson = JSON.stringify(oncallCfgRpc.data)
      if (/\bsk-[A-Za-z0-9]{16,}\b/.test(cfgJson) || /"apiKey"\s*:/.test(cfgJson)) {
        failures.push('SECURITY REGRESSION: oncall.config.status leaked API key material')
      }
    }

    checks.push({
      id: 'C10-oncall-safety',
      name: 'V3 24h oncall service health (NRestarts=0), llm.d/vaults.d physical isolation, rules.yaml 0644 & budget honesty',
      status: failures.length === 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round(performance.now() - t0),
      detail:
        failures.length === 0
          ? `server-ops-oncall active (NRestarts=${oncallRestarts}), llm.d 0700 isolated from vaults.d 0700, rules.yaml 0644 root, budget=${JSON.stringify(agentRunsRpc?.data?.budget ?? {})}`
          : failures.join(' | '),
      metrics: {
        oncallActive,
        oncallRestarts,
        oncallGroups,
        llmDirPerm,
        rulesPerm,
        budget: agentRunsRpc?.data?.budget ?? null
      }
    })
  }

  const failedChecks = checks.filter((c) => c.status === 'FAIL')
  const report = {
    checkedAt: startedAt,
    ok: failedChecks.length === 0,
    summary: {
      total: checks.length,
      passed: checks.filter((c) => c.status === 'PASS').length,
      failed: failedChecks.length
    },
    checks,
    ...(failedChecks.length > 0
      ? {
          rollbackGuidance: [
            'Manual rollback only (verify-live never auto-rolls back):',
            '  1) Roll back daemon release: ssh <host> "sudo sh /opt/server-ops-agent/current/install-linux.sh rollback"',
            '  2) Or switch back to legacy stack: ssh <host> "sudo sh scripts/cutover/ops-switch.sh old"'
          ]
        }
      : {})
  }

  if (args.out) {
    mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
    writeFileSync(args.out, JSON.stringify(report, null, 2) + '\n', 'utf8')
  }

  if (args.jsonStdout) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`\n=== Gate C · verify-live (${report.summary.passed}/${report.summary.total} PASS) ===`)
    for (const c of checks) {
      const icon = c.status === 'PASS' ? 'PASS' : 'FAIL'
      console.log(`[${icon}] ${c.id} (${c.durationMs}ms) - ${c.name}`)
      console.log(`       ${c.detail}`)
    }
    if (args.out) {
      console.log(`\nStructured report written to: ${args.out}`)
    }
    if (failedChecks.length > 0) {
      console.error('\n[ALERT] Gate C failed. Manual rollback options (no automatic rollback performed):')
      console.error('  - sudo sh scripts/cutover/ops-switch.sh old')
      console.error('  - sudo sh /opt/server-ops-agent/current/install-linux.sh rollback')
    }
  }

  process.exit(failedChecks.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(`[verify-live] Unhandled error: ${err instanceof Error ? err.stack || err.message : String(err)}`)
  process.exit(1)
})
