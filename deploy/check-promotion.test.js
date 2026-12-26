const fs = require("node:fs");
const path = require("node:path");
const { promotion } = require("./check-promotion");

const revision = "a".repeat(40);
const cleared = {
  revision,
  imageSha256: "b".repeat(64),
  ledgerSha256: "c".repeat(64),
  finalizedPauseHeight: 400,
  finalizedPauseHash: "d".repeat(64),
  syscoinHeight: 800,
  syscoinBlockHash: "e".repeat(64),
  unmatchedDeposits: 0,
  unmatchedBurns: 0,
  pendingWalletRequests: 0,
  pendingSponsorJobs: 0,
};

describe.each([
  ["mainnet", 57, "mainnet", "3000", "https://bridge-api.syscoin.org"],
  ["tanenbaum", 5700, "testnet", "4000", "https://bridge-api.tanenbaum.io"],
])("reconciled promotion on %s", (network, chainId, dir, port, origin) => {
  const summary = { ...cleared, chainId };
  const check = (changes = {}) => promotion(network, revision, { ...summary, ...changes });

  it("promotes just the selected digest and backend", () => {
    expect(check()).toEqual({
      image: "ghcr.io/syscoin/syscoin-bridge@sha256:" + summary.imageSha256,
      compose_dir: "/home/ubuntu/syscoin-bridge-" + dir,
      bridge_port: port,
      api_origin: origin,
      expected_testnet: String(chainId === 5700),
    });
  });

  it.each(["unmatchedDeposits", "unmatchedBurns", "pendingWalletRequests", "pendingSponsorJobs"])(
    "blocks one outstanding item or a missing count for %s", (field) => {
      for (const value of [1, -1, undefined, null, "0", false]) {
        expect(() => check({ [field]: value })).toThrow(field);
      }
    }
  );

  it("rejects an absent, cross-network or stale clearance", () => {
    expect(() => promotion(network, revision, null)).toThrow();
    expect(() => check({ chainId: chainId === 57 ? 5700 : 57 })).toThrow();
    expect(() => check({ revision: "f".repeat(40) })).toThrow();
  });

  it.each(["finalizedPauseHash", "syscoinBlockHash", "ledgerSha256", "imageSha256"])(
    "requires the complete %s", (field) => {
      for (const value of ["0".repeat(64), "a".repeat(63), undefined, "b".repeat(64) + "\nimage=main"]) {
        expect(() => check({ [field]: value })).toThrow(field);
      }
    }
  );

  it.each(["finalizedPauseHeight", "syscoinHeight"])("requires a valid %s", (field) => {
    for (const value of [0, -1, 2.5, undefined]) {
      expect(() => check({ [field]: value })).toThrow(field);
    }
  });
});

it("holds Vercel deployments from main while keeping branch previews available", () => {
  const config = JSON.parse(fs.readFileSync(path.join(__dirname, "../vercel.json"), "utf8"));
  // Vercel deploys if any matching rule is true, including a wildcard.
  expect(config.git.deploymentEnabled).toStrictEqual({ main: false });
});

it("a push can build but cannot deploy or update the default main image", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/ghcr.yaml"), "utf8");
  const [build, deploy] = workflow.split("\n  promote-backend:\n");
  expect(build).toContain("type=ref,event=branch,enable=${{ github.ref != 'refs/heads/main' }}");
  expect(build).not.toMatch(/appleboy\/|HETZNER_/);
  expect(deploy).toMatch(/^\s*if: >-\s+github.event_name == 'workflow_dispatch' && github.ref == 'refs\/heads\/main' &&/);
  expect(deploy).not.toMatch(/matrix:/);
  const validate = deploy.indexOf("run: node deploy/check-promotion.js");
  expect(validate).toBeGreaterThan(0);
  expect(deploy.indexOf("uses: appleboy/")).toBeGreaterThan(validate);
  expect(deploy).toContain("BRIDGE_IMAGE: ${{ steps.clearance.outputs.image }}");
  expect(deploy.indexOf('test "$revision" = "$BRIDGE_REVISION"')).toBeGreaterThan(validate);
  expect(deploy).toContain("deploy/validate-target.py");
  expect(deploy).toContain("EXPECTED_TESTNET: ${{ steps.clearance.outputs.expected_testnet }}");
  expect(deploy).toContain("BRIDGE_PORT: ${{ steps.clearance.outputs.bridge_port }}");
  expect(deploy).toMatch(/envs: .*BRIDGE_PORT,EXPECTED_TESTNET,/);
  const host = deploy.indexOf('frame_mode=$(sh ./validate-env.sh .env --frame-mode)');
  expect(host).toBeGreaterThan(validate);
  const preflight = deploy.indexOf('python3 ./validate-target.py "$EXPECTED_TESTNET" "$BRIDGE_PORT" "$frame_mode"');
  expect(preflight).toBeGreaterThan(deploy.indexOf('test "$revision" = "$BRIDGE_REVISION"'));
  expect(preflight).toBeGreaterThan(host);
  for (const action of ["docker-compose run ", "docker-compose up "]) {
    expect(deploy.indexOf(action)).toBeGreaterThan(preflight);
  }
});
