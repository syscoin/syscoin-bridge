import { Alert, Button } from "@mui/material";
import { ETH_TO_SYS_TRANSFER_STATUS, SYS_TO_ETH_TRANSFER_STATUS, TransferStatus } from "@contexts/Transfer/types";
import { useTransfer } from "../context/TransferContext";
import { readPendingNativeConversion, returnConversionId } from "../pending-native-conversion";

export function useSysxSubmission(
  status: ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX | SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
  successStatus: TransferStatus,
) {
  const { transfer, saveTransfer } = useTransfer();
  const mint = status === "mint-sysx";
  const pending = () => transfer.type === "nevm-to-sys" && !transfer.viewOnly && transfer.status === status
    ? readPendingNativeConversion(returnConversionId(transfer.id, status)) : null;
  const save = (tx: string) => {
    const receipt = pending();
    saveTransfer({
      ...transfer,
      status: successStatus,
      logs: [...transfer.logs, {
        date: receipt?.tx === tx ? receipt.date : Date.now(),
        payload: { data: { tx }, message: mint ? "Mint SYSX" : "Burn SYSX" },
        status,
      }],
    });
  };
  // The server rechecks the transaction and write authority on PATCH. Saving a
  // known hash must not require a fresh quote, signature or connected wallet.
  const receipt = pending();
  const resume = receipt && (
    <Alert severity="info" action={<Button onClick={() => save(receipt.tx)}>Save</Button>}>
      A SYSX {mint ? "mint" : "burn"} transaction ID was received. Save it to continue.
    </Alert>
  );
  return { transfer, save, resume };
}
