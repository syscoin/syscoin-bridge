import { MIN_GAS_AMOUNT } from "@constants";
import type { ITransfer } from "@contexts/Transfer/types";
import { isP2mrPaymentAddress } from "utils/utxo-account";

export const FRAME_RETURN_FEE_NOTICE =
  "Keep native SYS at the receiving P2MR address to mint SYSX and convert it to SYS. " +
  `Neither fee is sponsored. The ${MIN_GAS_AMOUNT} SYS minimum is only for starting the transfer. ` +
  "A larger deposit proof or extra inputs may require you to top up this address.";

export function nativeFeeTarget({ utxoAddress, utxoXpub }: Pick<ITransfer, "utxoAddress" | "utxoXpub">) {
  // The public transfer response omits the private funding identifier.
  return isP2mrPaymentAddress(utxoAddress) && (!utxoXpub || utxoXpub === utxoAddress)
    ? `the selected payment address ${utxoAddress}`
    : "the selected wallet account";
}
