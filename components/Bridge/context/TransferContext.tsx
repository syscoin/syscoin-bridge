import { getFramePins } from "utils/frame-mode";
import { useConstants } from "@contexts/useConstants";
import {
  isWatchingPayout, ObservedPayoutWatch, observedPayoutPollInterval, passivelyCheckingPayout,
  routeSteps, stepForStatus,
} from "utils/transfer-progress";
import { TransferAccessError } from "utils/transfer-access";
import { COMMON_STATUS, ITransfer } from "@contexts/Transfer/types";
import { useNEVM } from "@contexts/ConnectedWallet/NEVMProvider";
import { isPaliV2UtxoMode } from "@contexts/PaliWallet/network-query-policy";
import { usePaliWalletV2 } from "@contexts/PaliWallet/usePaliWallet";
import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Alert, Button } from "@mui/material";
import { UseMutateFunction, useMutation, useQuery, useQueryClient } from "react-query";
import isTransfer from "utils/isTransfer";
import {
  buildTransferPath,
  outboundBurnId,
  patchTransferProgress,
  readTransferDetail,
  TransferReadError,
} from "utils/transfer-detail";
import {
  getOrCreateTransferWriteToken,
  getTransferWriteToken,
} from "utils/transfer-write-token";
import { acknowledgeFreezeBurn } from "../pending-freeze-burn";
import { PendingBurnRecovery } from "../Steps/WalletBurnRecovery";
import {
  clearPendingNativeConversion, nativeConversionState, pendingConversionId, subscribeNativeConversion, sysxSubmissionId,
} from "../pending-native-conversion";
import {
  requestTransferCreationAuthorization,
  TransferCreationAuthorization,
} from "../transfer-creation-authorization";

export interface ITransferContext {
  transfer: ITransfer;
  saveTransfer: UseMutateFunction<ITransfer, unknown, ITransfer, unknown>;
  isSaving: boolean;
  watchingPayout: boolean;
}

export const TransferContext = createContext<ITransferContext>(
  {} as ITransferContext
);

export const useTransfer = () => useContext(TransferContext);

type TransferContextProviderProps = {
  children: React.ReactNode;
  transfer: ITransfer;
};

type PendingCreation = {
  payload: string;
  writeToken: string;
  request: Promise<TransferCreationAuthorization>;
};

export const TransferContextProvider: React.FC<
  TransferContextProviderProps
