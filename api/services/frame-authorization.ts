import { assertPaliFrameAccount } from "./frame-account";
import { frameAuthorizationTarget } from "utils/frame-transfer";
import web3 from "utils/get-web3";
import { assertFrameNetwork, assertFramePlacement, matchedFrameLogs, senderFrame } from "utils/frame-receipt";

export class FrameAuthorizationPending extends Error {
  constructor() {
    super("Frame authorization pending");
    this.name = "FrameAuthorizationPending";
    Object.setPrototypeOf(this, FrameAuthorizationPending.prototype);
  }
}

export async function assertFrameAuthorization(request: {
  hash: string; sender: string; data: string; chainId: number; genesisHash: string;
}): Promise<void> {
  const { hash, sender, data } = request;
  if (!/^0x[\da-f]{64}$/i.test(hash) || !/^0x[\da-f]{40}$/i.test(sender) || !/^0x[\da-f]{64}$/i.test(data)) {
    throw new Error("Invalid Frame authorization request");
  }
  await assertFrameNetwork(web3.eth, request);
  const [tx, receipt] = await Promise.all([web3.eth.getTransaction(hash), web3.eth.getTransactionReceipt(hash)]);
  if (!tx) throw new FrameAuthorizationPending();
  const call = senderFrame(tx, hash, request, frameAuthorizationTarget, sender);
  if (call.frame.value !== BigInt(0) || call.frame.data !== data.toLowerCase()) {
    throw new Error("Frame authorization does not match the transfer challenge");
  }
  if (!receipt || tx.blockNumber === null) throw new FrameAuthorizationPending();
  if (matchedFrameLogs(call, receipt).length) throw new Error("Unexpected identity Frame logs");
  await assertPaliFrameAccount(call, receipt);
  await assertFramePlacement(web3.eth, receipt);
}
