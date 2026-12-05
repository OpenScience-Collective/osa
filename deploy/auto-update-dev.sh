#!/bin/bash
# auto-update-dev.sh - Minimal auto-update for dev channel
# Cron: */15 * * * * /path/to/deploy/auto-update-dev.sh >> /var/log/osa/auto-update-dev.log 2>&1

REGISTRY_IMAGE="ghcr.io/openscience-collective/osa:dev"
CONTAINER_NAME="osa-dev"
HOST_PORT=38529
CONTAINER_PORT=38528
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOCK_FILE="/tmp/osa-dev-update.lock"
# Dev uses DEV_ROOT_PATH, defaults to /osa-dev
ROOT_PATH_OVERRIDE="${DEV_ROOT_PATH:-/osa-dev}"

dev_log() {
    echo "[$(date '+%Y-%m-%d %H:%M')] $*"
}

# suggest_hed_tags reaches the hed-lsp daemon over the Docker network `hed-lsp`
# (HED_LSP_URL=http://hed-lsp:38530), which gives each container its own client address
# for the daemon's rate limit. Without the network the tool uses HED_LSP_URL as set.
# Then the daemon is probed from inside the new container, at the URL the app reads;
# a failure is a loud warning, not a failed deploy.
HED_LSP_PROBE='
import sys
import httpx
from src.api.config import get_settings
url = get_settings().hed_lsp_url.rstrip("/") + "/v1/health"
try:
    httpx.get(url, timeout=5.0).raise_for_status()
except Exception as e:
    print(f"WARNING: hed-lsp daemon did not answer at {url}: {e!r}")
    sys.exit(1)
print(f"hed-lsp daemon answers at {url}")
'
connect_hed_lsp_network() {
    if docker network inspect hed-lsp > /dev/null 2>&1; then
        if docker network connect hed-lsp "${CONTAINER_NAME}"; then
            dev_log "Connected ${CONTAINER_NAME} to the hed-lsp network"
        else
            dev_log "WARNING: Could not connect ${CONTAINER_NAME} to the hed-lsp network"
        fi
    else
        dev_log "WARNING: Docker network hed-lsp not found; ${CONTAINER_NAME} is not attached to it"
    fi
    if ! docker exec "${CONTAINER_NAME}" python -c "${HED_LSP_PROBE}"; then
        dev_log "WARNING: ======================================================================"
        dev_log "WARNING: ${CONTAINER_NAME} cannot reach the hed-lsp daemon at its HED_LSP_URL (see above);"
        dev_log "WARNING: suggest_hed_tags will answer \"not available\" until it can. Deploy continues."
        dev_log "WARNING: ======================================================================"
    fi
}

# Prevent concurrent runs
[ -f "$LOCK_FILE" ] && exit 0
echo $$ > "$LOCK_FILE"
trap "rm -f $LOCK_FILE" EXIT

# Get current container image ID
RUNNING_ID=$(docker inspect "$CONTAINER_NAME" --format='{{.Image}}' 2>/dev/null)

# Pull latest
docker pull "$REGISTRY_IMAGE" > /dev/null 2>&1 || { rm -f "$LOCK_FILE"; exit 1; }

# Get new image ID
NEW_ID=$(docker inspect "$REGISTRY_IMAGE" --format='{{.Id}}' 2>/dev/null)

# Compare and update if different
if [ "$RUNNING_ID" != "$NEW_ID" ]; then
    echo "[$(date '+%Y-%m-%d %H:%M')] Updating dev container..."

    # Render .env from Infisical; on failure the existing .env is kept
    bash "${SCRIPT_DIR}/sync-env.sh" || echo "[$(date '+%Y-%m-%d %H:%M')] WARNING: Infisical sync failed; deploying with the existing .env"

    # Refuse before the running container is stopped, not after
    ENV_FILE="${SCRIPT_DIR}/../.env"
    if [ ! -f "$ENV_FILE" ]; then
        echo "[$(date '+%Y-%m-%d %H:%M')] ERROR: No .env file found at ${ENV_FILE}. Refusing to deploy a misconfigured container."
        rm -f "$LOCK_FILE"
        exit 1
    fi
    ENV_ARGS="--env-file $ENV_FILE"

    docker stop "$CONTAINER_NAME" 2>/dev/null || true
    docker rm "$CONTAINER_NAME" 2>/dev/null || true

    # Create persistent data directory
    DATA_DIR="/var/lib/osa/${CONTAINER_NAME}/data"
    mkdir -p "${DATA_DIR}" 2>/dev/null || true

    docker run -d \
        --name "$CONTAINER_NAME" \
        --restart unless-stopped \
        -p "127.0.0.1:${HOST_PORT}:${CONTAINER_PORT}" \
        -v "${DATA_DIR}:/app/data" \
        $ENV_ARGS \
        -e ROOT_PATH="${ROOT_PATH_OVERRIDE}" \
        -e OSA_DEPLOYMENT=develop \
        "$REGISTRY_IMAGE" > /dev/null
    connect_hed_lsp_network

    echo "[$(date '+%Y-%m-%d %H:%M')] Dev updated: ${NEW_ID:7:12}"
fi
