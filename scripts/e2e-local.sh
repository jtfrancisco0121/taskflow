#!/usr/bin/env bash
# Runs the Playwright suite against the local stack, like the CI `e2e` job (GitHub Actions is not the only gate).
# Starts the infrastructure, reuses a backend already answering on :8080 only when it is this checkout's own on
# the dev profile (else starts the dev profile and stops it again on exit; another checkout's backend or Vite on
# the port fails the run: scripts/e2e-local-owner.sh), and saves screenshots into the git-ignored artifacts/screenshots
# (E2E_SCREENSHOTS_DIR); to refresh the committed docs/screenshots on purpose, set E2E_SCREENSHOTS_DIR=docs/screenshots.
# Every failed attempt (also a test that passed on a retry) keeps its trace and screenshot in
# artifacts/e2e-failures/<run>/ (scripts/e2e-failures.mjs --self-test checks the parser).
# Extra arguments go to Playwright, for example: bash scripts/e2e-local.sh e2e/fields-manager.spec.ts
# E2E_API_URL=http://localhost:8081 runs this checkout's backend on that port (the Vite proxy follows it).
# The backend it starts uses a RabbitMQ vhost of its own, made for the run and deleted on exit, so a second local
# backend on another database cannot take this run's automation and notification events (scripts/e2e-local-vhost.sh).
# Every run first checks its own guards (owner check, vhost helper, failed-attempts reporter); --self-test runs only those.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
api="${E2E_API_URL:-http://localhost:8080}"
backend_pid=""
vhost=""

# shellcheck source=scripts/e2e-local-owner.sh
source "$root/scripts/e2e-local-owner.sh"
owner_self_test
# shellcheck source=scripts/e2e-local-vhost.sh
source "$root/scripts/e2e-local-vhost.sh"
vhost_self_test
node "$root/scripts/e2e-failed-attempts-reporter.mjs" --self-test
[ "${1:-}" = "--self-test" ] && exit 0
api_port="$(api_port_of "$api")" || exit 1

# refuse <message>: stop before testing code that is not this checkout's.
refuse() {
  echo "e2e-local: $1" >&2
  echo "e2e-local: stop that process, or set E2E_API_URL=http://localhost:<free port> to run this checkout's backend there" >&2
  exit 1
}

cleanup() {
  if [ -n "$backend_pid" ]; then
    # spring-boot:run forks the application: stop the whole process group we started.
    kill -- "-$backend_pid" 2>/dev/null || kill "$backend_pid" 2>/dev/null || true
    wait "$backend_pid" 2>/dev/null || true
    echo "e2e-local: stopped the backend it started"
  fi
  if [ -n "$vhost" ]; then
    vhost_delete "$vhost" && echo "e2e-local: deleted the run's RabbitMQ vhost $vhost" ||
      echo "e2e-local: could not delete the RabbitMQ vhost $vhost (the next run sweeps it)" >&2
  fi
}
trap cleanup EXIT

# A backend already answering is reused only when it is this checkout's, on the dev profile: checked before the
# infrastructure starts, so another checkout's backend fails the run at once.
reuse_backend=""
if curl -fsS "$api/api/v1/meta" >/dev/null 2>&1; then
  why="$(owner_check "$api_port" "$root" backend)" || refuse "not reusing the backend on $api: $why"
  reuse_backend=1
fi

# Postgres and Redis often already run on this machine: when a default port is taken by something that is
# not this Compose project, publish ours on default+10000 and point the backend we start at it.
compose=(docker compose -f "$root/deploy/compose.yaml")
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
pick_port() { # <service> <container port> <default host port>: keep the port our own container already uses
  local own; own="$("${compose[@]}" port "$1" "$2" 2>/dev/null | sed 's/.*://' || true)"
  if [ -n "$own" ]; then echo "$own"; elif port_busy "$3"; then echo $(($3 + 10000)); else echo "$3"; fi
}
POSTGRES_PORT="${POSTGRES_PORT:-$(pick_port postgres 5432 5432)}"
REDIS_PORT="${REDIS_PORT:-$(pick_port redis 6379 6379)}"
export POSTGRES_PORT="${POSTGRES_PORT:-5432}" REDIS_PORT="${REDIS_PORT:-6379}"
"${compose[@]}" up -d --wait --wait-timeout 180

