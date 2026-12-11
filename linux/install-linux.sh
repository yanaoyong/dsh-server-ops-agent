#!/bin/sh
set -eu

if [ "$(id -u)" != 0 ]; then
  echo 'Please run install-linux.sh as root' >&2
  exit 1
fi

unit=server-ops-agent.service
oncall_unit=server-ops-oncall.service
jobs_path_unit=server-ops-jobs.path
jobs_svc_unit=server-ops-jobs.service
export_timer_unit=server-ops-catalog-export.timer
export_svc_unit=server-ops-catalog-export.service
probe_timer_unit=server-ops-container-probe.timer
probe_svc_unit=server-ops-container-probe.service
all_units="$unit $oncall_unit $jobs_path_unit $jobs_svc_unit $export_timer_unit $export_svc_unit $probe_timer_unit $probe_svc_unit"

systemd_dir=/etc/systemd/system
entry=/usr/local/bin/dsh-server-ops
base=/opt/server-ops-agent
state_dir=/var/lib/server-ops-agent
root_state_dir=/var/lib/server-ops-agent-root
etc_dir=/etc/server-ops-agent
profile_path=$etc_dir/profile.yaml
rules_path=$etc_dir/rules.yaml

PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin
export PATH

install -d -m 0755 "$base/releases"
exec 9>"$base/install.lock"
flock -x 9

action="${1:-}"
case "$action" in
  start)
    systemctl enable --now "$unit" "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit"
    exit 0
    ;;
  stop)
    systemctl disable --now "$unit" "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit"
    exit 0
    ;;
  install|upgrade|rollback|uninstall)
    ;;
  *)
    echo 'Usage: sh install-linux.sh install|upgrade|rollback|uninstall|start|stop' >&2
    exit 2
    ;;
esac

if [ "$action" = uninstall ]; then
  systemctl disable --now "$unit" "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit" 2>/dev/null || true
  systemctl stop "$jobs_svc_unit" "$export_svc_unit" "$probe_svc_unit" 2>/dev/null || true
  for u in $all_units; do
    rm -f "$systemd_dir/$u"
  done
  rm -f "$entry" "$base/current" "$base/previous"
  systemctl daemon-reload || true
  echo 'server-ops-agent uninstalled (state directories /var/lib/server-ops-agent, /var/lib/server-ops-agent-root and /etc/server-ops-agent preserved)'
  exit 0
fi

source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
case "$(uname -s):$(uname -m)" in
  Linux:aarch64) arch=arm64 ;;
  Linux:x86_64) arch=x64 ;;
  *) echo 'Only Linux ARM64 and x86_64 are supported' >&2; exit 1 ;;
esac

for tool in python3 systemctl tar sha256sum flock; do
  command -v "$tool" >/dev/null || { echo "Missing required Linux tool: $tool" >&2; exit 1; }
done

switch_symlink() {
  target=$1
  dest=$2
  link_dir=$(dirname "$dest")
  tmp_link=$(mktemp -u "$link_dir/.link.XXXXXXXX")
  ln -s "$target" "$tmp_link"
  mv -Tf "$tmp_link" "$dest"
}

replace_file() {
  from=$1 to=$2 mode=$3
  scratch=$(mktemp -d "$(dirname "$to")/.server-ops.XXXXXXXX") || return 1
  if install -m "$mode" "$from" "$scratch/file" && mv -Tf "$scratch/file" "$to"; then
    rmdir "$scratch"
  else
    rm -rf -- "$scratch"
    return 1
  fi
}

restore_file() {
  if [ -e "$1" ] || [ -L "$1" ]; then
    cp -a -- "$1" "$2.restore.$$" && mv -Tf "$2.restore.$$" "$2"
  else
    rm -f -- "$2"
  fi
}

version_of() {
  if [ -f "$1/manifest.json" ]; then
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$1/manifest.json"
  elif [ -f "$1/package.json" ]; then
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$1/package.json"
  else
    echo 'unknown'
  fi
}

