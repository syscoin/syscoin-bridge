import {
  COMMON_STATUS,
  ETH_TO_SYS_TRANSFER_STATUS,
  SYS_TO_ETH_TRANSFER_STATUS,
} from "@contexts/Transfer/types";
import BridgeStepBurnSys from "./Steps/BurnSys";
import BridgeStepBurnSysx from "./Steps/BurnSysx";
import BridgeCompleteNevmToSys from "./Steps/CompleteNevmToSys";
import BridgeCompleteSysToNevm from "./Steps/CompleteSysToNevm";
import BridgeConfirmNEVMTransaction from "./Steps/ConfirmNEVMTransaction";
import BridgeStepConfirmUTXOTransaction from "./Steps/ConfirmUTXOTransaction";
import BridgeConnectValidateStep from "./Steps/ConnectValidate";
import BridgeStepFreezeAndBurnSys from "./Steps/FreezeAndBurnSys";
import BridgeStepGenerateProofs from "./Steps/GenerateProofs";
import BridgeStepMintSysx from "./Steps/MintSysx";
import BridgeStepSubmitProofs from "./Steps/SubmitProofs";
import RecoverFreezeBurn from "./Steps/RecoverFreezeBurn";
import ReceivedNevmPayout from "./Steps/ReceivedNevmPayout";
import { isObservedPayoutFinalizing, passivelyCheckingPayout } from "utils/transfer-progress";
import { TRANSFER_HISTORY_ONLY_MESSAGE, TRANSFER_VIEW_ONLY_MESSAGE } from "utils/transfer-access";
import { Alert } from "@mui/material";
import { useTransfer } from "./context/TransferContext";
import type { ConnectValidateDraft } from "./connect-validate-draft";

type BridgeStepSwitchProps = {
  onConnectValidateDraftChange?: (draft: ConnectValidateDraft) => void;
};

