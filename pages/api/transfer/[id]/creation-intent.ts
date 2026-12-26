import { FRAME_CLIENT_REQUIRED, FRAME_PROOF_HEADER, FRAME_PROOF_PROFILE } from "utils/frame-sdk";
import { frameDeploymentConfigured } from "utils/frame-mode";
import { checkFrameReadiness } from "api/services/frame-readiness";
import type { NextApiHandler } from "next";
import { BridgeActivationError, checkBridgeDepositAccount } from "api/services/bridge-activation";
import { assertNewTransfer, assertValidTransferPayload, TransferValidationError } from "api/services/transfer-validation";
import { applyApiCors } from "utils/api/cors";
import { getRequestOrigin } from "utils/api/request-origin";
import { isTransferCreationToken, issueTransferCreationAuthorization } from "utils/api/transfer-creation-authorization";
import { getTransferWriteTokens } from "utils/api/transfer-write-capability";

const handler: NextApiHandler = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (applyApiCors(req, res, {
    allowMethods: ["POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization", "X-Requested-With", FRAME_PROOF_HEADER],
    allowWildcardOrigin: false,
  })) return;
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ message: "Method not allowed" });
  }
  const origin = getRequestOrigin(req);
  if (!origin || (frameDeploymentConfigured() && !origin.startsWith("https://"))) return res.status(403).json({ message: "Origin required" });
  const [token] = getTransferWriteTokens(req);
  if (!isTransferCreationToken(token)) {
    return res.status(401).json({ message: "Transfer credential required" });
  }
  const { id } = req.query;
  if (typeof id !== "string" || req.body?.id !== id) {
    return res.status(400).json({ message: "Transfer id does not match URL" });
  }

  try {
    assertValidTransferPayload(req.body);
    assertNewTransfer(req.body);
    const rules = await checkBridgeDepositAccount(req.body);
    await checkFrameReadiness(req.body, rules);
    if (req.body.type === "nevm-to-sys" && req.headers[FRAME_PROOF_HEADER] !== FRAME_PROOF_PROFILE) {
      throw new BridgeActivationError(422, FRAME_CLIENT_REQUIRED);
    }
    return res.status(200).json(issueTransferCreationAuthorization(req.body, origin, token));
  } catch (error) {
    if (error instanceof BridgeActivationError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    if (error instanceof TransferValidationError) {
      return res.status(400).json({ message: error.message });
    }
    throw error;
  }
};

export const config = { api: { bodyParser: { sizeLimit: "8kb" } } };
export default handler;
