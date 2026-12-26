import type { NextApiHandler } from "next";
import { getBridgeActivation } from "api/services/bridge-activation";

// Keep the qualification endpoint from creating one Core lookup per caller.
const MAX_PENDING_POLICY_READS = 64;
let pendingReads = 0;
let loadingRules: ReturnType<typeof getBridgeActivation> | undefined;

const currentRules = () => loadingRules ??= getBridgeActivation().finally(() => {
  loadingRules = undefined;
});

const handler: NextApiHandler = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ message: "Method not allowed" });
  }
  if (!/^[0-9a-f]{32}$/i.test(process.env.BRIDGE_WALLETCONNECT_PROJECT_ID ?? "")) {
    return res.status(404).end();
  }
  if (pendingReads >= MAX_PENDING_POLICY_READS) {
    res.setHeader("Retry-After", "1");
    return res.status(429).json({ message: "Mobile bridge policy is busy. Please try again." });
  }
  pendingReads++;
  try {
    // Share only overlapping requests. Never reuse a completed policy result.
    const rules = await currentRules();
    // NEVM authorization is independent of the UTXO signing profile.
    return res.status(200).json({
      chainId: rules.isTestnet ? 5700 : 57,
      genesisHash: rules.genesisHash,
      bridgeRequiresP2MR: rules.bridgeRequiresP2MR,
      paymentProfile: rules.paymentProfile,
      allowed: !rules.bridgeRequiresP2MR || rules.paymentProfile === "shrincs-sha256-v1",
    });
  } catch {
    return res.status(503).json({ message: "Unable to verify the current Syscoin bridge rules." });
  } finally {
    pendingReads--;
  }
};

export default handler;