const BridgeStepSwitch: React.FC<BridgeStepSwitchProps> = ({
  onConnectValidateDraftChange,
}) => {
  const { transfer, watchingPayout } = useTransfer();
  if (transfer.payoutTransactionHash && isObservedPayoutFinalizing(transfer)) {
    return <ReceivedNevmPayout transactionHash={transfer.payoutTransactionHash} />;
  }
  if (passivelyCheckingPayout(transfer, watchingPayout)) {
    return <Alert severity="info">Checking NEVM for the payout.</Alert>;
  }
  if (transfer.utxoFinalityPending) {
    return <Alert severity="info">Checking Syscoin finality for the return mint and native payout. No wallet action is needed.</Alert>;
  }
  if (transfer.viewOnly && transfer.status !== COMMON_STATUS.COMPLETED) {
    return <Alert severity="info">{transfer.previousDeployment ? TRANSFER_HISTORY_ONLY_MESSAGE : TRANSFER_VIEW_ONLY_MESSAGE}</Alert>;
  }
  if (transfer.type === "nevm-to-sys") {
    if (transfer.status === COMMON_STATUS.ERROR) {
      return transfer.freezeRecoveryAllowed === true
        ? <RecoverFreezeBurn transferId={transfer.id} />
        : <Alert severity="warning">This transfer cannot continue automatically. Please contact support.</Alert>;
    }
    if (transfer.status === COMMON_STATUS.INITIALIZE) {
      return (
        <BridgeConnectValidateStep
          successStatus={ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS}
          onDraftChange={onConnectValidateDraftChange}
        />
      );
    } else if (transfer.status === ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS) {
      return (
        <BridgeStepFreezeAndBurnSys
          successStatus={ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS}
        />
      );
    } else if (
      transfer.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_FREEZE_BURN_SYS
    ) {
      return (
        <BridgeConfirmNEVMTransaction
          invalidStateMessage="Freeze-and-burn transaction data is missing."
          loadingMessage="Waiting for the freeze-and-burn transaction to confirm..."
          sourceStatus={ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS}
          successStatus={ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX}
        />
      );
    } else if (transfer.status === ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX) {
      return (
        <BridgeStepMintSysx
          successStatus={ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_MINT_SYSX}
        />
      );
    } else if (
      transfer.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_MINT_SYSX
    ) {
      return (
        <BridgeStepConfirmUTXOTransaction
          invalidStateMessage="SYSX mint transaction data is missing."
          loadingMessage="Waiting for the SYSX mint transaction..."
          sourceStatus={ETH_TO_SYS_TRANSFER_STATUS.MINT_SYSX}
          successStatus={ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX}
        />
      );
    } else if (transfer.status === ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX) {
      return (
        <BridgeStepBurnSysx
          key={transfer.id}
          successStatus={ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX}
        />
      );
    } else if (
      transfer.status === ETH_TO_SYS_TRANSFER_STATUS.CONFIRM_BURN_SYSX ||
      transfer.status === COMMON_STATUS.FINALIZING
    ) {
      return (
        <BridgeStepConfirmUTXOTransaction
          invalidStateMessage="SYSX burn transaction data is missing."
          loadingMessage="Waiting for the SYSX burn transaction to confirm..."
          sourceStatus={ETH_TO_SYS_TRANSFER_STATUS.BURN_SYSX}
          successStatus={COMMON_STATUS.COMPLETED}
        />
      );
    } else if (transfer.status === COMMON_STATUS.COMPLETED) {
      return <BridgeCompleteNevmToSys transfer={transfer} />;
    }
  }

  if (transfer.status === COMMON_STATUS.INITIALIZE) {
    return (
      <BridgeConnectValidateStep
        successStatus={SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS}
        onDraftChange={onConnectValidateDraftChange}
      />
    );
  } else if (transfer.status === SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS) {
    return (
      <BridgeStepBurnSys
        key={transfer.id}
        onDraftChange={onConnectValidateDraftChange}
        successStatus={SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYS}
      />
    );
  } else if (transfer.status === SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYS) {
    return (
      <BridgeStepConfirmUTXOTransaction
        invalidStateMessage="SYS burn transaction data is missing."
        loadingMessage="Waiting for the SYS burn transaction..."
        sourceStatus={SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS}
        successStatus={SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX}
        confirmations={0}
      />
    );
  } else if (transfer.status === SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX) {
    return (
      <BridgeStepBurnSysx
        key={transfer.id}
        successStatus={SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX}
      />
    );
  } else if (transfer.status === SYS_TO_ETH_TRANSFER_STATUS.CONFIRM_BURN_SYSX) {
    return (
      <BridgeStepConfirmUTXOTransaction
        invalidStateMessage="SYSX burn transaction data is missing."
        loadingMessage="Waiting for the SYSX burn transaction to confirm..."
        sourceStatus={SYS_TO_ETH_TRANSFER_STATUS.BURN_SYSX}
        successStatus={SYS_TO_ETH_TRANSFER_STATUS.GENERATE_PROOFS}
      />
    );
  } else if (transfer.status === SYS_TO_ETH_TRANSFER_STATUS.GENERATE_PROOFS) {
    return (
      <BridgeStepGenerateProofs
        successStatus={SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS}
      />
    );
  } else if (transfer.status === SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS) {
    return (
      <BridgeStepSubmitProofs successStatus={COMMON_STATUS.FINALIZING} />
    );
  } else if (transfer.status == COMMON_STATUS.FINALIZING) {
    return (
      <BridgeConfirmNEVMTransaction
        invalidStateMessage="Proof-submission transaction data is missing."
        loadingMessage="Waiting for the proof-submission transaction to confirm..."
        sourceStatus={SYS_TO_ETH_TRANSFER_STATUS.SUBMIT_PROOFS}
        successStatus={COMMON_STATUS.COMPLETED}
      />
    );
  } else if (transfer.status === "completed") {
    return <BridgeCompleteSysToNevm transfer={transfer} />;
  }

  if (transfer.type === "sys-to-nevm" &&
      (transfer.status === COMMON_STATUS.ERROR || transfer.status === "switch")) {
    return (
      <Alert severity="warning">
        This transfer needs a manual review. Contact support with transfer ID {transfer.id}.
        Do not repeat the burn.
      </Alert>
    );
  }
  return null;
};

export default BridgeStepSwitch;
