import { useState } from "react";
import { Alert, Button } from "@mui/material";
import type { ITransfer } from "@contexts/Transfer/types";
import { recoverSavedBurn } from "../pending-native-conversion";
import { checkWalletFundedBurn, retryWalletFundedBurn } from "../wallet-funded-burn-recovery";
import UTXOStepWrapper from "../UTXOStepWrapper";
import { useSyscoin } from "../context/Syscoin";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";

type BurnProps = { transfer: ITransfer; txid: string; onRecovered?: () => void };

export const WalletBurnRetry = ({ transfer, txid, onRecovered }: BurnProps) => {
  const { network } = useSyscoin();
  const wallet = usePaliWalletV2();
  const [signing, setSigning] = useState(false);
  const [error, setError] = useState("");
  const retry = async () => {
    setSigning(true);
    setError("");
    try {
      const retrySaved = () => retryWalletFundedBurn(transfer, txid, network, wallet.signTransaction, wallet);
      if (transfer.status === "burn-sysx") await recoverSavedBurn(transfer.id, txid, retrySaved);
      else await retrySaved();
      onRecovered?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to resubmit the saved burn.");
    } finally {
      setSigning(false);
    }
  };
  return <UTXOStepWrapper>
    <Button onClick={retry} disabled={signing}>Sign and resubmit the saved burn</Button>
    {error && <Alert severity="error">{error}</Alert>}
  </UTXOStepWrapper>;
};

// Keep ordinary Save independent of the wallet. Only offer a signature
// after the server identifies the exact saved template and needs its witness.
export const PendingBurnRecovery = ({ transfer, txid, onRecovered }: BurnProps) => {
  const [checking, setChecking] = useState(false);
  const [signable, setSignable] = useState(false);
  const [error, setError] = useState("");
  const check = async () => {
    setChecking(true);
    setError("");
    try {
      const template = await recoverSavedBurn(transfer.id, txid, () => checkWalletFundedBurn(transfer.id, txid));
      if (template) setSignable(true);
      else onRecovered?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unable to check this burn. Keep the original ID.");
    } finally {
      setChecking(false);
    }
  };
  return <div style={{ overflowWrap: "anywhere" }}>
    {signable ? <>
      Pali can sign the same saved transaction again. The burn ID must stay the same.
      <WalletBurnRetry transfer={transfer} txid={txid} onRecovered={onRecovered} />
    </> : <>
      If the burn disappeared, check for it and resend the original transaction if available.
      <Button disabled={checking} onClick={check}>Recover saved burn</Button>
    </>}
    {error && <Alert severity="error">{error}</Alert>}
  </div>;
};
