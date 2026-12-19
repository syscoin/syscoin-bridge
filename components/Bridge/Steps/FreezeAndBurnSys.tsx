import { useReturnDepositsOpen } from "../hooks/useReturnDepositsOpen";
import { Alert, Box, Button, Typography } from "@mui/material";
import { ERC20_MANAGER_CONTRACT_ADDRESS } from "@constants";
import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import NEVMStepWrapper from "../NEVMStepWrapepr";
import { useTransfer } from "../context/TransferContext";
import { useFreezeAndBurn } from "../hooks/useFreezeAndBurn";
import { FreezeRecoveryRequired } from "../pending-freeze-burn";
import RecoverFreezeBurn from "./RecoverFreezeBurn";
import { FRAME_RETURN_FEE_NOTICE } from "./native-fee-target";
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
  const { expectedChainId } = useNEVM();
  const depositsOpen = useReturnDepositsOpen(transfer.version === "v2" && Boolean(transfer.paymentCommitment));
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
          This request may already have reached your wallet. Do not confirm another freeze.
          {transfer.freezeSubmittedHash
            ? "The wallet returned a transaction hash. Verify that existing transaction below; this will not send another."
            : "Open the original wallet’s activity on the NEVM network and copy the transaction hash for this deposit. If more than one deposit matches or you cannot find a hash, do not guess. Give bridge support the transfer ID below."}
        </Alert>
        <Box component="dl" sx={{ mb: 0, overflowWrap: "anywhere" }} aria-label="Details for finding the original deposit">
          <dt>Transfer ID</dt><dd>{transfer.id}</dd>
          {expectedChainId && <><dt>NEVM chain ID</dt><dd>{Number(expectedChainId)}</dd></>}
          <dt>NEVM sender</dt><dd>{transfer.nevmAddress}</dd>
          {ERC20_MANAGER_CONTRACT_ADDRESS && <><dt>Bridge vault</dt><dd>{ERC20_MANAGER_CONTRACT_ADDRESS}</dd></>}
          <dt>Amount</dt><dd>{transfer.amount} SYS</dd>
          <dt>Syscoin destination</dt><dd>{transfer.utxoAddress}</dd>
        </Box>
        <Button disabled={isRecovering} onClick={() => { void queryClient.refetchQueries(["transfer", transfer.id], { exact: true }); }}>
          Check saved status
        </Button>
        <RecoverFreezeBurn transferId={transfer.id} savedHash={transfer.freezeSubmittedHash} />
      </>
    );
  }

  if (!depositsOpen) {
    return <>
      <Alert severity="info">This transfer cannot start a new NEVM deposit. New deposits require an active Frame bridge and a P2MR payment account.</Alert>
      <RecoverFreezeBurn transferId={transfer.id} savedHash={transfer.freezeSubmittedHash ?? pendingHash} />
    </>;
  }

  const feeNotice = !pendingHash && !transfer.freezeSubmittedHash && (
    <Alert severity="info" sx={{ mb: 2 }}>{FRAME_RETURN_FEE_NOTICE}</Alert>
  );

  if (isSignError) {
    let errorMessage =
      typeof signError === "string" ? signError : JSON.stringify(signError);

    if (signError instanceof Error) {
      errorMessage = signError.message;
    }
    return (
      <>
        {feeNotice}
        <Alert severity="error" action={<NEVMStepWrapper><Button disabled={isRecovering} onClick={sign}>Retry</Button></NEVMStepWrapper>}>
          Unable to freeze and burn SYS: {errorMessage}
        </Alert>
        <RecoverFreezeBurn transferId={transfer.id} savedHash={transfer.freezeSubmittedHash} />
      </>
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
      {feeNotice}
      {pendingHash ? (
        <Button color="primary" variant="contained" disabled={isRecovering} onClick={sign}>Resume submitted burn</Button>
      ) : (
        <NEVMStepWrapper>
          <Button color="primary" variant="contained" disabled={isRecovering} onClick={sign}>Confirm</Button>
        </NEVMStepWrapper>
      )}
      {pendingHash && <Typography variant="body2" sx={{ mb: 1, overflowWrap: "anywhere" }}>Submitted burn: {pendingHash}</Typography>}
      <RecoverFreezeBurn transferId={transfer.id} savedHash={transfer.freezeSubmittedHash} />
    </Box>
  );
};

export default FreezeAndBurn;
