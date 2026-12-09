import { useState } from "react";
import { Alert, Box, Button, TextField, Typography } from "@mui/material";
import UTXOStepWrapper from "../UTXOStepWrapper";
import { useTransfer } from "../context/TransferContext";
import {
  ITransferLog,
  SYS_TO_ETH_TRANSFER_STATUS,
  TransferStatus,
} from "@contexts/Transfer/types";
import { useBurnSysx } from "../hooks/useBurnSysx";

const isError = (error: unknown): error is Error => {
  return error instanceof Error;
};

type BurnSysProps = {
  successStatus: TransferStatus;
};

const BurnSysx: React.FC<BurnSysProps> = ({ successStatus }) => {
  const { transfer, saveTransfer } = useTransfer();
  const [existingHash, setExistingHash] = useState("");
  const {
    mutate: signBurnSys,
    isLoading: isSigning,
    isError: isSignError,
    error: signError,
  } = useBurnSysx(transfer);

  const onSignatureSuccess = (tx: string) => {
    const updatedLogs: ITransferLog[] = [
      ...transfer.logs,
      {
        date: Date.now(),
        payload: {
          data: {
            tx,
          },
          message: "Burn SYSX",
        },
        status: SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX,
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
      onSuccess: onSignatureSuccess,
    });
  };

  if (isSigning) {
    return <Alert severity="info">Confirm the transaction in Pali Wallet.</Alert>;
  }

  if (isSignError) {
    let errorMessage =
      typeof signError === "string" ? signError : JSON.stringify(signError);

    if (isError(signError)) {
      errorMessage = signError.message;
    }
    return (
      <>
        <Alert severity="error" action={<Button onClick={sign}>Retry</Button>}>
          Unable to burn SYSX: {errorMessage}
        </Alert>
        {transfer.type === "sys-to-nevm" && (
          <Box sx={{ mt: 2 }}>
            <TextField fullWidth label="Existing SYSX burn transaction ID" value={existingHash}
              onChange={event => setExistingHash(event.target.value)} />
            <Button disabled={!/^[a-f0-9]{64}$/i.test(existingHash.trim())}
              onClick={() => onSignatureSuccess(existingHash.trim().toLowerCase())}>
              Recover existing burn
            </Button>
          </Box>
        )}
      </>
    );
  }

  return (
    <Box>
      <Typography variant="body2" sx={{ mb: 1 }}>
        Burn SYSX
      </Typography>
      <Typography variant="h6" sx={{ mb: 2 }}>
        {transfer.amount} SYSX
      </Typography>
      <Button color="primary" variant="contained" onClick={sign}>
        Confirm
      </Button>
    </Box>
  );
};

const BridgeStepBurnSysx: React.FC<BurnSysProps> = (props) => (
  <UTXOStepWrapper>
    <BurnSysx {...props} />
  </UTXOStepWrapper>
);

export default BridgeStepBurnSysx;
