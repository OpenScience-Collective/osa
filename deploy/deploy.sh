#!/bin/bash

# deploy.sh - Pull and deploy OSA Docker container from GHCR
# Usage: ./deploy.sh [environment]
# Environment: 'prod' (default) or 'dev'

##### Constants
ENVIRONMENT="${1:-prod}"
DEPLOY_DIR=$(cd "$(dirname "$0")/.." && pwd)

# Set environment-specific variables
# Port allocation: HEDit prod=38427, HEDit dev=38428, OSA prod=38528, OSA dev=38529
if [ "$ENVIRONMENT" = "dev" ]; then
    REGISTRY_IMAGE="ghcr.io/openscience-collective/osa:dev"
    CONTAINER_NAME="osa-dev"
    HOST_PORT=38529
    # Dev uses DEV_ROOT_PATH, defaults to /osa-dev
    ROOT_PATH_OVERRIDE="${DEV_ROOT_PATH:-/osa-dev}"
    # Which deployment's config values the backend resolves (ADR 0013).
    OSA_DEPLOYMENT_NAME=develop
else
    REGISTRY_IMAGE="ghcr.io/openscience-collective/osa:latest"
    CONTAINER_NAME="osa"
    HOST_PORT=38528
    # Prod uses ROOT_PATH from .env
    ROOT_PATH_OVERRIDE=""
    # Named, not inferred: the .env both containers share must never be able to
    # make production resolve develop's values (ADR 0013).
    OSA_DEPLOYMENT_NAME=production
fi

CONTAINER_PORT=38528

##### Functions

error_exit() {
    echo "[ERROR] $1"
    exit 1
}

pull_image() {
    echo "Pulling image from registry: ${REGISTRY_IMAGE}..."
    docker pull "${REGISTRY_IMAGE}" || error_exit "Failed to pull image"
}

stop_existing_container() {
    echo "Stopping existing container ${CONTAINER_NAME}..."
    docker stop "${CONTAINER_NAME}" 2>/dev/null || true
    docker rm "${CONTAINER_NAME}" 2>/dev/null || true
}

sync_env() {
    # Render .env from Infisical; on failure the existing .env is kept.
    # Runs before the running container is stopped, so a missing .env
    # refuses the deploy instead of leaving nothing running.
    bash "${DEPLOY_DIR}/deploy/sync-env.sh" || echo "[WARN] Infisical sync failed; deploying with the existing .env"
    ENV_FILE="${DEPLOY_DIR}/.env"
    if [ ! -f "$ENV_FILE" ]; then
        error_exit "Missing env file: ${ENV_FILE}. Refusing to start a container with no configuration (no Anthropic credentials, no API keys)."
    fi
}

run_container() {
    echo "Starting container ${CONTAINER_NAME} on port ${HOST_PORT}..."

    ENV_ARGS="--env-file ${ENV_FILE}"

    # Create persistent data directory on host
    DATA_DIR="/var/lib/osa/${CONTAINER_NAME}/data"
    mkdir -p "${DATA_DIR}" 2>/dev/null || \
        echo "Warning: Could not create ${DATA_DIR}, data may not persist"

    # Build environment overrides
    ENV_OVERRIDE="-e OSA_DEPLOYMENT=${OSA_DEPLOYMENT_NAME}"
    if [ -n "$ROOT_PATH_OVERRIDE" ]; then
        ENV_OVERRIDE="${ENV_OVERRIDE} -e ROOT_PATH=${ROOT_PATH_OVERRIDE}"
    fi

    docker run -d \
        --name "${CONTAINER_NAME}" \
        --restart unless-stopped \
        -p "127.0.0.1:${HOST_PORT}:${CONTAINER_PORT}" \
        -v "${DATA_DIR}:/app/data" \
        ${ENV_ARGS} \
        ${ENV_OVERRIDE} \
        "${REGISTRY_IMAGE}" || error_exit "Failed to start container"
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
            echo "Connected ${CONTAINER_NAME} to the hed-lsp network"
        else
            echo "WARNING: Could not connect ${CONTAINER_NAME} to the hed-lsp network"
        fi
    else
        echo "WARNING: Docker network hed-lsp not found; ${CONTAINER_NAME} is not attached to it"
    fi
    if ! docker exec "${CONTAINER_NAME}" python -c "${HED_LSP_PROBE}"; then
        echo "WARNING: ======================================================================"
        echo "WARNING: ${CONTAINER_NAME} cannot reach the hed-lsp daemon at its HED_LSP_URL (see above);"
        echo "WARNING: suggest_hed_tags will answer \"not available\" until it can. Deploy continues."
        echo "WARNING: ======================================================================"
    fi
}

wait_for_health() {
    echo "Waiting for container to be healthy..."
    for i in {1..30}; do
        if curl -sf "http://localhost:${HOST_PORT}/health" > /dev/null 2>&1; then
            echo "Container is healthy!"
            return 0
        fi
        sleep 2
    done
    echo "Warning: Container did not become healthy within timeout"
    return 1
}

##### Main
echo "========================================="
echo "OSA Deployment (GHCR)"
echo "========================================="
echo "Environment: ${ENVIRONMENT}"
echo "Image: ${REGISTRY_IMAGE}"
echo "Container: ${CONTAINER_NAME}"
echo "Port: 127.0.0.1:${HOST_PORT}"
echo "========================================="

sync_env
pull_image
stop_existing_container
run_container
connect_hed_lsp_network
sleep 3
wait_for_health

echo ""
echo "Deployment complete!"
echo "Health: http://localhost:${HOST_PORT}/health"
echo "Logs:   docker logs -f ${CONTAINER_NAME}"
