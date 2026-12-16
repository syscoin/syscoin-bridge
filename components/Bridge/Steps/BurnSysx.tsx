import { useState } from "react";
import { Alert, Box, Button, TextField, Typography } from "@mui/material";
import { nativeFeeTarget } from "./native-fee-target";
import UTXOStepWrapper from "../UTXOStepWrapper";
import { returnConversionId } from "../pending-native-conversion";
import NativeConversionRecovery from "./NativeConversionRecovery";
import { useSysxSubmission } from "./useSysxSubmission";
import {
  ITransfer,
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

const BurnSysx: React.FC<{
  transfer: ITransfer;
  onSignatureSuccess: (tx: string) => void;
  mutation: ReturnType<typeof useBurnSysx>;
}> = ({ transfer, onSignatureSuccess, mutation }) => {
  const [existingHash, setExistingHash] = useState("");
  const {
    mutate: signBurnSys,
    isLoading: isSigning,
    isError: isSignError,
    error: signError,
  } = mutation;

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
    if (errorMessage === "INSUFFICIENT_FUNDS") {
      const converted = transfer.logs.some(log => log.status === SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS &&
        /^[a-f0-9]{64}$/i.test(log.payload?.data?.tx ?? ""));
      errorMessage = transfer.type === "nevm-to-sys"
        ? "Check that the receiving address has the required SYSX and native SYS for the conversion fee."
        : (converted ? "Your SYS conversion is recorded. Do not convert SYS again. " : "") +
          "If Pali already sent the SYSX burn, use Recover existing burn below. Otherwise, check your SYSX balance, " +
          `add native SYS to ${nativeFeeTarget(transfer)} for the fee and retry only this SYSX burn.`;
    } else {
      errorMessage = `Unable to burn SYSX: ${errorMessage}`;
    }
    return (
      <>
        <Alert severity="error" sx={{ overflowWrap: "anywhere" }} action={<Button onClick={sign}>Retry</Button>}>
          {errorMessage}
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

const BridgeStepBurnSysx: React.FC<BurnSysProps> = ({ successStatus }) => {
  const { transfer, save, resume } = useSysxSubmission(SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX, successStatus);
  const mutation = useBurnSysx(transfer);
  if (resume) return resume;
  const action = (
    <UTXOStepWrapper>
      <BurnSysx key={transfer.id} transfer={transfer} onSignatureSuccess={save} mutation={mutation} />
    </UTXOStepWrapper>
  );
  if (transfer.type !== "nevm-to-sys" || transfer.status !== "burn-sysx") return action;
  const id = returnConversionId(transfer.id, "burn-sysx");
  return (
    <NativeConversionRecovery preparing={mutation.isLoading} key={id} id={id} save={save}>
      <Typography variant="body2" sx={{ mb: 1 }}>
        The recipient must sign the final conversion in Pali. Keep native SYS at the receiving
        address for fees unless this conversion is separately sponsored.
      </Typography>
      {action}
    </NativeConversionRecovery>
  );
};

export default BridgeStepBurnSysx;