ready() {
  expected=$1
  n=0
  while [ "$n" -lt 30 ]; do
    if systemctl is-active --quiet "$unit" &&
      printf '%s\n' '{"protocolVersion":1,"action":"service-info","data":{}}' | "$entry" | python3 -c '
import json, sys
try:
    resp = json.load(sys.stdin)
    info = resp.get("data") if resp.get("ok") else {}
    ok = (
        resp.get("ok") is True
        and info.get("protocolVersion") == 1
        and bool(info.get("serverId"))
        and (sys.argv[1] in ("", "unknown") or info.get("version") == sys.argv[1])
    )
except Exception:
    ok = False
sys.exit(0 if ok else 1)
' "$expected"; then
      return 0
    fi
    n=$((n + 1))
    sleep 1
  done
  return 1
}

if [ "$action" = rollback ]; then
  prev=$(readlink "$base/previous" || true)
  if [ -z "$prev" ] || [ ! -d "$prev" ]; then
    echo 'No previous release available for rollback' >&2
    exit 1
  fi
  cur=$(readlink "$base/current" || true)
  switch_symlink "$prev" "$base/current"
  if [ -n "$cur" ] && [ "$cur" != "$prev" ]; then
    switch_symlink "$cur" "$base/previous"
  fi
  if [ -f "$prev/dsh-server-ops" ]; then
    replace_file "$prev/dsh-server-ops" "$entry" 0755
  fi
  for u in $all_units; do
    if [ -f "$prev/units/$u" ]; then
      replace_file "$prev/units/$u" "$systemd_dir/$u" 0644
    fi
  done
  systemctl daemon-reload
  systemctl restart "$unit"
  systemctl restart "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit" 2>/dev/null || true
  prev_ver=$(version_of "$prev")
  if ready "$prev_ver"; then
    echo "Rolled back server-ops-agent to $prev_ver ($prev)"
    exit 0
  fi
  echo 'Rollback restart failed readiness check' >&2
  exit 1
fi

old=$(readlink "$base/current" || true)
if [ "$action" = upgrade ] && [ -z "$old" ]; then
  echo 'server-ops-agent is not installed yet; run install first' >&2
  exit 1
fi

# Create groups and least-privilege service users (privilege tri-partition; NEVER grant docker group)
getent group server-ops-read >/dev/null || groupadd --system server-ops-read
getent group server-ops-admin >/dev/null || groupadd --system server-ops-admin
id server-ops >/dev/null 2>&1 || useradd --system --gid server-ops-read --home-dir "$state_dir" --shell /usr/sbin/nologin server-ops
usermod -a -G server-ops-admin server-ops
if getent group systemd-journal >/dev/null; then
  usermod -a -G systemd-journal server-ops
fi
# V3: dedicated low-privilege 24h oncall user physically isolated from vaults.d/ and docker
getent group server-ops-oncall >/dev/null || groupadd --system server-ops-oncall
id server-ops-oncall >/dev/null 2>&1 || useradd --system --gid server-ops-oncall --home-dir /nonexistent --shell /usr/sbin/nologin server-ops-oncall
usermod -a -G server-ops-read,server-ops-admin server-ops-oncall
# B1 remediation: explicitly revoke docker group membership if previously granted
if getent group docker >/dev/null && id -nG server-ops 2>/dev/null | tr ' ' '\n' | grep -qx docker; then
  gpasswd -d server-ops docker >/dev/null 2>&1 || true
fi
if getent group docker >/dev/null && id -nG server-ops-oncall 2>/dev/null | tr ' ' '\n' | grep -qx docker; then
  gpasswd -d server-ops-oncall docker >/dev/null 2>&1 || true
fi

# Provision directory permissions (root-written dirs live strictly under root-owned parent)
install -d -o root -g root -m 0755 "$etc_dir"
install -d -o root -g root -m 0700 "$etc_dir/vaults.d"
install -d -o server-ops-oncall -g server-ops-oncall -m 0700 "$etc_dir/llm.d"
install -d -o server-ops-oncall -g server-ops-oncall -m 0700 "$etc_dir/notifiers.d"
install -d -o server-ops -g server-ops-read -m 0750 "$state_dir"
install -d -o server-ops -g server-ops-read -m 0700 "$state_dir/jobs"

