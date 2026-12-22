import { useReturnDepositsOpen } from "../hooks/useReturnDepositsOpen";
import { useConstants } from "@contexts/useConstants";
import NEVMConnect from "components/Bridge/WalletSwitch/NEVMConnect";
import UTXOConnect, {
  AssetType,
} from "components/Bridge/WalletSwitch/UTXOConnect";
import { useRouter } from "next/router";
import {
  FormProvider,
  SubmitHandler,
  useForm,
  useFormContext,
} from "react-hook-form";
import {
  useNevmBalanceBaseUnits,
  useUtxoBalanceBaseUnits,
} from "utils/balance-hooks";
import {
  getTransferableSyscoinBaseUnits,
  toSyscoinBaseUnits,
} from "utils/syscoin-amount";

import { MIN_AMOUNT, MIN_GAS_AMOUNT } from "@constants";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { SYSX_ASSET_GUID } from "@contexts/Transfer/constants";
import {
  ITransfer,
  SYS_TO_ETH_TRANSFER_STATUS,
  TransferStatus,
} from "@contexts/Transfer/types";
import { Box, Button, Stack, TextField, Typography } from "@mui/material";

import { useTransfer } from "../context/TransferContext";
import { getSelectedSourceAsset, hasVerifiedZeroSysx, type ConnectValidateDraft } from "../connect-validate-draft";
import BridgeLoading from "../Loading";
import { ConnectValidateAgreeToTermsCheckbox } from "./ConnectValidate/AgreeToTermsCheckbox";
import { ConnectValidateAmountField } from "./ConnectValidate/AmountField";
import { ConnectValidateStartTransferButton } from "./ConnectValidate/StartTransferButton";
import { matchesPaymentCommitment, isP2mrPaymentAddress } from "utils/utxo-account";
import { resolveSyscoinIsTestnet } from "utils/network-config";
import { useCallback, useEffect, useState } from "react";

const UTXOWrapped: React.FC<{
  transfer: ITransfer;
  external: boolean;
  setExternal: (open: boolean) => void;
}> = ({ transfer, external, setExternal }) => {
  const { setValue, watch } = useFormContext();

  const utxoAssetType = watch("utxoAssetType");

  const setSelectedAsset = useCallback(
    (asset: AssetType) => setValue("utxoAssetType", asset),
    [setValue]
  );

  const setUtxo = useCallback(
    ({ address, xpub, paymentCommitment }: { address: string; xpub: string; paymentCommitment?: string }) => {
      setValue("paymentCommitment", transfer.type === "nevm-to-sys" ? paymentCommitment : undefined);
      setValue("utxoAddress", address);
      setValue("utxoXpub", xpub);
    },
    [setValue, transfer.type]
  );

  const { constants } = useConstants();
  const [recipient, setRecipient] = useState("");
  const [commitment, setCommitment] = useState("");
  const isTestnet = resolveSyscoinIsTestnet(constants);
  const validRecipient = isP2mrPaymentAddress(recipient, isTestnet);
  const validCommitment = validRecipient && matchesPaymentCommitment(recipient, commitment);

  if (external) {
    return (
      <Stack spacing={1}>
        <TextField label="Recipient’s Syscoin payment address" value={recipient}
          onChange={event => setRecipient(event.target.value.trim())} />
        <TextField label="Recipient’s public payment commitment" value={commitment}
          onChange={event => setCommitment(event.target.value.trim())}
          error={Boolean(commitment && !validCommitment)}
          helperText={commitment && !validCommitment ? "The commitment must derive this payment address on the selected network." : undefined} />
        <Button disabled={!validCommitment} onClick={() => {
          setUtxo({ address: recipient, xpub: recipient, paymentCommitment: commitment });
          setSelectedAsset("sys");
          setExternal(false);
        }}>Use recipient</Button>
        <Button onClick={() => setExternal(false)}>Cancel</Button>
      </Stack>
    );
  }
  return (
    <>
      <UTXOConnect isTestnet={isTestnet} transfer={transfer} setUtxo={setUtxo} selectedAsset={utxoAssetType}
        setSelectedAsset={setSelectedAsset} />
      {transfer.type === "nevm-to-sys" && (
        <Button onClick={() => {
          setRecipient("");
          setCommitment("");
          setExternal(true);
        }}>Enter a recipient payment address</Button>
      )}
    </>
  );
};

