import type { NextApiRequest, NextApiResponse } from "next";
import {
  TransferNotFoundError,
  TransferService,
  TransferWriteUnauthorizedError,
  TransferWriteConflictError,
} from "api/services/transfer";
import {
  chargeTransferCreation,
  TransferCreateLimitError,
  transferQuotaClient,
} from "api/services/transfer-create-quota";
import dbConnect from "lib/mongodb";
import { BridgeActivationError } from "api/services/bridge-activation";
import { TransferValidationError } from "api/services/transfer-validation";
import { applyApiCors } from "utils/api/cors";
import { getRequestOrigin } from "utils/api/request-origin";
import {
  getTransferWriteTokens,
  setTransferWriteTokenCookie,
} from "utils/api/transfer-write-capability";

const transferService = new TransferService();

export const getRequest = async (
  req: NextApiRequest,
  res: NextApiResponse
) => {
  const { id } = req.query;

  if (!id) {
    return res.status(400).json({ message: "Missing id" });
  }

  try {
    const tokens = getTransferWriteTokens(req);
    const transfer = tokens.length
      ? await transferService.getTransfer(id as string, tokens)
      : await transferService.getTransfer(id as string);
    return res.status(200).json(transfer);
  } catch (error) {
    if (error instanceof TransferValidationError) {
      return res.status(400).json({ message: error.message });
    }
    if (error instanceof TransferNotFoundError) {
      return res.status(404).json({ message: error.message });
    }
    throw error;
  }
};

export const patchRequest = async (
  req: NextApiRequest,
  res: NextApiResponse
) => {
  const id = req.query.id as string;

  if (!id) {
    return res.status(400).json({ message: "Missing id" });
  }
  if (!req.body || req.body.id !== id) {
    return res.status(400).json({ message: "Transfer id does not match URL" });
  }

  try {
    const updated = await transferService.upsertTransfer(
      req.body,
      getTransferWriteTokens(req),
      {
        origin: getRequestOrigin(req),
        authorization: req.body.creationAuthorization,
        charge: () => chargeTransferCreation(transferQuotaClient(req, req.body)),
        // Failed contract signature checks must not consume a wallet's
        // successful creation quota when the API sits behind a proxy.
        chargeContractVerification: () => chargeTransferCreation(
          `contract-auth:${transferQuotaClient(req, req.body)}`
        ),
      }
    );
    setTransferWriteTokenCookie(req, res, id, updated.writeToken);
    res.status(200).json(updated.transfer);
  } catch (e) {
    if (e instanceof Error && e.name === "FrameAuthorizationPending") {
      res.setHeader("Retry-After", "15");
      return res.status(425).json({ message: "Waiting for NEVM to confirm the existing Frame authorization. Retry this transfer without signing again." });
    }
    if (e instanceof BridgeActivationError) {
      return res.status(e.statusCode).json({ message: e.message });
    }
    if (e instanceof TransferCreateLimitError) {
      res.setHeader("Retry-After", String(e.retryAfter));
      return res.status(429).json({ message: e.message });
    }
    if (e instanceof TransferWriteConflictError) {
      return res.status(409).json({ message: e.message });
    }
    if (e instanceof TransferValidationError) {
      return res.status(e.status).json({ message: e.message });
    }
    if (e instanceof TransferWriteUnauthorizedError) {
      return res.status(401).json({ message: e.message });
    }
    if (e instanceof Error) {
      return res.status(500).json({ message: e.message });
    } else {
      return res.status(500).json({ message: "Unknown error" });
    }
  }
};

async function handler(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader("Cache-Control", "private, no-store");
  const preflightMethod = req.headers["access-control-request-method"];
  const requestedMethod = Array.isArray(preflightMethod)
    ? preflightMethod[0]
    : preflightMethod;
  const isWriteRequest =
    req.method === "PATCH" || requestedMethod?.toUpperCase() === "PATCH";

  if (
    applyApiCors(req, res, {
      allowMethods: ["GET", "PATCH", "OPTIONS"],
      allowWildcardOrigin: !isWriteRequest,
    })
  ) {
    return;
  }

  if (req.method !== "GET" && req.method !== "PATCH") {
    return res.status(405).json({ message: "Method not allowed" });
  }

  await dbConnect();
  if (req.method === "GET") {
    await getRequest(req, res);
    return;
  }
  if (req.method === "PATCH") {
    await patchRequest(req, res);
    return;
  }
}

export default handler;
