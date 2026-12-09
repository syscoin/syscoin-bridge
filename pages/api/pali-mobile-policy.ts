import type { NextApiHandler } from "next";
import { getBridgeActivation } from "api/services/bridge-activation";

const handler: NextApiHandler = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ message: "Method not allowed" });
  }
  if (!/^[0-9a-f]{32}$/i.test(process.env.BRIDGE_WALLETCONNECT_PROJECT_ID ?? "")) {
    return res.status(404).end();
  }
  try {
    const rules = await getBridgeActivation();
    // This transport still needs the Bridge's classical NEVM creation
    // authorization. Never advertise it when the network requires PQ.
    return res.status(200).json({
      chainId: rules.isTestnet ? 5700 : 57,
      allowed: rules.bridgeRequiresP2MR === false,
    });
  } catch {
    return res.status(503).json({ message: "Unable to verify the current Syscoin bridge rules." });
  }
};

export default handler;
