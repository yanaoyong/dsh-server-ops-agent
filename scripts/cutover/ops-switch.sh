#!/usr/bin/env bash
# Atomic <=60s cutover and rollback helper between legacy and v0.4 server-ops-agent.
# Preserves all legacy assets for a 14-day rollback window (never deletes plists, images, or volumes).
set -euo pipefail

MODE="${1:-}"
shift || true

PROFILE_CONFIG="${DSH_PROFILE_CONFIG:-}"
OLD_BUNDLE="${DSH_OLD_BUNDLE:-@local/server-ops-agent}"
NEW_BUNDLE="${DSH_NEW_BUNDLE:-dsh-server-ops-agent}"
LAUNCH_AGENT_LABEL="${DSH_LEGACY_LAUNCH_AGENT_LABEL:-}"
LAUNCH_AGENT_PLIST="${DSH_LEGACY_LAUNCH_AGENT_PLIST:-}"
SSH_TARGET="${SERVER_OPS_SSH_TARGET:-}"
LEGACY_UNITS="${SERVER_OPS_LEGACY_UNITS:-}"
LEGACY_CONTAINERS="${SERVER_OPS_LEGACY_CONTAINERS:-}"
DRY_RUN=0

usage() {
  cat <<'EOF'
Usage: ops-switch.sh <new|old> [options]

Subcommands:
  new   Bootout legacy LaunchAgent, stop/disable legacy Linux units/containers (preserving state),
        and atomically switch dsh.profile.bundles from old bundle to new bundle.
  old   Reverse cutover in <=60s: restore old bundle in dsh.profile.bundles, re-enable legacy
        Linux units/containers, and bootstrap legacy LaunchAgent.

Options:
  --profile-config <path>      Path to DSH profile JSON config containing bundles list
  --old-bundle <name>          Legacy bundle name (default: @local/server-ops-agent)
  --new-bundle <name>          New bundle name (default: dsh-server-ops-agent)
  --launch-agent-label <id>    macOS LaunchAgent label to bootout/bootstrap
  --launch-agent-plist <path>  macOS LaunchAgent plist path (never deleted!)
  --ssh <user@host>            Target Linux host over SSH for legacy service/container toggle
  --legacy-units <u1,u2>       Comma-separated systemd units to disable/enable
  --legacy-containers <c1,c2>  Comma-separated Docker containers to stop/start (volumes preserved)
  --dry-run                    Print planned operations without making changes
  -h, --help                   Show help
EOF
}

if [ "$MODE" != "new" ] && [ "$MODE" != "old" ]; then
  usage >&2
  exit 2
fi

while [ $# -gt 0 ]; do
  case "$1" in
    --profile-config) PROFILE_CONFIG="$2"; shift 2 ;;
    --old-bundle) OLD_BUNDLE="$2"; shift 2 ;;
    --new-bundle) NEW_BUNDLE="$2"; shift 2 ;;
    --launch-agent-label) LAUNCH_AGENT_LABEL="$2"; shift 2 ;;
    --launch-agent-plist) LAUNCH_AGENT_PLIST="$2"; shift 2 ;;
    --ssh) SSH_TARGET="$2"; shift 2 ;;
    --legacy-units) LEGACY_UNITS="$2"; shift 2 ;;
    --legacy-containers) LEGACY_CONTAINERS="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

run_cmd() {
  if [ "$DRY_RUN" = "1" ]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

switch_bundle_json() {
  local config_file="$1"
  local from_bundle="$2"
  local to_bundle="$3"

  if [ -z "$config_file" ]; then
    echo "Skipping dsh.profile.bundles update (--profile-config not specified)"
    return 0
  fi
  if [ ! -f "$config_file" ]; then
    echo "Profile config not found: $config_file" >&2
    return 1
  fi
  if [ "$DRY_RUN" = "1" ]; then
    echo "[dry-run] Atomically replace bundle '${from_bundle}' -> '${to_bundle}' in ${config_file}"
    return 0
  fi

  python3 - "$config_file" "$from_bundle" "$to_bundle" <<'PY'
import json, os, sys, tempfile
from pathlib import Path

cfg_path = Path(sys.argv[1])
old_name, new_name = sys.argv[2], sys.argv[3]
data = json.loads(cfg_path.read_text(encoding='utf-8'))

def replace_in_list(items):
    changed = False
    out = []
    for item in items:
        if item == old_name:
            out.append(new_name)
            changed = True
        elif isinstance(item, dict) and item.get('name') == old_name:
            updated = dict(item)
            updated['name'] = new_name
            out.append(updated)
            changed = True
        else:
            out.append(item)
    if not changed and new_name not in out and not any(isinstance(i, dict) and i.get('name') == new_name for i in out):
        out.append(new_name)
    return out

if isinstance(data, dict) and isinstance(data.get('bundles'), list):
    data['bundles'] = replace_in_list(data['bundles'])
elif isinstance(data, dict) and isinstance(data.get('profile'), dict) and isinstance(data['profile'].get('bundles'), list):
    data['profile']['bundles'] = replace_in_list(data['profile']['bundles'])
elif (
    isinstance(data, dict)
    and isinstance(data.get('dsh'), dict)
    and isinstance(data['dsh'].get('profile'), dict)
    and isinstance(data['dsh']['profile'].get('bundles'), list)
):
    data['dsh']['profile']['bundles'] = replace_in_list(data['dsh']['profile']['bundles'])
else:
    raise SystemExit('Unable to locate bundles array in profile config')

fd, tmp_name = tempfile.mkstemp(prefix='.ops-switch-', dir=cfg_path.parent)
try:
    with os.fdopen(fd, 'w', encoding='utf-8') as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write('\n')
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_name, cfg_path)
finally:
    if os.path.exists(tmp_name):
        os.unlink(tmp_name)
PY
  echo "Switched bundle '${from_bundle}' -> '${to_bundle}' in ${config_file}"
}

