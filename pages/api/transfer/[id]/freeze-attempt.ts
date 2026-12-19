import type { NextApiHandler } from "next";
import { TransferNotFoundError, TransferService, TransferWriteConflictError, TransferWriteUnauthorizedError } from "api/services/transfer";
import { TransferValidationError } from "api/services/transfer-validation";
import dbConnect from "lib/mongodb";
import { applyApiCors } from "utils/api/cors";
import { getTransferWriteTokens } from "utils/api/transfer-write-capability";

const service = new TransferService();

const handler: NextApiHandler = async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (applyApiCors(req, res, { allowMethods: ["POST", "OPTIONS"], allowWildcardOrigin: false })) return;
  if (req.method !== "POST") return res.status(405).json({ message: "Method not allowed" });
  const { id } = req.query;
  const { action, attemptId, submittedHash }: { action?: unknown; attemptId?: unknown; submittedHash?: unknown } = req.body ?? {};
  if (typeof id !== "string" || !/^[a-z0-9_-]+$/i.test(id) ||
      (action !== "reserve" && action !== "dispatch" && action !== "cancel" && action !== "record") || typeof attemptId !== "string" ||
      !/^[a-f0-9]{32}$/.test(attemptId) ||
      (action === "record" && (typeof submittedHash !== "string" || !/^0x[0-9a-f]{64}$/.test(submittedHash))) ||
      Object.keys(req.body).some(key => key !== "action" && key !== "attemptId" && !(action === "record" && key === "submittedHash"))) {
    return res.status(400).json({ message: "Expected a freeze attempt action and identifier." });
  }
  const tokens = getTransferWriteTokens(req);
  if (!tokens.length) return res.status(401).json({ message: "Transfer write is not authorized" });
  try {
    await dbConnect();
    await service.updateFreezeAttempt(id, action, attemptId, tokens, ...(typeof submittedHash === "string" ? [submittedHash] : []));
    return res.status(200).json({ [{ reserve: "reserved", dispatch: "dispatched", cancel: "cancelled", record: "recorded" }[action]]: true });
  } catch (error) {
    const status = error instanceof TransferWriteUnauthorizedError ? 401 : error instanceof TransferNotFoundError ? 404 :
      error instanceof TransferWriteConflictError ? 409 : error instanceof TransferValidationError ? 400 : 500;
    return res.status(status).json({ message: status === 500 ? "Unable to update the freeze submission attempt." : (error as Error).message });
  }
};

export default handler;