> = ({ children, transfer: initialData }) => {
  const [isRetryingSave, setIsRetryingSave] = useState(false);
  const creation = useRef<PendingCreation>();
  const trackedBurn = useRef<{ id: string; tx: string } | null>(null);
  const payoutWatch = useRef<ObservedPayoutWatch>({ ids: new Set() });
  const { constants } = useConstants();
  const { expectedChainId, frameWallet, frameMobile } = useNEVM();
  const { version, isEVMInjected, isBitcoinBased, switchTo, assertMobilePolicy } = usePaliWalletV2();
  const queryClient = useQueryClient();
  const {
    data: transfer,
    error: transferError,
    isFetching: loadingTransfer,
    refetch: refetchTransfer,
  } = useQuery(
    ["transfer", initialData.id],
    {
      queryFn: context =>
        readTransferDetail(initialData.id, getTransferWriteToken(initialData.id), context?.signal),
      initialData,
      refetchInterval: (detail, query) => observedPayoutPollInterval(payoutWatch.current, query,
        detail && !(query.state.error instanceof TransferReadError && query.state.error.status === 404) ? [detail] : []),
      enabled:
        initialData.status !== "initialize" && initialData.id !== undefined,
      retry: (failureCount, error) =>
        !(error instanceof TransferReadError && error.status === 404) &&
        failureCount < 3,
    }
  );

  useEffect(() => {
    if (!transfer?.logs) return;
    const submitted = transfer.logs.find((log) =>
      log.status === "burn-sys" && typeof log.payload?.data?.tx === "string"
    );
    if (submitted) clearPendingNativeConversion(transfer.id, submitted.payload.data.tx);
    for (const { status, payload } of transfer.logs) {
      const tx = payload?.data?.tx ?? payload?.data?.txid;
      if ((status === "mint-sysx" || status === "burn-sysx") && typeof tx === "string") {
        clearPendingNativeConversion(sysxSubmissionId(transfer.id, status), tx);
      }
    }
    if (transfer.version === "v2" && transfer.type === "nevm-to-sys") {
      const burn = transfer.logs.find(log => log.status === "freeze-burn-sys")?.payload?.data;
      if (burn) acknowledgeFreezeBurn(transfer.id, burn);
    }
  }, [transfer]);

  // A refresh can acknowledge our own PATCH and clear the local ID before
  // its response arrives. A clear alone can also mean another tab corrected it.
  const burnSaveState = (update?: ITransfer, track = false): "pending" | "changed" | ITransfer => {
    if (update?.status !== "confirm-burn-sysx" || update.id !== initialData.id) return "pending";
    const tx = outboundBurnId(update);
    if (!tx) return "pending";
    const { id } = update;
    const current = pendingConversionId(sysxSubmissionId(id, "burn-sysx"))?.toLowerCase();
    if (track && current !== undefined) trackedBurn.current = { id, tx };
    if (current !== undefined && current !== tx) return "changed";

    const detail = queryClient.getQueryData<ITransfer>(["transfer", id]);
    const saved = outboundBurnId(detail);
    if (saved && saved !== tx) return "changed";
    if (detail?.id === id && saved === tx) {
      if (detail.status === update.status) return detail;
      const steps = routeSteps(detail);
      if (steps.indexOf(stepForStatus(detail, detail.status)) > steps.indexOf(update.status)) return detail;
    }
    if (current === undefined && trackedBurn.current?.id === id && trackedBurn.current.tx === tx) return "changed";
    return "pending";
  };

  const {
    mutate: saveTransfer,
    reset: resetSave,
    isLoading: isSaving,
    isError: isSaveError,
    error: saveError,
    variables: unsavedTransfer,
  } = useMutation(
    ["transfer", initialData.id],
    async (updatedTransfer: ITransfer) => {
      const url = buildTransferPath(initialData.id);
      if (updatedTransfer.id !== initialData.id) {
        throw new Error("Transfer details no longer match this page.");
      }
      const creating = initialData.status === COMMON_STATUS.INITIALIZE &&
        (!transfer || transfer.status === COMMON_STATUS.INITIALIZE);
      const writeToken =
        getTransferWriteToken(initialData.id) ??
        (creating
          ? getOrCreateTransferWriteToken(initialData.id)
          : undefined);
      const payload = JSON.stringify(updatedTransfer);
      let authorization: TransferCreationAuthorization | undefined;
      let pendingCreation: PendingCreation | undefined;
      if (creating && writeToken) {
        // A reverse transfer may name an external payout address. Only an
        // outbound transfer has the mobile wallet as its funding authority.
        if (updatedTransfer.type === "sys-to-nevm") {
          await assertMobilePolicy?.(updatedTransfer.utxoAddress, updatedTransfer.utxoXpub);
        }
        if (creation.current?.payload !== payload || creation.current.writeToken !== writeToken) {
          creation.current = {
            payload,
            writeToken,
            request: requestTransferCreationAuthorization({
              transfer: updatedTransfer,
              url,
              writeToken,
              expectedChainId,
              frame: getFramePins(constants),
              getWallet: () => constants?.frameDepositsOnly ? frameWallet : window.ethereum,
              switchToNevm: !frameMobile?.state.connected && isPaliV2UtxoMode(version, isEVMInjected, isBitcoinBased)
                ? () => switchTo("ethereum")
                : undefined,
            }),
          };
        }
        pendingCreation = creation.current;
        try {
          authorization = await pendingCreation.request;
        } catch (error) {
          if (creation.current === pendingCreation) creation.current = undefined;
          throw error;
        }
      }
      const request: RequestInit = {
        method: "PATCH",
        credentials: "same-origin",
        redirect: "error",
        body: authorization
          ? JSON.stringify({ ...updatedTransfer, creationAuthorization: authorization })
          : payload,
        headers: {
          "Content-Type": "application/json",
          ...(writeToken
            ? { Authorization: `Bearer ${writeToken}` }
            : {}),
        },
      };
      // A correction in another tab can arrive during propagation backoff.
      let res = creating ? await fetch(url, request) : await patchTransferProgress(url, request, () => {
        const state = burnSaveState(updatedTransfer, true);
        if (state === "changed") throw new Error("The saved burn ID changed. Review the updated ID.");
        return state === "pending" ? undefined : state;
      });
      if ("saved" in res) return res.saved;
      // Only poll for the existing approval. Retain the same proof on transport
      // failures and on manual retry so a slow block never triggers a second fee.
      if (authorization && "frameTransactionHash" in authorization) {
        for (let poll = 0; res.status === 425 && poll < 12 && creation.current === pendingCreation; ++poll) {
          await new Promise(resolve => setTimeout(resolve, 15000));
          if (creation.current !== pendingCreation) break;
          res = await fetch(url, request);
        }
      }
      if (pendingCreation && creation.current === pendingCreation && res.status === 401) {
        // The challenge may have expired. The next explicit submit can sign
        // a fresh one. Transport failures retain the current authorization.
        creation.current = undefined;
      }
      if (!creating && res.status === 401) throw new TransferAccessError(initialData.id);
      const jsonData = await res.json().catch(() => null);
      if (res.ok && isTransfer(jsonData) && jsonData.id === initialData.id) {
        if (pendingCreation && creation.current === pendingCreation) creation.current = undefined;
        return jsonData;
      }
      throw new Error(
        typeof jsonData?.message === "string"
          ? jsonData.message
          : res.status === 429 || res.status >= 500
            ? "The bridge is temporarily unavailable. Please try again."
            : "Invalid transfer"
      );
    },
    {
      onSuccess: async (savedTransfer) => {
        const key = ["transfer", initialData.id];
        if (savedTransfer === queryClient.getQueryData(key)) return;
        // A focus refresh started before the save can otherwise reopen the burn form.
        await queryClient.cancelQueries(key, { exact: true });
        queryClient.setQueryData(key, savedTransfer);
        return refetchTransfer();
      },
    }
  );

  const checkBurn = () => burnSaveState(unsavedTransfer);
  const burnState = useSyncExternalStore(subscribeNativeConversion, checkBurn, checkBurn);
  const staleBurn = burnState === "changed";
  const acknowledged = typeof burnState === "object";

  // The refetch can also finish after the last retry has failed.
  useEffect(() => {
    if (isSaveError && acknowledged) resetSave();
  }, [isSaveError, acknowledged, resetSave]);

  if (
    initialData.status !== COMMON_STATUS.INITIALIZE &&
    transferError instanceof TransferReadError &&
    transferError.status === 404
  ) {
    return (
      <Alert severity="info" sx={{ mt: 10, mx: 3 }}>
        This transfer is unavailable. If you started it, open it in the browser
        profile you used to create it.
      </Alert>
    );
  }

  // The detail route starts with only an ID. Leave a populated transfer
  // mounted during a failed background refresh so a draft cannot be lost.
  if (initialData.status !== COMMON_STATUS.INITIALIZE && !transfer?.status) {
    if (!transferError || loadingTransfer) {
      return <Alert severity="info" sx={{ mt: 10, mx: 3 }}>Loading transfer…</Alert>;
    }
    return (
      <Alert severity="warning" sx={{ mt: 10, mx: 3 }}
        action={<Button onClick={() => void refetchTransfer()}>Retry loading</Button>}>
        Unable to load this transfer. Check your connection and try again.
      </Alert>
    );
  }

  // Routing can leave the draft page mounted after the wallet has sent
  // the burn. Keep the failed save and its ID in front of the signing step.
  const pendingBurn = unsavedTransfer?.status !== "confirm-burn-sysx" || unsavedTransfer.id !== initialData.id
    ? undefined
    : unsavedTransfer.type === "sys-to-nevm"
      ? outboundBurnId(unsavedTransfer)
      : unsavedTransfer.logs.find(log => log.status === "burn-sysx" && log.payload?.data?.tx)?.payload.data.tx;
  const showCreationForm = initialData.status === COMMON_STATUS.INITIALIZE && !pendingBurn;
  const recoveryId = transfer?.type === "sys-to-nevm" && transfer.status === "burn-sys" &&
    unsavedTransfer?.status === "confirm-burn-sys" ? transfer.id :
    transfer?.status === "burn-sysx" &&
    unsavedTransfer?.status === "confirm-burn-sysx" ? sysxSubmissionId(transfer.id, "burn-sysx") : undefined;
  const watchingPayout = isWatchingPayout(transfer, payoutWatch.current.ids);
  return (
    <TransferContext.Provider
      value={{ transfer: transfer ?? initialData, saveTransfer, isSaving, watchingPayout }}
    >
      {transfer?.status !== COMMON_STATUS.COMPLETED && !transfer?.viewOnly &&
      !passivelyCheckingPayout(transfer, watchingPayout) &&
      (isSaving || (isSaveError && !acknowledged) || isRetryingSave) &&
      unsavedTransfer &&
      !showCreationForm ? (
        <Alert
          severity={isSaving ? "info" : "error"}
          sx={{ mt: 10, mx: 3 }}
          action={
            <Button
              disabled={isSaving}
              onClick={() => {
                if (checkBurn() !== "pending") {
                  resetSave();
                  void refetchTransfer();
                  return;
                }
                setIsRetryingSave(true);
                // Retry persistence only, never the transaction-signing step.
                saveTransfer(unsavedTransfer, {
                  onSettled: () => setIsRetryingSave(false),
                });
              }}
            >
              {staleBurn ? "Review updated burn ID" : "Retry save"}
            </Button>
          }
        >
          {isSaving
            ? "Saving transfer..."
            : staleBurn ? "The saved burn ID changed in another tab."
            : `Unable to save transfer: ${
                saveError instanceof Error ? saveError.message : "Please retry."
              }`}
          {!staleBurn && isSaveError && !isSaving && recoveryId && transfer?.type === "sys-to-nevm" &&
            transfer.status === "burn-sysx" && typeof pendingBurn === "string" &&
            pendingConversionId(recoveryId) === pendingBurn && (
            <PendingBurnRecovery key={pendingBurn} transfer={transfer} txid={pendingBurn}
              onRecovered={() => {
                if (checkBurn() === "pending" && pendingConversionId(recoveryId) === pendingBurn) saveTransfer(unsavedTransfer);
              }} />
          )}
          {!staleBurn && isSaveError && !isSaving && recoveryId && nativeConversionState(recoveryId) === "review" && (
            <Button onClick={() => resetSave()}>Edit transaction ID</Button>
          )}
          {!staleBurn && typeof pendingBurn === "string" && /^[a-f0-9]{64}$/i.test(pendingBurn) && !isSaving && (
            <div style={{ overflowWrap: "anywhere" }}>Save this burn ID. Do not burn again. {pendingBurn}</div>
          )}
        </Alert>
      ) : (
        <>
          {isSaveError && showCreationForm && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {saveError instanceof Error ? saveError.message : "Unable to start the transfer. Please try again."}
            </Alert>
          )}
          {children}
        </>
      )}
    </TransferContext.Provider>
  );
};