const NEVMWrapped: React.FC<{ transfer: ITransfer }> = ({ transfer }) => {
  const { setValue } = useFormContext();
  
  const setNevm = useCallback(({ address }: { address: string }) => {
    setValue("nevmAddress", address);
  }, [setValue]);
  
  return (
    <NEVMConnect
      transfer={transfer}
      setNevm={setNevm}
    />
  );
};

type ConnectValidateFormData = {
  amount: string;
  nevmAddress: string;
  utxoAddress: string;
  utxoXpub: string;
  paymentCommitment?: string;
  agreedToTerms: boolean;
  utxoAssetType?: "sys" | "sysx";
};

type BridgeConnectValidateStepProps = {
  successStatus: TransferStatus;
  onDraftChange?: (draft: ConnectValidateDraft) => void;
};

const parseTransferAmount = (amount: string) => {
  try {
    toSyscoinBaseUnits(amount);
    return amount;
  } catch {
    return "0.1";
  }
};

const hasDraftFormValues = (
  amount: string,
  utxoAssetType?: "sys" | "sysx"
) => {
  try {
    toSyscoinBaseUnits(amount);
    return true;
  } catch {
    return Boolean(utxoAssetType);
  }
};

const BridgeConnectValidateStep: React.FC<
  BridgeConnectValidateStepProps
