#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"

ACTION="${1:-status}"
NAME="${QA_TARGET_NAME:-dsh-qa-target}"
IMAGE="${QA_TARGET_IMAGE:-dsh-qa-target:latest}"
PORT="${QA_TARGET_PORT:-2222}"
SSH_USER="${QA_TARGET_USER:-opsqa}"
BASE_IMAGE="${QA_TARGET_BASE_IMAGE:-node:22-bookworm}"
STATE_ROOT="${QA_TARGET_STATE_DIR:-${TMPDIR:-/tmp}/dsh-qa-target}"
STATE_DIR="${STATE_ROOT%/}/${NAME}"
KEY_PATH="${STATE_DIR}/id_ed25519"

require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "Error: docker CLI not found in PATH" >&2
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    echo "Error: Docker daemon is not reachable" >&2
    exit 1
  fi
}

build_image() {
  require_docker
  echo "[qa-target] Building image ${IMAGE} (BASE_IMAGE=${BASE_IMAGE})..."
  docker build \
    --build-arg "BASE_IMAGE=${BASE_IMAGE}" \
    -f "${REPO_ROOT}/test/qa/Dockerfile.target" \
    -t "${IMAGE}" \
    "${REPO_ROOT}"
}

ensure_image() {
  if ! docker image inspect "${IMAGE}" >/dev/null 2>&1; then
    build_image
  fi
}

ensure_keypair() {
  mkdir -p "${STATE_DIR}"
  chmod 0700 "${STATE_DIR}"
  if [ ! -f "${KEY_PATH}" ] || [ ! -f "${KEY_PATH}.pub" ]; then
    rm -f "${KEY_PATH}" "${KEY_PATH}.pub"
    ssh-keygen -q -t ed25519 -N "" -C "dsh-qa-target-${NAME}" -f "${KEY_PATH}"
    chmod 0600 "${KEY_PATH}"
  fi
}

get_fingerprint() {
  docker exec "${NAME}" ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256 2>/dev/null \
    | awk '{print $2}'
}

container_running() {
  [ "$(docker inspect -f '{{.State.Running}}' "${NAME}" 2>/dev/null || true)" = "true" ]
}

cmd_up() {
  require_docker
  ensure_image
  ensure_keypair

  if docker container inspect "${NAME}" >/dev/null 2>&1; then
    if container_running; then
      echo "[qa-target] Container ${NAME} is already running."
      cmd_status
      return 0
    fi
    docker rm -f "${NAME}" >/dev/null
  fi

  echo "[qa-target] Starting systemd container ${NAME} on 127.0.0.1:${PORT}..."
  docker run -d \
    --name "${NAME}" \
    --hostname "${NAME}" \
    --privileged \
    --cgroupns=host \
    --tmpfs /run \
    --tmpfs /run/lock \
    -p "127.0.0.1:${PORT}:22" \
    "${IMAGE}" >/dev/null

  # Wait for systemd & sshd readiness
  local i=0
  local sys_state="starting"
  while [ "$i" -lt 45 ]; do
    sys_state="$(docker exec "${NAME}" systemctl is-system-running 2>/dev/null || true)"
    if [ "${sys_state}" = "running" ] || [ "${sys_state}" = "degraded" ]; then
      if docker exec "${NAME}" systemctl is-active --quiet ssh.service 2>/dev/null; then
        break
      fi
    fi
    i=$((i + 1))
    sleep 1
  done

  if ! docker exec "${NAME}" systemctl is-active --quiet ssh.service 2>/dev/null; then
    echo "Error: ssh.service failed to become active in ${NAME} (systemd=${sys_state})" >&2
    docker exec "${NAME}" systemctl --failed --no-pager || true
    exit 1
  fi

  # Regenerate unique host keys per fresh container instance
  docker exec "${NAME}" sh -c 'rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && systemctl reload ssh.service || systemctl restart ssh.service'

  # Inject ephemeral public key for QA user and root
  local pub_key
  pub_key="$(cat "${KEY_PATH}.pub")"
  docker exec "${NAME}" sh -c "
    install -d -o ${SSH_USER} -g ${SSH_USER} -m 0700 /home/${SSH_USER}/.ssh
    printf '%s\n' \"\$1\" > /home/${SSH_USER}/.ssh/authorized_keys
    chown ${SSH_USER}:${SSH_USER} /home/${SSH_USER}/.ssh/authorized_keys
    chmod 0600 /home/${SSH_USER}/.ssh/authorized_keys
    install -d -o root -g root -m 0700 /root/.ssh
    printf '%s\n' \"\$1\" > /root/.ssh/authorized_keys
    chmod 0600 /root/.ssh/authorized_keys
  " sh "${pub_key}"

  # Verify SSH reachability on loopback port
  local j=0
  while [ "$j" -lt 15 ]; do
    if ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      -o ConnectTimeout=2 -i "${KEY_PATH}" -p "${PORT}" "${SSH_USER}@127.0.0.1" true >/dev/null 2>&1; then
      break
    fi
    j=$((j + 1))
    sleep 1
  done

  if ! ssh -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
    -o ConnectTimeout=3 -i "${KEY_PATH}" -p "${PORT}" "${SSH_USER}@127.0.0.1" true >/dev/null 2>&1; then
    echo "Error: SSH login test failed for ${SSH_USER}@127.0.0.1:${PORT}" >&2
    exit 1
  fi

  local fp
  fp="$(get_fingerprint)"
  printf '%s\n' "${fp}" > "${STATE_DIR}/fingerprint"
  echo "[qa-target] Ready: ${SSH_USER}@127.0.0.1:${PORT} (systemd=${sys_state}, fp=${fp})"
}

