#!/usr/bin/env bash
# A RabbitMQ virtual host of its own for each backend scripts/e2e-local.sh starts (ClickUp 14yq6g334bn part 4).
# Every local dev-profile backend used the Compose broker's default vhost, so two backends on different databases
# (a worktree's on another port, say) shared the taskflow.automation and taskflow.notification queues: each took the
# other's events and dropped them without a log, because the task is not in its database. Seen live: 3 status
# changes gave 2 automation runs while a second backend was connected.
#
# Sourced by scripts/e2e-local.sh. A backend you start by hand next to another one should do the same:
#   docker compose -f deploy/compose.yaml exec -T rabbitmq rabbitmqctl add_vhost my-run
#   docker compose -f deploy/compose.yaml exec -T rabbitmq rabbitmqctl set_permissions -p my-run taskflow '.*' '.*' '.*'
#   SPRING_RABBITMQ_VIRTUAL_HOST=my-run SPRING_PROFILES_ACTIVE=dev ./mvnw spring-boot:run
#   ... and rabbitmqctl delete_vhost my-run afterwards.
#   bash scripts/e2e-local-vhost.sh --self-test   checks create, permissions, clean-up and the stale sweep against a
#                                                 fake rabbitmqctl (e2e-local.sh runs it before every run)

VHOST_PREFIX="taskflow-e2e-"

# rabbitmqctl <args...>: the Compose broker's, or $E2E_RABBITMQCTL (a command; the self-test's fake).
rabbitmqctl_run() {
  if [ -n "${E2E_RABBITMQCTL:-}" ]; then
    "$E2E_RABBITMQCTL" "$@"
  else
    local root
    root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
    docker compose -f "$root/deploy/compose.yaml" exec -T rabbitmq rabbitmqctl "$@"
  fi
}

# A fresh vhost name for this run: the prefix, this shell's PID (the stale sweep reads it back) and a timestamp.
vhost_name() {
  echo "${VHOST_PREFIX}$$-$(date +%s)-${RANDOM}"
}

# vhost_create <name> <user>: adds the vhost and gives the backend's user full rights on it. When the rights cannot
# be set, the vhost just added is deleted again, so a failed create leaves nothing behind (review prl-r1).
vhost_create() {
  rabbitmqctl_run add_vhost "$1" >/dev/null || return 1
  if ! rabbitmqctl_run set_permissions -p "$1" "$2" '.*' '.*' '.*' >/dev/null; then
    vhost_delete "$1" || true
    return 1
  fi
}

# vhost_delete <name>: removes a vhost this script made; refuses any other name.
vhost_delete() {
  case "$1" in
    "$VHOST_PREFIX"*) rabbitmqctl_run delete_vhost "$1" >/dev/null ;;
    *)
      echo "e2e-local: not deleting vhost '$1': not one of e2e-local's ($VHOST_PREFIX*)" >&2
      return 1
      ;;
  esac
}

# Deletes e2e-local vhosts whose run is gone (its PID no longer runs): a run killed before its clean-up left them.
# Best effort: a vhost that cannot be listed or deleted is warned about and the run goes on (PR #51 review); it
# always succeeds, so the caller's set -e never stops a run over a leftover.
vhost_sweep_stale() {
  local name pid
  while read -r name; do
    case "$name" in "$VHOST_PREFIX"*) ;; *) continue ;; esac
    pid="${name#"$VHOST_PREFIX"}"
    pid="${pid%%-*}"
    case "$pid" in '' | *[!0-9]*) continue ;; esac
    kill -0 "$pid" 2>/dev/null && continue
    if vhost_delete "$name"; then
      echo "e2e-local: removed the stale vhost $name"
    else
      echo "e2e-local: could not remove the stale vhost $name (left for a later run)" >&2
    fi
  done < <(rabbitmqctl_run list_vhosts --quiet --no-table-headers name 2>/dev/null)
  return 0
}

