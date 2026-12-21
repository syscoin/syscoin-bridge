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


FRAME = {
    "NEVM_RPC_URL": "https://rpc.example.test",
    "RELAY_CONTRACT_ADDRESS": "0x" + "a" * 40,
    "ERC20_MANAGER_CONTRACT_ADDRESS": "0x" + "b" * 40,
}


class PromotionTarget(unittest.TestCase):
    def check(self, target, result, *, accepted, mode="unset"):
        with patch.dict(os.environ, BRIDGE_IMAGE=IMAGE), patch("subprocess.run") as invoke:
            if isinstance(result, Exception):
                invoke.side_effect = result
            else:
                invoke.return_value.stdout = result
            if accepted:
                CHECK(*target[:2], mode)
            else:
                with self.assertRaises(SystemExit) as failure:
                    CHECK(*target[:2], mode)
                self.assertNotIn("sentinel", str(failure.exception))
            invoke.assert_called_once_with(
                ["sudo", "env", "BRIDGE_IMAGE=" + IMAGE, "docker-compose", "config", "--format", "json"],
                capture_output=True, check=True,
            )

    def render(self, target, service, published, **overrides):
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
            settings = {**FRAME, **overrides}
            (root / "backend.env").write_text(
                f"IS_TESTNET={service[0]}\nCHAIN_ID={service[2]}\nNEVM_FRAME_GENESIS_HASH={service[3]}\n"
                "PRIVATE_SETTING=sentinel\n"
                + "".join(f"{key}={value}\n" for key, value in settings.items() if value is not None)
            )
            return self.compose_config(root)

    @staticmethod
    def compose_config(root):
        return subprocess.run(
            [*COMPOSE, "config", "--format", "json"], cwd=root, capture_output=True, check=True,
            env={"PATH": os.environ["PATH"], "HOME": str(root), "BRIDGE_IMAGE": IMAGE},
        ).stdout

    def test_tanenbaum_example(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            shutil.copyfile(HERE / "docker-compose.yaml", root / "docker-compose.yaml")
            shutil.copyfile(HERE.parent / ".env.example", root / ".env")
            result = self.compose_config(root)
            self.check(TEST, result, accepted=True)
            self.check(MAIN, result, accepted=False)
            config = json.loads(result)
            env = config["services"]["syscoin-bridge"]["environment"]
            self.assertEqual(env["NEXT_PUBLIC_CHAIN_ID"], env["CHAIN_ID"])
            self.assertEqual(env["NEXT_PUBLIC_IS_TESTNET"], env["IS_TESTNET"])
            self.assertEqual(env["INTERNAL_API_BASE_URL"], "http://127.0.0.1:3000")
            volumes = config["volumes"]
            for volume in ("db-data", "mongo-config", "mongo-backups"):
                self.assertTrue(volumes[volume]["external"])
                self.assertTrue(volumes[volume]["name"].startswith("syscoin-bridge-testnet_"))

    def test_real_compose_selection(self):
        for profile, other in ((MAIN, TEST), (TEST, MAIN)):
            flag, port, chain, pin = profile
            with self.subTest(chain=chain):
                self.check(profile, self.render(profile, profile, port), accepted=True)
                self.check(profile, self.render(profile, (flag, port, hex(int(chain)), ""), port), accepted=True)
                self.check(profile, self.render(profile, other, port), accepted=False)
                self.check(profile, self.render(profile, profile, other[1]), accepted=False)
                self.check(profile, self.render(profile, (flag, port, chain, other[3]), port), accepted=False)

    def test_host_frame_pin_cannot_be_lost_in_service_override(self):
        for profile in (MAIN, TEST):
            flag, port, chain, _ = profile
            with self.subTest(chain=chain):
                self.check(profile, self.render(profile, profile, port), accepted=True, mode="required")
                before = self.render(profile, (flag, port, chain, ""), port,
                                     SYS5_ENABLED="false", PALI_V2_NEVM_ENABLED="false",
                                     NEVM_RPC_URL=None, RELAY_CONTRACT_ADDRESS=None,
                                     ERC20_MANAGER_CONTRACT_ADDRESS=None)
                self.check(profile, before, accepted=False, mode="required")
                self.check(profile, before, accepted=True, mode="unset")

    def test_effective_frame_settings(self):
        for profile in (MAIN, TEST):
            for key, value in (
                ("SYS5_ENABLED", "false"),
                ("PALI_V2_NEVM_ENABLED", "false"),
                ("ERC20_MANAGER_CONTRACT_ADDRESS", FRAME["RELAY_CONTRACT_ADDRESS"]),
                ("RELAY_CONTRACT_ADDRESS", FRAME["ERC20_MANAGER_CONTRACT_ADDRESS"].upper()),
                ("NEVM_RPC_URL", ""),
                ("NEVM_RPC_URL", None),
                ("RELAY_CONTRACT_ADDRESS", "0x" + "0" * 40),
                ("RELAY_CONTRACT_ADDRESS", None),
                ("ERC20_MANAGER_CONTRACT_ADDRESS", "0x123"),
                ("ERC20_MANAGER_CONTRACT_ADDRESS", None),
                ("FOUNDATION_FUNDED", "true"),
            ):
                with self.subTest(chain=profile[2], key=key, value=value):
                    result = self.render(profile, profile, profile[1], **{key: value})
                    self.check(profile, result, accepted=False)

    def test_inconsistent_fields(self):
        for profile, other in ((MAIN, TEST), (TEST, MAIN)):
            flag, port, chain, pin = profile
            def check(env=None, binding=None):
                service = {
                    "environment": {**FRAME, "CHAIN_ID": chain, "IS_TESTNET": flag, "NEVM_FRAME_GENESIS_HASH": pin, **(env or {})},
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
