import { FRAME_CLIENT_REQUIRED, FRAME_PROOF_HEADER, FRAME_PROOF_PROFILE, hasFrameProofSupport } from "utils/frame-sdk";
import { type FramePins, sameFramePins } from "utils/frame-mode";
import { frameCreationMessage, isFrameSignature, TRANSFER_CREATION_TTL_MS } from "utils/frame-transfer";
import { shareFrame, type FrameWallet } from "./frame-wallet";
import type { ITransfer } from "@contexts/Transfer/types";
import { Buffer } from "buffer";
import { normalizeEvmChainId } from "utils/network-config";

export type TransferCreationAuthorization = {
  challenge: string;
  signedMessage: string;
};

type CreationOptions = {
  transfer: ITransfer;
  url: string;
  writeToken: string;
  expectedChainId?: string;
  frame?: FramePins;
  getWallet: () => FrameWallet | undefined;
  switchToNevm?: () => Promise<void>;
};

const walletRequestRejected = (error: unknown) =>
  typeof error === "object" && error !== null &&
  "code" in error && Number(error.code) === 4001;

export const requestTransferCreationAuthorization = async ({
  transfer,
  url,
  writeToken,
  expectedChainId,
  getWallet,
  frame,
  switchToNevm,
}: CreationOptions): Promise<TransferCreationAuthorization> => {
  if (transfer.type === "nevm-to-sys" && !frame) {
    throw new Error("New NEVM deposits require an active Frame bridge.");
  }
  const incoming = transfer.type === "nevm-to-sys";
  if (incoming && !hasFrameProofSupport()) throw new Error(FRAME_CLIENT_REQUIRED);
  const signer = transfer.nevmAddress;
  const expectedChain = normalizeEvmChainId(expectedChainId);
  if (!signer || !/^0x[0-9a-f]{40}$/i.test(signer) || !expectedChain) {
    throw new Error("Select an NEVM account on the bridge network first.");
  }

  if (switchToNevm) {
    try {
      await switchToNevm();
    } catch {
      throw new Error("Switch your wallet to Syscoin NEVM, then try again.");
    }
  }

  const wallet = getWallet();
  if (!wallet) {
    throw new Error("Connect the selected NEVM wallet, then try again.");
  }

  const response = await fetch(`${url}/creation-intent`, {
    method: "POST",
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      ...(incoming && { [FRAME_PROOF_HEADER]: FRAME_PROOF_PROFILE }),
      Authorization: `Bearer ${writeToken}`,
    },
    body: JSON.stringify(transfer),
  });
  const prepared = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      typeof prepared?.message === "string"
        ? prepared.message
        : "Unable to prepare transfer authorization. Please try again."
    );
  }
  if (!sameFramePins(frame, prepared?.frame)) {
    throw new Error("The bridge signing mode changed. Reload and reconnect your wallet.");
  }
  if (frame) {
    const parts = typeof prepared?.challenge === "string" &&
      /^([a-f0-9]{64})\.([0-9]{13})\.([a-f0-9]{64})$/.exec(prepared.challenge);
    const now = Date.now();
    if (!parts || frame.chainId !== Number(expectedChain) || Number(parts[2]) <= now ||
        Number(parts[2]) > now + TRANSFER_CREATION_TTL_MS ||
        prepared.message !== frameCreationMessage(transfer, frame, window.location.origin, writeToken, parts[1], Number(parts[2]))) {
      throw new Error("The Frame authorization does not match this transfer.");
    }
    await shareFrame(wallet, frame, signer);
    let signedMessage: unknown;
    try {
      signedMessage = await wallet.request({
        method: "eth_signTypedData_v4",
        params: [signer, prepared.message],
      });
    } catch (error) {
      if (walletRequestRejected(error)) throw new Error("Transfer approval was cancelled. You can try again.");
      throw error;
    }
    if (!isFrameSignature(signedMessage)) throw new Error("Approve this transfer with your NEVM Frame account.");
    await shareFrame(wallet, frame, signer);
    return { challenge: prepared.challenge, signedMessage };
  }
  if (
    typeof prepared?.challenge !== "string" || !prepared.challenge ||
    typeof prepared?.message !== "string" ||
    !prepared.message.startsWith("Syscoin Bridge transfer creation\n")
  ) {
    throw new Error("The bridge returned an invalid transfer authorization.");
  }

  // The account and network can change while the challenge is requested.
  // Read them from the active provider rather than cached React state.
  if (normalizeEvmChainId(await wallet.request({ method: "eth_chainId" })) !== expectedChain) {
    throw new Error("Switch the selected wallet to the bridge NEVM network, then try again.");
  }
  const accounts = await wallet.request({ method: "eth_accounts" });
  if (
    !Array.isArray(accounts) || typeof accounts[0] !== "string" ||
    accounts[0].toLowerCase() !== signer.toLowerCase()
  ) {
    throw new Error("Select the NEVM account shown in the transfer, then try again.");
  }

  const message = `0x${Buffer.from(prepared.message, "utf8").toString("hex")}`;
  let signedMessage: unknown;
  try {
    signedMessage = await wallet.request({
      method: "personal_sign",
      params: [message, signer],
    });
  } catch (error) {
    if (walletRequestRejected(error)) {
      throw new Error("Transfer approval was cancelled. You can try again.");
    }
    throw error;
  }
  if (typeof signedMessage !== "string" || !signedMessage) {
    throw new Error("The wallet did not return a transfer signature.");
  }
  return { challenge: prepared.challenge, signedMessage };
};