if [ -n "$reuse_backend" ]; then
  echo "e2e-local: reusing this checkout's dev backend already answering on $api"
else
  # The run's own vhost (E2E_RABBITMQ_VHOST names a ready one instead); vhosts of runs that died are swept first.
  if [ -n "${E2E_RABBITMQ_VHOST:-}" ]; then
    run_vhost="$E2E_RABBITMQ_VHOST"
  else
    vhost_sweep_stale
    run_vhost="$(vhost_name)"
    vhost_create "$run_vhost" "${TASKFLOW_RABBITMQ_USER:-taskflow}" || { echo "e2e-local: could not create the RabbitMQ vhost $run_vhost or give ${TASKFLOW_RABBITMQ_USER:-taskflow} rights on it: is the Compose rabbitmq service up?" >&2; exit 1; }
    vhost="$run_vhost"
    echo "e2e-local: the backend uses its own RabbitMQ vhost $vhost"
  fi
  mkdir -p "$root/backend/target"
  cd "$root/backend"
  # set -m gives the background job its own process group so cleanup can stop the forked JVM too.
  set -m
  TASKFLOW_DB_URL="${TASKFLOW_DB_URL:-jdbc:postgresql://localhost:$POSTGRES_PORT/taskflow}" \
    TASKFLOW_REDIS_PORT="${TASKFLOW_REDIS_PORT:-$REDIS_PORT}" \
    TASKFLOW_PORT="$api_port" \
    SPRING_RABBITMQ_VIRTUAL_HOST="$run_vhost" \
    SPRING_PROFILES_ACTIVE=dev nohup ./mvnw -B spring-boot:run > target/e2e-backend.log 2>&1 &
  backend_pid=$!
  set +m
  for _ in $(seq 1 90); do
    curl -fsS "$api/api/v1/meta" >/dev/null 2>&1 && break
    kill -0 "$backend_pid" 2>/dev/null || { tail -n 100 target/e2e-backend.log; echo "e2e-local: the backend exited" >&2; exit 1; }
    sleep 2
  done
  curl -fsS "$api/api/v1/meta" >/dev/null 2>&1 || { tail -n 100 target/e2e-backend.log; echo "e2e-local: the backend did not start" >&2; exit 1; }
fi

cd "$root/frontend"
# Playwright reuses a Vite already on :5173 outside CI: only this checkout's, proxying to $api.
export VITE_API_PROXY_TARGET="$api"
if port_in_use 5173; then
  why="$(owner_check 5173 "$root" vite "$api")" || refuse "not reusing the Vite dev server on :5173: $why"
fi
[ -d node_modules ] || npm ci
npx playwright install chromium
export E2E_MAILPIT_URL="${E2E_MAILPIT_URL:-http://localhost:8025}"
export E2E_SCREENSHOTS_DIR="${E2E_SCREENSHOTS_DIR:-$root/artifacts/screenshots}"
mkdir -p "$E2E_SCREENSHOTS_DIR"

# Playwright empties frontend/test-results at the start of every run, so a rerun erased the trace of a failed
# attempt. The failed-attempts report (scripts/e2e-failed-attempts-reporter.mjs) names each one: copy the trace and screenshot of each failed or flaky test
# to artifacts/e2e-failures/<run timestamp>/ and list them, then exit with Playwright's own code.
results="$root/artifacts/e2e-results.json"
mkdir -p "$root/artifacts"
rm -f "$results"
set +e
npm run test:e2e -- "$@"
code=$?
set -e
node "$root/scripts/e2e-failures.mjs" "$results" "$root/artifacts/e2e-failures/$(date +%Y%m%d-%H%M%S)" \
  || echo "e2e-local: could not list the failed attempts"
exit "$code"
