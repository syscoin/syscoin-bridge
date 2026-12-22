#!/bin/sh
set -eu

env_file="${1:-.env}"

if [ ! -f "$env_file" ]; then
  echo "Backend environment file not found: $env_file" >&2
  exit 1
fi

require_env() {
  key="$1"
  if [ -z "$(env_value "$key")" ]; then
    echo "Missing required backend environment variable: ${key}" >&2
    exit 1
  fi
}

env_value() {
  key="$1"
  value=$(sed -n "s/^${key}=//p" "$env_file" | tail -n 1 | sed \
    -e 's/^[[:space:]]*//' \
    -e 's/[[:space:]]#.*$//' \
    -e 's/[[:space:]]*$//')
  case "$value" in
    \"*\")
      value=${value#\"}
      value=${value%\"}
      ;;
    \'*\')
      value=${value#\'}
      value=${value%\'}
      ;;
  esac
  printf '%s\n' "$value"
}

for key in \
  MONGO_ROOT_USER \
  MONGO_ROOT_PASSWORD \
  MONGO_HOST_PORT \
  MONGO_DATA_VOLUME \
  MONGO_CONFIG_VOLUME \
  MONGO_BACKUP_VOLUME \
  BRIDGE_HOST_PORT \
  CORS_ALLOWED_ORIGIN \
  UTXO_CORE_RPC_URL \
  SECRET_COOKIE_PASSWORD
do
  require_env "$key"
done

cookie_password=$(env_value SECRET_COOKIE_PASSWORD)
if [ "${#cookie_password}" -lt 32 ]; then
  echo "SECRET_COOKIE_PASSWORD must contain at least 32 characters" >&2
  exit 1
fi

frame_mode=unset
if [ -n "$(env_value NEVM_FRAME_GENESIS_HASH)" ]; then
  frame_mode=required
  for key in CHAIN_ID IS_TESTNET NEVM_RPC_URL NEVM_FRAME_GENESIS_HASH RELAY_CONTRACT_ADDRESS ERC20_MANAGER_CONTRACT_ADDRESS; do
    require_env "$key"
  done
  case "$(env_value CHAIN_ID):$(env_value IS_TESTNET)" in
    57:false|0x39:false) genesis=0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666 ;;
    5700:true|0x1644:true) genesis=0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c ;;
    *) echo "Frame transfers require a matching NEVM chain and network" >&2; exit 1 ;;
  esac
  if [ "$(env_value NEVM_FRAME_GENESIS_HASH | tr 'A-F' 'a-f')" != "$genesis" ]; then
    echo "Frame genesis must match the selected NEVM network" >&2
    exit 1
  fi
  if [ "$(env_value FOUNDATION_FUNDED)" = "true" ]; then
    echo "Disable FOUNDATION_FUNDED for Frame-only transfers" >&2
    exit 1
  fi
fi

if [ "$(env_value FOUNDATION_FUNDED)" = "true" ]; then
  for key in \
    NEVM_V2_ACTIVATION_BLOCK \
    NEVM_SPONSOR_PRIVATE_KEY \
    UTXO_SPONSOR_ADDRESS \
    UTXO_SPONSOR_WIF
  do
    require_env "$key"
  done
fi

# Report only whether the host explicitly selected Frame deposits.
if [ "${2:-}" = "--frame-mode" ]; then
  printf '%s\n' "$frame_mode"
fi
