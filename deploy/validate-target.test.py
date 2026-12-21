"""Exercise the promotion guard with Compose's resolved service environment."""
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
CHECK = runpy.run_path(str(HERE / "validate-target.py"))["main"]
IMAGE = "ghcr.io/syscoin/syscoin-bridge@sha256:" + "1" * 64
COMPOSE = ["docker-compose"] if shutil.which("docker-compose") else ["docker", "compose"]
MAIN = ("false", "3000", "57", "0x2112327cad6deec6ada8bd7e5d33d263b57742a8495f3b641faa326b55b1c666")
TEST = ("true", "4000", "5700", "0x5fb22cd4425cea75d2ddaf5fbafb247bb682f407575c599d954b811214c3617c")


class PromotionTarget(unittest.TestCase):
    def check(self, target, result, *, accepted):
        with patch.dict(os.environ, BRIDGE_IMAGE=IMAGE), patch("subprocess.run") as invoke:
            if isinstance(result, Exception):
                invoke.side_effect = result
            else:
                invoke.return_value.stdout = result
            if accepted:
                CHECK(*target[:2])
            else:
                with self.assertRaises(SystemExit) as failure:
                    CHECK(*target[:2])
                self.assertNotIn("sentinel", str(failure.exception))
            invoke.assert_called_once_with(
                ["sudo", "env", "BRIDGE_IMAGE=" + IMAGE, "docker-compose", "config", "--format", "json"],
                capture_output=True, check=True,
            )

    def render(self, target, service, published):
        # Leave the host profile correct even when a different env_file is selected.
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            shutil.copyfile(HERE / "docker-compose.yaml", root / "docker-compose.yaml")
            (root / ".env").write_text(
                "MONGO_ROOT_USER=fixture\nMONGO_ROOT_PASSWORD=sentinel\nMONGO_HOST_PORT=47019\n"
                "MONGO_DATA_VOLUME=data\nMONGO_CONFIG_VOLUME=config\nMONGO_BACKUP_VOLUME=backup\n"
                f"BRIDGE_HOST_PORT={published}\nBRIDGE_ENV_FILE=backend.env\n"
                f"IS_TESTNET={target[0]}\nCHAIN_ID={target[2]}\nNEVM_FRAME_GENESIS_HASH={target[3]}\n"
            )
            (root / "backend.env").write_text(
                f"IS_TESTNET={service[0]}\nCHAIN_ID={service[2]}\nNEVM_FRAME_GENESIS_HASH={service[3]}\n"
                "PRIVATE_SETTING=sentinel\n"
            )
            return subprocess.run(
                [*COMPOSE, "config", "--format", "json"], cwd=root, capture_output=True, check=True,
                env={"PATH": os.environ["PATH"], "HOME": str(root), "BRIDGE_IMAGE": IMAGE},
            ).stdout

    def test_real_compose_selection(self):
        for profile, other in ((MAIN, TEST), (TEST, MAIN)):
            flag, port, chain, pin = profile
            with self.subTest(chain=chain):
                self.check(profile, self.render(profile, profile, port), accepted=True)
                self.check(profile, self.render(profile, (flag, port, hex(int(chain)), ""), port), accepted=True)
                self.check(profile, self.render(profile, other, port), accepted=False)
                self.check(profile, self.render(profile, profile, other[1]), accepted=False)
                self.check(profile, self.render(profile, (flag, port, chain, other[3]), port), accepted=False)

    def test_inconsistent_fields(self):
        for profile, other in ((MAIN, TEST), (TEST, MAIN)):
            flag, port, chain, pin = profile
            def check(env=None, binding=None):
                service = {
                    "environment": {"CHAIN_ID": chain, "IS_TESTNET": flag, "NEVM_FRAME_GENESIS_HASH": pin, **(env or {})},
                    "ports": [{"host_ip": "127.0.0.1", "published": port, "target": 3000, **(binding or {})}],
                }
                self.check(profile, json.dumps({"services": {"syscoin-bridge": service}}), accepted=False)
            check(env={"CHAIN_ID": other[2]})
            check(env={"IS_TESTNET": other[0]})
            check(env={"CHAIN_ID": None})
            check(binding={"host_ip": "0.0.0.0"})
            check(binding={"target": 3001})
            check(binding={"protocol": "udp"})

    def test_unavailable_configuration(self):
        for error in (b"malformed sentinel", b'{"services":{}}', subprocess.CalledProcessError(1, "config")):
            self.check(MAIN, error, accepted=False)


if __name__ == "__main__":
    unittest.main()
