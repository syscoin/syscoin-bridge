import { Alert, Button, CircularProgress } from "@mui/material";
import { useTransfer } from "../context/TransferContext";
import {
  ITransferLog,
  SYS_TO_ETH_TRANSFER_STATUS,
  TransferStatus,
} from "@contexts/Transfer/types";
import { outboundBurnId, outboundBurnLogs } from "utils/transfer-detail";
import { useProof } from "../hooks/useProofs";

type Props = {
  successStatus: TransferStatus;
};

const BridgeStepGenerateProofs: React.FC<Props> = ({ successStatus }) => {
  const { transfer, saveTransfer } = useTransfer();
  const burnSysTxId = outboundBurnId(transfer);

  const onSuccess = (data: unknown) => {
    const updatedLogs: ITransferLog[] = [
      ...outboundBurnLogs(transfer),
      {
        date: Date.now(),
        payload: {
          data,
          message: "Generated proofs",
          previousStatus: SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX,
        },
        status: SYS_TO_ETH_TRANSFER_STATUS.GENERATE_PROOFS,
      },
    ];

    saveTransfer({
      ...transfer,
      logs: updatedLogs,
      status: successStatus,
    });
  };

  const { isSuccess, isError, isFetching, refetch } = useProof(burnSysTxId, {
    onSuccess,
  });

  if (!burnSysTxId) {
    return (
      <Alert severity="error">SYSX burn transaction data is missing.</Alert>
    );
  }

  if (isError && !isFetching) {
    return (
      <Alert
        severity="error"
        action={
          <Button color="inherit" size="small" onClick={() => void refetch()}>
            Retry proof
          </Button>
        }
      >
        Could not fetch the proof for your saved SYSX burn. You can retry without burning again.
      </Alert>
    );
  }

  if (isSuccess) {
    return <Alert severity="info">Proof generated.</Alert>;
  }

  return (
    <Alert severity="info">
      Generating proof...{" "}
      <CircularProgress size={"1rem"} />
    </Alert>
  );
};

export default BridgeStepGenerateProofs;
