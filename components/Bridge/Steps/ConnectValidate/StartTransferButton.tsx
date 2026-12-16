import { MIN_AMOUNT, MIN_GAS_AMOUNT } from "@constants";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import { ITransfer } from "@contexts/Transfer/types";
import { CheckCircleOutline } from "@mui/icons-material";
import { Box, Button, Typography } from "@mui/material";
import { isAddress as isValidEthereumAddress } from "ethers/address";
import { isP2mrPaymentAddress, matchesPaymentCommitment, isValidSyscoinAddress, isValidUtxoAccount } from "utils/utxo-account";
import { useFormContext } from "react-hook-form";
import {
  useNevmBalanceBaseUnits,
  useUtxoBalanceBaseUnits,
} from "utils/balance-hooks";
import { useFeatureFlags } from "../../hooks/useFeatureFlags";
import { canOfferSysxSponsorship, getSelectedSourceAsset } from "../../connect-validate-draft";
import { useConstants } from "@contexts/useConstants";
import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { isPaliV2UtxoMode } from "@contexts/PaliWallet/network-query-policy";
import { resolveSyscoinIsTestnet } from "utils/network-config";
import {
  getTransferableSyscoinBaseUnits,
  toSyscoinBaseUnits,
} from "utils/syscoin-amount";

const ErrorMessage = ({ message }: { message: string }) => (
  <Box sx={{ display: "flex", mb: 2 }}>
    <Typography variant="body1" color="error">
      {message}
    </Typography>
  </Box>
);

