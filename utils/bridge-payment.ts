import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import type { ITransfer } from "@contexts/Transfer/types";
import { toSyscoinBaseUnits } from "./syscoin-amount";

export const LEGACY_MINT_CLOSED =
  "This bridge cannot create a mint for a legacy deposit. Check for an existing Syscoin mint or contact bridge support with the original deposit hash. Do not deposit again.";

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
