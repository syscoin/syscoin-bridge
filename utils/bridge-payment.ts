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
