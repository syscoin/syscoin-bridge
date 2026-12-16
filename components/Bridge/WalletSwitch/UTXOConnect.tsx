import { isP2mrPaymentAddress } from "utils/utxo-account";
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
import React, { useEffect } from "react";
import PaliMobile from "components/WalletList/PaliMobile";
import WalletSwitchCard from "./Card";
import WalletSwitchConfirmCard from "./ConfirmCard";
import { MIN_GAS_AMOUNT } from "@constants";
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
  setUtxo: (utxo: { xpub: string; address: string; paymentCommitment?: string }) => void;
  selectedAsset?: AssetType;
  setSelectedAsset?: (asset: AssetType) => void;
};

const minAmount = MIN_GAS_AMOUNT;

type ConnectedUtxoWalletProps = UTXOConnectProps & {
  change: () => void;
};

const ConnectedUtxoWallet: React.FC<ConnectedUtxoWalletProps> = ({
  transfer,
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
  let gasBalance = balance.data ?? 0;
  const { mobileSelected, mobileState, supportsPartialUtxoSigning } =
    usePaliWalletV2();
  const fundingAddress = mobileState?.account?.paymentFundingAddress;
  const addressOnly =
    transfer.type === "sys-to-nevm" &&
    transfer.utxoAddress === transfer.utxoXpub &&
    (isP2mrPaymentAddress(transfer.utxoAddress) ||
      (mobileSelected && Boolean(fundingAddress) && transfer.utxoAddress === fundingAddress));
  const { isEnabled } = useFeatureFlags();
  if (isNaN(gasBalance)) {
    gasBalance = 0;
  }

  const utxoSponsorshipAvailable =
    isEnabled("foundationFundingAvailable") &&
    (transfer.type === "nevm-to-sys" || (supportsPartialUtxoSigning && transfer.utxoAssetType === "sysx"));
  const faucetLink =
    balance.isFetched &&
    gasBalance < minAmount &&
    !utxoSponsorshipAvailable ? (
      <Alert severity="warning">
        <Typography variant="body2">
          Add at least {minAmount} SYS to{" "}
          {addressOnly ? "this address" : "Pali Wallet"} for UTXO fees.
          Combining many small inputs can cost more.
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
    : `${balance.data?.toFixed(4)} SYS`;
  const sysxBalanceText = sysxBalance.isLoading
    ? "Loading..."
    : `${(sysxBalance.data ?? 0).toFixed(4)} SYSX`;

  useEffect(() => {
    if (
      !sysxBalance.isFetched ||
      !transfer.utxoAddress ||
      transfer.type !== "sys-to-nevm"
    ) {
      return;
    }
    const emptySysxBalance =
      sysxBalance.data === undefined || sysxBalance.data === 0;

    const sysxIsInvalid = sysxBalance.isError || emptySysxBalance;

    if (sysxIsInvalid && setSelectedAsset) {
      setSelectedAsset("sys");
    }
  }, [
    sysxBalance.isError,
    setSelectedAsset,
    sysxBalance.data,
    sysxBalance.isFetched,
    transfer.utxoAddress,
    transfer.type,
  ]);

  const assetBalance = transfer.type === "nevm-to-sys" || !sysxBalance.data ? (
    sysBalanceText
  ) : (
    <Select
      value={selectedAsset ?? "none"}
      onChange={handleChange}
      disabled={Boolean(faucetLink)}
    >
      <MenuItem value="none" disabled>
        Select an asset
      </MenuItem>
      <MenuItem value="sys">{sysBalanceText}</MenuItem>
      <MenuItem value="sysx" disabled={!sysxBalance.data}>
        {sysxBalanceText}
      </MenuItem>
    </Select>
  );

  return (
    <WalletSwitchCard
      address={transfer.utxoAddress ?? ""}
      allowChange={allowChange}
      balance={
        addressOnly ? (
          <Box>
            <Typography variant="body2">Selected address balance</Typography>
            {assetBalance}
            <Typography variant="body2" color="text.secondary">
              Only this address funds the transfer and wallet-paid fees.
              Pali may also show change at other addresses.
            </Typography>
          </Box>
        ) : (
          assetBalance
        )
      }
      onChange={change}
      faucetLink={faucetLink}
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
