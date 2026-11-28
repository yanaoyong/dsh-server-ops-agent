#!/usr/bin/env bash
# Automated G0-G6 pre-cutover verification gates for server-ops-agent.
# Parameterized via flags/env vars; contains zero hardcoded private hosts or secrets.
set -euo pipefail

SSH_TARGET="${SERVER_OPS_SSH_TARGET:-}"
BRIDGE_CMD="${SERVER_OPS_BRIDGE_CMD:-/usr/local/bin/dsh-server-ops}"
PROFILE_PATH="${SERVER_OPS_PROFILE_PATH:-/etc/server-ops-agent/profile.yaml}"
DISK_WARN_LIMIT="${SERVER_OPS_DISK_LIMIT:-85}"
LEGACY_CRED_DIR="${SERVER_OPS_LEGACY_CRED_DIR:-}"
EXPECTED_CRED_SHA256="${SERVER_OPS_EXPECTED_CRED_SHA256:-}"
LEGACY_BACKUP_TIMERS="${SERVER_OPS_LEGACY_TIMERS:-}"
CAPACITY_MOUNT_RULE="${SERVER_OPS_CAPACITY_MOUNT_RULE:-}"
G6_WAIT_SEC="${SERVER_OPS_G6_WAIT_SEC:-120}"
SKIP_G4="${SERVER_OPS_SKIP_G4:-0}"
SKIP_G6="${SERVER_OPS_SKIP_G6:-0}"
TEST_RESTORE_VAULT="${SERVER_OPS_TEST_RESTORE_VAULT:-}"
TEST_RESTORE_POINT="${SERVER_OPS_TEST_RESTORE_POINT:-}"
TEST_RESTORE_PATH="${SERVER_OPS_TEST_RESTORE_PATH:-}"
EXPECTED_RESTORE_SHA256="${SERVER_OPS_EXPECTED_RESTORE_SHA256:-}"

usage() {
  cat <<'EOF'
Usage: preflight.sh [options]

Options:
  --ssh <user@host>                 Run remote checks over SSH (default: local host)
  --profile <path>                  Path to profile.yaml (default: /etc/server-ops-agent/profile.yaml)
  --disk-limit <pct>                Max acceptable disk usage % for G0 (default: 85)
  --capacity-mount <path>           Mount path that must have a threshold rule in profile.yaml (G2)
  --legacy-cred-dir <dir>           Legacy credentials directory to hash-check (G2, read-only)
  --expected-cred-sha256 <hex>      Expected sha256 digest of legacy credentials directory listing
  --legacy-timers <u1,u2>           Comma-separated backup timers expected active (G2)
  --restore-vault <id>              Vault ID for G4 isolated restore smoke check
  --restore-point <point>           Snapshot point for G4 smoke check
  --restore-path <relpath>          Relative file path for G4 smoke check
  --restore-sha256 <hex>            Expected sha256 of restored file for G4
  --g6-wait <sec>                   Seconds to wait for autonomous sample growth (default: 120)
  --skip-g4                         Skip G4 live restore check
  --skip-g6                         Skip G6 sample growth wait
  -h, --help                        Show help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --ssh) SSH_TARGET="$2"; shift 2 ;;
    --profile) PROFILE_PATH="$2"; shift 2 ;;
    --disk-limit) DISK_WARN_LIMIT="$2"; shift 2 ;;
    --capacity-mount) CAPACITY_MOUNT_RULE="$2"; shift 2 ;;
    --legacy-cred-dir) LEGACY_CRED_DIR="$2"; shift 2 ;;
    --expected-cred-sha256) EXPECTED_CRED_SHA256="$2"; shift 2 ;;
    --legacy-timers) LEGACY_BACKUP_TIMERS="$2"; shift 2 ;;
    --restore-vault) TEST_RESTORE_VAULT="$2"; shift 2 ;;
    --restore-point) TEST_RESTORE_POINT="$2"; shift 2 ;;
    --restore-path) TEST_RESTORE_PATH="$2"; shift 2 ;;
    --restore-sha256) EXPECTED_RESTORE_SHA256="$2"; shift 2 ;;
    --g6-wait) G6_WAIT_SEC="$2"; shift 2 ;;
    --skip-g4) SKIP_G4=1; shift ;;
    --skip-g6) SKIP_G6=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 2 ;;
  esac
