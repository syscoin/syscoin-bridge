import { useConstants } from "@contexts/useConstants";
import {
  createContext,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useState,
} from "react";
import reducer from "./store/reducer";
import {
  COMMON_STATUS,
  ETH_TO_SYS_TRANSFER_STATUS,
  ITransfer,
  SYS_TO_ETH_TRANSFER_STATUS,
  TransferStatus,
  TransferType,
} from "./types";

import { useConnectedWallet } from "../ConnectedWallet/useConnectedWallet";
import {
  addLog,
  initialize,
  setNevmAddress,
  setStatus,
  setUtxoAddress,
  setUtxoXpub,
  setVersion,
} from "./store/actions";
import runWithSysToNevmStateMachine from "./functions/sysToNevm";
import runWithNevmToSysStateMachine from "./functions/nevmToSys";
import { buildApiUrl } from "utils/api-base-url";
import { TransferStep, nevmToSysSteps, sysToNevmSteps } from "./Steps";
import { captureException } from "@sentry/nextjs";
import { useRelayContract } from "components/Bridge/hooks/useRelayContract";
import { useErc20ManagerContract } from "components/Bridge/hooks/useErc20ManagerContract";
import { verifyTransferSigningIntent } from "components/Bridge/transfer-signing-intent";

interface ITransferContext {
  transfer: ITransfer;
  error?: any;
  steps: TransferStep[];
  startTransfer: (amount: number) => void;
  setTransferType: (type: TransferType) => void;
  retry: () => void;
  revertToPreviousStatus: () => void;
  proceedNextStep: () => void;
  setUtxo: (payload: { xpub: string; address: string }) => void;
  setNevm: (payload: { address: string }) => void;
}

export const TransferContext = createContext({} as ITransferContext);

type TransferProviderProps = {
  id: string;
  includeSwitchStep?: boolean;
  children: React.ReactNode;
};

