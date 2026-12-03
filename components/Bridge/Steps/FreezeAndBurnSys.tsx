import { Alert, Box, Button, Typography } from "@mui/material";
import NEVMStepWrapper from "../NEVMStepWrapepr";
import { useTransfer } from "../context/TransferContext";
import { useFreezeAndBurn } from "../hooks/useFreezeAndBurn";
import { FreezeRecoveryRequired } from "../pending-freeze-burn";
import RecoverFreezeBurn from "./RecoverFreezeBurn";
import { useIsMutating, useQueryClient } from "react-query";
import {
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransferLog,
  TransferStatus,
} from "@contexts/Transfer/types";

type Props = {
  successStatus: TransferStatus;
};

const FreezeAndBurn: React.FC<Props> = ({ successStatus }) => {
  const { transfer, saveTransfer } = useTransfer();
  const queryClient = useQueryClient();
  const recoveryFilter = { mutationKey: ["recover-freeze-burn", transfer.id], exact: true };
  const isRecovering = useIsMutating(recoveryFilter) > 0;

  const {
    mutate: freezeAndBurn,
    pendingHash,
    isLoading: isSigning,
    isError: isSignError,
    error: signError,
  } = useFreezeAndBurn(transfer);

  const onSignatureSuccess = (hash: string) => {
    const updatedLogs: ITransferLog[] = [
      ...transfer.logs,
      {
        date: Date.now(),
        payload: {
          data: {
            hash,
          },
          message: "Freeze and burn SYS",
        },
        status: ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS,
      },
    ];
    saveTransfer({
      ...transfer,
      logs: updatedLogs,
      status: successStatus,
    });
  };

  const sign = () => {
    if (isRecovering || queryClient.isMutating(recoveryFilter) > 0) return;
    freezeAndBurn(undefined, {
      onSuccess: onSignatureSuccess,
      onError: () => {
        if (transfer.version === "v2") void queryClient.invalidateQueries(["transfer", transfer.id]);
      },
    });
  };

  if (isSigning) {
    return (
      <Alert severity="info">
        {pendingHash ? "Checking the submitted burn." : "Confirm the transaction in your NEVM wallet."}
      </Alert>
    );
  }

  if (!pendingHash && (transfer.freezeAttemptPending || signError instanceof FreezeRecoveryRequired)) {
    return (
      <>
        <Alert severity="warning">
          A freeze request may already have reached your wallet. Check wallet activity for the
          {transfer.paymentCommitment ? "transaction or UserOperation hash" : "transaction hash"}. If you cannot find it, contact bridge support with your transfer ID.
        </Alert>
        <RecoverFreezeBurn transferId={transfer.id} acceptsUserOperation={!!transfer.paymentCommitment} />
      </>
    );
  }

  if (isSignError) {
    let errorMessage =
      typeof signError === "string" ? signError : JSON.stringify(signError);

    if (signError instanceof Error) {
      errorMessage = signError.message;
    }
    return (
      <><Alert severity="error" action={<NEVMStepWrapper><Button disabled={isRecovering} onClick={sign}>Retry</Button></NEVMStepWrapper>}>
        Unable to freeze and burn SYS: {errorMessage}
      </Alert><RecoverFreezeBurn transferId={transfer.id} acceptsUserOperation={!!transfer.paymentCommitment} /></>
    );
  }

  return (
    <Box>
      <Typography variant="body2" sx={{ mb: 1 }}>
        Freeze and burn SYS
      </Typography>
      <Typography variant="h6" sx={{ mb: 2 }}>
        {transfer.amount} SYS
      </Typography>
      {pendingHash ? (
        <Button color="primary" variant="contained" disabled={isRecovering} onClick={sign}>Resume submitted burn</Button>
      ) : (
        <NEVMStepWrapper>
          <Button color="primary" variant="contained" disabled={isRecovering} onClick={sign}>Confirm</Button>
        </NEVMStepWrapper>
      )}
      {pendingHash && <Typography variant="body2" sx={{ mb: 1, overflowWrap: "anywhere" }}>Submitted burn: {pendingHash}</Typography>}
      <RecoverFreezeBurn transferId={transfer.id} acceptsUserOperation={!!transfer.paymentCommitment} />
    </Box>
  );
};

export default FreezeAndBurn;
