#!/usr/bin/env bash
# Push the repo to the VM and bring the stack up.
#
# Run from anywhere:  garage-sale/infra/azure/deploy.sh
# Re-run it any time; it is a file sync followed by `compose up`, not a rebuild.
set -euo pipefail

# ../.. from this script is garage-sale/, and that whole directory is what the VM gets.
# The remote layout has to mirror it exactly: the bind mounts in compose/observability.yml
# are written ../../../compose/... and resolve against site-demo/src/app/ — i.e. against
# garage-sale/. Sync those two directories anywhere else and Docker mounts empty dirs.
DEMO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$(dirname "${BASH_SOURCE[0]}")"

HOST="$(terraform output -raw hostname)"
USER="$(terraform output -raw ssh | awk '{print $2}' | cut -d@ -f1)"
REMOTE="$USER@$HOST"

# Every compose layer, in order. Last wins, so the two local overlays come after the
# three vendored files. Never pass --build; never pass --project-directory (the subtree's
# `include:` paths resolve against it and the stack breaks).
# Built up one line at a time and kept as a SINGLE line: this string is interpolated into
# `ssh "$REMOTE" "cd lab && $COMPOSE ..."`, and embedded newlines would be read by the
# remote shell as command separators.
COMPOSE="docker compose --env-file .env -p garage-sale"
COMPOSE="$COMPOSE -f garage-sale/site-demo/src/app/docker-compose.yml"
COMPOSE="$COMPOSE -f garage-sale/site-demo/src/app/compose.override.yaml"
COMPOSE="$COMPOSE -f garage-sale/site-demo/src/app/docker-compose.tracing.yml"
COMPOSE="$COMPOSE -f garage-sale/compose/images.yml"
COMPOSE="$COMPOSE -f garage-sale/compose/lab.yml"
COMPOSE="$COMPOSE -f garage-sale/compose/observability.yml"

echo "==> waiting for cloud-init to finish on $HOST"
until ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 "$REMOTE" \
      'test -f /var/lib/cloud/instance/lab-ready' 2>/dev/null; do
  printf '.'; sleep 10
done
echo " ready"

echo "==> syncing repo"
# rsync only creates the final component of a destination path, so lab/garage-sale
# has to exist before the first sync onto a fresh box.
ssh "$REMOTE" 'mkdir -p lab/garage-sale'
rsync -az --delete \
  --exclude '.git' --exclude 'node_modules' --exclude '.terraform' \
  "$DEMO_ROOT/site-demo" "$DEMO_ROOT/compose" \
  "$REMOTE:lab/garage-sale/"

echo "==> ensuring secrets exist on the VM"
# Generated on the box and never leaving it. Nothing here is committed.
ssh "$REMOTE" 'cd lab
  touch .env; chmod 600 .env
  grep -q "^DB_PASSWORD="             .env || printf "DB_PASSWORD=%s\n"             "$(openssl rand -hex 16)" >> .env
  grep -q "^GRAFANA_ADMIN_PASSWORD="  .env || printf "GRAFANA_ADMIN_PASSWORD=%s\n"  "$(openssl rand -hex 16)" >> .env
  grep -q "^MCP_TOKEN="               .env || printf "MCP_TOKEN=%s\n"               "$(openssl rand -hex 32)" >> .env
  grep -q "^GRAFANA_SA_TOKEN="        .env || printf "GRAFANA_SA_TOKEN=placeholder\n"           >> .env'

echo "==> verifying nothing will be built"
BUILT=$(ssh "$REMOTE" "cd lab && $COMPOSE config" | grep -c 'build:' || true)
if [ "$BUILT" != "0" ]; then
  echo "ABORT: $BUILT build: keys survived the merge — the VM would compile instead of pull." >&2
  exit 1
fi
echo "    0 build: keys — pulling only"

echo "==> starting app and observability (not the MCP server yet)"
ssh "$REMOTE" "cd lab && $COMPOSE up --detach --wait --pull missing"

