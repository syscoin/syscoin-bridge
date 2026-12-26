"""Check the selected backend against the effective Compose configuration."""
import json
import os
import re
import subprocess
import sys

# The host configuration must match the target selected by check-promotion.js.
TARGETS = {
    ("false", "3000"): ({"57", "0x39"}, "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666"),
    ("true", "4000"): ({"5700", "0x1644"}, "0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c"),
}


def validate_frame(env):
    # Match configuredFramePins and parseFramePins in utils/frame-mode.ts.
    # Defaults enable both features. A separate env_file can disable either.
    if (env.get("SYS5_ENABLED") == "false" or env.get("PALI_V2_NEVM_ENABLED") == "false"
            or env.get("FOUNDATION_FUNDED") == "true"):
        raise ValueError()
    rpc = env.get("NEVM_RPC_URL")
    if not isinstance(rpc, str) or not rpc.strip():
        raise ValueError()
    relay = env.get("RELAY_CONTRACT_ADDRESS")
    vault = env.get("ERC20_MANAGER_CONTRACT_ADDRESS")
    for address in (relay, vault):
        if (not isinstance(address, str) or not re.fullmatch(r"0[xX][a-fA-F0-9]{40}", address)
                or int(address, 16) == 0):
            raise ValueError()
    if relay.lower() == vault.lower():
        raise ValueError()


def validate(service, flag, port, *, require_frame=False):
    chains, genesis = TARGETS[flag, port]
    env = service["environment"]
    if env["CHAIN_ID"] not in chains or env["IS_TESTNET"] != flag:
        raise ValueError()
    # Pre-Frame deployments may leave the Frame pin empty.
    pin = env.get("NEVM_FRAME_GENESIS_HASH", "")
    if not isinstance(pin, str) or (pin and pin.lower() != genesis):
        raise ValueError()
    if pin:
        validate_frame(env)
    elif require_frame:
        # An alternate service file must not drop the host's chosen cutoff.
        raise ValueError()
    (binding,) = service["ports"]
    if (str(binding["published"]) != port or str(binding["target"]) != "3000"
            or binding["host_ip"] != "127.0.0.1" or binding.get("protocol", "tcp") != "tcp"):
        raise ValueError()


def main(flag, port, frame_mode):
    # Keep the full Compose environment in memory and out of deployment logs.
    try:
        if frame_mode not in ("required", "unset"):
            raise ValueError()
        rendered = subprocess.run(
            ["sudo", "env", "BRIDGE_IMAGE=" + os.environ["BRIDGE_IMAGE"],
             "docker-compose", "config", "--format", "json"],
            check=True, capture_output=True,
        )
        service = json.loads(rendered.stdout)["services"]["syscoin-bridge"]
        validate(service, flag, port, require_frame=frame_mode == "required")
    except (OSError, subprocess.CalledProcessError, KeyError, ValueError, TypeError, AttributeError):
        raise SystemExit("Cannot confirm the approved backend network, Frame settings and port. Promotion stopped.") from None


if __name__ == "__main__":
    main(*sys.argv[1:])
