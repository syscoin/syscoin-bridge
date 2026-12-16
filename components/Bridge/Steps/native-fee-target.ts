import type { ITransfer } from "@contexts/Transfer/types";
import { isP2mrPaymentAddress } from "utils/utxo-account";

export function nativeFeeTarget({ utxoAddress, utxoXpub }: Pick<ITransfer, "utxoAddress" | "utxoXpub">) {
  // The public transfer response omits the private funding identifier.
  return isP2mrPaymentAddress(utxoAddress) && (!utxoXpub || utxoXpub === utxoAddress)
    ? `the selected payment address ${utxoAddress}`
    : "the selected wallet account";
}