install -d -o root -g root -m 0755 "$root_state_dir"
install -d -o root -g server-ops-read -m 0750 "$root_state_dir/results"
install -d -o root -g server-ops-read -m 0750 "$root_state_dir/restores"
install -d -o root -g server-ops-read -m 0750 "$root_state_dir/catalog"
install -d -o root -g server-ops-read -m 0750 "$root_state_dir/probes"

# Resolve off-root dataDir for large catalog/restores artifacts (keeps / footprint <= 300 MB)
resolve_data_dir() {
  if [ -n "${SERVER_OPS_DATA_DIR:-}" ]; then
    printf '%s\n' "$SERVER_OPS_DATA_DIR"
    return 0
  fi
  python3 - "$profile_path" "$root_state_dir" <<'PY'
import os, re, sys

profile_path, default_root = sys.argv[1], sys.argv[2]
if os.path.isfile(profile_path):
    try:
        in_storage = False
        with open(profile_path, 'r', encoding='utf-8') as fh:
            for raw in fh:
                line = raw.split('#', 1)[0].rstrip()
                if not line.strip():
                    continue
                if re.match(r'^storage\s*:\s*$', line):
                    in_storage = True
                    continue
                if in_storage:
                    if not raw[0].isspace():
                        in_storage = False
                        continue
                    m = re.match(r'^\s+dataDir\s*:\s*[\'"]?(/[^\'",\s]+)[\'"]?\s*$', line)
                    if m:
                        print(m.group(1))
                        sys.exit(0)
    except OSError:
        pass

try:
    root_dev = os.stat('/').st_dev
    if os.path.isdir('/data') and not os.path.islink('/data'):
        if os.stat('/data').st_dev != root_dev:
            print('/data/server-ops-agent-root')
            sys.exit(0)
except OSError:
    pass

print(default_root)
PY
}

data_dir=$(resolve_data_dir)
if [ "$data_dir" != "$root_state_dir" ]; then
  install -d -o root -g root -m 0755 "$data_dir"
  install -d -o root -g server-ops-read -m 0750 "$data_dir/catalog"
  install -d -o root -g server-ops-read -m 0750 "$data_dir/restores"
fi

# B2 upgrade cleanup: safely migrate/remove legacy root-written subdirs & lock from server-ops-owned dirs
if [ -e /run/server-ops-agent/job-runner.lock ] || [ -L /run/server-ops-agent/job-runner.lock ]; then
  rm -f /run/server-ops-agent/job-runner.lock
