#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
test_dir=$(mktemp -d)
trap 'rm -rf "$test_dir"' EXIT

cat > "$test_dir/backend.env" <<'EOF'
MONGO_ROOT_USER=compose-user
MONGO_ROOT_PASSWORD=compose-password
MONGO_APP_DB=bridge
MONGODB_URI=mongodb://stale-user:stale-password@db:27017/bridge?authSource=admin
MONGO_HOST_PORT=47019
MONGO_DATA_VOLUME=compose-data
MONGO_CONFIG_VOLUME=compose-config
MONGO_BACKUP_VOLUME=compose-backups
BRIDGE_HOST_PORT=4000
SECRET_COOKIE_PASSWORD=01234567890123456789012345678901
ADMIN_API_KEY=test-admin-key
EOF

compose_config() {
  if command -v docker-compose >/dev/null 2>&1; then
    docker-compose "$@"
  else
    docker compose "$@"
  fi
}

unset BRIDGE_IMAGE
export BRIDGE_ENV_FILE="$test_dir/backend.env"
if compose_config --env-file "$BRIDGE_ENV_FILE" -f "$script_dir/docker-compose.yaml" config --quiet 2>/dev/null; then
  echo "Managed Compose must not select an image implicitly" >&2
  exit 1
fi
BRIDGE_IMAGE="ghcr.io/syscoin/syscoin-bridge@sha256:$(printf '%064d' 1)"
export BRIDGE_IMAGE
  compose_config \
    --env-file "$test_dir/backend.env" \
    -f "$script_dir/docker-compose.yaml" \
    config --format json |
  node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const config = JSON.parse(input);
      if (config.services["syscoin-bridge"].image !== process.env.BRIDGE_IMAGE) {
        throw new Error("Managed Compose lost the reviewed image digest");
      }
      const bridge = config.services["syscoin-bridge"].environment;
      if (bridge.MONGODB_URI !== "") {
        throw new Error("Managed Compose retained a stale MongoDB URI");
      }
      if (bridge.MONGO_ROOT_USER !== "compose-user" ||
          bridge.MONGO_ROOT_PASSWORD !== "compose-password") {
        throw new Error("Managed Compose lost the reconciled Mongo credentials");
      }
      if (bridge.INTERNAL_API_BASE_URL !== "http://127.0.0.1:3000") {
        throw new Error("Managed Compose did not provision the admin SSR origin");
      }
    });
  '

echo "Docker Compose configuration tests passed"
