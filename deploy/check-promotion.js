"use strict";

const { appendFileSync } = require("node:fs");

const networks = {
  tanenbaum: {
    chainId: 5700,
    compose_dir: "/home/ubuntu/syscoin-bridge-testnet",
    bridge_port: "4000",
    api_origin: "https://bridge-api.tanenbaum.io",
    expected_testnet: "true",
  },
  mainnet: {
    chainId: 57,
    compose_dir: "/home/ubuntu/syscoin-bridge-mainnet",
    bridge_port: "3000",
    api_origin: "https://bridge-api.syscoin.org",
    expected_testnet: "false",
  },
};

const isHash = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);

// The protected environment holds the operator's reconciliation summary.
// A database-only count cannot cover deposits made outside the bridge.
function promotion(network, revision, record) {
  if (!Object.hasOwn(networks, network)) throw new Error("Unknown bridge network");
  const { chainId, ...destination } = networks[network];
  if (!record || record.chainId !== chainId || !/^[0-9a-f]{40}$/.test(revision) ||
      record.revision !== revision) {
    throw new Error("Missing or mismatched release clearance");
  }
  for (const field of ["imageSha256", "ledgerSha256", "finalizedPauseHash", "syscoinBlockHash"]) {
    if (!isHash(record[field])) throw new Error(`Invalid ${field}`);
  }
  for (const field of ["finalizedPauseHeight", "syscoinHeight"]) {
    if (!Number.isSafeInteger(record[field]) || record[field] <= 0) {
      throw new Error(`Invalid ${field}`);
    }
  }
  for (const field of ["unmatchedDeposits", "unmatchedBurns", "pendingWalletRequests", "pendingSponsorJobs"]) {
    if (record[field] !== 0) throw new Error(`Reconciliation incomplete for ${field}`);
  }
  return { ...destination, image: `ghcr.io/syscoin/syscoin-bridge@sha256:${record.imageSha256}` };
}

if (require.main === module) {
  const { TARGET_NETWORK, GITHUB_SHA, LEGACY_BRIDGE_CLEARANCE, GITHUB_OUTPUT } = process.env;
  const record = JSON.parse(LEGACY_BRIDGE_CLEARANCE || "null");
  const result = promotion(TARGET_NETWORK, GITHUB_SHA, record);
  appendFileSync(GITHUB_OUTPUT, Object.entries(result).map(([k, v]) => `${k}=${v}\n`).join(""));
  console.log(`Checked ${TARGET_NETWORK} clearance for ${GITHUB_SHA}, ledger ${record.ledgerSha256}`);
}

module.exports = { promotion };