> = ({ successStatus, onDraftChange }) => {
  const { replace } = useRouter();
  const { transfer, isSaving, saveTransfer } = useTransfer();
  const { isLoading } = usePaliWalletV2();
  const [editingRecipient, setEditingRecipient] = useState(false);
  useEffect(() => setEditingRecipient(false), [transfer.id, transfer.type]);
  const { constants } = useConstants();
  const form = useForm<ConnectValidateFormData>({
    mode: "all",
    values: {
      amount: parseTransferAmount(transfer.amount),
      nevmAddress: transfer.nevmAddress || "",
      utxoAddress: transfer.utxoAddress || "",
      utxoXpub: transfer.utxoXpub || "",
      paymentCommitment: transfer.paymentCommitment,
      agreedToTerms: false,
      utxoAssetType: transfer.utxoAssetType,
    },
  });

  const { handleSubmit, watch, reset, setValue, trigger } = form;

  const amount = watch("amount");
  const utxoAddress = watch("utxoAddress");
  const utxoXpub = watch("utxoXpub");
  const paymentCommitment = watch("paymentCommitment");
  const utxoAssetType = watch("utxoAssetType");

  const nevmAddress = watch("nevmAddress");

  useEffect(() => {
    let draftAmount: string | undefined;
    try {
      toSyscoinBaseUnits(amount);
      draftAmount = amount;
    } catch {
      draftAmount = undefined;
    }

    onDraftChange?.({
      amount: draftAmount,
      nevmAddress,
      utxoAddress,
      utxoXpub,
      paymentCommitment,
      utxoAssetType,
    });
  }, [
    amount,
    nevmAddress,
    onDraftChange,
    utxoAddress,
    utxoAssetType,
    utxoXpub,
    paymentCommitment,
  ]);

  // Reset form when transfer ID changes (e.g., starting a new transfer)
  useEffect(() => {
    if (
      transfer.status === "initialize" &&
      !transfer.nevmAddress &&
      !transfer.utxoAddress &&
      !hasDraftFormValues(transfer.amount, transfer.utxoAssetType)
    ) {
      reset({
        amount: "0.1",
        nevmAddress: "",
        utxoAddress: "",
        utxoXpub: "",
        agreedToTerms: false,
        utxoAssetType: undefined,
      });
    }
  }, [
    reset,
    transfer.amount,
    transfer.id,
    transfer.nevmAddress,
    transfer.status,
    transfer.utxoAddress,
    transfer.utxoAssetType,
  ]);

  const utxoBalance = useUtxoBalanceBaseUnits(utxoXpub);
  const sysxBalance = useUtxoBalanceBaseUnits(utxoXpub, {
    address: utxoAddress,
    assetGuid: SYSX_ASSET_GUID,
  });
  const nevmBalance = useNevmBalanceBaseUnits(nevmAddress);

  const fromUtxo = transfer.type === "sys-to-nevm";
  const depositsOpen = useReturnDepositsOpen(!fromUtxo);
  const sourceAsset = getSelectedSourceAsset(transfer.type, utxoAssetType);
  const useSysx = sourceAsset === "sysx";

  const selectedBalance = useSysx ? sysxBalance : utxoBalance;
  const maxUtxoBalance = selectedBalance.isError ? undefined : selectedBalance.data;
  const maxBalance =
    fromUtxo ? maxUtxoBalance : nevmBalance.isError ? undefined : nevmBalance.data;
  const maximumBaseUnits = getTransferableSyscoinBaseUnits({
    balanceBaseUnits: maxBalance ?? "0",
    balanceDecimals: fromUtxo ? 8 : 18,
    reserveBaseUnits: useSysx ? "0" : toSyscoinBaseUnits(MIN_GAS_AMOUNT.toString()),
  });

  // Default only a new choice after the form has initialized. A refresh
  // must never silently turn a SYSX transfer into a native SYS transfer.
  const onlySys = hasVerifiedZeroSysx(sysxBalance);
  useEffect(() => {
    if (fromUtxo && utxoAddress && !sourceAsset && onlySys) setValue("utxoAssetType", "sys");
  }, [fromUtxo, utxoAddress, sourceAsset, onlySys, setValue]);

  // Changing assets replaces the amount limit without editing the input.
  useEffect(() => {
    if (fromUtxo && sourceAsset && maxBalance !== undefined) void trigger("amount");
  }, [fromUtxo, sourceAsset, maxBalance, trigger]);

  const modifiedTransfer = { ...transfer, amount, utxoAddress, utxoXpub, paymentCommitment, nevmAddress };

  const onSubmit: SubmitHandler<ConnectValidateFormData> = (data) => {
    if (editingRecipient) return;
    const { amount, ...rest } = data;
    const modifiedTransfer: ITransfer = {
      ...transfer,
      amount,
      ...rest,
      utxoAssetType: sourceAsset,
      useSysx,
      status: useSysx ? SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX : successStatus,
    };
    saveTransfer(modifiedTransfer, {
      onSuccess: (transfer) => {
        replace(`/bridge/${transfer.id}`);
      },
    });
  };

  if (!fromUtxo && !depositsOpen) {
    return <Typography>New NEVM deposits are unavailable until the Frame bridge is active.
      To recover a submitted deposit, open the original transfer and verify its transaction hash.</Typography>;
  }

  if (isLoading) {
    return <BridgeLoading />;
  }

  return (
    <FormProvider {...form}>
      <form onSubmit={handleSubmit(onSubmit)}>
        <Box sx={{ mb: 2 }}>
          <Typography variant="body1" sx={{ mb: 1 }}>
            <strong>From</strong> Syscoin{" "}
            {transfer.type === "sys-to-nevm" ? "UTXO" : "NEVM"}:
          </Typography>
          {transfer.type === "sys-to-nevm" ? (
            <UTXOWrapped transfer={modifiedTransfer} external={false} setExternal={setEditingRecipient} />
          ) : (
            <NEVMWrapped transfer={modifiedTransfer} />
          )}
        </Box>
        <Box sx={{ mt: 2, mb: 2 }}>
          <Typography variant="body1" sx={{ mb: 1 }}>
            <strong>To</strong> Syscoin{" "}
            {transfer.type === "nevm-to-sys" ? "UTXO" : "NEVM"}:
          </Typography>
          {transfer.type === "nevm-to-sys" ? (
            <UTXOWrapped transfer={modifiedTransfer} external={editingRecipient} setExternal={setEditingRecipient} />
          ) : (
            <NEVMWrapped transfer={modifiedTransfer} />
          )}
        </Box>
        <ConnectValidateAmountField
          maximumBaseUnits={maximumBaseUnits}
          minAmount={MIN_AMOUNT}
          balanceLoaded={maxBalance !== undefined}
          transfer={modifiedTransfer}
        />
        <ConnectValidateAgreeToTermsCheckbox />
        <ConnectValidateStartTransferButton
          isSaving={isSaving}
          editingRecipient={editingRecipient}
          transfer={modifiedTransfer}
        />
      </form>
    </FormProvider>
  );
};

export default BridgeConnectValidateStep;
