import { Alert, CircularProgress, Link } from "@mui/material";
import { useTransfer } from "../context/TransferContext";
import { outboundBurnId, outboundBurnLogs } from "utils/transfer-detail";
import { useUtxoTransaction } from "components/Bridge/hooks/useUtxoTransaction";
import { ITransferLog, TransferStatus } from "@contexts/Transfer/types";
import React, { useEffect, useState } from "react";
import { requestSponsoredUtxo } from "../hooks/sponsored-utxo";
import { WalletBurnRetry } from "./WalletBurnRecovery";
import { useConstants } from "@contexts/useConstants";

type Props = {
  invalidStateMessage: string;
  loadingMessage: string;
  successStatus: TransferStatus;
  sourceStatus: TransferStatus;
  confirmations?: number;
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

  const outboundBurn = sourceStatus === "burn-sysx" && transfer.type === "sys-to-nevm";
  const txId: string | undefined = outboundBurn
    ? outboundBurnId(transfer)
    : transfer.logs.find(log => log.status === sourceStatus && log.payload?.data?.tx)?.payload.data.tx;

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
    if (!txId || !isFetched || !data) return;
    const confirmation: ITransferLog = {
      date: Date.now(),
      payload: { data, message: "Confirm UTXO Transaction" },
      status: sourceStatus,
    };
    saveTransfer({
      ...transfer,
      logs: outboundBurn ? outboundBurnLogs(transfer, confirmation) : [...transfer.logs, confirmation],
      status: successStatus,
    });
  }, [data, isFetched, outboundBurn, saveTransfer, transfer, successStatus, sourceStatus, txId]);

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
