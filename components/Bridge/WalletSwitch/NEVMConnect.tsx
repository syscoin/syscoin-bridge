import PaliFrameMobile from "components/WalletList/PaliFrameMobile";
import { useConstants } from "@contexts/useConstants";
import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { Alert, Button, Link, Typography } from "@mui/material";
import WalletSwitchCard from "./Card";
import WalletSwitchConfirmCard from "./ConfirmCard";
import { ITransfer } from "@contexts/Transfer/types";
import { useNevmBalance } from "utils/balance-hooks";
import { MIN_GAS_AMOUNT } from "@constants";
import { useFeatureFlags } from "../hooks/useFeatureFlags";
import { useConnectedWallet } from "@contexts/ConnectedWallet/useConnectedWallet";
import React from "react";

type NEVMConnectProps = {
  transfer: ITransfer;
  setNevm: (nevm: { address: string }) => void;
};

const minAmount = MIN_GAS_AMOUNT;

const NEVMConnect: React.FC<NEVMConnectProps> = ({ setNevm, transfer }) => {
  const {
    account,
    frameError,
    frameMobile,
    connect,
    expectedChainId,
    isWrongChain,
    switchToMainnet,
  } = useNEVM();
  const { constants } = useConstants();
  const frame = constants?.frameDepositsOnly;
  const { canSponsorProof } = useFeatureFlags();
  const {
    bindWallet,
    changeAccount,
    isBitcoinBased,
    isEVMInjected,
    switchTo,
  } = usePaliWalletV2();
  const balance = useNevmBalance(transfer.nevmAddress);
  const { connectNEVM, nevm } = useConnectedWallet();

  const setTransferNevm = () => {
    if (!account) return;
    if (isEVMInjected && !frameMobile?.state.connected) bindWallet(true);
    setNevm({ address: account });
  };

  const change = () => {
    setNevm({ address: "" });
    if (frame) {
      if (frameMobile?.state.connected) frameMobile.disconnect();
      else if (isBitcoinBased && isEVMInjected) void switchTo("ethereum");
      else connect();
      return;
    }
    if (nevm.type === "metamask") {
      connectNEVM("metamask");
      return;
    }

    isBitcoinBased ? switchTo("ethereum") : changeAccount(); 
  };

  const allowChange = transfer.status === "initialize";
  const hasNevmAddress = Boolean(transfer.nevmAddress);

  if (!expectedChainId) {
    return <Alert severity="error">NEVM network is not configured.</Alert>;
  }
  
  // If the address is already set but the user switched to a wrong EVM chain, prompt to switch back
  if ((hasNevmAddress || frame) && isWrongChain) {
    return (
      <><Button variant="contained" onClick={switchToMainnet}>
        Switch to NEVM Network
      </Button><PaliFrameMobile /></>
    );
  }

  // Show the card with the selected address if we have a nevmAddress
  if (hasNevmAddress && (!frame || account?.toLowerCase() === transfer.nevmAddress?.toLowerCase())) {
    const balanceNum = balance.isError || !Number.isFinite(balance.data) ? undefined : balance.data;
    const proofSponsored =
      transfer.type === "sys-to-nevm" && canSponsorProof(transfer.amount);
    const faucetLink =
      balance.isFetched && balanceNum === undefined ? (
        <Button disabled={balance.isFetching} onClick={() => void balance.refetch()}>Retry balance</Button>
      ) : balance.isFetched && balanceNum !== undefined && balanceNum < minAmount &&
      !proofSponsored ? (
        <Alert severity="warning">
          <Typography variant="body2">
            This account needs SYS for NEVM gas. Get SYS from the&nbsp;
            <Link href="https://faucet.syscoin.org/" target="_blank">
              faucet
            </Link>
            .
          </Typography>
        </Alert>
      ) : undefined;
    return (
      <WalletSwitchCard
        address={transfer.nevmAddress ?? ""}
        allowChange={allowChange}
        balance={
          !balance.isFetched ? "Loading..." : balanceNum === undefined ? "Balance unavailable" : `${balanceNum.toFixed(4)} SYS`
        }
        onChange={change}
        faucetLink={faucetLink}
      />
    );
  }

  if (!frameMobile?.state.connected && isBitcoinBased && isEVMInjected) {
    return (
      <><Button variant="contained" onClick={() => switchTo("ethereum")}>
        Select NEVM Account
      </Button><PaliFrameMobile /></>
    );
  }

  if (!account) {
    return <>
      {frameError && <Alert severity="error">{frameError}</Alert>}
      <PaliFrameMobile />
      <Button onClick={() => connect()}>{frame ? "Connect Pali Frame account" : "Connect NEVM Wallet"}</Button>
    </>;
  }

  if (isWrongChain) {
    return (
      <><Button variant="contained" onClick={switchToMainnet}>
        Switch to NEVM Network
      </Button><PaliFrameMobile /></>
    );
  }

  return (
    <WalletSwitchConfirmCard
      address={account ?? ""}
      onChange={change}
      onConfirm={setTransferNevm}
    />
  );
};

export default NEVMConnect;