vhost_self_test() {
  local dir log fake failures=0 a b
  dir="$(mktemp -d)"
  log="$dir/calls"
  fake="$dir/rabbitmqctl"
  # The fake logs each call; list_vhosts answers with our own live vhost, a dead run's, a foreign one and the default.
  cat >"$fake" <<EOF
#!/usr/bin/env bash
echo "\$*" >>"$log"
[ "\$1" = delete_vhost ] && [ -n "\${FAKE_DELETE_FAIL:-}" ] && exit 1
[ "\$1" = set_permissions ] && [ -n "\${FAKE_PERMISSIONS_FAIL:-}" ] && exit 1
if [ "\$1" = list_vhosts ] && [ -n "\${FAKE_DEAD_LAST:-}" ]; then
  printf '%s\n' / "${VHOST_PREFIX}999999999-1-1"
  exit 0
fi
if [ "\$1" = list_vhosts ]; then
  printf '%s\n' / "${VHOST_PREFIX}$$-1-1" "${VHOST_PREFIX}999999999-1-1" other-team "${VHOST_PREFIX}junk"
fi
EOF
  chmod +x "$fake"
  fail() {
    echo "e2e-local vhost self-test: $1" >&2
    failures=$((failures + 1))
  }
  a="$(vhost_name)"
  b="$(vhost_name)"
  [ "$a" != "$b" ] || fail "two runs got the same vhost name ($a)"
  [[ "$a" =~ ^taskflow-e2e-[0-9]+-[0-9]+-[0-9]+$ ]] || fail "unexpected vhost name $a"
  E2E_RABBITMQCTL="$fake" vhost_create "$a" taskflow || fail "vhost_create failed"
  grep -qx "add_vhost $a" "$log" || fail "add_vhost $a was not called"
  grep -qx "set_permissions -p $a taskflow .\* .\* .\*" "$log" || fail "the backend user got no rights on $a"
  E2E_RABBITMQCTL="$fake" vhost_delete "$a" || fail "vhost_delete of its own vhost failed"
  grep -qx "delete_vhost $a" "$log" || fail "delete_vhost $a was not called"
  # Review prl-r1: add_vhost worked but set_permissions failed: the half-made vhost is deleted, not left behind.
  : >"$log"
  if FAKE_PERMISSIONS_FAIL=1 E2E_RABBITMQCTL="$fake" vhost_create "$b" taskflow 2>/dev/null; then
    fail "vhost_create succeeded although set_permissions failed"
  fi
  grep -qx "delete_vhost $b" "$log" || fail "a vhost whose permissions failed was not deleted"
  : >"$log"
  if E2E_RABBITMQCTL="$fake" vhost_delete / 2>/dev/null; then fail "vhost_delete accepted the default vhost"; fi
  if E2E_RABBITMQCTL="$fake" vhost_delete other-team 2>/dev/null; then fail "vhost_delete accepted a foreign vhost"; fi
  grep -q delete_vhost "$log" && fail "a refused delete still reached rabbitmqctl"
  : >"$log"
  E2E_RABBITMQCTL="$fake" vhost_sweep_stale >/dev/null
  grep -qx "delete_vhost ${VHOST_PREFIX}999999999-1-1" "$log" || fail "the dead run's vhost was not swept"
  [ "$(grep -c delete_vhost "$log")" = 1 ] || fail "the sweep deleted more than the dead run's vhost: $(cat "$log")"
  # PR #51 review: a stale vhost that cannot be deleted, listed last, is warned about and the run goes on under set -e.
  local swept
  swept="$(set -e; FAKE_DEAD_LAST=1 FAKE_DELETE_FAIL=1 E2E_RABBITMQCTL="$fake" vhost_sweep_stale 2>&1; echo "went on")" || true
  grep -q "went on" <<<"$swept" || fail "a failed stale-vhost delete stopped the run ($swept)"
  grep -q "could not remove the stale vhost" <<<"$swept" || fail "a failed stale-vhost delete was not warned about ($swept)"
  # The backend e2e-local.sh starts runs on the run's vhost, which the exit trap deletes.
  local script
  script="$(dirname "${BASH_SOURCE[0]}")/e2e-local.sh"
  grep -q 'SPRING_RABBITMQ_VIRTUAL_HOST="$run_vhost"' "$script" || fail "e2e-local.sh does not start its backend on the run's vhost"
  grep -q 'vhost_delete "$vhost"' "$script" || fail "e2e-local.sh does not delete the run's vhost on exit"
  rm -rf "$dir"
  [ "$failures" = 0 ] || return 1
  echo "e2e-local vhost self-test: ok"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  case "${1:-}" in
    --self-test) vhost_self_test ;;
    *)
      echo "usage: e2e-local-vhost.sh --self-test (sourced by scripts/e2e-local.sh)" >&2
      exit 2
      ;;
  esac
fi
