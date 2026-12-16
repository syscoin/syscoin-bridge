import { Alert, Box, Button, Typography } from "@mui/material";
import Router from "next/router";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { SmallerNativeConversion } from "@contexts/Transfer/functions/burnSysToSysx";
import type { ConnectValidateDraft } from "../connect-validate-draft";
import { nativeFeeTarget } from "./native-fee-target";
import UTXOStepWrapper from "../UTXOStepWrapper";
import { useTransfer } from "../context/TransferContext";
import { useBurnSys } from "../hooks/useBurnSys";
import { NativeConversionBroadcast, nativeConversionState, readPendingNativeConversion } from "../pending-native-conversion";
import NativeConversionRecovery from "./NativeConversionRecovery";
import {
  ITransferLog,
  SYS_TO_ETH_TRANSFER_STATUS,
  TransferStatus,
} from "@contexts/Transfer/types";

type BurnSysProps = {
  successStatus: TransferStatus;
  onDraftChange?: (draft: ConnectValidateDraft) => void;
};

const BridgeStepBurnSys: React.FC<BurnSysProps> = ({ successStatus, onDraftChange }) => {
  const wallet = usePaliWalletV2();
  const { transfer, saveTransfer } = useTransfer();
  const {
    mutate: signBurnSys,
    isLoading: isSigning,
    isError: isSignError,
    error: signError,
  } = useBurnSys(transfer);

  const saveBroadcast = ({ tx, date }: NativeConversionBroadcast) => {
    const updatedLogs: ITransferLog[] = [
      ...transfer.logs,
      {
        date,
        payload: {
          data: {
            tx,
          },
          message: "Burn SYS to SYSX",
        },
        status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS,
      },
    ];
    saveTransfer({
      ...transfer,
      logs: updatedLogs,
      status: successStatus,
    });
  };

  const sign = () => {
    signBurnSys(undefined, {
      onSuccess: saveBroadcast,
    });
  };

  const save = (tx: string) => {
    const receipt = readPendingNativeConversion(transfer.id);
    saveBroadcast({ tx, date: receipt?.tx === tx ? receipt.date : Date.now() });
  };
  const alternative = signError instanceof SmallerNativeConversion && onDraftChange &&
    signError.address === transfer.utxoAddress && signError.address === wallet.connectedAccount &&
    signError.address === wallet.xpubAddress && transfer.nevmAddress ? signError : undefined;
  const message = signError instanceof Error ? signError.message
    : typeof signError === "string" ? signError : JSON.stringify(signError);
  return (
    <NativeConversionRecovery preparing={isSigning} key={transfer.id} id={transfer.id} save={save}>
      <UTXOStepWrapper>
        {isSignError ? (
          <Alert severity="error" sx={{ overflowWrap: "anywhere" }} action={<Button onClick={sign}>Retry</Button>}>
            {alternative ? (
              <>
                To pay both UTXO fees yourself at the current rate, review a new draft for {alternative.suggested} SYS
                or add SYS here and retry. The existing transfer stays unchanged.
                <Button onClick={() => {
                  if (!transfer.nevmAddress || nativeConversionState(transfer.id) !== "ready") return;
                  onDraftChange?.({
                    amount: alternative.suggested, utxoAssetType: "sys",
                    utxoAddress: alternative.address, utxoXpub: alternative.address,
                    nevmAddress: transfer.nevmAddress,
                  });
                  void Router.push("/bridge/sys-to-nevm");
                }}>Review smaller amount</Button>
              </>
            ) : message === "INSUFFICIENT_FUNDS"
              ? `Add SYS to ${nativeFeeTarget(transfer)} to cover the amount and both UTXO fees before retrying.`
              : `Unable to burn SYS: ${message}`}
          </Alert>
        ) : (
          <Box>
            <Typography variant="body2" sx={{ mb: 1 }}>Burn SYS to SYSX</Typography>
            <Typography variant="h6" sx={{ mb: 2 }}>{transfer.amount} SYS</Typography>
            <Button color="primary" variant="contained" onClick={sign}>Confirm</Button>
          </Box>
        )}
      </UTXOStepWrapper>
    </NativeConversionRecovery>
  );
};

export default BridgeStepBurnSys;
