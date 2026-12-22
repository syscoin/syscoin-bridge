import type { NextApiHandler } from "next";
import { getBridgeActivation } from "api/services/bridge-activation";
import { checkFrameDeployment } from "api/services/frame-readiness";
import { configuredFramePins } from "utils/frame-mode";

async function activeDeployment() {
  const frame = configuredFramePins();
  return frame && checkFrameDeployment(frame, await getBridgeActivation());
}

let reading: ReturnType<typeof activeDeployment> | undefined;

// This display check shares concurrent reads. Creation and signing recheck independently.
const handler: NextApiHandler = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).end();
  }
  try {
    reading ??= activeDeployment().finally(() => { reading = undefined; });
    const frame = await reading;
    return res.status(200).json({ frame });
  } catch {
    return res.status(503).json({ message: "Unable to verify the active Frame bridge." });
  }
};

export default handler;