# Tempo and Grafana carry no container healthchecks — Tempo's image is distroless, so any
# in-container test fails on a missing shell rather than on actual health. Assert both
# from the host against their loopback ports instead.
echo "==> waiting for tempo and grafana to be ready"
ssh "$REMOTE" 'for i in $(seq 1 60); do
    curl -sf http://localhost:3200/ready >/dev/null 2>&1 && break
    sleep 5
  done
  curl -sf http://localhost:3200/ready >/dev/null || { echo "tempo never became ready" >&2; exit 1; }
  for i in $(seq 1 60); do
    curl -sf http://localhost:3000/api/health >/dev/null 2>&1 && break
    sleep 5
  done
  curl -sf http://localhost:3000/api/health >/dev/null || { echo "grafana never became ready" >&2; exit 1; }
  echo "    tempo and grafana ready"'

# The MCP server authenticates to Grafana with a service account token, which cannot
# exist until Grafana is running. So: start Grafana, mint the token, then start the MCP
# server. Idempotent — an existing service account is reused and only the token is new.
echo "==> minting a Grafana service account token"
ssh "$REMOTE" 'cd lab
  set -e
  ADMIN_PW=$(grep "^GRAFANA_ADMIN_PASSWORD=" .env | cut -d= -f2-)
  CUR=$(grep "^GRAFANA_SA_TOKEN=" .env | cut -d= -f2-)
  if [ "$CUR" != "placeholder" ] && [ -n "$CUR" ]; then
    echo "    token already present, reusing"
    exit 0
  fi
  API="http://localhost:3000/api"
  SA_ID=$(curl -s -u "admin:$ADMIN_PW" -H "Content-Type: application/json" \
    -d "{\"name\":\"playerzero-mcp\",\"role\":\"Viewer\",\"isDisabled\":false}" \
    "$API/serviceaccounts" | python3 -c "import json,sys; print(json.load(sys.stdin).get(\"id\",\"\"))" 2>/dev/null || true)
  if [ -z "$SA_ID" ]; then
    SA_ID=$(curl -s -u "admin:$ADMIN_PW" "$API/serviceaccounts/search?query=playerzero-mcp" \
      | python3 -c "import json,sys; d=json.load(sys.stdin).get(\"serviceAccounts\",[]); print(d[0][\"id\"] if d else \"\")")
  fi
  [ -n "$SA_ID" ] || { echo "could not create or find the service account" >&2; exit 1; }
  TOKEN=$(curl -s -u "admin:$ADMIN_PW" -H "Content-Type: application/json" \
    -d "{\"name\":\"pz-$(date +%s)\"}" "$API/serviceaccounts/$SA_ID/tokens" \
    | python3 -c "import json,sys; print(json.load(sys.stdin).get(\"key\",\"\"))")
  [ -n "$TOKEN" ] || { echo "token creation returned nothing" >&2; exit 1; }
  sed -i "s|^GRAFANA_SA_TOKEN=.*|GRAFANA_SA_TOKEN=$TOKEN|" .env
  echo "    token created for service account $SA_ID"'

echo "==> starting the MCP server"
ssh "$REMOTE" "cd lab && $COMPOSE --profile mcp up --detach --wait --pull missing"

# `compose up --wait` only knows whether a container started, so a container that starts
# and immediately dies looks like success. This is what let a crash-looping load generator
# be reported as healthy. Assert the actual end state instead.
echo "==> verifying nothing is crash-looping"
BAD=$(ssh "$REMOTE" "cd lab && $COMPOSE ps --format '{{.Name}} {{.State}}'" | grep -v ' running$' || true)
if [ -n "$BAD" ]; then
  echo "ABORT: containers not in a running state:" >&2
  echo "$BAD" >&2
  echo "  logs: ssh $REMOTE 'docker logs <name>'" >&2
  exit 1
fi
echo "    all containers running"

MCP_TOKEN=$(ssh "$REMOTE" 'grep "^MCP_TOKEN=" lab/.env | cut -d= -f2-')

echo
echo "storefront:   http://$HOST"
echo "mcp endpoint: http://$HOST:8000/mcp"
echo "mcp token:    $MCP_TOKEN"
echo "grafana:      ssh -L 3000:localhost:3000 $REMOTE   then http://localhost:3000 (admin)"
echo "jaeger:       ssh -L 16686:localhost:16686 $REMOTE   then http://localhost:16686"
