import { Alert, Box, Button, Typography } from "@mui/material";
import UTXOStepWrapper from "../UTXOStepWrapper";
import { useSysxSubmission } from "./useSysxSubmission";
import {
  ETH_TO_SYS_TRANSFER_STATUS,
  TransferStatus,
} from "@contexts/Transfer/types";

import { useFeatureFlags } from "../hooks/useFeatureFlags";
import { MintSponsorUnavailable, useMintSysx } from "../hooks/useMintSysx";
import { TransactionReceipt } from "web3-core";

const isError = (error: unknown): error is Error => {
  return error instanceof Error;
};

type Props = {
  successStatus: TransferStatus;
};

const MintSysx: React.FC<Props> = ({ successStatus }) => {
  const { transfer, save: onSignatureSuccess, resume } = useSysxSubmission(ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX, successStatus);
  const { isEnabled } = useFeatureFlags();
  const sponsorEnabled = isEnabled("foundationFundingAvailable");

  const freezeBurnConfirmationLog = transfer.logs.find(
    (log) => log.status === "confirm-freeze-burn-sys"
  );

  const transactionReceipt: TransactionReceipt | undefined =
    freezeBurnConfirmationLog?.payload.data;

  const {
    mutate: mintSysx,
    isLoading: isSigning,
    isError: isSignError,
    error: signError,
    variables: lastSubmission,
  } = useMintSysx(transfer);
  if (!transactionReceipt) {
    return (
      <Alert severity="error">
        Freeze-and-burn confirmation data is missing.
      </Alert>
    );
  }

  const submit = (funding: "wallet" | "sponsor" | "recovery", txid?: string) => {
    if (!transactionReceipt) {
      return;
    }
    mintSysx({ transactionHash: transactionReceipt.transactionHash, funding, ...(txid && { txid }) }, {
      onSuccess: onSignatureSuccess,
    });
  };

  if (isSigning) {
    return <Alert severity="info">{lastSubmission?.funding === "recovery"
      ? "Checking the confirmed SYSX mint..." : "Submitting the SYSX mint..."}</Alert>;
  }

  const errorMessage = isError(signError) ? signError.message : String(signError);
  const needsTopUp = transfer.paymentCommitment && lastSubmission?.funding === "wallet" &&
    errorMessage === "INSUFFICIENT_FUNDS";
  const walletAction = (
    <UTXOStepWrapper>
      <Button color="primary" variant="contained" onClick={() => submit("wallet")}>
        Mint with recipient wallet
      </Button>
    </UTXOStepWrapper>
  );
  const sponsorAction = (
    <Button color="primary" variant="contained" onClick={() => submit("sponsor")}>
      {isSignError ? "Retry sponsored mint" : "Confirm sponsored mint"}
    </Button>
  );

  return (
    <Box>
      <Typography variant="body2" sx={{ mb: 1 }}>Mint SYSX</Typography>
      <Typography variant="h6" sx={{ mb: 2 }}>{transfer.amount} SYSX</Typography>
      {sponsorEnabled && !resume && (
        <Typography variant="body2" sx={{ mb: 2 }}>
          A sponsored mint leaves one more step. The recipient still needs Pali to convert SYSX to SYS
          and may need native SYS at the receiving address for that fee.
        </Typography>
      )}
      {isSignError && (
        <Alert severity="error" sx={{ mb: 1, overflowWrap: "anywhere" }}>
          {needsTopUp
            ? `Add native SYS to the receiving address ${transfer.utxoAddress} for the mint and conversion fees, then retry the mint here. Do not deposit again.`
            : `Unable to mint SYSX: ${errorMessage}`}
        </Alert>
      )}
      <details>
        <summary>Recover an already confirmed mint</summary>
        <form onSubmit={event => {
          event.preventDefault();
          const txid = String(new FormData(event.currentTarget).get("mintTxid") ?? "").trim().toLowerCase();
          submit("recovery", txid || undefined);
        }}>
          <label>Syscoin transaction ID (optional for sponsored mints)
            <input name="mintTxid" pattern="[0-9a-fA-F]{64}" maxLength={64} />
          </label>
          <Button type="submit">Check confirmed mint</Button>
        </form>
      </details>
      {resume}
      {!resume && sponsorEnabled && sponsorAction}
      {!resume && (!sponsorEnabled || signError instanceof MintSponsorUnavailable || lastSubmission?.funding === "wallet") && walletAction}
    </Box>
  );
};

export default MintSysx;