const TransferProvider: React.FC<TransferProviderProps> = ({
  id,
  includeSwitchStep,
  children,
}) => {
  const {
    sendUtxoTransaction,
    confirmTransaction,
    syscoinInstance,
    web3,
    nevm,
    utxo,
  } = useConnectedWallet();

  const relayContract = useRelayContract();

  const [createdAt] = useState(() => Date.now());
  const baseTransfer: Partial<ITransfer> = useMemo(() => {
    return {
      amount: "0",
      id,
      type: "sys-to-nevm",
      status: COMMON_STATUS.INITIALIZE,
      logs: [],
      createdAt,
      version: "v1",
    };
  }, [id, createdAt]);

  const [transfer, dispatch] = useReducer<typeof reducer>(reducer, {
    ...baseTransfer,
    id,
  } as ITransfer);

  const [initialized, setIsInitialized] = useState(false);
  const [previousStatus, setPreviousStatus] = useState<TransferStatus>();
  const [error, setError] = useState<unknown>();

  const steps = useMemo(() => {
    let conditionalSteps: TransferStep[] = [];

    if (transfer.type === "sys-to-nevm") {
      conditionalSteps = [...sysToNevmSteps];
    } else if (transfer.type === "nevm-to-sys") {
      conditionalSteps = [...nevmToSysSteps];
    }

    if (includeSwitchStep) {
      const transferType = transfer.type;
      const switchStep: TransferStep = {
        id: "switch",
        label:
          transferType === "sys-to-nevm"
            ? "Switch to NEVM"
            : "Switch to SYSCOIN",
      };

      const targetStepId =
        transferType === "sys-to-nevm" ? "submit-proofs" : "mint-sysx";
      const targetStepIndex = conditionalSteps.findIndex(
        (step) => step.id === targetStepId
      );

      conditionalSteps.splice(targetStepIndex, 0, switchStep);
    }

    return conditionalSteps;
  }, [transfer.type, includeSwitchStep]);

  const startTransfer = (amount: number) => {
    if (
      (!transfer.utxoAddress || !transfer.nevmAddress) &&
      !includeSwitchStep
    ) {
      console.log("Some accounts are not connected", {
        nevm: transfer.nevmAddress,
        utxo: transfer.utxoAddress,
      });
      return;
    }
    updateAmount(`${amount}`);
    dispatch(setVersion(utxo.type === nevm.type ? "v2" : "v1"));
    dispatch(setStatus(COMMON_STATUS.INITIALIZE));
    dispatch(
      addLog(
        COMMON_STATUS.INITIALIZE,
        "Starting Sys to NEVM transfer",
        transfer
      )
    );
    if (transfer.type === "sys-to-nevm") {
      dispatch(setStatus(SYS_TO_ETH_TRANSFER_STATUS.BURN_SYS));
    } else if (transfer.type === "nevm-to-sys") {
      dispatch(setStatus(ETH_TO_SYS_TRANSFER_STATUS.FREEZE_BURN_SYS));
    }
  };

  const updateAmount = (amount: string) => {
    dispatch({
      type: "set-amount",
      payload: amount,
    });
  };

  const setTransferType = (type: TransferType) => {
    dispatch({
      type: "set-type",
      payload: type,
    });
  };

  const setUtxo = (payload: { xpub: string; address: string }) => {
    if (transfer.status !== "initialize") {
      return;
    }
    const { address, xpub } = payload;
    dispatch(setUtxoXpub(xpub));
    dispatch(setUtxoAddress(address));
  };

  const setNevm = (payload: { address: string }) => {
    if (transfer.status !== "initialize") {
      return;
    }
    const { address } = payload;
    dispatch(setNevmAddress(address));
  };

  const proceedNextStep = useCallback(() => {
    if (transfer.status === "completed") {
      return;
    }
    const currentStepIndex = steps.findIndex(
      (step) => step.id === transfer.status
    );
    const nextStep = steps[currentStepIndex + 1];
    if (nextStep) {
      dispatch(setStatus(nextStep.id));
    } else if (transfer.status === "finalizing") {
      dispatch(setStatus(COMMON_STATUS.COMPLETED));
    }
  }, [steps, transfer.status, dispatch]);

  const erc20ManagerContract = useErc20ManagerContract();

  const { constants } = useConstants();
  const runSideEffects = useCallback(() => {
    if (!constants || constants.frameDepositsOnly) {
      setError(new Error("Legacy transfers cannot submit actions in this bridge mode."));
      return;
    }
    let sideEffectPromise =
      transfer.type === "sys-to-nevm"
        ? runWithSysToNevmStateMachine({
            transfer,
            syscoinInstance,
            web3,
            dispatch,
            sendUtxoTransaction: async (transaction, fundingAccount) => {
              await verifyTransferSigningIntent(transfer);
              return sendUtxoTransaction(transaction, fundingAccount);
            },
            relayContract,
            confirmTransaction,
          })
        : runWithNevmToSysStateMachine(
            transfer,
            web3,
            syscoinInstance,
            sendUtxoTransaction,
            dispatch,
            confirmTransaction,
            erc20ManagerContract
          );
    sideEffectPromise
      .then(() => {
        if (transfer.status === "switch") {
          return;
        }
        proceedNextStep();
      })
      .catch((err) => {
        captureException(err);
        setError(err);
      });
  }, [
    constants,
    transfer,
    syscoinInstance,
    web3,
    sendUtxoTransaction,
    relayContract,
    confirmTransaction,
    proceedNextStep,
    erc20ManagerContract,
  ]);

  const revertToPreviousStatus = () => {
    if (transfer.logs.length === 0) {
      return;
    }
    const sortedLogs = [...transfer.logs].sort((a, b) => a.date - b.date);

    for (let i = sortedLogs.length - 1; i >= 0; i--) {
      const log = sortedLogs[i];
      if (log.payload.previousStatus !== "error") {
        if (log.payload.previousStatus) {
          dispatch(setStatus(log.payload.previousStatus));
          break;
        }
      }
    }
  };

  useEffect(() => {
    if (
      !constants || ["initialize", "completed", "error"].includes(transfer.status) ||
      previousStatus === transfer.status
    ) {
      return;
    }
    setError(undefined);
    runSideEffects();
    setPreviousStatus(transfer.status);
  }, [constants, initialized, previousStatus, runSideEffects, transfer.status]);

  useEffect(() => {
    if (!transfer.id || transfer.status === "initialize") {
      return;
    }
    localStorage.setItem(`transfer-${transfer.id}`, JSON.stringify(transfer));
    fetch(buildApiUrl(`/api/transfer/${transfer.id}`), {
      body: JSON.stringify(transfer),
      method: "PATCH",
      headers: {
        "content-type": "application/json",
      },
    }).catch((e) => {
      console.error("Saved in DB Error", e);
    });
  }, [transfer, transfer.status, initialized]);

  useEffect(() => {
    if (initialized) {
      return;
    }
    setIsInitialized(true);
    const loadDefault = () => {
      const item = localStorage.getItem(`transfer-${id}`);
      const defaultState = {
        ...baseTransfer,
        id,
      } as ITransfer;
      dispatch(initialize(item ? JSON.parse(item) : defaultState));
    };
    fetch(buildApiUrl(`/api/transfer/${id}`))
      .then((transfer) => {
        return transfer.status === 200 ? transfer.json() : undefined;
      })
      .then((state) => {
        if (state) {
          dispatch(initialize(state));
        } else {
          loadDefault();
        }
      })
      .catch(() => loadDefault());
  }, [id, baseTransfer, initialized]);

  useEffect(() => {
    setIsInitialized(false);
  }, [id, setIsInitialized]);

  return (
    <TransferContext.Provider
      value={{
        transfer,
        startTransfer,
        setTransferType,
        retry: () => {
          runSideEffects();
          setError(undefined);
        },
        error,
        revertToPreviousStatus,
        steps,
        proceedNextStep,
        setNevm,
        setUtxo,
      }}
    >
      {children}
    </TransferContext.Provider>
  );
};

export default TransferProvider;