fi
for legacy_sub in results restores catalog; do
  legacy_path="$state_dir/$legacy_sub"
  if [ -L "$legacy_path" ]; then
    rm -f "$legacy_path"
  elif [ -d "$legacy_path" ]; then
    if [ "$legacy_sub" = results ]; then
      for rf in "$legacy_path"/*.json; do
        if [ -f "$rf" ] && [ ! -L "$rf" ]; then
          install -o root -g server-ops-read -m 0640 "$rf" "$root_state_dir/results/$(basename "$rf")" || true
        fi
      done
    fi
    rm -rf -- "$legacy_path"
  fi
done

compatible_node() {
  [ -x "$1" ] || return 1
  "$1" --input-type=module -e "
    import { DatabaseSync } from 'node:sqlite';
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major < 22 || (major === 22 && minor < 13)) process.exit(1);
    new DatabaseSync(':memory:').close();
  " >/dev/null 2>&1
}

select_node() {
  system_node=$(command -v node || true)
  if [ -n "$system_node" ] && compatible_node "$system_node"; then
    # Ignore nvm paths under /root or /home which ProtectHome=true blocks
    case "$system_node" in
      /root/*|/home/*) ;;
      *)
        printf '%s\n' "$system_node"
        return 0
        ;;
    esac
  fi

  # A1: Download verified official Node 22 LTS into /opt/server-ops-agent/node
  version="${SERVER_OPS_NODE_VERSION:-22.23.5}"
  case "$arch" in
    arm64) digest="${SERVER_OPS_NODE_SHA256:-2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09}" ;;
    x64) digest="${SERVER_OPS_NODE_SHA256:-cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8}" ;;
  esac

  name="node-v$version-linux-$arch"
  runtime="$base/runtime/$name"
  if ! compatible_node "$runtime/bin/node"; then
    if [ "${SERVER_OPS_BOOTSTRAP_NODE:-1}" != "1" ]; then
      echo 'Compatible Node 22.13+ runtime not found and SERVER_OPS_BOOTSTRAP_NODE=0' >&2
      return 1
    fi
    archive="$source_dir/$name.tar.xz"
    if [ ! -f "$archive" ]; then
      command -v curl >/dev/null || { echo 'Missing curl and no offline Node 22 tarball provided' >&2; return 1; }
      archive="$transaction/$name.tar.xz"
      curl --fail --silent --show-error --location --proto '=https' --max-time 180 \
        -o "$archive" "https://nodejs.org/dist/v$version/$name.tar.xz" || return 1
    fi
    printf '%s  %s\n' "$digest" "$archive" | sha256sum -c --status || {
      echo 'Official Node 22 LTS SHA-256 verification failed' >&2
      return 1
    }
    tar -xJf "$archive" --no-same-owner -C "$transaction" || return 1
    # Strip C/C++ headers, docs, manpages, and unused npm/corepack from bundled Node runtime (~25-30 MB saved)
    rm -rf -- "$transaction/$name/include" "$transaction/$name/share/doc" "$transaction/$name/share/man" \
      "$transaction/$name/lib/node_modules/npm" "$transaction/$name/lib/node_modules/corepack" \
      "$transaction/$name/bin/npm" "$transaction/$name/bin/npx" "$transaction/$name/bin/corepack"
    compatible_node "$transaction/$name/bin/node" || {
      echo 'Downloaded Node 22 binary failed node:sqlite compatibility check (check glibc version)' >&2
      return 1
    }
    install -d -m 0755 "$base/runtime" || return 1
    rm -rf -- "$runtime"
    mv -T "$transaction/$name" "$runtime" || return 1
  else
    rm -rf -- "$runtime/include" "$runtime/share/doc" "$runtime/share/man" \
      "$runtime/lib/node_modules/npm" "$runtime/lib/node_modules/corepack" \
      "$runtime/bin/npm" "$runtime/bin/npx" "$runtime/bin/corepack"
  fi

  switch_symlink "$runtime" "$base/node"
  printf '%s\n' "$base/node/bin/node"
}

generate_default_profile() {
  if [ -f "$profile_path" ]; then
    return 0
  fi
  python3 - "$profile_path" "$data_dir" "$root_state_dir" <<'PY'
import os, re, sys

dest, data_dir, root_state_dir = sys.argv[1], sys.argv[2], sys.argv[3]
ignored = {
    'proc', 'sysfs', 'tmpfs', 'devtmpfs', 'devpts', 'securityfs',
    'cgroup', 'cgroup2', 'pstore', 'efivarfs', 'bpf', 'autofs',
    'mqueue', 'hugetlbfs', 'debugfs', 'tracefs', 'fusectl', 'configfs',
    'ramfs', 'overlay', 'squashfs', 'nsfs', 'rpc_pipefs', 'binfmt_misc',
}
mounts = {'/'}
try:
    with open('/proc/mounts', 'r', encoding='utf-8') as fh:
        for line in fh:
            parts = line.split()
            if len(parts) < 3:
                continue
            dev, mnt, fstype = parts[0], parts[1].replace('\\040', ' '), parts[2]
            if fstype in ignored:
                continue
            if not dev.startswith('/dev/') and mnt != '/':
                continue
            if mnt.startswith('/snap/') or mnt.startswith('/boot/efi'):
                continue
            if re.fullmatch(r'/[A-Za-z0-9._/@+-]*(?:/[A-Za-z0-9._/@+-]+)*', mnt):
                mounts.add(mnt)
except OSError:
    pass

lines = [
    '# Auto-generated read-only monitoring profile (root:root 0644)',
    'schemaVersion: 1',
    'timezone: Asia/Shanghai',
    'dailyReportHour: 7',
    'sampleIntervalSec: 60',
    '',
]
if data_dir and data_dir != root_state_dir:
    lines.extend([
        'storage:',
        f'  dataDir: {data_dir}',
        '',
    ])
lines.extend([
    'thresholds:',
    '  defaultMountPct: 85',
    '  mounts:',
])
for m in sorted(mounts):
    lines.append(f'    {m}:')
    lines.append('      warnPct: 80')
    lines.append('      badPct: 85')
lines.extend([
    '  memAvailPct: 15',
    '  loadPerCpu: 2.0',
    '  inodePct: 85',
    '  certReportDays: 30',
    '  certAlertDays: 14',
    '  sshFailures5m: 20',
    '',
    'containers: []',
    'httpProbes: []',
    'externalSampleDbs: []',
    'supervisorChecks: []',
    'vaults: []',
    '',
])
with open(dest, 'w', encoding='utf-8') as out:
    out.write('\n'.join(lines))
os.chmod(dest, 0o644)
PY
}

release=$(mktemp -d "$base/releases/release.XXXXXXXX")
transaction=$(mktemp -d "$base/upgrade.XXXXXXXX")
was_active=false
was_enabled=false
touched=false
committed=false
enable_attempted=false
if systemctl is-active --quiet "$unit"; then was_active=true; fi
if systemctl is-enabled --quiet "$unit" 2>/dev/null; then was_enabled=true; fi

rollback_tx() {
  systemctl stop "$unit" "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit" 2>/dev/null || true
  if "$enable_attempted"; then
    systemctl disable "$unit" "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit" 2>/dev/null || true
  fi
  if [ -n "$old" ]; then
    switch_symlink "$old" "$base/current" || return 1
  else
    rm -f "$base/current" || return 1
  fi
  for u in $all_units; do
    restore_file "$transaction/old-$u" "$systemd_dir/$u" || return 1
  done
  restore_file "$transaction/old-entry" "$entry" || return 1
  systemctl daemon-reload || return 1
  if "$was_enabled"; then systemctl enable "$unit" || return 1; fi
  if "$was_active"; then
    systemctl reset-failed "$unit" "$oncall_unit" 2>/dev/null || true
    systemctl restart "$unit" && ready "$old_version"
    for companion in "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit"; do
      if [ -f "$systemd_dir/$companion" ]; then
        systemctl start "$companion" 2>/dev/null || true
      fi
    done
  fi
}

cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if "$touched" && ! "$committed"; then
    status=1
    if rollback_tx; then
      echo 'Installation failed; rolled back cleanly to previous state' >&2
    else
      echo "Rollback failed; inspect systemd logs and backup dir $transaction" >&2
      exit 1
    fi
  fi
  if ! "$committed"; then rm -rf -- "$release"; fi
  rm -rf -- "$transaction"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

expected_version=$(version_of "$source_dir")
node_bin=$(select_node)

install -d -m 0755 "$release/probes" "$release/units"
install -m 0644 "$source_dir/server.js" "$release/server.js"
install -m 0755 "$source_dir/dsh-server-ops" "$release/dsh-server-ops"
if [ -f "$source_dir/linux-bridge.py" ]; then
  install -m 0644 "$source_dir/linux-bridge.py" "$release/linux-bridge.py"
fi
install -m 0755 "$source_dir/job-runner.py" "$release/job-runner.py"
install -m 0755 "$source_dir/catalog-export.py" "$release/catalog-export.py"
install -m 0755 "$source_dir/container-probe.py" "$release/container-probe.py"
if [ -f "$source_dir/manifest.json" ]; then
  install -m 0644 "$source_dir/manifest.json" "$release/manifest.json"
fi
for probe in linux-probe.py log-evidence.py retained-probe.py readonly-inspect.py backup-advisor.py; do
  if [ -f "$source_dir/probes/$probe" ]; then
    install -m 0644 "$source_dir/probes/$probe" "$release/probes/$probe"
  fi
done
for u in $all_units; do
  install -m 0644 "$source_dir/units/$u" "$release/units/$u"
done

# Pin resolved absolute Node 22 path, off-root dataDir, and storage quotas inside installed systemd units (never inject docker group)
python3 - "$release/units/$unit" "$release/units/$oncall_unit" "$release/units/$export_svc_unit" "$release/units/$jobs_svc_unit" "$node_bin" "$data_dir" "$root_state_dir" "$profile_path" <<'PY'
import os, re, sys
agent_unit, oncall_unit, export_unit, jobs_unit, node_bin, data_dir, root_state_dir, profile_path = sys.argv[1:9]

storage_cfg = {}
if os.path.isfile(profile_path):
    try:
        in_storage = False
        with open(profile_path, 'r', encoding='utf-8') as fh:
            for raw in fh:
                line = raw.split('#', 1)[0].rstrip()
                if not line.strip():
                    continue
                if re.match(r'^storage\s*:\s*$', line):
                    in_storage = True
                    continue
                if in_storage:
                    if not raw[0].isspace():
                        in_storage = False
                        continue
                    m = re.match(r'^\s+(catalogMaxSnapshots|restoreTtlHours|restoreMaxTotalMb)\s*:\s*(\d+)\s*$', line)
                    if m:
                        storage_cfg[m.group(1)] = int(m.group(2))
    except OSError:
        pass

text = open(agent_unit, 'r', encoding='utf-8').read()
text = text.replace('/opt/server-ops-agent/node/bin/node', node_bin)
if data_dir and data_dir != root_state_dir:
    text = text.replace(
        f'Environment=SERVER_OPS_CATALOG={root_state_dir}/catalog',
        f'Environment=SERVER_OPS_CATALOG={data_dir}/catalog',
    )
    text = text.replace(
        f'Environment=SERVER_OPS_RESTORES={root_state_dir}/restores',
        f'Environment=SERVER_OPS_RESTORES={data_dir}/restores',
    )
    text = text.replace(
        f'ReadOnlyPaths=-{root_state_dir}',
        f'ReadOnlyPaths=-{root_state_dir} -{data_dir}',
    )
with open(agent_unit, 'w', encoding='utf-8') as fh:
    fh.write(text)

oncall_text = open(oncall_unit, 'r', encoding='utf-8').read()
oncall_text = oncall_text.replace('/opt/server-ops-agent/node/bin/node', node_bin)
with open(oncall_unit, 'w', encoding='utf-8') as fh:
    fh.write(oncall_text)

exp_text = open(export_unit, 'r', encoding='utf-8').read()
if data_dir and data_dir != root_state_dir:
    exp_text = exp_text.replace(
        f'Environment=SERVER_OPS_CATALOG_ROOT={root_state_dir}/catalog',
        f'Environment=SERVER_OPS_CATALOG_ROOT={data_dir}/catalog',
    )
if 'catalogMaxSnapshots' in storage_cfg:
    exp_text = exp_text.replace(
        'ExecStart=',
        f"Environment=SERVER_OPS_CATALOG_MAX_SNAPSHOTS={storage_cfg['catalogMaxSnapshots']}\nExecStart=",
        1,
    )
with open(export_unit, 'w', encoding='utf-8') as fh:
    fh.write(exp_text)

jobs_text = open(jobs_unit, 'r', encoding='utf-8').read().replace('/opt/server-ops-agent/node/bin/node', node_bin)
if data_dir and data_dir != root_state_dir:
    jobs_text = jobs_text.replace(
        f'Environment=SERVER_OPS_RESTORE_ROOT={root_state_dir}/restores',
        f'Environment=SERVER_OPS_RESTORE_ROOT={data_dir}/restores\nEnvironment=SERVER_OPS_CATALOG_ROOT={data_dir}/catalog',
    )
extra_jobs_env = []
if 'restoreTtlHours' in storage_cfg:
    extra_jobs_env.append(f"Environment=SERVER_OPS_RESTORE_TTL_HOURS={storage_cfg['restoreTtlHours']}")
if 'restoreMaxTotalMb' in storage_cfg:
    extra_jobs_env.append(f"Environment=SERVER_OPS_RESTORE_MAX_TOTAL_MB={storage_cfg['restoreMaxTotalMb']}")
if 'catalogMaxSnapshots' in storage_cfg:
    extra_jobs_env.append(f"Environment=SERVER_OPS_CATALOG_MAX_SNAPSHOTS={storage_cfg['catalogMaxSnapshots']}")
if extra_jobs_env:
    jobs_text = jobs_text.replace('ExecStart=', '\n'.join(extra_jobs_env) + '\nExecStart=', 1)
with open(jobs_unit, 'w', encoding='utf-8') as fh:
    fh.write(jobs_text)
PY

chmod 0755 "$release"
generate_default_profile
if [ ! -f "$rules_path" ] && [ -f "$source_dir/rules.example.yaml" ]; then
  install -o root -g root -m 0644 "$source_dir/rules.example.yaml" "$rules_path"
fi

old_version=''
if "$was_active" && [ -n "$old" ]; then old_version=$(version_of "$old"); fi
for u in $all_units; do
  if [ -e "$systemd_dir/$u" ] || [ -L "$systemd_dir/$u" ]; then
    cp -a -- "$systemd_dir/$u" "$transaction/old-$u"
  fi
done
if [ -e "$entry" ] || [ -L "$entry" ]; then
  cp -a -- "$entry" "$transaction/old-entry"
fi

touched=true
for u in $all_units; do
  replace_file "$release/units/$u" "$systemd_dir/$u" 0644
done
replace_file "$release/dsh-server-ops" "$entry" 0755
if [ -n "$old" ] && [ "$old" != "$release" ]; then
  switch_symlink "$old" "$base/previous"
fi
switch_symlink "$release" "$base/current"

systemctl daemon-reload
# When catalog lives off / (e.g. /data/server-ops-agent-root), remove stale vault dirs from /var/lib/server-ops-agent-root/catalog
if [ "$data_dir" != "$root_state_dir" ] && [ -d "$root_state_dir/catalog" ] && [ ! -L "$root_state_dir/catalog" ]; then
  python3 - "$root_state_dir/catalog" <<'PY'
import os, shutil, stat, sys
cat_dir = sys.argv[1]
try:
    st = os.lstat(cat_dir)
    if stat.S_ISDIR(st.st_mode) and st.st_uid == 0 and not stat.S_ISLNK(st.st_mode):
        for name in os.listdir(cat_dir):
            fp = os.path.join(cat_dir, name)
            try:
                est = os.lstat(fp)
                if stat.S_ISLNK(est.st_mode):
                    continue
                if stat.S_ISDIR(est.st_mode):
                    shutil.rmtree(fp, ignore_errors=True)
                elif stat.S_ISREG(est.st_mode):
                    os.unlink(fp)
            except OSError:
                pass
except OSError:
    pass
PY
fi
# Seed sanitized container/supervisor snapshot and backup catalogs before restarting daemon
systemctl start "$probe_svc_unit" 2>/dev/null || true
systemctl start "$export_svc_unit" 2>/dev/null || true
systemctl restart "$unit"
ready "$expected_version"
enable_attempted=true
systemctl enable "$unit"
systemctl enable --now "$oncall_unit" "$jobs_path_unit" "$export_timer_unit" "$probe_timer_unit"
systemctl restart "$oncall_unit" 2>/dev/null || true
committed=true

# Prune superseded release directories (keep only current + previous) and stale upgrade.* scratch dirs
cur_real=$(readlink -f "$base/current" 2>/dev/null || true)
prev_real=$(readlink -f "$base/previous" 2>/dev/null || true)
for rel_dir in "$base"/releases/release.*; do
  [ -d "$rel_dir" ] || continue
  rel_real=$(readlink -f "$rel_dir" 2>/dev/null || printf '%s' "$rel_dir")
  if [ "$rel_real" != "$cur_real" ] && [ "$rel_real" != "$prev_real" ]; then
    rm -rf -- "$rel_dir" 2>/dev/null || true
  fi
done
for stale_up in "$base"/upgrade.*; do
  [ -d "$stale_up" ] || continue
  if [ "$stale_up" != "$transaction" ]; then
    rm -rf -- "$stale_up" 2>/dev/null || true
  fi
done
# Prune superseded bundled Node runtime directories (keep only the active runtime if in use)
active_node_real=$(readlink -f "$base/node" 2>/dev/null || true)
for rt_dir in "$base"/runtime/node-v*; do
  [ -d "$rt_dir" ] || continue
  rt_real=$(readlink -f "$rt_dir" 2>/dev/null || printf '%s' "$rt_dir")
  if [ "$rt_real" != "$active_node_real" ] || [ "$node_bin" != "$base/node/bin/node" ]; then
    rm -rf -- "$rt_dir" 2>/dev/null || true
  fi
done

echo "server-ops-agent $expected_version is active (node: $node_bin)"