cmd_down() {
  require_docker
  if docker container inspect "${NAME}" >/dev/null 2>&1; then
    docker rm -f "${NAME}" >/dev/null
    echo "[qa-target] Removed container ${NAME}."
  else
    echo "[qa-target] Container ${NAME} is not present."
  fi
  rm -rf "${STATE_DIR}"
}

cmd_reset() {
  cmd_down
  cmd_up
}

cmd_status() {
  require_docker
  if ! container_running; then
    echo "container=${NAME} state=stopped"
    return 1
  fi
  local sys_state ssh_state fp mid
  sys_state="$(docker exec "${NAME}" systemctl is-system-running 2>/dev/null || true)"
  ssh_state="$(docker exec "${NAME}" systemctl is-active ssh.service 2>/dev/null || true)"
  fp="$(get_fingerprint)"
  mid="$(docker exec "${NAME}" cat /etc/machine-id 2>/dev/null || true)"
  echo "container=${NAME} state=running systemd=${sys_state} ssh=${ssh_state} host=127.0.0.1 port=${PORT} user=${SSH_USER} key=${KEY_PATH} fingerprint=${fp} machineId=${mid}"
}

cmd_env() {
  require_docker
  if ! container_running; then
    echo "Error: container ${NAME} is not running" >&2
    exit 1
  fi
  local fp
  fp="$(get_fingerprint)"
  printf 'QA_TARGET_NAME=%q\n' "${NAME}"
  printf 'QA_TARGET_HOST=%q\n' "127.0.0.1"
  printf 'QA_TARGET_PORT=%q\n' "${PORT}"
  printf 'QA_TARGET_USER=%q\n' "${SSH_USER}"
  printf 'QA_TARGET_KEY=%q\n' "${KEY_PATH}"
  printf 'QA_TARGET_FINGERPRINT=%q\n' "${fp}"
}

case "${ACTION}" in
  up) cmd_up ;;
  down) cmd_down ;;
  reset) cmd_reset ;;
  status) cmd_status ;;
  env) cmd_env ;;
  build) build_image ;;
  *)
    echo "Usage: bash scripts/qa-target.sh {up|down|reset|status|env|build}" >&2
    exit 2
    ;;
esac
