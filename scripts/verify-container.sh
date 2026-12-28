#!/usr/bin/env bash
# Build (unless an image tag is given) and smoke-verify the production container image.
# Usage: bash scripts/verify-container.sh [IMAGE_TAG]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILT_IMAGE=""
CONTAINER_NAME="codename-kaiju-verify-$$"
CONFIG_DIR=""
CONTAINER_STARTED=0

cleanup() {
  if [ "$CONTAINER_STARTED" -eq 1 ]; then
    docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  fi
  if [ -n "$CONFIG_DIR" ] && [ -d "$CONFIG_DIR" ]; then
    rm -rf "$CONFIG_DIR" || true
  fi
  if [ -n "$BUILT_IMAGE" ]; then
    docker image rm -f "$BUILT_IMAGE" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

if [ "$#" -ge 1 ] && [ -n "${1:-}" ]; then
  IMAGE="$1"
else
  IMAGE="codename-kaiju-verify:ci-$$"
  BUILT_IMAGE="$IMAGE"
  echo "Building container image $IMAGE from $REPO_ROOT/Dockerfile..."
  docker build -f "$REPO_ROOT/Dockerfile" -t "$IMAGE" "$REPO_ROOT"
fi

echo "Verifying runtime binaries and built assets inside $IMAGE..."
image_user="$(docker inspect -f '{{.Config.User}}' "$IMAGE" 2>/dev/null || true)"
case "$image_user" in
  ""|root|0|0:*|root:*)
    echo "FAIL: image must declare a non-root USER (got: ${image_user:-<empty>})" >&2
    exit 1
    ;;
esac

docker run --rm --entrypoint sh "$IMAGE" -ceu '
  app_root="${VERIFY_APP_ROOT:-/app}"
  usr_local="${VERIFY_USR_LOCAL:-/usr/local}"

  node -v
  command -v wget >/dev/null
  wget --version >/dev/null 2>&1 || wget --help >/dev/null 2>&1

  for bin in npm npx corepack yarn yarnpkg; do
    if command -v "$bin" >/dev/null 2>&1 || [ -e "$usr_local/bin/$bin" ]; then
      echo "FAIL: unexpected package-manager binary present: $bin" >&2
      exit 1
    fi
  done

  for dir in "$usr_local/lib/node_modules/npm" "$usr_local/lib/node_modules/corepack"; do
    if [ -e "$dir" ]; then
      echo "FAIL: unexpected package-manager directory present: $dir" >&2
      exit 1
    fi
  done

  # The Yamata Reactor, which says so when it is run without its socket
  if [ ! -x "$app_root/kaiju-distributor" ]; then
    echo "FAIL: missing program: $app_root/kaiju-distributor" >&2
    exit 1
  fi
  said="$("$app_root/kaiju-distributor" 2>&1 || true)"
  case "$said" in
    *"-socket is required"*) ;;
    *)
      echo "FAIL: the Yamata Reactor does not run in this image: $said" >&2
      exit 1
      ;;
  esac

  maps="$(find "$app_root/dist" "$app_root/ui/dist" -name "*.map")"
  if [ -n "$maps" ]; then
    echo "FAIL: unexpected source map files found:" >&2
    echo "$maps" >&2
    exit 1
  fi

  if [ -e "$app_root/ui/dist/icon.svg" ]; then
    echo "FAIL: $app_root/ui/dist/icon.svg must not be present in runtime image" >&2
    exit 1
  fi

  for asset in icon-512.png favicon.ico sw.js nzb_failure_video.mp4 open_title_again_video.mp4; do
    if [ ! -f "$app_root/ui/dist/$asset" ]; then
      echo "FAIL: missing required UI asset: $app_root/ui/dist/$asset" >&2
      exit 1
    fi
  done
'

CONFIG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/codename-kaiju-config-XXXXXX")"
echo "Booting container $CONTAINER_NAME with temp config dir..."
CONTAINER_STARTED=1
docker run -d \
  --name "$CONTAINER_NAME" \
  --user "$(id -u):$(id -g)" \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777 \
  --pids-limit=2048 \
  -v "$CONFIG_DIR:/app/config" \
  "$IMAGE" >/dev/null

health_body=""
for _ in $(seq 1 60); do
  running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null || echo false)"
  if [ "$running" != "true" ]; then
    echo "FAIL: container exited before becoming healthy" >&2
    docker logs "$CONTAINER_NAME" >&2 || true
    exit 1
  fi
  if health_body="$(docker exec "$CONTAINER_NAME" wget -qO- http://127.0.0.1:1337/health 2>/dev/null)" && [ -n "$health_body" ]; then
    break
  fi
  sleep 0.5
done

if [ -z "$health_body" ]; then
  echo "FAIL: timed out waiting for http://127.0.0.1:1337/health" >&2
  docker logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi

if ! node -e 'const d = JSON.parse(process.argv[1]); if (d.status !== "ok") process.exit(1);' "$health_body"; then
  echo "FAIL: /health did not return healthy JSON: $health_body" >&2
  docker logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi
echo "Health check OK: $health_body"

if ! root_html="$(docker exec "$CONTAINER_NAME" wget -qO- http://127.0.0.1:1337/ 2>&1)"; then
  echo "FAIL: GET / request failed: $root_html" >&2
  docker logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi
if ! printf '%s\n' "$root_html" | grep -qi '<!doctype html'; then
  echo "FAIL: GET / did not return <!doctype html" >&2
  docker logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi
echo "Root HTML check OK."

# The Backend it starts by itself (the Yamata Reactor, with no BACKEND_ID set) answers: the file the helper reads says so,
# as `reactor`, or in an image of 0.9.4 as `altmount`
startup_check=""
backend_reached=0
for _ in $(seq 1 "${VERIFY_STARTUP_TRIES:-60}"); do
  startup_check="$(docker exec "$CONTAINER_NAME" cat /app/config/startup-check.json 2>/dev/null || true)"
  if node -e 'try { const says = JSON.parse(process.argv[1]); process.exit((says.reactor ?? says.altmount) === "reached" ? 0 : 1); } catch { process.exit(1); }' "$startup_check"; then
    backend_reached=1
    break
  fi
  sleep 0.5
done
if [ "$backend_reached" -ne 1 ]; then
  echo "FAIL: the Yamata Reactor was not reached: ${startup_check:-no start-up check was written}" >&2
  docker logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi
echo "Start-up check OK: the Yamata Reactor was reached."

docker stop -t 10 "$CONTAINER_NAME" >/dev/null
exit_code="$(docker inspect -f '{{.State.ExitCode}}' "$CONTAINER_NAME" 2>/dev/null || echo unknown)"
if [ "$exit_code" != "0" ] && [ "$exit_code" != "143" ]; then
  echo "FAIL: container did not exit cleanly after stop (exit code: $exit_code)" >&2
  docker logs "$CONTAINER_NAME" >&2 || true
  exit 1
fi
echo "Container smoke check passed."
