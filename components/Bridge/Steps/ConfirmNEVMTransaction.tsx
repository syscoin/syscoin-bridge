import { COMMON_STATUS, ITransferLog, TransferStatus } from "@contexts/Transfer/types";
import { useTransfer } from "../context/TransferContext";
import { Alert, Button, CircularProgress, Link } from "@mui/material";
import { useNevmTransferConfirmation } from "../hooks/useNevmTransaction";
import { useEffect } from "react";
import NEVMStepWrapper from "../NEVMStepWrapepr";
import { useConstants } from "@contexts/useConstants";
import { outboundBurnId, outboundBurnLogs } from "utils/transfer-detail";
import { getFramePins } from "utils/frame-mode";
import ReceivedNevmPayout from "./ReceivedNevmPayout";

type Props = {
  successStatus: TransferStatus;
  sourceStatus: TransferStatus;
  invalidStateMessage: string;
  loadingMessage: string;
};

const BridgeConfirmNEVMTransaction: React.FC<Props> = ({
  sourceStatus,
  successStatus,
  invalidStateMessage,
  loadingMessage,
}) => {
  const { constants } = useConstants();
  const { transfer, saveTransfer } = useTransfer();

  const sourceLog: ITransferLog | undefined = transfer?.logs?.find(
    (log) => log.status === sourceStatus && Boolean(log?.payload?.data?.hash)
  );

  const sourceTxHash = sourceLog?.payload.data.hash;

  const isPayout = successStatus === COMMON_STATUS.COMPLETED;
  const frame = getFramePins(constants);
  const query = useNevmTransferConfirmation(constants ? sourceTxHash : undefined, {
    frame,
    deposit: frame && !isPayout ? {
      amount: transfer.amount, sender: transfer.nevmAddress, destination: transfer.utxoAddress,
      paymentCommitment: transfer.paymentCommitment,
    } : undefined,
    refetch: true,
    finalizedPayout: isPayout ? {
      manager: constants?.contracts.ecr20ManagerContract.address,
      relay: constants?.contracts.relayContract.address,
      sourceBurn: outboundBurnId(transfer),
      recipient: transfer.nevmAddress,
      amount: transfer.amount,
    } : undefined,
  });
  // The server can invalidate an observed payout while this wallet step is unmounted.
  const confirmation = (isPayout || frame) && !(query.isFetchedAfterMount && query.isSuccess) ? undefined : query.data;
  const confirmedReceipt = confirmation?.confirmedReceipt;
  const isFetched = query.isFetched;

  useEffect(() => {
    if (!isFetched || !confirmedReceipt) {
      return;
    }
    const updatedLogs: ITransferLog[] = [
      ...(isPayout ? outboundBurnLogs(transfer) : transfer.logs),
      {
        date: Date.now(),
        payload: {
          data: confirmedReceipt,
          message: "Confirm NEVM Transaction",
        },
        status: transfer.status,
      },
    ];
    saveTransfer({ ...transfer, logs: updatedLogs, status: successStatus });
  }, [confirmedReceipt, isFetched, isPayout, saveTransfer, transfer, successStatus]);

  if (!sourceTxHash) {
    return <Alert severity="error">{invalidStateMessage}</Alert>;
  }
  if (!isPayout && confirmation?.failedDepositHash) {
    return (
      <Alert severity="error">
        The NEVM deposit failed in the current chain. No mint was requested.
        Check the receipt before sending again. If you need help, share this transaction ID with support.
        <Link href={`${constants?.explorer.nevm}/tx/${sourceTxHash}`} target="_blank"
          rel="noopener noreferrer" sx={{ display: "block", overflowWrap: "anywhere" }}>{sourceTxHash}</Link>
        <Button disabled={query.isFetching} onClick={() => void query.refetch()}>Check receipt again</Button>
      </Alert>
    );
  }
  if (confirmation?.receivedPayoutHash) {
    return <ReceivedNevmPayout transactionHash={confirmation.receivedPayoutHash} />;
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
      {loadingMessage}
      <CircularProgress size={"1rem"} />
      <br />
      <Link
        href={`${constants?.explorer.nevm}/tx/${sourceTxHash}`}
        target="_blank"
      >
        View in explorer
      </Link>
    </Alert>
  );
};

const Wrapped: React.FC<Props> = (props) => (
  <NEVMStepWrapper>
    <BridgeConfirmNEVMTransaction {...props} />
  </NEVMStepWrapper>
);

export default Wrapped;
