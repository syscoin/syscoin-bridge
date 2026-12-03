import { Alert, Button, CircularProgress, Link } from "@mui/material";
import { useTransfer } from "../context/TransferContext";
import { useUtxoTransaction } from "components/Bridge/hooks/useUtxoTransaction";
import { ITransfer, ITransferLog, TransferStatus } from "@contexts/Transfer/types";
import React, { useEffect, useState } from "react";
import { requestSponsoredUtxo } from "../hooks/sponsored-utxo";
import { retryWalletFundedBurn } from "../wallet-funded-burn-recovery";
import UTXOStepWrapper from "../UTXOStepWrapper";
import { useSyscoin } from "../context/Syscoin";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { useConstants } from "@contexts/useConstants";

type Props = {
  invalidStateMessage: string;
  loadingMessage: string;
  successStatus: TransferStatus;
  sourceStatus: TransferStatus;
  confirmations?: number;
};

const WalletBurnRetry = ({ transfer, txid }: { transfer: ITransfer; txid: string }) => {
  const { network } = useSyscoin();
  const { signTransaction, supportsPartialUtxoSigning } = usePaliWalletV2();
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState("");
  const retry = async () => {
    setSigning(true);
    setError("");
    try {
      await retryWalletFundedBurn(transfer, txid, network, signTransaction);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to resubmit the saved burn.");
    } finally {
      setSigning(false);
    }
  };
  return <UTXOStepWrapper>
    {supportsPartialUtxoSigning
      ? <Button onClick={retry} disabled={signing}>Sign and resubmit the saved burn</Button>
      : <Alert severity="warning">This recovery requires a Pali wallet with transaction signing support.</Alert>}
    {error && <Alert severity="error">{error}</Alert>}
  </UTXOStepWrapper>;
};

const BridgeStepConfirmUTXOTransaction: React.FC<Props> = ({
  sourceStatus,
  successStatus,
  invalidStateMessage,
  loadingMessage,
  confirmations,
}) => {
  const { transfer, saveTransfer } = useTransfer();
  const { constants } = useConstants();

  const utxoStepLog = transfer.logs.find(
    (log) => log.status === sourceStatus && Boolean(log.payload?.data?.tx)
  );

  const txId: string | undefined = utxoStepLog?.payload?.data?.tx;

  const { data, isFetched } = useUtxoTransaction(txId, confirmations);

  const [walletRetryHash, setWalletRetryHash] = useState("");
  const [conflict, setConflict] = useState<{ txid: string; reason: string }>();

  useEffect(() => {
    if (!txId || data || (sourceStatus !== "burn-sysx" && sourceStatus !== "mint-sysx")) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const reconcile = async () => {
      try {
        const result = await requestSponsoredUtxo(transfer.id, "reconcile-submission", undefined, txId);
        if (cancelled) return;
        if (result.sponsored === false) {
          if (result.terminalConflict) {
            setConflict({ txid: txId, reason: result.reason });
            setWalletRetryHash("");
            return;
          }
          if (!result.walletFunded || result.txid !== txId) return;
          setWalletRetryHash(result.psbt ? txId : "");
        }
      } catch {
        // The read-only confirmation poll continues during a recovery outage.
      }
      if (!cancelled) timer = setTimeout(reconcile, 30_000);
    };
    void reconcile();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [txId, data, sourceStatus, transfer.id]);

  useEffect(() => {
    if (!isFetched || !data) {
      return;
    }
    const updatedLogs: ITransferLog[] = [
      ...transfer.logs,
      {
        date: Date.now(),
        payload: {
          data,
          message: "Confirm UTXO Transaction",
        },
        status: sourceStatus,
      },
    ];

    saveTransfer({
      ...transfer,
      logs: updatedLogs,
      status: successStatus,
    });
  }, [data, isFetched, saveTransfer, transfer, successStatus, sourceStatus]);

  if (!txId) {
    return <Alert severity="error">{invalidStateMessage}</Alert>;
  }

  return (
    <Alert
      severity="info"
      sx={{
        "& .MuiAlert-message": {
          width: "100%",
        },
      }}
    >
      {conflict?.txid === txId ? conflict.reason : <>{loadingMessage} &nbsp;<CircularProgress size="1rem" /></>}
      <br />
      <Link href={`${constants?.explorer.utxo}/tx/${txId}`} target="_blank">
        View in explorer
      </Link>
      {walletRetryHash === txId && !data && <WalletBurnRetry transfer={transfer} txid={txId} />}
    </Alert>
  );
};

export default BridgeStepConfirmUTXOTransaction;
