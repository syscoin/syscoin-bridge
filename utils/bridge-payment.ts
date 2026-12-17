import type { Contract } from "web3-eth-contract";
import { isP2mrPaymentAddress, matchesPaymentCommitment } from "./utxo-account";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import type { ITransfer } from "@contexts/Transfer/types";
import { toSyscoinBaseUnits } from "./syscoin-amount";

export function paymentProofOptions(transfer: Pick<ITransfer, "paymentCommitment" | "utxoAddress" | "amount" | "nevmAddress">) {
  if (!transfer.paymentCommitment) return {};
  return {
    expectedPayment: {
      commitment: transfer.paymentCommitment,
      destination: transfer.utxoAddress,
      amount: toSyscoinBaseUnits(transfer.amount),
      freezer: transfer.nevmAddress,
      assetGuid: SYSX_ASSET_GUID,
    },
  };
}

/** P2MR deposits go through the Frame wallet, never a contract .send(). */
export function returnFreezeMethod(contract: Contract, amountWei: string, transfer: Pick<ITransfer, "utxoAddress" | "paymentCommitment">) {
  const nativeAsset = "0x0000000000000000000000000000000000000000";
  if (isP2mrPaymentAddress(transfer.utxoAddress)) {
    if (!matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment)) {
      throw new Error("Payment commitment does not match destination");
    }
    throw new Error("P2MR return deposits require a NEVM Frame account.");
  }
  return contract.methods.freezeBurn(amountWei, nativeAsset, 0, transfer.utxoAddress);
}
