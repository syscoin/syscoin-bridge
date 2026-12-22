import { isP2mrPaymentAddress, matchesPaymentCommitment } from "utils/utxo-account";
import { useUtxoBalance } from "utils/balance-hooks";
import { usePaliWallet, usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { ITransfer } from "@contexts/Transfer/types";
import {
  Alert,
  Box,
  Button,
  MenuItem,
  Select,
  SelectChangeEvent,
  Typography,
} from "@mui/material";
import React from "react";
import PaliMobile from "components/WalletList/PaliMobile";
import WalletSwitchCard from "./Card";
import WalletSwitchConfirmCard from "./ConfirmCard";
import { MIN_GAS_AMOUNT } from "@constants";
import { canOfferSysxSponsorship } from "../connect-validate-draft";
import { useFeatureFlags } from "../hooks/useFeatureFlags";
import {
  clearUtxoSelectionBeforeAccountChange,
  connectPaliUtxoAccount,
  hasPaliUtxoAccountDetails,
  switchToSyscoinThenChangeAccount,
} from "@contexts/PaliWallet/utxo-network";

export type AssetType = "sys" | "sysx" | "none";

type UTXOConnectProps = {
  transfer: ITransfer;
  isTestnet: boolean;
  setUtxo: (utxo: { xpub: string; address: string; paymentCommitment?: string }) => void;
  selectedAsset?: AssetType;
  setSelectedAsset?: (asset: AssetType) => void;
};

const minAmount = MIN_GAS_AMOUNT;

const fundsFromRecipient = (transfer: ITransfer) =>
  transfer.type === "nevm-to-sys" && transfer.utxoAddress === transfer.utxoXpub &&
  isP2mrPaymentAddress(transfer.utxoAddress);

type ConnectedUtxoWalletProps = UTXOConnectProps & {
  change: () => void;
};

const ConnectedUtxoWallet: React.FC<ConnectedUtxoWalletProps> = ({
  transfer,
  isTestnet,
  setSelectedAsset,
  selectedAsset,
  change,
}) => {
  const balance = useUtxoBalance(transfer.utxoXpub!);
  const sysxBalance = useUtxoBalance(transfer.utxoXpub!, {
    address: transfer.utxoAddress,
    assetGuid: SYSX_ASSET_GUID,
    retry: false,
  });
  const allowChange = transfer.status === "initialize";
  const gasBalance = balance.isError ? undefined : balance.data;
  const wallet = usePaliWalletV2();
  const { mobileSelected, mobileState } = wallet;
  const fundingAddress = mobileState?.account?.paymentFundingAddress;
  const recipientPays = fundsFromRecipient(transfer);
  const addressOnly =
    transfer.type === "sys-to-nevm" &&
    transfer.utxoAddress === transfer.utxoXpub &&
    (isP2mrPaymentAddress(transfer.utxoAddress) ||
      (mobileSelected && Boolean(fundingAddress) && transfer.utxoAddress === fundingAddress));
  const { isEnabled } = useFeatureFlags();

  // The menu must be reachable before the first selection. Only the live
  // choice can exempt this draft from the native fee warning.
  const foundationFunding = isEnabled("foundationFundingAvailable");
  const hasSysx = sysxBalance.isFetched && !sysxBalance.isError && (sysxBalance.data ?? 0) > 0;
  const canSponsorSysx = foundationFunding && hasSysx &&
    canOfferSysxSponsorship(wallet, isTestnet, transfer.utxoAddress, transfer.utxoXpub);
  const utxoSponsorshipAvailable = transfer.type === "nevm-to-sys"
    ? foundationFunding
    : canSponsorSysx && selectedAsset === "sysx";
  const faucetLink =
    balance.isFetched && gasBalance !== undefined &&
    (!Number.isFinite(gasBalance) || gasBalance < minAmount) &&
    !utxoSponsorshipAvailable ? (
      <Alert severity="warning">
        <Typography variant="body2">
          Add at least {minAmount} SYS to{" "}
          {recipientPays ? "this receiving address" : addressOnly ? "this address" : "Pali Wallet"} for UTXO fees.
          {recipientPays
            ? " A larger deposit proof or extra inputs can increase the fees."
            : " Combining many small inputs can cost more."}
          {canSponsorSysx && " Or select SYSX to request fee sponsorship."}
        </Typography>
      </Alert>
    ) : undefined;

  const handleChange = (event: SelectChangeEvent) => {
    if (!setSelectedAsset) {
      return;
    }
    setSelectedAsset(event.target.value as AssetType);
  };

  const sysBalanceText = balance.isLoading
    ? "Loading..."
    : gasBalance === undefined ? "SYS unavailable" : `${gasBalance.toFixed(4)} SYS`;
  const sysxBalanceText = sysxBalance.isLoading
    ? "Loading SYSX..."
    : sysxBalance.isError || sysxBalance.data === undefined
      ? "SYSX unavailable"
      : `${sysxBalance.data.toFixed(4)} SYSX`;

  const sysUnavailable = balance.isFetched && gasBalance === undefined;
  const sysxUnavailable = transfer.type === "sys-to-nevm" && sysxBalance.isFetched &&
    (sysxBalance.isError || sysxBalance.data === undefined);
  const showSelector = transfer.type === "sys-to-nevm" &&
    (hasSysx || selectedAsset === "sysx" || sysxUnavailable);
  const assetBalance = !showSelector ? (
    sysBalanceText
  ) : (
    <Select
      value={selectedAsset ?? "none"}
      onChange={handleChange}
      disabled={Boolean(faucetLink) && !canSponsorSysx}
    >
      <MenuItem value="none" disabled>
        Select an asset
      </MenuItem>
      <MenuItem value="sys">{sysBalanceText}</MenuItem>
      <MenuItem value="sysx" disabled={!hasSysx}>
        {sysxBalanceText}
      </MenuItem>
    </Select>
  );

  return (
    <WalletSwitchCard
      address={transfer.utxoAddress ?? ""}
      allowChange={allowChange}
      balance={
        addressOnly || recipientPays ? (
          <Box>
            <Typography variant="body2">{recipientPays ? "Receiving address balance" : "Selected address balance"}</Typography>
            {assetBalance}
            <Typography variant="body2" color="text.secondary">
              {recipientPays
                ? "The recipient needs SYS at this address for any mint or conversion fees they pay."
                : "Only this address funds the transfer and wallet-paid fees. Pali may also show change at other addresses."}
            </Typography>
          </Box>
        ) : (
          assetBalance
        )
      }
      onChange={change}
      faucetLink={sysUnavailable || sysxUnavailable ? (
        <Box>
          <Alert severity="warning" action={
            <Button type="button" color="inherit" disabled={balance.isFetching || sysxBalance.isFetching}
              onClick={() => {
                if (sysUnavailable) void balance.refetch();
                if (sysxUnavailable) void sysxBalance.refetch();
              }}>Retry balance</Button>
          }>
            {sysUnavailable ? "SYS fee balance unavailable." : "SYSX balance unavailable."}
          </Alert>
          {faucetLink}
        </Box>
      ) : faucetLink}
    />
  );
};

const UTXOConnectV1: React.FC<UTXOConnectProps> = (props) => {
  const { transfer, setUtxo } = props;
  const { connectedAccount, connectWallet, xpubAddress } = usePaliWallet();

  const setTransferUtxo = () => {
    if (!connectedAccount || !xpubAddress) return;
    setUtxo({ xpub: xpubAddress, address: connectedAccount });
  };

  if (!connectedAccount) {
    return <Button onClick={() => connectWallet()}>Connect</Button>;
  }

  if (!transfer.utxoAddress) {
    return (
      <WalletSwitchConfirmCard
        address={connectedAccount}
        onChange={connectWallet}
        onConfirm={setTransferUtxo}
      />
    );
  }

  return <ConnectedUtxoWallet {...props} change={connectWallet} />;
};

const UTXOConnect: React.FC<UTXOConnectProps> = (props) => {
  const { setUtxo, transfer } = props;
  const { version, mobileSelected } = usePaliWallet();
  const isV2 = version === "v2";
  const {
    isBitcoinBased,
    switchTo,
    connectedAccount,
    paymentCommitment,
    xpubAddress,
    changeAccount,
    connectWallet,
    bindWallet,
  } = usePaliWalletV2();

  const setTransferUtxo = () => {
    if (!connectedAccount || !xpubAddress) return;
    bindWallet();
    setUtxo({ xpub: xpubAddress, address: connectedAccount, paymentCommitment });
  };

  const connect = () =>
    connectPaliUtxoAccount(
      connectedAccount,
      xpubAddress,
      switchTo,
      connectWallet
    );

  const change = () => {
    return clearUtxoSelectionBeforeAccountChange(
      setUtxo,
      () => {
        if (
          isBitcoinBased &&
          !hasPaliUtxoAccountDetails(connectedAccount, xpubAddress)
        ) {
          return connect();
        }

        return switchToSyscoinThenChangeAccount(
          isBitcoinBased,
          switchTo,
          changeAccount
        );
      }
    );
  };

  const hasUtxoAddress = Boolean(transfer.utxoAddress);

  if (fundsFromRecipient(transfer)) {
    const clearRecipient = () => setUtxo({ address: "", xpub: "" });
    if (!matchesPaymentCommitment(transfer.utxoAddress, transfer.paymentCommitment)) {
      return (
        <Alert severity="warning">
          Enter the receiving address and its matching public payment commitment below.
          <Button onClick={clearRecipient}>Choose another account</Button>
        </Alert>
      );
    }
    // An external recipient can be selected without connecting its wallet.
    if (!connectedAccount) return <ConnectedUtxoWallet {...props} change={clearRecipient} />;
  }

  if (!isV2) {
    return <><UTXOConnectV1 {...props} /><PaliMobile /></>;
  }

  if (mobileSelected && !connectedAccount) return <PaliMobile />;

  // Show the connected wallet card if we have a UTXO address
  if (hasUtxoAddress) {
    return <ConnectedUtxoWallet {...props} change={change} />;
  }

  if (!isBitcoinBased) {
    return (
      <><Button variant="contained" onClick={() => switchTo("bitcoin")}>
        Select UTXO Account
      </Button><PaliMobile /></>
    );
  }

  if (!hasPaliUtxoAccountDetails(connectedAccount, xpubAddress)) {
    return (
      <><Button variant="contained" onClick={connect}>
        Connect Pali Wallet
      </Button><PaliMobile /></>
    );
  }

  return (
    <WalletSwitchConfirmCard
      address={connectedAccount ?? ""}
      onChange={change}
      onConfirm={setTransferUtxo}
    />
  );
};

export default UTXOConnect;