toggle_remote_legacy() {
  local action="$1" # disable | enable
  [ -z "$SSH_TARGET" ] && return 0

  if [ -n "$LEGACY_UNITS" ]; then
    IFS=',' read -r -a units <<< "$LEGACY_UNITS"
    local unit_args=""
    for u in "${units[@]}"; do
      unit_args="${unit_args} $(printf '%q' "$u")"
    done
    if [ "$action" = "disable" ]; then
      run_cmd ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET" "sudo -n systemctl disable --now ${unit_args} || true"
    else
      run_cmd ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET" "sudo -n systemctl enable --now ${unit_args}"
    fi
  fi

  if [ -n "$LEGACY_CONTAINERS" ]; then
    IFS=',' read -r -a containers <<< "$LEGACY_CONTAINERS"
    local c_args=""
    for c in "${containers[@]}"; do
      c_args="${c_args} $(printf '%q' "$c")"
    done
    if [ "$action" = "disable" ]; then
      # Stop only; never remove containers, images, or volumes during 14-day rollback window
      run_cmd ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET" "sudo -n docker stop ${c_args} || true"
    else
      run_cmd ssh -o BatchMode=yes -o ConnectTimeout=10 "$SSH_TARGET" "sudo -n docker start ${c_args}"
    fi
  fi
}

toggle_launch_agent() {
  local action="$1" # bootout | bootstrap
  local uid
  uid=$(id -u)
  if [ "$action" = "bootout" ]; then
    if [ -n "$LAUNCH_AGENT_LABEL" ]; then
      IFS=',' read -r -a labels <<< "$LAUNCH_AGENT_LABEL"
      for lbl in "${labels[@]}"; do
        [ -n "$lbl" ] && run_cmd launchctl bootout "gui/${uid}/${lbl}" || true
      done
    elif [ -n "$LAUNCH_AGENT_PLIST" ]; then
      IFS=',' read -r -a plists <<< "$LAUNCH_AGENT_PLIST"
      for pl in "${plists[@]}"; do
        [ -n "$pl" ] && [ -f "$pl" ] && run_cmd launchctl bootout "gui/${uid}" "$pl" || true
      done
    fi
  else
    if [ -n "$LAUNCH_AGENT_PLIST" ]; then
      IFS=',' read -r -a plists <<< "$LAUNCH_AGENT_PLIST"
      for pl in "${plists[@]}"; do
        [ -n "$pl" ] && [ -f "$pl" ] && run_cmd launchctl bootstrap "gui/${uid}" "$pl" || true
      done
    fi
  fi
}

if [ "$MODE" = "new" ]; then
  echo "=== Switching to NEW stack (${NEW_BUNDLE}) ==="
  toggle_launch_agent bootout
  toggle_remote_legacy disable
  switch_bundle_json "$PROFILE_CONFIG" "$OLD_BUNDLE" "$NEW_BUNDLE"
  echo "Cutover to ${NEW_BUNDLE} complete. Restart DSH desktop app to load the new bundle."
  echo "Reminder: keep legacy assets untouched for 14 days for <=60s rollback, and revoke any deprecated third-party model API keys."
else
  echo "=== Rolling back to OLD stack (${OLD_BUNDLE}) ==="
  switch_bundle_json "$PROFILE_CONFIG" "$NEW_BUNDLE" "$OLD_BUNDLE"
  toggle_remote_legacy enable
  toggle_launch_agent bootstrap
  echo "Rollback to ${OLD_BUNDLE} complete. Restart DSH desktop app to restore the legacy bundle."
fi