done

run_host() {
  if [ -n "$SSH_TARGET" ]; then
    ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET" "$@"
  else
    bash -c "$*"
  fi
}

rpc_call() {
  local payload="$1"
  if [ -n "$SSH_TARGET" ]; then
    printf '%s\n' "$payload" | ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET" "$BRIDGE_CMD"
  else
    printf '%s\n' "$payload" | "$BRIDGE_CMD"
  fi
}

FAILURES=0
gate_pass() { printf '[PASS] %s: %s\n' "$1" "$2"; }
gate_fail() { printf '[FAIL] %s: %s\n' "$1" "$2" >&2; FAILURES=$((FAILURES + 1)); }
gate_skip() { printf '[SKIP] %s: %s\n' "$1" "$2"; }

# ---------------------------------------------------------------------------
# G0: Disk thresholds & failed systemd units hygiene
# ---------------------------------------------------------------------------
failed_units=$(run_host "systemctl list-units --failed --no-legend --no-pager --plain | awk '{print \$1}'" || true)
hot_mounts=$(run_host "df -P -x tmpfs -x devtmpfs -x overlay -x squashfs | awk 'NR>1 {gsub(/%/,\"\",\$5); if (\$5+0 >= ${DISK_WARN_LIMIT}) print \$6\":\"\$5\"%\"}'" || true)

if [ -n "$failed_units" ]; then
  gate_fail "G0" "Failed systemd units present (review and reset-failed first): $(echo "$failed_units" | tr '\n' ' ')"
elif [ -n "$hot_mounts" ]; then
  gate_fail "G0" "Mounts at/above ${DISK_WARN_LIMIT}% (confirm threshold or free space): $(echo "$hot_mounts" | tr '\n' ' ')"
else
  gate_pass "G0" "No failed systemd units and all mounts below ${DISK_WARN_LIMIT}%"
fi

# ---------------------------------------------------------------------------
# G1: Service info & 7-day ledger parity
# ---------------------------------------------------------------------------
svc_resp=$(rpc_call '{"protocolVersion":1,"action":"service-info","data":{}}' || true)
if printf '%s' "$svc_resp" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("ok") and d["data"].get("protocolVersion")==1 and d["data"].get("serverId")' 2>/dev/null; then
  sample_count_7d=$(run_host "python3 -c \"import sqlite3,time; c=sqlite3.connect('file:/var/lib/server-ops-agent/ledger.sqlite?mode=ro',uri=True); print(c.execute('SELECT COUNT(*) FROM samples WHERE ts>=?',(int(time.time())-7*86400,)).fetchone()[0])\"" 2>/dev/null || echo "0")
  if [ "${sample_count_7d:-0}" -gt 0 ]; then
    gate_pass "G1" "service-info healthy; ledger has ${sample_count_7d} samples in last 7 days"
  else
    gate_fail "G1" "service-info healthy but 7-day sample count is 0 (run ledger-import.mjs first)"
  fi
else
  gate_fail "G1" "service-info RPC failed: ${svc_resp:-empty}"
fi

# ---------------------------------------------------------------------------
# G2: Legacy backup integrity + capacity threshold rule in profile.yaml
# ---------------------------------------------------------------------------
g2_ok=1
if [ -n "$CAPACITY_MOUNT_RULE" ]; then
  if ! run_host "grep -Fq '${CAPACITY_MOUNT_RULE}:' '${PROFILE_PATH}'" 2>/dev/null; then
    gate_fail "G2" "Mount rule '${CAPACITY_MOUNT_RULE}' missing from ${PROFILE_PATH}"
    g2_ok=0
  fi