export const ConnectValidateStartTransferButton: React.FC<{
  transfer: ITransfer;
  isSaving: boolean;
}> = ({ isSaving, transfer }) => {
  const { constants } = useConstants();
  const { isExpectedChain } = useNEVM();
  const wallet = usePaliWalletV2();
  const { version, isEVMInjected, isBitcoinBased } = wallet;
  const {
    watch,
    formState: { errors, isValid },
  } = useFormContext();
  const { isEnabled, canSponsorProof } = useFeatureFlags();
  const utxoAddress = watch("utxoAddress");
  const nevmAddress = watch("nevmAddress");
  const utxoXpub = watch("utxoXpub");
  const utxoAssetType = watch("utxoAssetType");
  const sourceAsset = getSelectedSourceAsset(transfer.type, utxoAssetType);
  const useSysx = sourceAsset === "sysx";
  const amount = watch("amount");
  const utxoBalance = useUtxoBalanceBaseUnits(utxoXpub);
  const sysxBalance = useUtxoBalanceBaseUnits(utxoXpub, {
    address: utxoAddress,
    assetGuid: SYSX_ASSET_GUID,
  });
  const nevmBalance = useNevmBalanceBaseUnits(nevmAddress);
  const minimumAmountBaseUnits = BigInt(
    toSyscoinBaseUnits(MIN_AMOUNT.toString())
  );
  const minimumGasBaseUnits = BigInt(
    toSyscoinBaseUnits(MIN_GAS_AMOUNT.toString())
  );
  let amountBaseUnits: bigint | undefined;
  try {
    amountBaseUnits = BigInt(toSyscoinBaseUnits(amount));
  } catch {
    amountBaseUnits = undefined;
  }

  const goesToNevm = transfer.type === "sys-to-nevm";
  const proofSponsored = goesToNevm && canSponsorProof(amount);
  const isTestnet = resolveSyscoinIsTestnet(constants);
  const sysxReady = sysxBalance.isFetched && !sysxBalance.isError &&
    BigInt(sysxBalance.data ?? "0") > BigInt(0);
  const utxoSponsorshipAvailable =
    isEnabled("foundationFundingAvailable") &&
    (transfer.type === "nevm-to-sys" ||
      (useSysx && sysxReady && canOfferSysxSponsorship(wallet, isTestnet, utxoAddress, utxoXpub)));

  const needsNevmGas = !proofSponsored && Boolean(nevmAddress);
  const hasNevmBalance = nevmBalance.data !== undefined;
  const isNevmNotEnoughGas =
    needsNevmGas &&
    nevmBalance.data !== undefined &&
    BigInt(
      getTransferableSyscoinBaseUnits({
        balanceBaseUnits: nevmBalance.data,
        balanceDecimals: 18,
        reserveBaseUnits: "0",
      })
    ) < minimumGasBaseUnits;

  const missingFeeBalance = goesToNevm && !utxoSponsorshipAvailable && utxoBalance.isFetched &&
    (utxoBalance.isError || utxoBalance.data === undefined);
  const isUtxoNotEnoughGas =
    !utxoSponsorshipAvailable &&
    Boolean(utxoXpub) &&
    utxoBalance.isFetched &&
    utxoBalance.data !== undefined &&
    BigInt(utxoBalance.data) < minimumGasBaseUnits;

  const isSysxNotEnoughBalance =
    useSysx &&
    transfer.type === "sys-to-nevm" &&
    sysxBalance.data !== undefined &&
    (BigInt(sysxBalance.data) < minimumAmountBaseUnits ||
      (amountBaseUnits !== undefined &&
        BigInt(sysxBalance.data) < amountBaseUnits));
  const canSwitchToNevm = isPaliV2UtxoMode(version, isEVMInjected, isBitcoinBased);
  const isNevmWrongNetwork = Boolean(nevmAddress) && !isExpectedChain && !canSwitchToNevm;

  const isUtxoValid =
    (goesToNevm || !isP2mrPaymentAddress(utxoAddress) || matchesPaymentCommitment(utxoAddress, watch("paymentCommitment"))) &&
    isValidSyscoinAddress(utxoAddress, isTestnet) &&
    isValidUtxoAccount(utxoXpub, isTestnet, utxoAddress) &&
    !missingFeeBalance && !isUtxoNotEnoughGas &&
    !isSysxNotEnoughBalance &&
    sourceAsset !== undefined;

  const isNevmValid =
    isValidEthereumAddress(nevmAddress) &&
    !isNevmWrongNetwork &&
    !isNevmNotEnoughGas;
  const isAmountValid = errors.amount === undefined;
  const balanceFetched = utxoBalance.isFetched && nevmBalance.isFetched && (!useSysx || sysxReady);
  const isReady =
    isUtxoValid && isNevmValid && isAmountValid && balanceFetched &&
    (!needsNevmGas || hasNevmBalance) && isValid;
  return (
    <>
      {!goesToNevm && utxoSponsorshipAvailable && (
        <Typography variant="body2" sx={{ mb: 2 }}>
          Even with a sponsored mint, the recipient must sign the final SYSX to SYS conversion
          in Pali. Keep native SYS at the receiving address for that fee unless a separate sponsor covers it.
        </Typography>
      )}
      {isReady && (
        <Box sx={{ display: "flex", mb: 2 }}>
          <Typography variant="body1">
            Approve the transfer details in your NEVM wallet to get started.
          </Typography>
          <CheckCircleOutline color="success" />
        </Box>
      )}
      {missingFeeBalance ? (
        <ErrorMessage message="Unable to check the SYS fee balance." />
      ) : isUtxoNotEnoughGas && (
        <ErrorMessage message="UTXO: Insufficient SYS for transaction fees" />
      )}
      {isSysxNotEnoughBalance && (
        <ErrorMessage message="UTXO: Insufficient SYSX" />
      )}
      {isNevmNotEnoughGas && (
        <ErrorMessage
          message={goesToNevm
            ? "Add SYS to your NEVM wallet to pay for proof submission at this amount."
            : "NEVM: Insufficient SYS for gas"}
        />
      )}
      {needsNevmGas && nevmBalance.isFetched && !hasNevmBalance && (
        <ErrorMessage message="Unable to check the NEVM gas balance." />
      )}
      {goesToNevm && amountBaseUnits !== undefined && !proofSponsored &&
        hasNevmBalance && !isNevmNotEnoughGas && (
          <Typography variant="body2" sx={{ mb: 2 }}>
            Your NEVM wallet will pay the proof submission fee.
          </Typography>
        )}
      {isNevmWrongNetwork && (
        <ErrorMessage message="NEVM: Switch the wallet to the configured network" />
      )}
      <Button
        sx={{ display: "block" }}
        variant="contained"
        color="primary"
        disabled={!isReady || isSaving}
        type="submit"
      >
        Start Transfer
      </Button>
    </>
  );
};
