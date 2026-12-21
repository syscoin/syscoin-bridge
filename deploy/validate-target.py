"""Check the selected backend against the effective Compose configuration."""
import json
import os
import subprocess
import sys

# The host configuration must match the target selected by check-promotion.js.
TARGETS = {
    ("false", "3000"): ({"57", "0x39"}, "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666"),
    ("true", "4000"): ({"5700", "0x1644"}, "0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c"),
}


def validate(service, flag, port):
    chains, genesis = TARGETS[flag, port]
    env = service["environment"]
    if env["CHAIN_ID"] not in chains or env["IS_TESTNET"] != flag:
        raise ValueError()
    # Pre-Frame deployments may leave the Frame pin empty.
    pin = env.get("NEVM_FRAME_GENESIS_HASH", "")
    if not isinstance(pin, str) or (pin and pin.lower() != genesis):
        raise ValueError()
    (binding,) = service["ports"]
    if (str(binding["published"]) != port or str(binding["target"]) != "3000"
            or binding["host_ip"] != "127.0.0.1" or binding.get("protocol", "tcp") != "tcp"):
        raise ValueError()


def main(flag, port):
    # Keep the full Compose environment in memory and out of deployment logs.
    try:
        rendered = subprocess.run(
            ["sudo", "env", "BRIDGE_IMAGE=" + os.environ["BRIDGE_IMAGE"],
             "docker-compose", "config", "--format", "json"],
            check=True, capture_output=True,
        )
        service = json.loads(rendered.stdout)["services"]["syscoin-bridge"]
        validate(service, flag, port)
    except (OSError, subprocess.CalledProcessError, KeyError, ValueError, TypeError, AttributeError):
        raise SystemExit("Cannot confirm the approved backend network and port. Promotion stopped.") from None


if __name__ == "__main__":
    main(*sys.argv[1:])