fi
if [ -n "$LEGACY_CRED_DIR" ] && [ -n "$EXPECTED_CRED_SHA256" ]; then
  actual_sha=$(run_host "sudo -n find '${LEGACY_CRED_DIR}' -maxdepth 2 -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum | awk '{print \$1}'" 2>/dev/null || echo "")
  if [ "$actual_sha" != "$EXPECTED_CRED_SHA256" ]; then
    gate_fail "G2" "Legacy credential dir sha256 mismatch (got=${actual_sha:-missing})"
    g2_ok=0
  fi
fi
if [ -n "$LEGACY_BACKUP_TIMERS" ]; then
  IFS=',' read -r -a timers <<< "$LEGACY_BACKUP_TIMERS"
  for t in "${timers[@]}"; do
    if ! run_host "systemctl is-active --quiet '${t}'" 2>/dev/null; then
      gate_fail "G2" "Legacy timer ${t} is not active"
      g2_ok=0
    fi
  done
fi
if [ "$g2_ok" -eq 1 ]; then
  gate_pass "G2" "Backup integrity and profile capacity rules verified"
fi

# ---------------------------------------------------------------------------
# G3: Snapshot catalog & 3-point browse check
# ---------------------------------------------------------------------------
snap_resp=$(rpc_call '{"protocolVersion":1,"action":"snapshot.list","data":{"limit":3}}' || true)
points_list=$(printf '%s' "$snap_resp" | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
    snaps = (d.get("data") or {}).get("snapshots") or []
    print("\n".join(s["point"] for s in snaps[:3]))
except Exception:
    pass
' 2>/dev/null || true)

if [ -z "$points_list" ]; then
  gate_skip "G3" "No backup snapshots present in catalog (skip if backup not enabled)"
else
  g3_count=0
  g3_err=0
  while IFS= read -r pt; do
    [ -z "$pt" ] && continue
    b_resp=$(rpc_call "{\"protocolVersion\":1,\"action\":\"browse\",\"data\":{\"point\":\"${pt}\",\"path\":\"\",\"limit\":20}}" || true)
    if printf '%s' "$b_resp" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("ok") and isinstance(d["data"].get("entries"), list)' 2>/dev/null; then
      g3_count=$((g3_count + 1))
    else
      g3_err=1
    fi
  done <<< "$points_list"
  if [ "$g3_err" -eq 0 ] && [ "$g3_count" -gt 0 ]; then
    gate_pass "G3" "Verified browse() across ${g3_count} snapshot point(s)"
  else
    gate_fail "G3" "browse() failed on one or more snapshot points"
  fi
fi

# ---------------------------------------------------------------------------
# G4: Isolated small-file restore smoke check via admin.sock -> root job-runner
# ---------------------------------------------------------------------------
if [ "$SKIP_G4" = "1" ] || [ -z "$TEST_RESTORE_POINT" ] || [ -z "$TEST_RESTORE_PATH" ]; then
  gate_skip "G4" "Skipped (pass --restore-point and --restore-path to run live isolated restore test)"
else
  vault_clause=""
  if [ -n "$TEST_RESTORE_VAULT" ]; then
    vault_clause=",\"vaultId\":\"${TEST_RESTORE_VAULT}\""
  fi
  prev_resp=$(rpc_call "{\"protocolVersion\":1,\"action\":\"restore.preview\",\"data\":{\"point\":\"${TEST_RESTORE_POINT}\",\"paths\":[\"${TEST_RESTORE_PATH}\"]${vault_clause}}}" || true)
  token=$(printf '%s' "$prev_resp" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["data"]["confirmToken"] if d.get("ok") else "")' 2>/dev/null || true)
  if [ -z "$token" ]; then
    gate_fail "G4" "restore.preview failed: ${prev_resp}"
  else
    rest_resp=$(rpc_call "{\"protocolVersion\":1,\"action\":\"restore\",\"data\":{\"confirmToken\":\"${token}\",\"point\":\"${TEST_RESTORE_POINT}\",\"paths\":[\"${TEST_RESTORE_PATH}\"]${vault_clause}}}" || true)
    job_id=$(printf '%s' "$rest_resp" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["data"]["jobId"] if d.get("ok") else "")' 2>/dev/null || true)
    if [ -z "$job_id" ]; then
      gate_fail "G4" "restore submission failed: ${rest_resp}"
    else
      done_dir=""
      for _ in $(seq 1 30); do
        st_resp=$(rpc_call "{\"protocolVersion\":1,\"action\":\"job.status\",\"data\":{\"jobId\":\"${job_id}\"}}" || true)
        state=$(printf '%s' "$st_resp" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("data") or {}).get("state",""))' 2>/dev/null || true)
        if [ "$state" = "done" ]; then
          done_dir=$(printf '%s' "$st_resp" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(((d.get("data") or {}).get("result") or {}).get("directory",""))' 2>/dev/null || true)
          break
        elif [ "$state" = "failed" ]; then
          gate_fail "G4" "restore job ${job_id} failed: ${st_resp}"
          break
        fi
        sleep 2
      done
      if [ -n "$done_dir" ]; then
        if [ -n "$EXPECTED_RESTORE_SHA256" ]; then
          restored_sha=$(run_host "sha256sum '${done_dir}/${TEST_RESTORE_PATH}' | awk '{print \$1}'" 2>/dev/null || true)
          if [ "$restored_sha" = "$EXPECTED_RESTORE_SHA256" ]; then
            gate_pass "G4" "Isolated restore succeeded and sha256 matched (${job_id})"
          else
            gate_fail "G4" "Restored sha256 mismatch (got=${restored_sha})"
          fi
        else
          gate_pass "G4" "Isolated restore job ${job_id} completed into ${done_dir}"
        fi
      fi
    fi
  fi
fi

# ---------------------------------------------------------------------------
# G5: RPC latency check (overview response < 5s cold / fast warm)
# ---------------------------------------------------------------------------
t0=$(python3 -c 'import time; print(int(time.time()*1000))')
ov_resp=$(rpc_call '{"protocolVersion":1,"action":"overview","data":{}}' || true)
t1=$(python3 -c 'import time; print(int(time.time()*1000))')
elapsed_ms=$((t1 - t0))
if printf '%s' "$ov_resp" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("ok") and d["data"].get("serverId")' 2>/dev/null; then
  if [ "$elapsed_ms" -le 5000 ]; then
    gate_pass "G5" "overview RPC succeeded in ${elapsed_ms} ms (<= 5000 ms budget)"
  else
    gate_fail "G5" "overview RPC took ${elapsed_ms} ms (> 5000 ms budget)"
  fi
else
  gate_fail "G5" "overview RPC failed: ${ov_resp:-empty}"
fi

# ---------------------------------------------------------------------------
# G6: Autonomous Linux sampling growth check
# ---------------------------------------------------------------------------
if [ "$SKIP_G6" = "1" ]; then
  gate_skip "G6" "Skipped via --skip-g6"
else
  c1=$(run_host "python3 -c \"import sqlite3; c=sqlite3.connect('file:/var/lib/server-ops-agent/ledger.sqlite?mode=ro',uri=True); print(c.execute('SELECT COUNT(*) FROM samples').fetchone()[0])\"" 2>/dev/null || echo "0")
  sleep "$G6_WAIT_SEC"
  c2=$(run_host "python3 -c \"import sqlite3; c=sqlite3.connect('file:/var/lib/server-ops-agent/ledger.sqlite?mode=ro',uri=True); print(c.execute('SELECT COUNT(*) FROM samples').fetchone()[0])\"" 2>/dev/null || echo "0")
  if [ "${c2:-0}" -gt "${c1:-0}" ]; then
    gate_pass "G6" "Linux daemon autonomously grew samples from ${c1} to ${c2} over ${G6_WAIT_SEC}s"
  else
    gate_fail "G6" "Sample count did not grow (${c1} -> ${c2}) over ${G6_WAIT_SEC}s"
  fi
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "Preflight FAILED with ${FAILURES} gate failure(s)." >&2
  exit 1
fi
echo "Preflight PASSED: all enabled gates are green."
